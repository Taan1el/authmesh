import type { Request, Response } from 'express';
import { STATUS_CODES } from 'node:http';

export const PROBLEM_CONTENT_TYPE = 'application/problem+json';

export interface ProblemOptions {
  /** Short, stable name for this kind of problem, used to build the `type` URN. */
  code?: string;
  /** What went wrong and how to fix it, safe to show to the caller. */
  detail: string;
  /** Text for the older `error` field when it was short and fixed, as in "Internal server error". Defaults to `detail`. */
  error?: string;
  /** Extra fields to keep in the body, for example `evaluation`. */
  extra?: Record<string, unknown>;
  headers?: Record<string, string>;
}

/**
 * Sends an RFC 9457 problem response. The body also keeps the `success` and
 * `error` fields every earlier response had, so existing clients keep working.
 */
export function sendProblem(req: Request | undefined, res: Response, status: number, options: ProblemOptions): void {
  const title = STATUS_CODES[status] ?? 'Error';
  const body: Record<string, unknown> = {
    type: options.code ? `urn:authmesh:problem:${options.code}` : 'about:blank',
    title,
    status,
    detail: options.detail,
  };
  if (req?.id) body.instance = `urn:authmesh:request:${req.id}`;
  body.success = false;
  body.error = options.error ?? options.detail;
  Object.assign(body, options.extra);

  for (const [name, value] of Object.entries(options.headers ?? {})) res.setHeader(name, value);
  res.status(status);
  res.setHeader('Content-Type', PROBLEM_CONTENT_TYPE);
  res.json(body);
}
