import { Request, Response, NextFunction } from 'express';
import { AuthService } from '../../../shared/auth.service.js';
import { SUSPENDED_REASON, USER_NOT_FOUND_REASON } from '../../../shared/access-decision.js';
import type { AccessEvaluationResult } from '../../../shared/types.js';
import { cleanForLog } from '../logger.js';
import { sendProblem } from '../utils/problem.js';
import { clientInfo, MAX_ID_LENGTH, MAX_TOKEN_LENGTH } from '../utils/input.js';
import { loggedPath } from './request-context.js';

/** Why an evaluation was refused, in the words the log uses. Credential problems are auth failures; a known caller lacking permission is an access denial. */
export function classifyDenial(result: AccessEvaluationResult): { event: 'auth.failure' | 'access.denied' | 'rate_limit.exceeded'; reason: string } {
  const text = result.reason;
  if (text.includes('Rate limit quota exceeded')) return { event: 'rate_limit.exceeded', reason: 'key_rate_limit' };
  if (text.includes('Invalid or unrecognized API key token')) return { event: 'auth.failure', reason: 'invalid_token' };
  if (text.includes('revoked')) return { event: 'auth.failure', reason: 'revoked_key' };
  if (text.includes('expired')) return { event: 'auth.failure', reason: 'expired_key' };
  if (text === USER_NOT_FOUND_REASON) return { event: 'auth.failure', reason: 'unknown_user' };
  if (text === SUSPENDED_REASON) return { event: 'auth.failure', reason: 'suspended_user' };
  if (text.includes('must be provided')) return { event: 'auth.failure', reason: 'missing_credentials' };
  return { event: 'access.denied', reason: 'missing_permission' };
}

/** Writes the auth log line for one evaluation. Never includes the token itself. */
export function logEvaluation(req: Request, result: AccessEvaluationResult, credential: 'api_key' | 'user_id' | 'none'): void {
  const fields = {
    credential,
    permission: cleanForLog(result.required_permission, 64),
    actor_type: result.actor?.type,
    actor_id: result.actor ? cleanForLog(result.actor.id, 64) : undefined,
    actor_name: result.actor ? cleanForLog(result.actor.name, 100) : undefined,
    matched_scope: result.matching_scope ? cleanForLog(result.matching_scope, 64) : undefined,
    path: loggedPath(req),
  };
  if (result.allowed) {
    req.log?.info({ event: 'auth.success', ...fields }, 'access granted');
    return;
  }
  const denial = classifyDenial(result);
  req.log?.warn({ event: denial.event, reason: denial.reason, ...fields }, denial.event === 'access.denied' ? 'access denied' : denial.event === 'auth.failure' ? 'authentication failed' : 'api key rate limit exceeded');
}

export function createRbacMiddleware(authService: AuthService) {
  return function requirePermission(permission: string, resource: string) {
    return (req: Request, res: Response, next: NextFunction): void => {
      const authHeader = req.headers.authorization;
      const userIdHeader = req.headers['x-user-id'];

      let token: string | undefined;
      if (authHeader && authHeader.startsWith('Bearer ')) {
        token = authHeader.substring(7).trim();
      }

      if ((token && token.length > MAX_TOKEN_LENGTH) || (typeof userIdHeader === 'string' && userIdHeader.length > MAX_ID_LENGTH)) {
        req.log?.warn({ event: 'auth.failure', reason: 'malformed_credentials', path: loggedPath(req) }, 'authentication failed');
        sendProblem(req, res, 400, {
          code: 'invalid-credentials',
          detail: 'The credential in this request is too long to be valid. Send the API key or user id exactly as issued.',
        });
        return;
      }

      const { ip, userAgent } = clientInfo(req, 'Express Client');

      const result = authService.evaluateAccess(
        {
          token,
          user_id: typeof userIdHeader === 'string' ? userIdHeader : undefined,
          permission,
          resource,
        },
        ip,
        userAgent
      );

      logEvaluation(req, result, token ? 'api_key' : typeof userIdHeader === 'string' ? 'user_id' : 'none');

      if (result.rate_limit) {
        res.setHeader('X-RateLimit-Limit', String(result.rate_limit.limit));
        res.setHeader('X-RateLimit-Remaining', String(result.rate_limit.remaining));
        res.setHeader('X-RateLimit-Reset', String(result.rate_limit.reset_seconds));
      }

      if (!result.allowed) {
        if (result.reason.includes('Rate limit quota exceeded')) {
          sendProblem(req, res, 429, {
            code: 'rate-limited',
            detail: result.reason,
            extra: { evaluation: result },
            headers: { 'Retry-After': String(result.rate_limit?.reset_seconds ?? 60) },
          });
          return;
        }

        if (result.reason.includes('Invalid or unrecognized API key token')) {
          sendProblem(req, res, 401, { code: 'invalid-credentials', detail: result.reason, extra: { evaluation: result } });
          return;
        }

        sendProblem(req, res, 403, { code: 'forbidden', detail: result.reason, extra: { evaluation: result } });
        return;
      }

      (req as any).authActor = result.actor;
      next();
    };
  };
}
