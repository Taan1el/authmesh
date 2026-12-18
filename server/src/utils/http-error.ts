import { Response } from 'express';
import { HttpError } from '../../../shared/http-error.js';
import { sendProblem } from './problem.js';

// HttpError, badRequest and notFound live in shared/http-error.ts so
// TenantService and AuthService (also shared) can throw them without a
// dependency on Express. Re-exported here so existing server imports
// (controllers, repositories) do not need to change.
export { HttpError, badRequest, notFound } from '../../../shared/http-error.js';

const GENERIC_500 = 'The server could not complete the request. Try again, and quote the request id if it keeps happening.';

/**
 * Sends a safe error response. Known, expected errors (HttpError) return
 * their own status and message. Anything else is logged server-side only
 * and reported to the client as a generic 500, so internal error text and
 * stack traces never leak over the API.
 */
export function sendError(res: Response, err: unknown): void {
  const req = res.req;
  if (err instanceof HttpError) {
    req?.log?.warn({ event: 'request.rejected', status: err.statusCode, reason: err.message }, 'request rejected');
    sendProblem(req, res, err.statusCode, { code: err.statusCode === 404 ? 'not-found' : 'invalid-request', detail: err.message });
    return;
  }

  req?.log?.error({ event: 'request.failed', err }, 'unhandled request error');
  // Existing clients read `error`; keep the short text it always had.
  sendProblem(req, res, 500, { code: 'internal-error', detail: GENERIC_500, error: 'Internal server error' });
}
