import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { RateLimiterService } from '../../shared/rate-limiter.service.js';
import { loadConfig, ConfigError } from '../src/config.js';
import { createKey, makeApp } from './helpers.js';

const PROBLEM = /^application\/problem\+json/;

describe('per client address limits', () => {
  it('limits credential checks and answers 429 with Retry-After in the problem format', async () => {
    const { app } = makeApp({ env: { RATE_LIMIT_AUTH_RPM: '3' } });
    const send = () => request(app).post('/api/auth/evaluate').send({ token: 'am_live_guess', permission: 'users:read', resource: 'users' });

    for (let i = 0; i < 3; i += 1) expect((await send()).status).toBe(200);
    const blocked = await send();
    expect(blocked.status).toBe(429);
    expect(blocked.headers['content-type']).toMatch(PROBLEM);
    expect(Number(blocked.headers['retry-after'])).toBeGreaterThan(0);
    expect(blocked.headers['x-ratelimit-remaining']).toBe('0');
    expect(blocked.body).toMatchObject({ status: 429, title: 'Too Many Requests', success: false });
    expect(blocked.body.error).toBe(blocked.body.detail);
    expect(blocked.body.detail).toMatch(/Wait \d+ seconds/);
  });

  it('shares one budget between the evaluate route and the protected routes, and keeps unknown-key attempts out of the ledger once blocked', async () => {
    const ctx = makeApp({ env: { RATE_LIMIT_AUTH_RPM: '4' } });
    const before = (ctx.db.prepare('SELECT COUNT(*) AS c FROM audit_ledger;').get() as { c: number }).c;
    const statuses: number[] = [];
    for (let i = 0; i < 8; i += 1) {
      const res = await request(ctx.app).get('/api/protected/billing').set('Authorization', `Bearer guess-${i}`);
      statuses.push(res.status);
    }
    expect(statuses).toEqual([401, 401, 401, 401, 429, 429, 429, 429]);
    const after = (ctx.db.prepare('SELECT COUNT(*) AS c FROM audit_ledger;').get() as { c: number }).c;
    expect(after - before).toBe(4);
    expect((await request(ctx.app).post('/api/auth/evaluate').send({ user_id: 'x', permission: 'a:b', resource: 'a' })).status).toBe(429);
  });

  it('cannot be evaded by changing X-Forwarded-For when no proxy is trusted', async () => {
    const { app } = makeApp({ env: { RATE_LIMIT_AUTH_RPM: '2' } });
    const statuses: number[] = [];
    for (let i = 0; i < 4; i += 1) {
      const res = await request(app).get('/api/protected/users').set('Authorization', 'Bearer nope').set('X-Forwarded-For', `198.51.100.${i}`);
      statuses.push(res.status);
    }
    expect(statuses).toEqual([401, 401, 429, 429]);
  });

  it('counts each forwarded address separately when one proxy hop is trusted', async () => {
    const { app } = makeApp({ env: { RATE_LIMIT_AUTH_RPM: '1', TRUST_PROXY: '1' } });
    const call = (ip: string) => request(app).get('/api/protected/users').set('Authorization', 'Bearer nope').set('X-Forwarded-For', ip);
    expect((await call('198.51.100.1')).status).toBe(401);
    expect((await call('198.51.100.1')).status).toBe(429);
    expect((await call('198.51.100.2')).status).toBe(401);
  });

  it('limits routes that read the whole ledger or create keys', async () => {
    const { app } = makeApp({ env: { RATE_LIMIT_COSTLY_RPM: '3' } });
    expect((await request(app).get('/api/auth/verify-chain')).status).toBe(200);
    expect((await request(app).get('/api/metrics')).status).toBe(200);
    expect((await request(app).get('/api/audit')).status).toBe(200);
    const blocked = await request(app).post('/api/keys').send({ name: 'K', scopes: ['users:read'] });
    expect(blocked.status).toBe(429);
    expect(blocked.headers['retry-after']).toBeDefined();
    // Cheap reads are not part of that budget.
    expect((await request(app).get('/api/users')).status).toBe(200);
  });

  it('limits administrative changes', async () => {
    const { app } = makeApp({ env: { RATE_LIMIT_WRITE_RPM: '2' } });
    const ids = (await request(app).get('/api/users')).body.data.map((u: any) => u.id);
    expect((await request(app).patch(`/api/users/${ids[0]}/status`).send({ status: 'active' })).status).toBe(200);
    expect((await request(app).patch(`/api/users/${ids[1]}/status`).send({ status: 'active' })).status).toBe(200);
    expect((await request(app).patch(`/api/users/${ids[2]}/status`).send({ status: 'active' })).status).toBe(429);
  });

  it('logs a rate_limit.exceeded line with the bucket and the wait', async () => {
    const ctx = makeApp({ env: { RATE_LIMIT_AUTH_RPM: '1' } });
    await request(ctx.app).get('/api/protected/users');
    await request(ctx.app).get('/api/protected/users');
    const line = ctx.logs.find((l) => l.event === 'rate_limit.exceeded');
    expect(line).toMatchObject({ scope: 'client_address', bucket: 'auth', limit_rpm: 1 });
  });
});

