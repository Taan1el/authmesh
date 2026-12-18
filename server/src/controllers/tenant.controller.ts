import { Request, Response } from 'express';
import { TenantService } from '../../../shared/tenant.service.js';
import { RoleName } from '../../../shared/types.js';
import { badRequest, sendError } from '../utils/http-error.js';
import { clampPositiveInt, isNonEmptyString, isValidPermissionList } from '../utils/validation.js';
import { checkIfMatch, setEntityTag } from '../utils/etag.js';
import {
  limitList,
  limitText,
  MAX_EMAIL_LENGTH,
  MAX_PERMISSIONS,
  MAX_TEXT_LENGTH,
  readBody,
  readId,
  readQuery,
} from '../utils/input.js';

const MAX_AUDIT_LIMIT = 500;
const MAX_RATE_LIMIT_RPM = 10000;
const MAX_EXPIRES_IN_DAYS = 3650;
const MAX_ROLE_LENGTH = 40;

export class TenantController {
  constructor(private tenantService: TenantService) {}

  listUsers = (req: Request, res: Response): void => {
    try {
      readQuery(req, []);
      const users = this.tenantService.listUsers();
      res.json({ success: true, data: users });
    } catch (err) {
      sendError(res, err);
    }
  };

  getUser = (req: Request, res: Response): void => {
    try {
      readQuery(req, []);
      const user = this.tenantService.getUser(readId(req.params.id, 'id'));
      setEntityTag(res, user);
      res.json({ success: true, data: user });
    } catch (err) {
      sendError(res, err);
    }
  };

  createUser = (req: Request, res: Response): void => {
    try {
      readQuery(req, []);
      const { email, name, role, mfa_enabled } = readBody(req, ['email', 'name', 'role', 'mfa_enabled']);
      if (!isNonEmptyString(email) || !isNonEmptyString(name) || !isNonEmptyString(role)) {
        throw badRequest('email, name, and role are required');
      }
      limitText(email, MAX_EMAIL_LENGTH, 'email');
      limitText(name, MAX_TEXT_LENGTH, 'name');
      limitText(role, MAX_ROLE_LENGTH, 'role');
      if (mfa_enabled !== undefined && typeof mfa_enabled !== 'boolean') {
        throw badRequest('mfa_enabled must be true or false');
      }
      const user = this.tenantService.createUser({
        email,
        name,
        role: role as RoleName,
        mfa_enabled: mfa_enabled === true,
      });
      setEntityTag(res, user);
      res.status(201).json({ success: true, data: user });
    } catch (err) {
      sendError(res, err);
    }
  };

  updateUserRole = (req: Request, res: Response): void => {
    try {
      readQuery(req, []);
      const id = readId(req.params.id, 'id');
      const { role } = readBody(req, ['role']);
      if (!isNonEmptyString(role)) {
        throw badRequest('role is required');
      }
      limitText(role, MAX_ROLE_LENGTH, 'role');
      checkIfMatch(req, this.tenantService.getUser(id));
      const updated = this.tenantService.updateUserRole(id, role as RoleName);
      setEntityTag(res, updated);
      res.json({ success: true, data: updated });
    } catch (err) {
      sendError(res, err);
    }
  };

  updateUserStatus = (req: Request, res: Response): void => {
    try {
      readQuery(req, []);
      const id = readId(req.params.id, 'id');
      const { status } = readBody(req, ['status']);
      if (status !== 'active' && status !== 'suspended') {
        throw badRequest('status must be active or suspended');
      }
      checkIfMatch(req, this.tenantService.getUser(id));
      const updated = this.tenantService.updateUserStatus(id, status);
      setEntityTag(res, updated);
      res.json({ success: true, data: updated });
    } catch (err) {
      sendError(res, err);
    }
  };

  listRoles = (req: Request, res: Response): void => {
    try {
      readQuery(req, []);
      const roles = this.tenantService.listRoles();
      res.json({ success: true, data: roles });
    } catch (err) {
      sendError(res, err);
    }
  };

