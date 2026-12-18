import { Router } from 'express';
import { DatabaseSync } from 'node:sqlite';
import { UserRepository } from '../repositories/user.repository.js';
import { RoleRepository } from '../repositories/role.repository.js';
import { ApiKeyRepository } from '../repositories/api-key.repository.js';
import { AuditRepository } from '../repositories/audit.repository.js';
import { PolicyService } from '../../../shared/policy.service.js';
import { RateLimiterService } from '../../../shared/rate-limiter.service.js';
import { AuthService } from '../../../shared/auth.service.js';
import { TenantService } from '../../../shared/tenant.service.js';
import { AuthController } from '../controllers/auth.controller.js';
import { TenantController } from '../controllers/tenant.controller.js';
import { createRbacMiddleware } from '../middleware/rbac.middleware.js';
import { hashApiKey } from '../utils/crypto.js';
import { requireRoute } from '../../../shared/routes.js';
import { ipRateLimit } from '../middleware/rate-limit.js';
import { DEFAULT_RATE_LIMITS, type RateLimitConfig } from '../config.js';

export function createApiRouter(db: DatabaseSync, limits: RateLimitConfig = DEFAULT_RATE_LIMITS): Router {
  const router = Router();

  // Repositories
  const userRepo = new UserRepository(db);
  const roleRepo = new RoleRepository(db);
  const apiKeyRepo = new ApiKeyRepository(db);
  const auditRepo = new AuditRepository(db);

  // Services
  const policyService = new PolicyService();
  const rateLimiter = new RateLimiterService();
  const authService = new AuthService(apiKeyRepo, userRepo, roleRepo, auditRepo, policyService, rateLimiter, hashApiKey);
  const tenantService = new TenantService(userRepo, roleRepo, apiKeyRepo, auditRepo);

  // Middleware & Controllers
  const requirePermission = createRbacMiddleware(authService);
  // Permissions come from shared/routes.ts, the table the policy tester also reads.
  const guard = (method: 'GET' | 'POST', path: string) => {
    const route = requireRoute(method, path);
    return requirePermission(route.permission, route.resource);
  };
  const authController = new AuthController(authService, tenantService);
  const tenantController = new TenantController(tenantService);

  // Per client address limits, on top of the per API key quota above. They
  // use the same sliding-window class, in their own instance so an address
  // and a key can never share a counter.
  const addressLimiter = new RateLimiterService();
  // Routes that check a credential also write a ledger entry for every
  // failure, so an address that guesses keys must not be able to flood it.
  const credentialLimit = ipRateLimit(addressLimiter, 'auth', limits.authRpm);
  // Routes that read the whole ledger or generate keys.
  const costlyLimit = ipRateLimit(addressLimiter, 'costly', limits.costlyRpm);
  // Administrative changes.
  const writeLimit = ipRateLimit(addressLimiter, 'write', limits.writeRpm);

  // Healthcheck
  router.get('/health', (_req, res) => {
    res.json({ status: 'healthy', timestamp: new Date().toISOString() });
  });

  // Access Evaluation & Chain Verification
  router.post('/auth/evaluate', credentialLimit, authController.evaluate);
  router.get('/auth/verify-chain', costlyLimit, authController.verifyChain);

  // Tenant Administration. These routes have no login of their own, see
  // "Design notes and limitations" in the README. Single records send a strong
  // ETag, and the routes that change one honor If-Match when it is sent.
  router.get('/users', tenantController.listUsers);
  router.get('/users/:id', tenantController.getUser);
  router.post('/users', writeLimit, tenantController.createUser);
  router.patch('/users/:id/role', writeLimit, tenantController.updateUserRole);
  router.patch('/users/:id/status', writeLimit, tenantController.updateUserStatus);

  router.get('/roles', tenantController.listRoles);
  router.get('/roles/:name', tenantController.getRole);
  router.put('/roles/:name/permissions', writeLimit, tenantController.updateRolePermissions);

  router.get('/keys', tenantController.listKeys);
  router.get('/keys/:id', tenantController.getKey);
  router.post('/keys', costlyLimit, tenantController.createKey);
  router.delete('/keys/:id', writeLimit, tenantController.revokeKey);

  router.get('/audit', costlyLimit, tenantController.listAudit);
  router.get('/metrics', costlyLimit, tenantController.getMetrics);

  // Guarded Sandbox Simulation Endpoints
  router.get('/protected/billing', credentialLimit, guard('GET', '/protected/billing'), (req, res) => {
    res.json({
      success: true,
      message: 'Access granted to confidential FinTech billing records',
      actor: (req as any).authActor,
      data: {
        current_plan: 'Enterprise Tier',
        monthly_mrr_eur: 14500,
        next_billing_date: '2026-10-01',
      },
    });
  });

  router.post('/protected/billing/invoice', credentialLimit, guard('POST', '/protected/billing/invoice'), (req, res) => {
    res.json({
      success: true,
      message: 'Invoice successfully generated and sent to SEPA billing gateway',
      actor: (req as any).authActor,
    });
  });

  router.get('/protected/users', credentialLimit, guard('GET', '/protected/users'), (req, res) => {
    res.json({
      success: true,
      message: 'Access granted to internal user roster',
      actor: (req as any).authActor,
    });
  });

  router.post('/protected/deploy', credentialLimit, guard('POST', '/protected/deploy'), (req, res) => {
    res.json({
      success: true,
      message: 'Production Kubernetes deployment triggered successfully',
      actor: (req as any).authActor,
      deployment_id: `dep-${Date.now()}`,
    });
  });

  return router;
}
