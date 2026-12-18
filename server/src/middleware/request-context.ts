import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { Logger } from '../logger.js';
import { cleanForLog } from '../logger.js';

// Letters, digits, dot, dash and underscore only, 8 to 64 characters, so an
// id from outside can never carry a line break or a long payload into the logs.
const VALID_REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;

/** The path of the request as it arrived, without the query string, safe to log. Routers rewrite `req.path`, so this reads `originalUrl`. */
export function loggedPath(req: Request): string {
  return cleanForLog(req.originalUrl.split('?')[0]);
}

export function requestId(incoming: unknown): string {
  return typeof incoming === 'string' && VALID_REQUEST_ID.test(incoming) ? incoming : crypto.randomUUID();
}

/** Gives every request an id, echoes it as X-Request-Id and logs one line when the response is sent. */
export function requestContext(logger: Logger) {
  return (req: Request, res: Response, next: NextFunction): void => {
    req.id = requestId(req.headers['x-request-id']);
    req.log = logger.child({ request_id: req.id });
    res.setHeader('X-Request-Id', req.id);

    const started = process.hrtime.bigint();
    res.on('finish', () => {
      const durationMs = Number(process.hrtime.bigint() - started) / 1e6;
      const status = res.statusCode;
      const level = status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info';
      req.log[level](
        {
          event: 'request.completed',
          method: req.method,
          // The path only: query strings can carry values the log should not keep.
          path: loggedPath(req),
          status,
          duration_ms: Math.round(durationMs * 10) / 10,
          ip: cleanForLog(req.ip, 64),
        },
        'request completed'
      );
    });
    next();
  };
}
