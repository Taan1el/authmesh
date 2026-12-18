import { Request, Response } from 'express';
import { AuthService } from '../../../shared/auth.service.js';
import { TenantService } from '../../../shared/tenant.service.js';
import { badRequest, sendError } from '../utils/http-error.js';
import { isNonEmptyString } from '../utils/validation.js';
import { clientInfo, limitText, MAX_ID_LENGTH, MAX_PERMISSION_LENGTH, MAX_TOKEN_LENGTH, readBody, readQuery } from '../utils/input.js';
import { logEvaluation } from '../middleware/rbac.middleware.js';

export class AuthController {
  constructor(
    private authService: AuthService,
    private tenantService: TenantService
  ) {}

  evaluate = (req: Request, res: Response): void => {
    try {
      readQuery(req, []);
      const { token, user_id, permission, resource } = readBody(req, ['token', 'user_id', 'permission', 'resource']);
      if (!isNonEmptyString(permission) || !isNonEmptyString(resource)) {
        throw badRequest('permission and resource are required');
      }
      if (!isNonEmptyString(token) && !isNonEmptyString(user_id)) {
        throw badRequest('either token or user_id is required');
      }
      limitText(permission, MAX_PERMISSION_LENGTH, 'permission');
      limitText(resource, MAX_PERMISSION_LENGTH, 'resource');
      if (token !== undefined && token !== null && typeof token !== 'string') throw badRequest('token must be text');
      if (user_id !== undefined && user_id !== null && typeof user_id !== 'string') throw badRequest('user_id must be text');
      if (typeof token === 'string') limitText(token, MAX_TOKEN_LENGTH, 'token');
      if (typeof user_id === 'string') limitText(user_id, MAX_ID_LENGTH, 'user_id');

      const { ip, userAgent } = clientInfo(req, 'AuthMesh WebUI');

      const result = this.authService.evaluateAccess(
        { token: token ?? undefined, user_id: user_id ?? undefined, permission, resource },
        ip,
        userAgent
      );
      logEvaluation(req, result, isNonEmptyString(token) ? 'api_key' : 'user_id');

      res.json({ success: true, data: result });
    } catch (err) {
      sendError(res, err);
    }
  };

  verifyChain = (req: Request, res: Response): void => {
    try {
      readQuery(req, []);
      const verification = this.tenantService.verifyAuditChain();
      if (!verification.valid) {
        req.log?.error(
          { event: 'audit.chain_broken', broken_block_id: verification.brokenBlockId, total_blocks: verification.totalBlocks },
          'audit chain verification failed'
        );
      }
      res.json({ success: true, data: verification });
    } catch (err) {
      sendError(res, err);
    }
  };
}
