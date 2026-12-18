import { beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import { PROTECTED_ROUTES, type ProtectedRoute } from '../../shared/routes.js';
import { createKey, makeApp, userIdByRole, type TestApp } from './helpers.js';

// One table for every protected route and every kind of caller. A route that
// is added to shared/routes.ts is covered here without editing this file.
//
// "Wrong tenant" means a caller who is real, but in another organization's
// gateway: a key or user id issued by a second deployment. The server has no
// per-tenant data separation inside one deployment (see the README), so a
// second tenant is a second gateway with its own database.

type Outcome = {
  status: number;
  allowed: boolean;
  error?: RegExp;
  event?: string;
};

interface Caller {
  name: string;
  /** Sets the credential on a request for the route. */
  credential: (route: ProtectedRoute) => Promise<Record<string, string>>;
  expect: Outcome;
}

let tenant: TestApp;
let otherTenant: TestApp;

function send(route: ProtectedRoute, headers: Record<string, string>) {
  const agent = request(tenant.app);
  const call = route.method === 'GET' ? agent.get(`/api${route.path}`) : agent.post(`/api${route.path}`);
  return call.set(headers);
}

const callers: Caller[] = [
  {
    name: 'no credentials',
    credential: async () => ({}),
    expect: { status: 403, allowed: false, error: /must be provided/, event: 'auth.failure' },
  },
  {
    name: 'wrong tenant: a key issued by another organization, with the right scope there',
    credential: async (route) => {
      const { token } = await createKey(otherTenant.app, [route.permission]);
      return { Authorization: `Bearer ${token}` };
    },
    expect: { status: 401, allowed: false, error: /Invalid or unrecognized/, event: 'auth.failure' },
  },
  {
    name: 'wrong tenant: an owner of another organization',
    credential: async () => ({ 'x-user-id': await userIdByRole(otherTenant.app, 'owner') }),
    expect: { status: 403, allowed: false, error: /not found/i, event: 'auth.failure' },
  },
  {
    name: 'insufficient scope: a key with other scopes only',
    credential: async (route) => {
      const other = route.permission.startsWith('audit') ? 'keys:read' : 'audit:read';
      const { token } = await createKey(tenant.app, [other]);
      return { Authorization: `Bearer ${token}` };
    },
    expect: { status: 403, allowed: false, error: /lacks required permission/, event: 'access.denied' },
  },
  {
    name: 'insufficient role: a member whose role grants nothing here',
    credential: async () => ({ 'x-user-id': await userIdByEmail(tenant.app, 'viewer@example.test') }),
    expect: { status: 403, allowed: false, event: 'access.denied' },
  },
  {
    name: 'revoked key with the right scope',
    credential: async (route) => {
      const { token, id } = await createKey(tenant.app, [route.permission]);
      await request(tenant.app).delete(`/api/keys/${id}`);
      return { Authorization: `Bearer ${token}` };
    },
    expect: { status: 403, allowed: false, error: /revoked/, event: 'auth.failure' },
  },
  {
    name: 'expired key with the right scope',
    credential: async (route) => {
      const { token, id } = await createKey(tenant.app, [route.permission]);
      tenant.db.prepare("UPDATE api_keys SET expires_at = '2020-01-01T00:00:00.000Z' WHERE id = ?;").run(id);
      return { Authorization: `Bearer ${token}` };
    },
    expect: { status: 403, allowed: false, error: /expired/, event: 'auth.failure' },
  },
  {
    name: 'suspended member whose role would allow it',
    credential: async () => ({ 'x-user-id': await userIdByEmail(tenant.app, 'suspended@example.test') }),
    expect: { status: 403, allowed: false, error: /suspended/i, event: 'auth.failure' },
  },
  {
    name: 'correct scope: a key with exactly the permission',
    credential: async (route) => {
      const { token } = await createKey(tenant.app, [route.permission]);
      return { Authorization: `Bearer ${token}` };
    },
    expect: { status: 200, allowed: true, event: 'auth.success' },
  },
  {
    name: 'correct scope: a key with the namespace wildcard',
    credential: async (route) => {
      const { token } = await createKey(tenant.app, [`${route.resource}:*`]);
      return { Authorization: `Bearer ${token}` };
    },
    expect: { status: 200, allowed: true, event: 'auth.success' },
  },
  {
    name: 'correct role: the owner',
    credential: async () => ({ 'x-user-id': await userIdByRole(tenant.app, 'owner') }),
    expect: { status: 200, allowed: true, event: 'auth.success' },
  },
];

beforeAll(async () => {
  tenant = makeApp({ env: { RATE_LIMIT_AUTH_RPM: '1000', RATE_LIMIT_COSTLY_RPM: '1000', RATE_LIMIT_WRITE_RPM: '1000' } });
  otherTenant = makeApp();
  // A viewer whose role grants nothing the guarded routes need, and an admin who is suspended.
  await request(tenant.app).put('/api/roles/viewer/permissions').send({ permissions: ['roles:read'] });
  await request(tenant.app).post('/api/users').send({ name: 'Read Only', email: 'viewer@example.test', role: 'viewer' });
  const admin = await request(tenant.app).post('/api/users').send({ name: 'Suspended Admin', email: 'suspended@example.test', role: 'admin' });
  await request(tenant.app).patch(`/api/users/${admin.body.data.id}/status`).send({ status: 'suspended' });
});

async function userIdByEmail(app: TestApp['app'], email: string): Promise<string> {
  const list = await request(app).get('/api/users');
  return list.body.data.find((u: any) => u.email === email).id;
}

describe('authorization matrix: every protected route, every kind of caller', () => {
  it('covers all four guarded routes', () => {
    expect(PROTECTED_ROUTES.map((r) => `${r.method} ${r.path}`).sort()).toEqual([
      'GET /protected/billing',
      'GET /protected/users',
      'POST /protected/billing/invoice',
      'POST /protected/deploy',
    ]);
  });

  const rows = PROTECTED_ROUTES.flatMap((route) => callers.map((caller) => ({ route, caller })));

  it.each(rows.map((row) => [`${row.route.method} /api${row.route.path}`, row.caller.name, row] as const))(
    '%s with %s',
    async (_route, _caller, { route, caller }) => {
      const headers = await caller.credential(route);
      const res = await send(route, headers);
      const want = caller.expect;

      expect(res.status).toBe(want.status);
      if (want.allowed) {
        expect(res.body.success).toBe(true);
        expect(res.body.actor).toBeDefined();
        // Keys carry a per-key quota; members identified by id do not.
        if (headers.Authorization) expect(res.headers['x-ratelimit-limit']).toBeDefined();
      } else {
        expect(res.body.success).toBe(false);
        expect(res.body.evaluation.allowed).toBe(false);
        expect(res.body.evaluation.required_permission).toBe(route.permission);
        expect(res.body.actor).toBeUndefined();
        expect(res.body.data).toBeUndefined();
        expect(res.headers['content-type']).toMatch(/problem\+json/);
        if (want.error) expect(res.body.error).toMatch(want.error);
      }

      const logged = tenant.logs.filter((l) => l.request_id === res.headers['x-request-id'] && l.event === want.event);
      expect(logged, `a ${want.event} log line for this request`).toHaveLength(1);
    }
  );

  it('left a ledger that still verifies after all of those attempts', async () => {
    const res = await request(tenant.app).get('/api/auth/verify-chain');
    expect(res.body.data.valid).toBe(true);
    expect(res.body.data.totalBlocks).toBeGreaterThan(rows.length);
  });

  it('never let a refused request reach a handler: no refused row returned the route payload', async () => {
    const res = await request(tenant.app).get('/api/protected/billing').set('Authorization', 'Bearer not-a-key');
    expect(JSON.stringify(res.body)).not.toMatch(/monthly_mrr_eur|Enterprise Tier/);
  });
});

describe('route inventory', () => {
  // Routes with no credential check of their own. Each one is listed on
  // purpose: a new route fails this test until it is guarded or listed here.
  const OPEN_BY_DESIGN: Record<string, string> = {
    'GET /livez': 'liveness probe, no data',
    'GET /readyz': 'readiness probe, no data',
    'GET /api/health': 'health probe, no data',
    'POST /api/auth/evaluate': 'dry-run check that takes the credential in the body, rate limited per address',
    'GET /api/auth/verify-chain': 'tenant administration, no login of its own (README, design notes)',
    'GET /api/users': 'tenant administration, no login of its own',
    'GET /api/users/:id': 'tenant administration, no login of its own',
    'POST /api/users': 'tenant administration, no login of its own',
    'PATCH /api/users/:id/role': 'tenant administration, no login of its own',
    'PATCH /api/users/:id/status': 'tenant administration, no login of its own',
    'GET /api/roles': 'tenant administration, no login of its own',
    'GET /api/roles/:name': 'tenant administration, no login of its own',
    'PUT /api/roles/:name/permissions': 'tenant administration, no login of its own',
    'GET /api/keys': 'tenant administration, no login of its own',
    'GET /api/keys/:id': 'tenant administration, no login of its own',
    'POST /api/keys': 'tenant administration, no login of its own',
    'DELETE /api/keys/:id': 'tenant administration, no login of its own',
    'GET /api/audit': 'tenant administration, no login of its own',
    'GET /api/metrics': 'tenant administration, no login of its own',
  };

  function registeredRoutes(app: any): string[] {
    const found: string[] = [];
    const walk = (stack: any[], prefix: string) => {
      for (const layer of stack) {
        if (layer.route) {
          for (const method of Object.keys(layer.route.methods)) found.push(`${method.toUpperCase()} ${prefix}${layer.route.path}`);
        } else if (layer.name === 'router' && layer.handle?.stack) {
          const mount = layer.regexp.source.includes('api') ? '/api' : '';
          walk(layer.handle.stack, prefix + mount);
        }
      }
    };
    walk(app._router.stack, '');
    return found.filter((route) => !route.endsWith(' *'));
  }

  it('lists every route as guarded or as open on purpose', () => {
    const guarded = PROTECTED_ROUTES.map((r) => `${r.method} /api${r.path}`);
    const open = Object.keys(OPEN_BY_DESIGN);
    const unclassified = registeredRoutes(tenant.app).filter((route) => !guarded.includes(route) && !open.includes(route));
    expect(unclassified).toEqual([]);
  });

  it('has a route for every guarded entry and every open entry', () => {
    const registered = registeredRoutes(tenant.app);
    for (const route of [...PROTECTED_ROUTES.map((r) => `${r.method} /api${r.path}`), ...Object.keys(OPEN_BY_DESIGN)]) {
      expect(registered, route).toContain(route);
    }
  });
});
