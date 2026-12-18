import type { Request } from 'express';
import { badRequest } from '../../../shared/http-error.js';

// Allowlist checks for request input. Anything outside the allowlist is
// rejected with a 400 that names the problem; nothing is silently stripped.

export const MAX_ID_LENGTH = 64;
export const MAX_TEXT_LENGTH = 100;
export const MAX_EMAIL_LENGTH = 254;
export const MAX_PERMISSION_LENGTH = 64;
export const MAX_TOKEN_LENGTH = 256;
export const MAX_PERMISSIONS = 100;

const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

/** The body must be a JSON object (or absent) and may only hold the named fields. */
export function readBody(req: Request, allowed: readonly string[]): Record<string, unknown> {
  const body: unknown = req.body ?? {};
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw badRequest('the request body must be a JSON object');
  }
  const unknown = Object.keys(body).filter((key) => !allowed.includes(key));
  if (unknown.length > 0) {
    throw badRequest(`unexpected field${unknown.length > 1 ? 's' : ''} in the request body: ${unknown.slice(0, 5).join(', ')}. Allowed fields: ${allowed.join(', ')}`);
  }
  return body as Record<string, unknown>;
}

/** Query strings may only hold the named parameters, each given once as plain text. */
export function readQuery(req: Request, allowed: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.query)) {
    if (!allowed.includes(key)) {
      throw badRequest(`unexpected query parameter: ${key.slice(0, 40)}.${allowed.length ? ` Allowed: ${allowed.join(', ')}` : ' This route takes none'}`);
    }
    if (typeof value !== 'string') throw badRequest(`query parameter ${key} must be given once, as text`);
    out[key] = value;
  }
  return out;
}

/** A path parameter must look like an id: letters, digits, dash and underscore, up to 64 characters. */
export function readId(value: unknown, label: string): string {
  if (typeof value !== 'string' || !ID_PATTERN.test(value)) {
    throw badRequest(`${label} must be 1 to ${MAX_ID_LENGTH} letters, digits, dashes or underscores`);
  }
  return value;
}

export function limitText(value: string, max: number, label: string): string {
  if (value.length > max) throw badRequest(`${label} must be at most ${max} characters`);
  return value;
}

export function limitList(value: string[], max: number, label: string): string[] {
  if (value.length > max) throw badRequest(`${label} must have at most ${max} entries`);
  for (const item of value) limitText(item, MAX_PERMISSION_LENGTH, `each entry of ${label}`);
  return value;
}

/** The address and user agent the audit ledger records for a caller. Bounded, so a header cannot bloat the ledger. */
export function clientInfo(req: Request, fallbackAgent: string): { ip: string; userAgent: string } {
  const agent = req.headers['user-agent'];
  return {
    ip: (req.ip ?? req.socket.remoteAddress ?? '127.0.0.1').slice(0, 64),
    userAgent: (typeof agent === 'string' && agent ? agent : fallbackAgent).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 256),
  };
}