  getRole = (req: Request, res: Response): void => {
    try {
      readQuery(req, []);
      const role = this.tenantService.getRole(readId(req.params.name, 'role name') as RoleName);
      setEntityTag(res, role);
      res.json({ success: true, data: role });
    } catch (err) {
      sendError(res, err);
    }
  };

  updateRolePermissions = (req: Request, res: Response): void => {
    try {
      readQuery(req, []);
      const name = readId(req.params.name, 'role name') as RoleName;
      const { permissions } = readBody(req, ['permissions']);
      if (!isValidPermissionList(permissions)) {
        throw badRequest(
          'permissions must be a non-empty array of permission strings (for example "users:read" or "billing:*")'
        );
      }
      limitList(permissions, MAX_PERMISSIONS, 'permissions');
      checkIfMatch(req, this.tenantService.getRole(name));
      const updated = this.tenantService.updateRolePermissions(name, permissions);
      setEntityTag(res, updated);
      res.json({ success: true, data: updated });
    } catch (err) {
      sendError(res, err);
    }
  };

  listKeys = (req: Request, res: Response): void => {
    try {
      readQuery(req, []);
      const keys = this.tenantService.listApiKeys();
      res.json({ success: true, data: keys });
    } catch (err) {
      sendError(res, err);
    }
  };

  getKey = (req: Request, res: Response): void => {
    try {
      readQuery(req, []);
      const key = this.tenantService.getApiKey(readId(req.params.id, 'id'));
      setEntityTag(res, key);
      res.json({ success: true, data: key });
    } catch (err) {
      sendError(res, err);
    }
  };

  createKey = (req: Request, res: Response): void => {
    try {
      readQuery(req, []);
      const { name, scopes, rate_limit_rpm, expires_in_days } = readBody(req, [
        'name',
        'scopes',
        'rate_limit_rpm',
        'expires_in_days',
      ]);
      if (!isNonEmptyString(name) || !isValidPermissionList(scopes)) {
        throw badRequest('name and at least one valid scope are required');
      }
      limitText(name, MAX_TEXT_LENGTH, 'name');
      limitList(scopes, MAX_PERMISSIONS, 'scopes');

      // Attribute the key to the identity making the request when the
      // sandbox provides one; otherwise fall back to the tenant's first
      // (oldest) member, since every key needs an owning user.
      const header = req.headers['x-user-id'];
      const requestedActor = typeof header === 'string' ? readId(header, 'x-user-id') : undefined;
      const users = this.tenantService.listUsers();
      const creatorId =
        (requestedActor && users.find((u) => u.id === requestedActor)?.id) || users[0]?.id;

      if (!creatorId) {
        throw badRequest('cannot create an API key before any user exists');
      }

      const key = this.tenantService.createApiKey(creatorId, {
        name,
        scopes,
        rate_limit_rpm: clampPositiveInt(rate_limit_rpm, 60, MAX_RATE_LIMIT_RPM),
        expires_in_days: expires_in_days
          ? clampPositiveInt(expires_in_days, 90, MAX_EXPIRES_IN_DAYS)
          : undefined,
      });

      setEntityTag(res, key);
      res.status(201).json({ success: true, data: key });
    } catch (err) {
      sendError(res, err);
    }
  };

  revokeKey = (req: Request, res: Response): void => {
    try {
      readQuery(req, []);
      const id = readId(req.params.id, 'id');
      readBody(req, []);
      checkIfMatch(req, this.tenantService.getApiKey(id));
      const revoked = this.tenantService.revokeApiKey(id);
      setEntityTag(res, revoked);
      res.json({ success: true, data: revoked });
    } catch (err) {
      sendError(res, err);
    }
  };

  listAudit = (req: Request, res: Response): void => {
    try {
      const { limit } = readQuery(req, ['limit']);
      const events = this.tenantService.listAuditEvents(clampPositiveInt(limit, 100, MAX_AUDIT_LIMIT));
      res.json({ success: true, data: events });
    } catch (err) {
      sendError(res, err);
    }
  };

  getMetrics = (req: Request, res: Response): void => {
    try {
      readQuery(req, []);
      const metrics = this.tenantService.getTenantMetrics();
      res.json({ success: true, data: metrics });
    } catch (err) {
      sendError(res, err);
    }
  };
}
