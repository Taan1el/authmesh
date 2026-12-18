import { afterEach, describe, expect, it, vi } from 'vitest';
import { errorMessage, isJsonResponse, readJson } from '../services/http';
import { api } from '../services/api';

function respond(body: string, type: string | null, status = 200): Response {
  return new Response(body, { status, headers: type ? { 'Content-Type': type } : {} });
}

const problem = JSON.stringify({
  type: 'urn:authmesh:problem:invalid-request',
  title: 'Bad Request',
  status: 400,
  detail: 'email must be a valid email address',
  instance: 'urn:authmesh:request:abc12345',
  success: false,
  error: 'email must be a valid email address',
});

describe('reading responses', () => {
  it('treats application/problem+json as JSON', async () => {
    const res = respond(problem, 'application/problem+json; charset=utf-8', 400);
    expect(isJsonResponse(res)).toBe(true);
    expect((await readJson(res)).detail).toBe('email must be a valid email address');
  });

  it('treats application/json and other +json types as JSON, and nothing else', () => {
    expect(isJsonResponse(respond('{}', 'application/json'))).toBe(true);
    expect(isJsonResponse(respond('{}', 'application/vnd.api+json'))).toBe(true);
    expect(isJsonResponse(respond('<html>', 'text/html'))).toBe(false);
    expect(isJsonResponse(respond('x', 'text/plain'))).toBe(false);
    expect(isJsonResponse(respond('x', null))).toBe(false);
  });

  it('returns an empty object, not an exception, for a body that is not JSON', async () => {
    expect(await readJson(respond('<html>Bad gateway</html>', 'text/html', 502))).toEqual({});
    expect(await readJson(respond('{not json', 'application/json', 500))).toEqual({});
  });

  it('parses a body that names no type, and a response object without headers', async () => {
    expect(await readJson({ ok: true, headers: new Headers(), json: async () => ({ data: 1 }) } as unknown as Response)).toEqual({ data: 1 });
    expect(await readJson({ ok: true, json: async () => ({ data: 2 }) } as unknown as Response)).toEqual({ data: 2 });
  });

  it('prefers the error field, then detail, then the fallback', () => {
    expect(errorMessage({ error: 'old', detail: 'new' }, 'fallback')).toBe('old');
    expect(errorMessage({ detail: 'only detail' }, 'fallback')).toBe('only detail');
    expect(errorMessage({}, 'fallback')).toBe('fallback');
    expect(errorMessage(null, 'fallback')).toBe('fallback');
    expect(errorMessage({ error: '  ' }, 'fallback')).toBe('fallback');
  });
});

describe('the API client with problem responses', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('shows the server message when a request is refused with application/problem+json', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => respond(problem, 'application/problem+json', 400)));
    await expect(api.createUser({ name: 'A', email: 'x', role: 'viewer', mfa_enabled: false })).rejects.toThrow('email must be a valid email address');
  });

  it('falls back to a plain message when a proxy answers with HTML', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => respond('<html>Request Entity Too Large</html>', 'text/html', 413)));
    await expect(api.createKey({ name: 'k', scopes: ['users:read'] } as any)).rejects.toThrow('Failed to create API key');
  });

  it('reports a refused access check instead of returning nothing', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => respond(JSON.stringify({ success: false, error: 'Too many requests from this address' }), 'application/problem+json', 429)));
    await expect(api.evaluateAccess({ user_id: 'u', permission: 'a:b', resource: 'a' })).rejects.toThrow('Too many requests');
  });

  it('keeps sandbox responses that carry a problem body', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => respond(JSON.stringify({ success: false, error: 'Access forbidden' }), 'application/problem+json', 403)));
    const result = await api.simulateProtectedRequest('billing', 'GET', 'user', 'u1');
    expect(result.status).toBe(403);
    expect(result.data.error).toBe('Access forbidden');
  });
});
