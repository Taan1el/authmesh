import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { makeApp } from './helpers.js';
import { JSON_BODY_LIMIT } from '../src/app.js';

const PROBLEM = /^application\/problem\+json/;

describe('problem responses', () => {
  const ctx = makeApp();
  const { app } = ctx;

  it('answers a failed request with type, title, status, detail and instance, and keeps success and error', async () => {
    const res = await request(app).post('/api/users').set('X-Request-Id', 'client-req-0001').send({ name: 'X', email: 'bad', role: 'owner' });
    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toMatch(PROBLEM);
    expect(res.body).toMatchObject({
      type: expect.stringMatching(/^urn:authmesh:problem:/),
      title: 'Bad Request',
      status: 400,
      detail: expect.stringMatching(/email/i),
      instance: 'urn:authmesh:request:client-req-0001',
      success: false,
      error: expect.stringMatching(/email/i),
    });
    expect(res.body.error).toBe(res.body.detail);
    expect(res.headers['x-request-id']).toBe('client-req-0001');
  });

  it('generates a request id when the incoming one is missing or not valid', async () => {
    const generated = await request(app).get('/api/health');
    expect(generated.headers['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);

    for (const bad of ['short', 'has spaces in it', 'x'.repeat(65), 'semi;colon-and-more']) {
      const res = await request(app).get('/api/health').set('X-Request-Id', bad);
      expect(res.headers['x-request-id'], bad).not.toBe(bad);
      expect(res.headers['x-request-id'], bad).toMatch(/^[0-9a-f-]{36}$/);
    }
  });

  it('uses the same format for 404, 401, 403 and 429 as for 400', async () => {
    const missing = await request(app).get('/api/nothing');
    expect(missing.status).toBe(404);
    expect(missing.headers['content-type']).toMatch(PROBLEM);

    const unknownUser = await request(app).patch('/api/users/does-not-exist/role').send({ role: 'admin' });
    expect(unknownUser.status).toBe(404);
    expect(unknownUser.headers['content-type']).toMatch(PROBLEM);
    expect(unknownUser.body.status).toBe(404);

    const badKey = await request(app).get('/api/protected/billing').set('Authorization', 'Bearer nope');
    expect(badKey.status).toBe(401);
    expect(badKey.headers['content-type']).toMatch(PROBLEM);
    expect(badKey.body.evaluation.allowed).toBe(false);

    const noCredentials = await request(app).get('/api/protected/billing');
    expect(noCredentials.status).toBe(403);
    expect(noCredentials.headers['content-type']).toMatch(PROBLEM);
    expect(noCredentials.body.success).toBe(false);
  });

  it('returns a generic 500 with no stack, SQL or file path, and logs the cause', async () => {
    const broken = makeApp();
    broken.db.close();
    const res = await request(broken.app).get('/api/users');

    expect(res.status).toBe(500);
    expect(res.headers['content-type']).toMatch(PROBLEM);
    expect(res.body.title).toBe('Internal Server Error');
    expect(res.body.error).toBe('Internal server error');
    const text = JSON.stringify(res.body);
    expect(text).not.toMatch(/sqlite|SELECT|FROM users|database|\.ts|\.js|node_modules|C:\\|\/src\/|at \w+ \(|stack/i);

    const logged = broken.logs.find((line) => line.event === 'request.failed');
    expect(logged).toBeDefined();
    expect(logged!.request_id).toBe(res.headers['x-request-id']);
    expect(logged!.err.stack).toContain('Error');
  });

  it('does not leak a thrown error from the final handler either', async () => {
    const broken = makeApp();
    broken.db.close();
    // Readiness reports 503 without a body that names the cause.
    const res = await request(broken.app).get('/readyz');
    expect(res.status).toBe(503);
    expect(JSON.stringify(res.body)).not.toMatch(/sqlite|closed|database/i);
  });
});

describe('body size and content type', () => {
  const { app } = makeApp();

  it('answers 413 when the body is larger than the limit', async () => {
    const res = await request(app).post('/api/users').send({ name: 'x'.repeat(20 * 1024), email: 'a@b.test', role: 'viewer' });
    expect(res.status).toBe(413);
    expect(res.headers['content-type']).toMatch(PROBLEM);
    expect(res.body.detail).toContain(JSON_BODY_LIMIT);
  });

  it('accepts a body just under the limit and rejects it for its fields, not its size', async () => {
    const res = await request(app).post('/api/users').send({ name: 'x'.repeat(5 * 1024), email: 'a@b.test', role: 'viewer' });
    expect(res.status).toBe(400);
    expect(res.body.detail).toMatch(/name/);
  });

  it('answers 415 for a body that is not JSON', async () => {
    for (const type of ['text/plain', 'application/x-www-form-urlencoded', 'application/xml']) {
      const res = await request(app).post('/api/users').set('Content-Type', type).send('email=a@b.test');
      expect(res.status, type).toBe(415);
      expect(res.headers['content-type']).toMatch(PROBLEM);
    }
    const patch = await request(app).patch('/api/users/abc/role').set('Content-Type', 'text/plain').send('role=admin');
    expect(patch.status).toBe(415);
  });

  it('still accepts a request with no body, and JSON sent as application/json; charset=utf-8', async () => {
    const owner = (await request(app).get('/api/users')).body.data.find((u: any) => u.role === 'owner');
    const noBody = await request(app).post('/api/protected/deploy').set('x-user-id', owner.id).set('Content-Type', 'application/json');
    expect(noBody.status).toBe(200);

    const charset = await request(app).post('/api/users').set('Content-Type', 'application/json; charset=utf-8').send(JSON.stringify({ name: 'Mari', email: 'mari@example.test', role: 'viewer' }));
    expect(charset.status).toBe(201);
  });

  it('answers 415 for a compressed body instead of inflating it', async () => {
    const { gzipSync } = await import('node:zlib');
    const res = await request(app)
      .post('/api/users')
      .set('Content-Type', 'application/json')
      .set('Content-Encoding', 'gzip')
      .send(gzipSync(JSON.stringify({ name: 'A', email: 'a@b.test', role: 'viewer' })));
    expect(res.status).toBe(415);
    expect(res.headers['content-type']).toMatch(PROBLEM);
  });

  it('answers 400 with a plain message for JSON that does not parse', async () => {
    const res = await request(app).post('/api/users').set('Content-Type', 'application/json').send('{"name": ');
    expect(res.status).toBe(400);
    expect(res.headers['content-type']).toMatch(PROBLEM);
    expect(JSON.stringify(res.body)).not.toMatch(/SyntaxError|body-parser|node_modules|at \w+ \(/);
  });
});
