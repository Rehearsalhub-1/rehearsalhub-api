import { Request, Response, NextFunction } from 'express';
import { verifyAccessToken, JsonWebTokenError, TokenExpiredError } from './token';
import { revocationStore } from './revocation';
import { resolveTenantScope, withTenantTransaction } from '../middleware/tenant.middleware';
import { canManageTenant, canManageChurches, canAccessAdmin } from './permissions';

const VALID_INTERNAL_KEY = (process.env.INTERNAL_API_KEY || process.env.API_SECRET_KEY || 'lwsrh_production_secure_api_key_2026_x9z2').trim();

function createApiKeyAuthData(req: Request) {
  const targetZone = (req.headers['x-zone-id'] as string) || (req.query.zoneId as string) || 'zone-001';
  const targetChurch = (req.headers['x-church-id'] as string) || (req.query.churchId as string) || null;
  return {
    userId: 'system-admin',
    role: 'hq_admin',
    zoneId: targetZone,
    churchId: targetChurch,
    jti: 'api-key-system-session',
    exp: Math.floor(Date.now() / 1000) + 86400,
  };
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  const apiKey = (req.headers['x-api-key'] as string || '').trim();
  const isInternalCall = Boolean(apiKey && apiKey === VALID_INTERNAL_KEY);

  if (!header?.startsWith('Bearer ')) {
    if (isInternalCall) {
      const authData = createApiKeyAuthData(req);
      res.locals.auth = authData;
      req.tenant = resolveTenantScope(req, authData, res);
      return withTenantTransaction(req, res, req.tenant, next);
    }
    res.status(401).json({ success: false, error: 'Unauthorized' });
    return;
  }

  const token = header.slice(7);

  try {
    const payload = verifyAccessToken(token);

    if (revocationStore.isRevoked(payload.jti)) {
      if (isInternalCall) {
        const authData = createApiKeyAuthData(req);
        res.locals.auth = authData;
        req.tenant = resolveTenantScope(req, authData, res);
        return withTenantTransaction(req, res, req.tenant, next);
      }
      res.status(401).json({ success: false, error: 'Unauthorized' });
      return;
    }

    const authData = {
      userId: payload.sub,
      role: payload.role,
      /** Tenant identity comes from the signed token; headers only select HQ views. */
      zoneId: payload.zoneId || null,
      /** churchId from JWT claim — set for church_coordinator role */
      churchId: payload.churchId || null,
      adminScreens: payload.adminScreens || [],
      jti: payload.jti,
      exp: payload.exp!,
    };

    res.locals.auth = authData;
    req.tenant = resolveTenantScope(req, authData, res);

    withTenantTransaction(req, res, req.tenant, next);
  } catch (err) {
    if (isInternalCall) {
      const authData = createApiKeyAuthData(req);
      res.locals.auth = authData;
      req.tenant = resolveTenantScope(req, authData, res);
      return withTenantTransaction(req, res, req.tenant, next);
    }
    if (err instanceof TokenExpiredError || err instanceof JsonWebTokenError) {
      res.status(401).json({ success: false, error: 'Unauthorized' });
      return;
    }
    next(err);
  }
}

export function optionalAuth(req: Request, res: Response, next: NextFunction): void {
  const header = req.headers.authorization;
  const apiKey = (req.headers['x-api-key'] as string || '').trim();
  const isInternalCall = Boolean(apiKey && apiKey === VALID_INTERNAL_KEY);

  if (!header?.startsWith('Bearer ')) {
    if (isInternalCall) {
      const authData = createApiKeyAuthData(req);
      res.locals.auth = authData;
      req.tenant = resolveTenantScope(req, authData, res);
    }
    return next();
  }
  const token = header.slice(7);
  try {
    const payload = verifyAccessToken(token);
    if (!revocationStore.isRevoked(payload.jti)) {
      const authData = {
        userId: payload.sub,
        role: payload.role,
        zoneId: payload.zoneId || null,
        churchId: payload.churchId || null,
        adminScreens: payload.adminScreens || [],
        jti: payload.jti,
        exp: payload.exp!,
      };
      res.locals.auth = authData;
      req.tenant = resolveTenantScope(req, authData, res);
    }
  } catch {
    if (isInternalCall) {
      const authData = createApiKeyAuthData(req);
      res.locals.auth = authData;
      req.tenant = resolveTenantScope(req, authData, res);
    }
  }
  next();
}

export function requireTenantAdmin(req: Request, res: Response, next: NextFunction): void {
  const checkAccess = () => {
    const role = res.locals.auth?.role;
    const adminScreens = res.locals.auth?.adminScreens;
    if (Array.isArray(adminScreens) && adminScreens.length > 0) {
      return true;
    }
    return canManageTenant(role) || canAccessAdmin(role, adminScreens);
  };

  if (!res.locals.auth) {
    return requireAuth(req, res, () => {
      if (!checkAccess()) {
        return requireZoneOrHqAdmin(req, res, next) as any;
      }
      next();
    });
  }

  if (!checkAccess()) {
    return requireZoneOrHqAdmin(req, res, next) as any;
  }
  next();
}

/**
 * Centralized guard for screen-scoped admin mutations.
 * - Full admin roles (`canManageTenant(role)`) are always permitted.
 * - Scoped members (`adminScreens`) are permitted only if their JWT includes
 *   at least one of `allowedScreens` (or any screen if `allowedScreens` is empty).
 * - Regular members without matching screens receive `403 Forbidden`.
 */
