import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { RateLimiterService } from '../../../shared/rate-limiter.service.js';
import { sendProblem } from '../utils/problem.js';

export type RateLimitBucket = 'auth' | 'costly' | 'write';

/**
 * Limits how often one client address may call a group of routes. It uses the
 * same sliding-window class that limits each API key, with the bucket name and
 * the address as the key. The address is `req.ip`, which only follows
 * X-Forwarded-For for as many proxies as TRUST_PROXY names.
 */
export function ipRateLimit(limiter: RateLimiterService, bucket: RateLimitBucket, limitRpm: number): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    const result = limiter.checkRateLimit(`${bucket}:${req.ip ?? 'unknown'}`, limitRpm);
    if (result.allowed) return next();

    req.log?.warn(
      { event: 'rate_limit.exceeded', scope: 'client_address', bucket, limit_rpm: limitRpm, retry_after_seconds: result.resetSeconds },
      'client address rate limit exceeded'
    );
    sendProblem(req, res, 429, {
      code: 'rate-limited',
      detail: `Too many requests from this address (limit ${limitRpm} per minute). Wait ${result.resetSeconds} seconds, then try again.`,
      headers: {
        'Retry-After': String(result.resetSeconds),
        'X-RateLimit-Limit': String(result.limit),
        'X-RateLimit-Remaining': '0',
        'X-RateLimit-Reset': String(result.resetSeconds),
      },
    });
  };
}
