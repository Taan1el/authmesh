import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { makeApp, userIdByRole } from './helpers.js';

describe('input allowlists', () => {
  const ctx = makeApp();
  const { app } = ctx;

  const bodyCases: Array<[string, string, string, Record<string, unknown>, RegExp]> = [
    ['POST', '/api/users', 'unknown field', { name: 'A', email: 'a@b.test', role: 'viewer', is_admin: true }, /is_admin/],
    ['POST', '/api/keys', 'unknown field', { name: 'K', scopes: ['users:read'], created_by: 'x' }, /created_by/],
    ['PUT', '/api/roles/viewer/permissions', 'unknown field', { permissions: ['users:read'], is_system: 0 }, /is_system/],
    ['PATCH', '/api/users/abc/status', 'unknown field', { status: 'active', role: 'owner' }, /role/],
    ['PATCH', '/api/users/abc/role', 'unknown field', { role: 'viewer', status: 'active' }, /status/],
    ['POST', '/api/auth/evaluate', 'unknown field', { user_id: 'u', permission: 'a:b', resource: 'a', admin: 1 }, /admin/],
    ['DELETE', '/api/keys/abc', 'a body', { reason: 'x' }, /reason/],
  ];

  it.each(bodyCases)('%s %s rejects %s', async (method, path, _label, body, pattern) => {
    const res = await (request(app) as any)[method.toLowerCase()](path).send(body);
    expect(res.status).toBe(400);
    expect(res.body.detail).toMatch(pattern);
    expect(res.headers['content-type']).toMatch(/problem\+json/);
  });

  it('rejects a body that is an array, a string or a number', async () => {
    for (const body of [[1, 2], '"text"', '42']) {
      const res = await request(app).post('/api/users').set('Content-Type', 'application/json').send(body as any);
      expect(res.status).toBe(400);
    }
  });

  it('rejects wrong types instead of coercing them', async () => {
    const cases: Array<[string, Record<string, unknown>]> = [
      ['/api/users', { name: 5, email: 'a@b.test', role: 'viewer' }],
      ['/api/users', { name: 'A', email: 'a@b.test', role: 'viewer', mfa_enabled: 'yes' }],
      ['/api/users', { name: 'A', email: ['a@b.test'], role: 'viewer' }],
      ['/api/keys', { name: 'K', scopes: 'users:read' }],
      ['/api/keys', { name: { x: 1 }, scopes: ['users:read'] }],
      ['/api/auth/evaluate', { token: 12345, permission: 'users:read', resource: 'users' }],
      ['/api/auth/evaluate', { user_id: { $ne: '' }, permission: 'users:read', resource: 'users' }],
    ];
    for (const [path, body] of cases) {
      const res = await request(app).post(path).send(body);
      expect(res.status, JSON.stringify(body)).toBe(400);
    }
  });

  it('caps lengths and list sizes', async () => {
    const long = (n: number) => 'a'.repeat(n);
    const results = await Promise.all([
      request(app).post('/api/users').send({ name: long(101), email: 'a@b.test', role: 'viewer' }),
      request(app).post('/api/users').send({ name: 'A', email: `${long(250)}@b.test`, role: 'viewer' }),
      request(app).post('/api/keys').send({ name: long(101), scopes: ['users:read'] }),
      request(app).post('/api/keys').send({ name: 'K', scopes: Array.from({ length: 101 }, () => 'users:read') }),
      request(app).put('/api/roles/viewer/permissions').send({ permissions: Array.from({ length: 101 }, () => 'users:read') }),
      request(app).put('/api/roles/viewer/permissions').send({ permissions: [`users:${long(70)}`] }),
      request(app).post('/api/auth/evaluate').send({ token: long(257), permission: 'users:read', resource: 'users' }),
      request(app).post('/api/auth/evaluate').send({ user_id: 'u', permission: long(65), resource: 'users' }),
    ]);
    results.forEach((res, i) => expect(res.status, `case ${i}`).toBe(400));
  });

  it('checks path parameters', async () => {
    for (const id of ['a'.repeat(65), 'has.dot', 'semi;colon', 'a%20b']) {
      const res = await request(app).patch(`/api/users/${id}/role`).send({ role: 'viewer' });
      expect(res.status, id).toBe(400);
    }
    const role = await request(app).put(`/api/roles/${'a'.repeat(65)}/permissions`).send({ permissions: ['users:read'] });
    expect(role.status).toBe(400);
    expect((await request(app).delete(`/api/keys/${'a'.repeat(65)}`)).status).toBe(400);
  });

  it('checks query parameters', async () => {
    expect((await request(app).get('/api/users?debug=1')).status).toBe(400);
    expect((await request(app).get('/api/metrics?x=1')).status).toBe(400);
    expect((await request(app).get('/api/audit?offset=5')).status).toBe(400);
    expect((await request(app).get('/api/audit?limit=1&limit=2')).status).toBe(400);
    expect((await request(app).get('/api/audit?limit[a]=1')).status).toBe(400);
    expect((await request(app).get('/api/audit?limit=2')).body.data).toHaveLength(2);
    // A number outside the range still falls back, as before.
    expect((await request(app).get('/api/audit?limit=abc')).status).toBe(200);
  });

  it('rejects credentials that are too long before looking them up', async () => {
    const tooLongToken = await request(app).get('/api/protected/billing').set('Authorization', `Bearer ${'a'.repeat(257)}`);
    expect(tooLongToken.status).toBe(400);
    const tooLongUser = await request(app).get('/api/protected/billing').set('x-user-id', 'u'.repeat(65));
    expect(tooLongUser.status).toBe(400);
    const lines = ctx.logs.filter((l) => l.event === 'auth.failure' && l.reason === 'malformed_credentials');
    expect(lines).toHaveLength(2);
  });

  it('still accepts every documented request', async () => {
    const owner = await userIdByRole(app, 'owner');
    expect((await request(app).post('/api/users').send({ name: 'Lea', email: 'lea@example.test', role: 'viewer', mfa_enabled: true })).status).toBe(201);
    expect((await request(app).post('/api/keys').set('x-user-id', owner).send({ name: 'K', scopes: ['users:read'], rate_limit_rpm: 5, expires_in_days: 3 })).status).toBe(201);
    expect((await request(app).post('/api/auth/evaluate').send({ user_id: owner, permission: 'users:read', resource: 'users' })).status).toBe(200);
  });
});

describe('queries are parameterized', () => {
  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const full = join(dir, name);
      return statSync(full).isDirectory() ? sourceFiles(full) : full.endsWith('.ts') ? [full] : [];
    });
  }

  it('has no template literal with ${} inside a prepare() or exec() call in server or shared code', () => {
    const root = new URL('../../', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
    const files = [...sourceFiles(join(root, 'server/src')), ...sourceFiles(join(root, 'shared'))];
    const offenders = files.filter((file) => /\b(?:prepare|exec)\(\s*`[^`]*\$\{/.test(readFileSync(file, 'utf8')));
    expect(offenders).toEqual([]);
  });

  it('keeps hostile text as data', async () => {
    const { app, db } = makeApp();
    const evil = "x'); DROP TABLE users; --";
    const res = await request(app).post('/api/users').send({ name: evil, email: 'evil@example.test', role: 'viewer' });
    expect(res.status).toBe(201);
    expect(res.body.data.name).toBe(evil);
    expect((db.prepare('SELECT COUNT(*) AS c FROM users;').get() as { c: number }).c).toBe(5);
    const byId = await request(app).get(`/api/users/${res.body.data.id}`);
    expect(byId.body.data.name).toBe(evil);
  });
});