describe('per API key limit', () => {
  it('answers 429 with Retry-After and the problem format', async () => {
    const { app } = makeApp();
    const { token } = await createKey(app, ['users:read'], { rate_limit_rpm: 1 });
    expect((await request(app).get('/api/protected/users').set('Authorization', `Bearer ${token}`)).status).toBe(200);
    const res = await request(app).get('/api/protected/users').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(429);
    expect(res.headers['content-type']).toMatch(PROBLEM);
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);
    expect(res.body.error).toContain('Rate limit quota exceeded');
    expect(res.body.evaluation.rate_limit.remaining).toBe(0);
  });
});

describe('RateLimiterService', () => {
  afterEach(() => vi.useRealTimers());

  it('forgets keys that have not been seen for a full window', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-01T10:00:00Z'));
    const limiter = new RateLimiterService();
    for (let i = 0; i < 500; i += 1) limiter.checkRateLimit(`auth:10.0.${i >> 8}.${i & 255}`, 5);
    expect(limiter.trackedKeys()).toBe(500);

    vi.setSystemTime(new Date('2026-03-01T10:01:30Z'));
    limiter.checkRateLimit('auth:fresh', 5);
    expect(limiter.trackedKeys()).toBe(1);
  });

  it('keeps counting a key that is still inside its window', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-01T10:00:00Z'));
    const limiter = new RateLimiterService();
    limiter.checkRateLimit('busy', 2);
    vi.setSystemTime(new Date('2026-03-01T10:00:50Z'));
    limiter.checkRateLimit('busy', 2);
    vi.setSystemTime(new Date('2026-03-01T10:01:05Z'));
    limiter.sweep();
    expect(limiter.trackedKeys()).toBe(1);
    expect(limiter.checkRateLimit('busy', 2).allowed).toBe(true);
    expect(limiter.checkRateLimit('busy', 2).allowed).toBe(false);
  });
});

describe('settings', () => {
  it('reads limits from the environment and refuses nonsense', () => {
    expect(loadConfig({ RATE_LIMIT_AUTH_RPM: '10', RATE_LIMIT_COSTLY_RPM: '20', RATE_LIMIT_WRITE_RPM: '30' }).rateLimit).toEqual({ authRpm: 10, costlyRpm: 20, writeRpm: 30 });
    for (const [name, value] of [['RATE_LIMIT_AUTH_RPM', '0'], ['RATE_LIMIT_COSTLY_RPM', 'many'], ['PORT', '70000'], ['LOG_LEVEL', 'loud']]) {
      expect(() => loadConfig({ [name]: value }), `${name}=${value}`).toThrow(ConfigError);
    }
  });

  it('keeps logs silent under test unless a level is set', () => {
    expect(loadConfig({ NODE_ENV: 'test' }).logLevel).toBe('silent');
    expect(loadConfig({ NODE_ENV: 'production' }).logLevel).toBe('info');
    expect(loadConfig({ NODE_ENV: 'production', LOG_LEVEL: 'WARN' }).logLevel).toBe('warn');
  });
});