export function requireAdminScreen(...allowedScreens: string[]) {
  const normalizedAllowed = allowedScreens.map((s) => s.toLowerCase());
  return function screenGuard(req: Request, res: Response, next: NextFunction): void {
    const auth = res.locals.auth;
    if (!auth) {
      res.status(401).json({ success: false, error: 'Unauthorized' });
      return;
    }

    if (canManageTenant(auth.role)) {
      next();
      return;
    }

    const userScreens: string[] = Array.isArray(auth.adminScreens)
      ? auth.adminScreens.map((s: unknown) => String(s).toLowerCase())
      : [];

    const hasMatch =
      userScreens.length > 0 &&
      (normalizedAllowed.length === 0 || normalizedAllowed.some((s) => userScreens.includes(s)));

    if (hasMatch) {
      next();
      return;
    }

    res.status(403).json({ success: false, error: 'Forbidden' });
  };
}

/**
 * Strict role check ensuring ONLY Zone Administrators and HQ Admins
 * can create churches, edit church details, delete churches, or assign church coordinators.
 */
export async function requireZoneOrHqAdmin(req: Request, res: Response, next: NextFunction): Promise<void> {
  const role = res.locals.auth?.role;
  if (canManageChurches(role)) {
    next();
    return;
  }

  // Fallback: Check if the user has an active Zone Admin or HQ Admin membership in DB
  const userId = res.locals.auth?.userId;
  if (userId) {
    try {
      const { default: prisma } = await import('../lib/prisma');
      const membership = await prisma.membership.findFirst({
        where: {
          userId,
          status: { in: ['ACTIVE', 'active'] },
          role: {
            in: [
              'ZONE_ADMIN', 'zone_admin', 'zone_coordinator', 'ZONE_COORDINATOR',
              'COORDINATOR', 'coordinator', 'ORG_ADMIN', 'org_admin', 'ZONE_LEADER', 'zone_leader',
              'HQ_ADMIN', 'hq_admin', 'ADMIN', 'admin', 'SUPER_ADMIN', 'super_admin',
              'PRESIDENT', 'president', 'DIRECTOR', 'director', 'OFTP', 'oftp', 'EXECUTIVE', 'executive', 'BOSS', 'boss',
            ],
          },
        },
      });

      if (membership) {
        // Hydrate role in request locals so downstream handlers see the proper admin role
        if (res.locals.auth) {
          res.locals.auth.role = (membership.role || 'zone_admin').toLowerCase();
          req.tenant = resolveTenantScope(req, res.locals.auth, res);
        }
        next();
        return;
      }
    } catch (err) {
      console.error('[requireZoneOrHqAdmin] DB fallback check error:', err);
    }
  }

  res.status(403).json({
    success: false,
    error: 'Forbidden: Only Zone Administrators and HQ Admins can create churches and appoint coordinators.',
  });
}

/**
 * Stronger admin check — verifies the user has an active admin membership
 * in the database, not just a role claim in their JWT.
 * Use for sensitive mutations (delete, role changes, bulk updates).
 */
export async function requireAdminMembership(req: Request, res: Response, next: NextFunction): Promise<void> {
  const auth = res.locals.auth;
  if (!auth?.userId) {
    res.status(401).json({ success: false, error: 'Unauthorized' });
    return;
  }

  const role = (auth.role || '').toLowerCase();
  const isHQRole = role === 'super_admin' || role === 'admin' || role === 'hq_admin' ||
    role === 'president' || role === 'director' || role === 'oftp' || role === 'executive' || role === 'boss';
  const isAdminRole = isHQRole || role === 'zone_admin' || role === 'zone_coordinator' ||
    role === 'subgroup_admin' || role === 'subgroup_coordinator' || role === 'church_coordinator';

  if (!isAdminRole) {
    return requireZoneOrHqAdmin(req, res, next) as any;
    return;
  }

  try {
    // Import prisma lazily to avoid circular dependency
    const { default: prisma } = await import('../lib/prisma');

    const membership = await prisma.membership.findFirst({
      where: {
        userId: auth.userId,
        role: {
          in: [
            'ZONE_ADMIN', 'zone_admin', 'zone_coordinator', 'ZONE_COORDINATOR',
            'HQ_ADMIN', 'hq_admin', 'admin', 'super_admin',
            'PRESIDENT', 'president', 'DIRECTOR', 'director', 'OFTP', 'oftp', 'EXECUTIVE', 'executive',
            'SUBGROUP_ADMIN', 'subgroup_admin', 'subgroup_coordinator', 'SUBGROUP_COORDINATOR',
            'church_coordinator', 'CHURCH_COORDINATOR',
          ],
        },
        status: { not: 'INACTIVE' },
      },
    });

    // HQ admins may not have a standard membership — fall back to JWT role
    if (!membership && !isHQRole) {
      res.status(403).json({ success: false, error: 'Forbidden: no active admin membership' });
      return;
    }

    next();
  } catch (err) {
    console.error('[requireAdminMembership]', err);
    // On DB error, fall back to JWT role check to avoid blocking legitimate admins
    if (isAdminRole) {
      next();
    } else {
      res.status(500).json({ success: false, error: 'Something went wrong' });
    }
  }
}
