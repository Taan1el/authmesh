import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { makeApp } from './helpers.js';
import { LOCAL_CSP } from '../../client/localBuild.js';
import { loadConfig, ConfigError } from '../src/config.js';

describe('response headers', () => {
  const { app } = makeApp();

  it('sends the security headers on API responses', async () => {
    const res = await request(app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.headers['strict-transport-security']).toMatch(/max-age=\d{8,}; includeSubDomains/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['referrer-policy']).toBe('strict-origin-when-cross-origin');
    expect(res.headers['permissions-policy']).toBe('camera=(), microphone=(), geolocation=()');
    expect(res.headers['cross-origin-opener-policy']).toBe('same-origin');
    expect(res.headers['x-frame-options']).toBe('DENY');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });

  it('does not cache anything under /api', async () => {
    for (const path of ['/api/health', '/api/users', '/api/does-not-exist']) {
      const res = await request(app).get(path);
      expect(res.headers['cache-control'], path).toBe('no-store');
    }
    const failed = await request(app).post('/api/users').send({});
    expect(failed.status).toBe(400);
    expect(failed.headers['cache-control']).toBe('no-store');
  });

  it('sends a Content-Security-Policy that carries every directive of the Pages policy', async () => {
    const res = await request(app).get('/livez');
    const header = res.headers['content-security-policy'] as string;
    const serverDirectives = header.split(';').map((d) => d.trim());
    for (const directive of LOCAL_CSP.split(';').map((d) => d.trim())) {
      expect(serverDirectives, directive).toContain(directive);
    }
    expect(serverDirectives).toContain("object-src 'none'");
    expect(serverDirectives).toContain("frame-ancestors 'none'");
    expect(header).not.toMatch(/unsafe-eval/);
    expect(header).not.toMatch(/script-src[^;]*unsafe-inline/);
  });

  it('puts the same headers on error responses', async () => {
    const res = await request(app).post('/nothing-here').send({});
    expect(res.status).toBe(404);
    expect(res.headers['content-type']).toMatch(/application\/problem\+json/);
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['x-powered-by']).toBeUndefined();
  });
});

describe('CORS', () => {
  const { app } = makeApp();

  it('does not answer a cross-origin request with any allow header', async () => {
    for (const origin of ['https://evil.test', 'null', 'http://localhost:5173']) {
      const res = await request(app).get('/api/users').set('Origin', origin);
      expect(res.headers['access-control-allow-origin'], origin).toBeUndefined();
      expect(res.headers['access-control-allow-credentials'], origin).toBeUndefined();
    }
  });

  it('does not answer a preflight request', async () => {
    const res = await request(app)
      .options('/api/keys')
      .set('Origin', 'https://evil.test')
      .set('Access-Control-Request-Method', 'POST');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(res.headers['access-control-allow-methods']).toBeUndefined();
    expect(res.headers['access-control-allow-headers']).toBeUndefined();
  });
});

describe('proxy settings', () => {
  async function recordedAddress(env: NodeJS.ProcessEnv): Promise<string> {
    const ctx = makeApp({ env });
    // An unknown key is refused and the refusal is written to the ledger with the caller's address.
    await request(ctx.app).get('/api/protected/billing').set('Authorization', 'Bearer nope').set('X-Forwarded-For', '203.0.113.9');
    return (ctx.db.prepare("SELECT ip_address FROM audit_ledger WHERE action = 'security.invalid_token' ORDER BY seq DESC LIMIT 1;").get() as { ip_address: string }).ip_address;
  }

  it('ignores X-Forwarded-For unless TRUST_PROXY names a hop count', async () => {
    expect(await recordedAddress({})).not.toBe('203.0.113.9');
  });

  it('believes one hop of X-Forwarded-For when TRUST_PROXY=1', async () => {
    expect(await recordedAddress({ TRUST_PROXY: '1' })).toBe('203.0.113.9');
  });

  it('refuses "true" and other non-numeric values for TRUST_PROXY', () => {
    for (const value of ['true', 'yes', '-1', '1.5', '99']) {
      expect(() => loadConfig({ TRUST_PROXY: value }), value).toThrow(ConfigError);
    }
    expect(loadConfig({ TRUST_PROXY: '2' }).trustProxyHops).toBe(2);
    expect(loadConfig({}).trustProxyHops).toBe(0);
  });
});
