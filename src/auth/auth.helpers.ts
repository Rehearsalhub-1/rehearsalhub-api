import crypto from 'crypto';
import bcrypt from 'bcrypt';
import { isHQRole } from './permissions';

const HQ_ZONE_CODES = new Set([
  'ZONE001', 'ZONE002', 'ZONE003', 'ZONE004', 'ZONE005',
  'ZONEORCH', 'ZONEPRES', 'ZONEPRES2', 'ZONEDIR', 'ZONEOFTP',
  'ZONEOFTD', 'ZONENAT', 'ZONEINT', 'ZONESA1',
]);

export function isHQZoneCode(code: string): boolean {
  return HQ_ZONE_CODES.has(code.toUpperCase().trim());
}

export const ADMIN_MEMBERSHIP_ROLES = new Set([
  'hq_admin', 'HQ_ADMIN', 'admin', 'ADMIN', 'super_admin', 'SUPER_ADMIN',
  'boss', 'BOSS', 'president', 'PRESIDENT', 'director', 'DIRECTOR', 'oftp', 'OFTP', 'executive', 'EXECUTIVE',
  'zone_admin', 'ZONE_ADMIN', 'zone_coordinator', 'ZONE_COORDINATOR',
  'coordinator', 'COORDINATOR', 'subgroup_admin', 'SUBGROUP_ADMIN',
  'subgroup_coordinator', 'SUBGROUP_COORDINATOR', 'church_coordinator', 'CHURCH_COORDINATOR',
  'church_admin', 'CHURCH_ADMIN', 'org_admin', 'ORG_ADMIN', 'zone_leader', 'ZONE_LEADER',
  'group_admin', 'GROUP_ADMIN', 'group_coordinator', 'GROUP_COORDINATOR',
  'leader', 'LEADER',
]);

export function isZonalOrHQAdminRole(role: unknown): boolean {
  if (!role) return false;
  const r = String(role).toUpperCase().trim();
  return (
    r === 'HQ_ADMIN' || r === 'ADMIN' || r === 'SUPER_ADMIN' || r === 'BOSS' ||
    r === 'PRESIDENT' || r === 'DIRECTOR' || r === 'OFTP' || r === 'EXECUTIVE' ||
    r === 'ZONE_ADMIN' || r === 'ZONE_COORDINATOR' || r === 'COORDINATOR' ||
    r === 'ORG_ADMIN' || r === 'ZONE_LEADER' || r === 'LEADER'
  );
}

export class AuthError extends Error {
  constructor(message: string, public readonly statusCode: number = 401) {
    super(message);
    this.name = 'AuthError';
  }
}

export function hashRefreshToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

export async function verifyRefreshTokenMatch(rawToken: string, storedHash: string): Promise<boolean> {
  if (storedHash.startsWith('$2b$') || storedHash.startsWith('$2a$')) {
    return await bcrypt.compare(rawToken, storedHash);
  }
  const calculatedHash = hashRefreshToken(rawToken);
  try {
    return crypto.timingSafeEqual(Buffer.from(calculatedHash, 'hex'), Buffer.from(storedHash, 'hex'));
  } catch {
    return false;
  }
}

const REFRESH_EXPIRES_DAYS = parseInt(process.env.REFRESH_TOKEN_EXPIRES_DAYS ?? '365', 10);

export function refreshExpiresAt(): Date {
  const d = new Date();
  d.setDate(d.getDate() + REFRESH_EXPIRES_DAYS);
  return d;
}

export function asRaw(raw: unknown): Record<string, unknown> {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
}

export function tokenRole(profile: { role: string | null; hasHqAccess?: boolean | null; rawData?: unknown }): string {
  if (profile.hasHqAccess) return 'hq_admin';
  const raw = asRaw(profile.rawData);
  if (raw.hasHqAccess || raw.has_hq_access) return 'hq_admin';
  const r = (profile.role || String(raw.role || '')).toLowerCase();
  if (r === 'admin' || r === 'hq_admin' || r === 'super_admin' || r === 'boss') return 'hq_admin';
  if (r === 'president' || r === 'director' || r === 'oftp' || r === 'executive') return r;
  if (
    r === 'zone_admin' || r === 'zone_coordinator' || r === 'subgroup_admin' ||
    r === 'subgroup_coordinator' || r === 'coordinator' || r === 'org_admin' ||
    r === 'zone_leader' || r === 'leader'
  ) {
    return 'zone_admin';
  }
  if (r === 'church_coordinator' || r === 'church_admin' || r === 'group_admin' || r === 'group_coordinator') {
    return 'church_coordinator';
  }
  return 'member';
}

export function zoneIdFromProfile(profile: { rawData?: unknown }): string | null {
  const raw = asRaw(profile?.rawData);
  const z = raw.zoneId || raw.zone_id || raw.zoneCode || raw.zone_code || null;
  return typeof z === 'string' ? z : null;
}

export function profileFromUser(user: any): any {
  if (!user) return null;
  const memberships = Array.isArray(user.memberships) ? user.memberships : [];
  const hqAdminMembership = memberships.find((m: any) => isHQRole(m.role));
  const zoneAdminMembership = memberships.find((m: any) => isZonalOrHQAdminRole(m.role));
  const anyAdminMembership = memberships.find((m: any) => ADMIN_MEMBERSHIP_ROLES.has(m.role));
  const activeMembership = hqAdminMembership || zoneAdminMembership || anyAdminMembership || memberships[0];

  const hasHqAdmin = Boolean(hqAdminMembership);
  const primaryRole = (activeMembership?.role || 'member').toLowerCase();
  const primaryZoneId = activeMembership?.organizationId || null;

  return {
    id: user.id,
    email: user.email,
    firstName: user.firstName,
    lastName: user.lastName,
    first_name: user.firstName,
    last_name: user.lastName,
    avatarUrl: user.avatarUrl,
    avatar: user.avatarUrl,
    phone: user.phone,
    role: primaryRole,
    hasHqAccess: hasHqAdmin,
    has_hq_access: hasHqAdmin,
    kingschatId: user.kingschatId,
    profileCompleted: user.profileCompleted ?? true,
    createdAt: user.createdAt,
    updatedAt: user.updatedAt,
    zoneId: primaryZoneId,
    rawData: {
      id: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      first_name: user.firstName,
      last_name: user.lastName,
      kingschatId: user.kingschatId,
      kingschat_id: user.kingschatId,
      role: primaryRole,
      hasHqAccess: hasHqAdmin,
      has_hq_access: hasHqAdmin,
      zoneId: primaryZoneId,
    },
  };
}

export type AuthUser = {
  id: string;
  uid?: string;
  userId?: string;
  email: string;
  role: string;
  zoneId: string | null;
  zone_id?: string | null;
  churchId?: string | null;
  churchName?: string | null;
  church?: string | null;
  churches?: Array<{ id: string; name: string; zoneId?: string | null }>;
  firstName?: string | null;
  lastName?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  name?: string;
  displayName?: string;
  username?: string | null;
  avatar?: string | null;
  avatarUrl?: string | null;
  profile_image_url?: string | null;
  phone?: string | null;
  phoneNumber?: string | null;
  hasHqAccess?: boolean;
  has_hq_access?: boolean;
  adminScreens?: string[];
  admin_screens?: string[];
  memberships?: any[];
};

export type AuthTokenResult = { accessToken: string; refreshToken: string; user: AuthUser };

