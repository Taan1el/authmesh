import { createHash } from 'node:crypto';
import type { Request, Response } from 'express';
import { HttpError } from '../../../shared/http-error.js';

/** A strong validator for one record: a hash of its exact JSON. It changes whenever any field does. */
export function entityTag(entity: unknown): string {
  return `"${createHash('sha256').update(JSON.stringify(entity)).digest('hex').slice(0, 32)}"`;
}

export function setEntityTag(res: Response, entity: unknown): void {
  res.setHeader('ETag', entityTag(entity));
}

/**
 * Honors If-Match when the caller sent it, and does nothing when it is absent,
 * so existing clients keep working. Matching is strong: a weak validator never
 * matches. `*` matches any record that exists.
 */
export function checkIfMatch(req: Request, current: unknown): void {
  const header = req.headers['if-match'];
  if (header === undefined) return;
  const wanted = header.split(',').map((part) => part.trim()).filter(Boolean);
  const actual = entityTag(current);
  if (wanted.includes('*') || wanted.includes(actual)) return;
  throw new HttpError(412, 'This record changed since you read it. Fetch it again, then repeat the change.');
}
