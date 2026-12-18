import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createKey, makeApp } from './helpers.js';

const STRONG = /^"[0-9a-f]{32}"$/;
const PROBLEM = /^application\/problem\+json/;

describe('ETag and If-Match', () => {
  async function firstUser(app: any) {
    const list = await request(app).get('/api/users');
    return list.body.data.find((u: any) => u.role === 'developer');
  }

  it('sends a strong ETag for a single record that changes when the record does', async () => {
    const { app } = makeApp();
    const user = await firstUser(app);
    const first = await request(app).get(`/api/users/${user.id}`);
    expect(first.status).toBe(200);
    expect(first.headers.etag).toMatch(STRONG);
    expect((await request(app).get(`/api/users/${user.id}`)).headers.etag).toBe(first.headers.etag);

    const changed = await request(app).patch(`/api/users/${user.id}/role`).send({ role: 'admin' });
    expect(changed.status).toBe(200);
    expect(changed.headers.etag).toMatch(STRONG);
    expect(changed.headers.etag).not.toBe(first.headers.etag);
    expect((await request(app).get(`/api/users/${user.id}`)).headers.etag).toBe(changed.headers.etag);
  });

  it('keeps If-Match optional: a change without it still works', async () => {
    const { app } = makeApp();
    const user = await firstUser(app);
    const res = await request(app).patch(`/api/users/${user.id}/status`).send({ status: 'suspended' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('suspended');
  });

  it('answers 412 to the second of two clients that read the same version', async () => {
    const { app } = makeApp();
    const user = await firstUser(app);
    const a = await request(app).get(`/api/users/${user.id}`);
    const b = await request(app).get(`/api/users/${user.id}`);

    const winner = await request(app).patch(`/api/users/${user.id}/role`).set('If-Match', a.headers.etag).send({ role: 'admin' });
    expect(winner.status).toBe(200);

    const loser = await request(app).patch(`/api/users/${user.id}/role`).set('If-Match', b.headers.etag).send({ role: 'viewer' });
    expect(loser.status).toBe(412);
    expect(loser.headers['content-type']).toMatch(PROBLEM);
    expect(loser.body).toMatchObject({ status: 412, title: 'Precondition Failed', success: false });
    expect((await request(app).get(`/api/users/${user.id}`)).body.data.role).toBe('admin');

    // Repeating the change with the current version succeeds.
    const retry = await request(app).patch(`/api/users/${user.id}/role`).set('If-Match', winner.headers.etag).send({ role: 'viewer' });
    expect(retry.status).toBe(200);
    expect(retry.body.data.role).toBe('viewer');
  });

  it('handles the status, permissions and revoke routes the same way', async () => {
    const { app } = makeApp();
    const user = await firstUser(app);
    const userTag = (await request(app).get(`/api/users/${user.id}`)).headers.etag;
    await request(app).patch(`/api/users/${user.id}/status`).send({ status: 'suspended' });
    expect((await request(app).patch(`/api/users/${user.id}/status`).set('If-Match', userTag).send({ status: 'active' })).status).toBe(412);

    const roleTag = (await request(app).get('/api/roles/viewer')).headers.etag;
    expect(roleTag).toMatch(STRONG);
    await request(app).put('/api/roles/viewer/permissions').send({ permissions: ['users:read'] });
    const staleRole = await request(app).put('/api/roles/viewer/permissions').set('If-Match', roleTag).send({ permissions: ['billing:*'] });
    expect(staleRole.status).toBe(412);
    expect((await request(app).get('/api/roles/viewer')).body.data.permissions).toEqual(['users:read']);

    const { id } = await createKey(app, ['users:read']);
    const keyTag = (await request(app).get(`/api/keys/${id}`)).headers.etag;
    expect((await request(app).delete(`/api/keys/${id}`).set('If-Match', '"0000"')).status).toBe(412);
    expect((await request(app).get(`/api/keys/${id}`)).body.data.revoked_at).toBeNull();
    const revoked = await request(app).delete(`/api/keys/${id}`).set('If-Match', keyTag);
    expect(revoked.status).toBe(200);
    expect(revoked.body.data.revoked_at).toBeTruthy();
  });

  it('matches strongly: a weak validator never matches, a list or * does', async () => {
    const { app } = makeApp();
    const user = await firstUser(app);
    const tag = (await request(app).get(`/api/users/${user.id}`)).headers.etag;
    const weak = await request(app).patch(`/api/users/${user.id}/status`).set('If-Match', `W/${tag}`).send({ status: 'suspended' });
    expect(weak.status).toBe(412);
    const list = await request(app).patch(`/api/users/${user.id}/status`).set('If-Match', `"other", ${tag}`).send({ status: 'suspended' });
    expect(list.status).toBe(200);
    const star = await request(app).patch(`/api/users/${user.id}/status`).set('If-Match', '*').send({ status: 'active' });
    expect(star.status).toBe(200);
  });

  it('answers 404, not 412, for a record that does not exist', async () => {
    const { app } = makeApp();
    const res = await request(app).patch('/api/users/missing-id/role').set('If-Match', '"abc"').send({ role: 'viewer' });
    expect(res.status).toBe(404);
    expect((await request(app).get('/api/users/missing-id')).status).toBe(404);
    expect((await request(app).get('/api/roles/missing-role')).status).toBe(404);
    expect((await request(app).get('/api/keys/missing-key')).status).toBe(404);
  });
});
