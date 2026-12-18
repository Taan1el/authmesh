import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { cleanForLog, createLogger, scrubSecrets } from '../src/logger.js';
import { createKey, makeApp, userIdByRole } from './helpers.js';

describe('request logs', () => {
  it('writes one JSON line per request with the request id, status and timing, and no query string', async () => {
    const ctx = makeApp();
    const res = await request(ctx.app).get('/api/users?x=hidden-value-1').set('X-Request-Id', 'trace-abc-12345');
    const line = ctx.logs.find((l) => l.event === 'request.completed' && l.path === '/api/users');
    expect(line).toMatchObject({ level: 'warn', request_id: 'trace-abc-12345', method: 'GET', status: res.status, service: 'authmesh' });
    expect(typeof line!.duration_ms).toBe('number');
    expect(ctx.rawLog()).not.toContain('hidden-value-1');
    expect(res.headers['x-request-id']).toBe('trace-abc-12345');
  });

  it('logs validation failures', async () => {
    const ctx = makeApp();
    await request(ctx.app).post('/api/users').send({ name: 'A', email: 'nope', role: 'viewer' });
    const line = ctx.logs.find((l) => l.event === 'request.rejected');
    expect(line).toMatchObject({ level: 'warn', status: 400 });
    expect(line!.request_id).toBeDefined();
  });

  it('logs nothing at all when the level is silent', async () => {
    const ctx = makeApp({ level: 'silent' });
    await request(ctx.app).get('/api/users');
    expect(ctx.rawLog()).toBe('');
  });
});

describe('auth logs', () => {
  it('records auth success with the actor and the matched scope, and no key', async () => {
    const ctx = makeApp();
    const { token } = await createKey(ctx.app, ['billing:*']);
    const res = await request(ctx.app).get('/api/protected/billing').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    const line = ctx.logs.find((l) => l.event === 'auth.success');
    expect(line).toMatchObject({ level: 'info', credential: 'api_key', permission: 'billing:read', actor_type: 'api_key', matched_scope: 'billing:*', request_id: res.headers['x-request-id'] });
    expect(ctx.rawLog()).not.toContain(token);
    expect(ctx.rawLog()).not.toContain(token.slice(0, 20));
  });

  it('records an unknown key as an auth failure without writing the key', async () => {
    const ctx = makeApp();
    const secret = 'am_live_0123456789abcdef0123456789abcdef0123456789abcdef';
    const res = await request(ctx.app).get('/api/protected/billing').set('Authorization', `Bearer ${secret}`);
    expect(res.status).toBe(401);
    const line = ctx.logs.find((l) => l.event === 'auth.failure');
    expect(line).toMatchObject({ level: 'warn', reason: 'invalid_token', credential: 'api_key' });
    expect(ctx.rawLog()).not.toContain('0123456789abcdef');
    expect(ctx.rawLog()).not.toContain(secret);
  });

  it('records missing credentials, a revoked key, an expired key and a suspended user as auth failures', async () => {
    const ctx = makeApp();
    await request(ctx.app).get('/api/protected/billing');
    const revoked = await createKey(ctx.app, ['billing:read']);
    await request(ctx.app).delete(`/api/keys/${revoked.id}`);
    await request(ctx.app).get('/api/protected/billing').set('Authorization', `Bearer ${revoked.token}`);
    const expired = await createKey(ctx.app, ['billing:read']);
    ctx.db.prepare("UPDATE api_keys SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?;").run(expired.id);
    await request(ctx.app).get('/api/protected/billing').set('Authorization', `Bearer ${expired.token}`);
    const owner = await userIdByRole(ctx.app, 'owner');
    await request(ctx.app).patch(`/api/users/${owner}/status`).send({ status: 'suspended' });
    await request(ctx.app).get('/api/protected/billing').set('x-user-id', owner);
    await request(ctx.app).get('/api/protected/billing').set('x-user-id', 'nobody');

    const reasons = ctx.logs.filter((l) => l.event === 'auth.failure').map((l) => l.reason);
    expect(reasons).toEqual(['missing_credentials', 'revoked_key', 'expired_key', 'suspended_user', 'unknown_user']);
  });

  it('records an access denial for a known caller without the permission', async () => {
    const ctx = makeApp();
    const { token } = await createKey(ctx.app, ['deploy:execute']);
    const res = await request(ctx.app).get('/api/protected/billing').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(403);
    const line = ctx.logs.find((l) => l.event === 'access.denied');
    expect(line).toMatchObject({ level: 'warn', reason: 'missing_permission', permission: 'billing:read', actor_type: 'api_key' });
    expect(ctx.rawLog()).not.toContain(token);
  });

  it('logs the evaluate route the same way', async () => {
    const ctx = makeApp();
    const owner = await userIdByRole(ctx.app, 'owner');
    await request(ctx.app).post('/api/auth/evaluate').send({ user_id: owner, permission: 'billing:read', resource: 'billing' });
    expect(ctx.logs.some((l) => l.event === 'auth.success' && l.credential === 'user_id')).toBe(true);
  });

  it('logs a broken audit chain as an error', async () => {
    const ctx = makeApp();
    ctx.db.prepare("UPDATE audit_ledger SET details = '{}' WHERE seq = 1;").run();
    await request(ctx.app).get('/api/auth/verify-chain');
    expect(ctx.logs.find((l) => l.event === 'audit.chain_broken')).toMatchObject({ level: 'error' });
  });
});

describe('redaction', () => {
  function capture() {
    const chunks: string[] = [];
    return { logger: createLogger({ level: 'info' }, { write: (line: string) => { chunks.push(line); } }), text: () => chunks.join('') };
  }

  it('redacts authorization headers, cookies, passwords, tokens and secrets wherever they are logged', () => {
    const { logger, text } = capture();
    logger.info({
      req: { headers: { authorization: 'Bearer HEADERSECRET1', cookie: 'sid=COOKIESECRET1', 'x-api-key': 'XKEYSECRET1' } },
      headers: { authorization: 'Bearer HEADERSECRET2' },
      password: 'PASSWORDSECRET1',
      body: { token: 'BODYTOKEN1', password: 'PASSWORDSECRET2', plaintext_token: 'PLAINSECRET1', secret: 'SECRET1' },
      key_hash: 'HASHSECRET1',
    }, 'sign in');
    const out = text();
    for (const secret of ['HEADERSECRET1', 'COOKIESECRET1', 'XKEYSECRET1', 'HEADERSECRET2', 'PASSWORDSECRET1', 'BODYTOKEN1', 'PASSWORDSECRET2', 'PLAINSECRET1', 'SECRET1', 'HASHSECRET1']) {
      expect(out, secret).not.toContain(secret);
    }
    expect(out).toContain('[redacted]');
  });

  it('scrubs API keys and bearer values out of messages, fields and errors', () => {
    const { logger, text } = capture();
    logger.info({ note: 'tried am_live_deadbeefcafe0123 and Bearer LEAKYBEARER9', nested: { list: ['am_live_other_token_mock'] } }, 'login with Bearer MSGBEARER7');
    logger.error({ err: new Error('failed for am_live_errtoken99') }, 'failed');
    const out = text();
    for (const secret of ['deadbeefcafe0123', 'LEAKYBEARER9', 'other_token_mock', 'MSGBEARER7', 'errtoken99']) {
      expect(out, secret).not.toContain(secret);
    }
    expect(scrubSecrets('x am_live_abc123 y')).toBe('x am_live_[redacted] y');
  });

  it('strips line breaks and caps the length of caller-supplied text', () => {
    expect(cleanForLog('one\r\ntwo\nthree\u2028four')).toBe('one  two three four');
    expect(cleanForLog('a'.repeat(500), 50)).toHaveLength(53);
    expect(cleanForLog(undefined)).toBe('');
  });
});

describe('server code', () => {
  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      return statSync(full).isDirectory() ? sourceFiles(full) : full.endsWith('.ts') ? [full] : [];
    });
  }

  it('does not call console.* anywhere in server/src', () => {
    const root = new URL('../src', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
    const offenders = sourceFiles(root).filter((file) => /\bconsole\.\w+\(/.test(readFileSync(file, 'utf8')));
    expect(offenders).toEqual([]);
  });
});
