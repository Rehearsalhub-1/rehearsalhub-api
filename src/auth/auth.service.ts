import crypto from 'crypto';
import prisma from '../lib/prisma';
import { signAccessToken, generateRefreshToken } from './token';
import { verifyPassword, hashPassword, validatePasswordStrength } from './password';
import { revocationStore } from './revocation';
import { isHQRole } from './permissions';
import {
  isHQZoneCode,
  ADMIN_MEMBERSHIP_ROLES,
  isZonalOrHQAdminRole,
  AuthError,
  hashRefreshToken,
  verifyRefreshTokenMatch,
  refreshExpiresAt,
  tokenRole,
  zoneIdFromProfile,
  profileFromUser,
  AuthUser,
  AuthTokenResult,
} from './auth.helpers';
import { fetchAllUserMemberships } from './membership.service';

export {
  ADMIN_MEMBERSHIP_ROLES,
  isZonalOrHQAdminRole,
  AuthError,
  hashRefreshToken,
  verifyRefreshTokenMatch,
  tokenRole,
  profileFromUser,
  fetchAllUserMemberships,
};
export type { AuthUser, AuthTokenResult };

async function issueTokens(profile: any): Promise<AuthTokenResult> {
  const email = (profile.email || '').toLowerCase();

  let resolvedRole = tokenRole(profile);
  let resolvedZoneId = zoneIdFromProfile(profile);
  let resolvedChurchId: string | null = null;
  let resolvedChurchName: string | null = null;
  let resolvedChurches: Array<{ id: string; name: string; zoneId?: string | null }> = [];
  let canonicalMemberships: any[] = [];

  try {
    canonicalMemberships = await fetchAllUserMemberships(profile.id, profile.rawData);

    if (canonicalMemberships.length > 0) {
      const hqAdminMembership = canonicalMemberships.find(m =>
        ['hq_admin','HQ_ADMIN','admin','ADMIN','super_admin','SUPER_ADMIN','boss','BOSS','president','PRESIDENT','director','DIRECTOR','oftp','OFTP','executive','EXECUTIVE'].includes(m.role || '')
      );
      const zoneAdminMembership = canonicalMemberships.find(m =>
        isZonalOrHQAdminRole(m.role || '')
      );
      const adminMembership = canonicalMemberships.find(m =>
        ADMIN_MEMBERSHIP_ROLES.has(m.role || '')
      );

      const churchMemberships = canonicalMemberships.filter(
        m => (m.subgroupId || m.groupId) && ADMIN_MEMBERSHIP_ROLES.has(m.role || '')
      );
      resolvedChurches = churchMemberships.map(m => ({
        id: String(m.subgroupId || m.groupId),
        name: String(m.subgroup?.name || m.group?.name || m.subgroupName || m.groupName || 'Church'),
        zoneId: m.organizationId || null,
      }));
      if (resolvedChurches.length > 0) {
        resolvedChurchId = resolvedChurches[0].id;
        resolvedChurchName = resolvedChurches[0].name;
      }

      const isProfileHq =
        Boolean(profile.hasHqAccess) ||
        Boolean(profile.has_hq_access) ||
        ['hq_admin', 'admin', 'super_admin'].includes(String(profile.role || '').toLowerCase()) ||
        tokenRole(profile) === 'hq_admin';

      if (hqAdminMembership || isProfileHq) {
        const mRole = (hqAdminMembership?.role || profile.role || '').toLowerCase();
        if (['president', 'director', 'oftp', 'executive'].includes(mRole)) {
          resolvedRole = mRole;
        } else {
          resolvedRole = 'hq_admin';
        }
        resolvedZoneId = resolvedZoneId || hqAdminMembership?.organizationId || 'zone-001';
      } else if (zoneAdminMembership) {
        resolvedRole = tokenRole({ ...profile, role: zoneAdminMembership.role });
        resolvedZoneId = resolvedZoneId || zoneAdminMembership.organizationId || null;
      } else if (adminMembership) {
        resolvedRole = tokenRole({ ...profile, role: adminMembership.role });
        resolvedZoneId = resolvedZoneId || adminMembership.organizationId || null;
      }
    }
  } catch {
    // Non-blocking — fall back to profile-based role
  }

  const rawRefresh = generateRefreshToken();
  const tokenHash = hashRefreshToken(rawRefresh);
  await prisma.refreshToken.create({
    data: { id: crypto.randomUUID(), userId: profile.id, tokenHash, expiresAt: refreshExpiresAt() },
  });

  let meta: any = profile.rawData && typeof profile.rawData === 'object' ? profile.rawData : null;
  if (!meta || (!meta.adminScreens && !meta.admin_screens)) {
    try {
      const metaRow = await prisma.setting.findUnique({ where: { key: `profile_meta_${profile.id}` } });
      if (metaRow?.value && typeof metaRow.value === 'object') {
        meta = { ...meta, ...(metaRow.value as Record<string, any>) };
      }
    } catch {}
  }
  const userAdminScreens: string[] = Array.isArray(meta?.adminScreens)
    ? meta.adminScreens
    : (Array.isArray(meta?.admin_screens) ? meta.admin_screens : []);

  const accessToken = signAccessToken({
    sub: profile.id,
    role: resolvedRole,
    zoneId: resolvedZoneId ?? undefined,
    churchId: resolvedChurchId ?? undefined,
    adminScreens: userAdminScreens,
  });
  const fullName = [profile.firstName, profile.lastName].filter(Boolean).join(' ') || email || 'Member';
  return {
    accessToken,
    refreshToken: rawRefresh,
    user: {
      id: profile.id,
      uid: profile.id,
      userId: profile.id,
      email,
      role: resolvedRole,
      zoneId: resolvedZoneId,
      zone_id: resolvedZoneId,
      churchId: resolvedChurchId,
      churchName: resolvedChurchName,
      church: resolvedChurchName,
      churches: resolvedChurches,
      firstName: profile.firstName,
      lastName: profile.lastName,
      first_name: profile.firstName,
      last_name: profile.lastName,
      name: fullName,
      displayName: fullName,
      username: profile.username || (email ? email.split('@')[0] : null),
      avatar: profile.avatarUrl || profile.avatar || null,
      avatarUrl: profile.avatarUrl || profile.avatar || null,
      profile_image_url: profile.avatarUrl || profile.avatar || null,
      phone: profile.phone || null,
      phoneNumber: profile.phone || null,
      hasHqAccess: profile.hasHqAccess || ['president', 'director', 'oftp', 'executive', 'hq_admin', 'admin', 'super_admin'].includes(resolvedRole),
      has_hq_access: profile.hasHqAccess || ['president', 'director', 'oftp', 'executive', 'hq_admin', 'admin', 'super_admin'].includes(resolvedRole),
      adminScreens: userAdminScreens,
      admin_screens: userAdminScreens,
      memberships: canonicalMemberships,
    },
  };
}

export async function register(input: {
  email: string;
  password: string;
  firstName: string;
  lastName: string;
  zoneCode: string;
  designation?: string;
  kingschatId?: string;
}): Promise<AuthTokenResult | { pendingApproval: true; userId: string; zoneName?: string }> {
  if (!validatePasswordStrength(input.password)) throw new AuthError('Password must be at least 8 characters', 400);
  const email = input.email.toLowerCase().trim();
  const id = crypto.randomUUID();
  const passwordHash = await hashPassword(input.password);
  const rawZoneCode = input.zoneCode.trim().toUpperCase();
  // ZNL-prefixed codes signal a coordinator/zone-admin signup.
  // Strip the ZNL prefix for org lookup but assign ZONE_ADMIN role.
  const isCoordinatorSignup = rawZoneCode.startsWith('ZNL');
  const cleanZoneCode = isCoordinatorSignup ? rawZoneCode.slice(3) : rawZoneCode;
  const isHQRequest = isHQZoneCode(cleanZoneCode);
  // Membership role to assign: ZONE_ADMIN for ZNL codes, MEMBER otherwise
  const membershipRole = isCoordinatorSignup ? 'ZONE_ADMIN' : 'MEMBER';

  const existing = await prisma.user.findFirst({
    where: { email: { equals: email, mode: 'insensitive' } },
  });
  if (existing) throw new AuthError('Email already registered', 409);

  const org = await prisma.organization.findFirst({
    where: {
      OR: [
        { code: { equals: cleanZoneCode, mode: 'insensitive' } },
        { invitationCode: { equals: cleanZoneCode, mode: 'insensitive' } },
        // Fallback: try the raw code (with ZNL) in case org uses that format
        { code: { equals: rawZoneCode, mode: 'insensitive' } },
        { invitationCode: { equals: rawZoneCode, mode: 'insensitive' } },
      ],
    },
  });

  const createdUser = await prisma.user.create({
    data: {
      id,
      email,
      firstName: input.firstName.trim(),
      lastName: input.lastName.trim(),
      kingschatId: input.kingschatId?.trim() || null,
      profileCompleted: true,
      credential: {
        create: {
          passwordHash,
        },
      },
      ...(org
        ? {
            memberships: {
              create: {
                organizationId: org.id,
                role: membershipRole,
                status: 'ACTIVE',
              },
            },
          }
        : {}),
    },
    include: {
      credential: true,
      memberships: { include: { organization: true, group: true } },
    },
  });

  const profile = profileFromUser(createdUser);
  return issueTokens(profile);
}

export async function login(identifier: string, password: string): Promise<AuthTokenResult> {
  const norm = (identifier || '').toLowerCase().trim().replace(/^@/, '');
  if (!norm) throw new AuthError('Identifier and password required');

  const leadershipAliases: Record<string, string> = {
    'president': 'president@loveworldhq.org',
    'thepresident': 'president@loveworldhq.org',
    'thepresident2': 'thepresident2@loveworld.com',
    'president2': 'thepresident2@loveworld.com',
    'president 2': 'thepresident2@loveworld.com',
    'director': 'director@loveworldhq.org',
    'thedirector': 'director@loveworldhq.org',
    'oftp.daba': 'oftp.daba@loveworldhq.org',
    'daba': 'oftp.daba@loveworldhq.org',
    'oftp.bisola': 'oftp.bisola@loveworldhq.org',
    'bisola': 'oftp.bisola@loveworldhq.org',
    'oftp.rita': 'oftp.rita@loveworldhq.org',
    'rita': 'oftp.rita@loveworldhq.org',
  };
  const aliasEmail = leadershipAliases[norm] || leadershipAliases[norm.replace(/\s+/g, '')];

  const users = await prisma.user.findMany({
    where: {
      OR: [
        ...(aliasEmail ? [{ email: { equals: aliasEmail, mode: 'insensitive' as const } }] : []),
        { email: { equals: norm, mode: 'insensitive' as const } },
        { kingschatId: { equals: norm, mode: 'insensitive' as const } },
        { firstName: { equals: norm, mode: 'insensitive' as const } },
        { lastName: { equals: norm, mode: 'insensitive' as const } },
      ],
    },
    include: {
      credential: true,
      memberships: { include: { organization: true, group: true } },
    },
    take: 10,
  });

  if (!users || users.length === 0) {
    throw new AuthError('Invalid credentials');
  }

  for (const user of users) {
    if (user.credential?.passwordHash && (await verifyPassword(password, user.credential.passwordHash))) {
      const isPending = user.memberships.some(m => m.status === 'PENDING' || m.status === 'pending');
      if (isPending && user.memberships.length > 0 && user.memberships.every(m => m.status === 'PENDING' || m.status === 'pending')) {
        throw new AuthError('PENDING_APPROVAL', 403);
      }
      const profile = profileFromUser(user);
      return issueTokens(profile);
    }
  }

  throw new AuthError('Invalid credentials');
}

export async function refresh(rawToken: string, profileId?: string): Promise<{ accessToken: string; refreshToken: string }> {
  // Purge any expired refresh tokens
  prisma.refreshToken.deleteMany({
    where: { ...(profileId ? { userId: profileId } : {}), expiresAt: { lte: new Date() } }
  }).catch(() => {});

  const rows = await prisma.refreshToken.findMany({
    where: profileId ? { userId: profileId } : { expiresAt: { gt: new Date() } },
    take: 100,
  });
  let matchedRow: (typeof rows)[number] | undefined;
  for (const row of rows) {
    if (await verifyRefreshTokenMatch(rawToken, row.tokenHash)) { matchedRow = row; break; }
  }

  if (!matchedRow) {
    throw new AuthError('Invalid or reused refresh token');
  }
  if (matchedRow.expiresAt <= new Date()) {
    await prisma.refreshToken.deleteMany({ where: { id: matchedRow.id } });
    throw new AuthError('Refresh token expired');
  }

  // Grace period: allow concurrent in-flight requests within 60s without failing
  await prisma.refreshToken.update({
    where: { id: matchedRow.id },
    data: { expiresAt: new Date(Date.now() + 60_000) },
  }).catch(() => {
    prisma.refreshToken.deleteMany({ where: { id: matchedRow.id } }).catch(() => {});
  });

  const effectiveUserId = profileId || matchedRow.userId;
  const user = await prisma.user.findUnique({
    where: { id: effectiveUserId },
    include: {
      memberships: {
        include: { organization: true },
      },
    },
  });
  if (!user) throw new AuthError('User not found');

  const hqAdminMembership = user.memberships.find((m) => isHQRole(m.role));
  const zoneAdminMembership = user.memberships.find((m) => isZonalOrHQAdminRole(m.role));
  const anyAdminMembership = user.memberships.find((m) => ADMIN_MEMBERSHIP_ROLES.has(m.role));
  const activeMembership = hqAdminMembership || zoneAdminMembership || anyAdminMembership || user.memberships[0];

  const hasHqAdmin = Boolean(hqAdminMembership);
  const primaryRole = (activeMembership?.role || 'member').toLowerCase();
  const primaryZoneId = activeMembership?.organizationId || null;
  const normalizedRole = tokenRole({ role: primaryRole, hasHqAccess: hasHqAdmin });

  const newRaw = generateRefreshToken();
  const newHash = hashRefreshToken(newRaw);
  await prisma.refreshToken.create({
    data: {
      id: crypto.randomUUID(),
      userId: user.id,
      tokenHash: newHash,
      expiresAt: refreshExpiresAt(),
    },
  });

  const accessToken = signAccessToken({
    sub: user.id,
    role: normalizedRole,
    zoneId: primaryZoneId ?? undefined,
  });
  return { accessToken, refreshToken: newRaw };
}

export async function logout(jti: string, exp: number, profileId: string, rawRefreshToken?: string): Promise<void> {
  revocationStore.revoke(jti, new Date(exp * 1000));
  if (rawRefreshToken && profileId) {
    const rows = await prisma.refreshToken.findMany({ where: { userId: profileId } });
    for (const row of rows) {
      if (await verifyRefreshTokenMatch(rawRefreshToken, row.tokenHash)) {
        await prisma.refreshToken.deleteMany({ where: { id: row.id } });
        break;
      }
    }
  }
}

export type MeResult = AuthUser & {
  uid?: string;
  userId?: string;
  name?: string;
  displayName?: string;
  username?: string | null;
  alias?: string | null;
  middleName?: string | null;
  middle_name?: string | null;
  gender?: string | null;
  birthday?: string | null;
  region?: string | null;
  church?: string | null;
  designation?: string | null;
  administration?: string | null;
  voicePart?: string | null;
  voice_part?: string | null;
  zoneCode?: string | null;
  zone_code?: string | null;
  zoneName?: string | null;
  zone_name?: string | null;
  zone_id?: string | null;
  first_name?: string | null;
  last_name?: string | null;
  avatar?: string | null;
  avatarUrl?: string | null;
  profile_image_url?: string | null;
  phone?: string | null;
  phoneNumber?: string | null;
  phone_number?: string | null;
  canAccessArchive?: boolean;
  can_access_archive?: boolean;
  canAccessPreRehearsal?: boolean;
  can_access_pre_rehearsal?: boolean;
  canAnnotate?: boolean;
  can_annotate?: boolean;
  canAccessOngoing?: boolean;
  can_access_ongoing?: boolean;
  adminScreens?: string[];
  admin_screens?: string[];
  hiddenFeatures?: Record<string, boolean>;
  hidden_features?: Record<string, boolean>;
  raw?: Record<string, any>;
  rawData?: Record<string, any>;
  memberships: Array<{
    id: string;
    userId: string;
    organizationId: string;
    groupId?: string | null;
    subgroupId: string | null;
    groupName?: string | null;
    subgroupName?: string | null;
    role: string;
    status: string;
    hasHqAccess: boolean;
    organization: {
      id: string;
      name: string | null;
      code: string | null;
      country: string | null;
      region: string | null;
      isHq: boolean;
      invitationCode: string | null;
    };
    group?: {
      id: string;
      name: string;
      type: string | null;
      status: string | null;
    } | null;
    subgroup: {
      id: string;
      name: string;
      type: string | null;
      status: string | null;
    } | null;
  }>;
  legacyMemberships?: {
    zoneMembers: Array<{
      id: string;
      userId: string;
      zoneId: string;
      zoneName: string;
      subgroupId: string | null;
      subgroupName?: string;
      role: string;
      status: string;
    }>;
    hqMembers: Array<{
      id: string;
      userId: string;
      hqGroupId: string;
      role: string;
      status: string;
      userEmail?: string | null;
      userName?: string;
    }>;
  };
};

export async function getMe(profileId: string): Promise<MeResult> {
  const user = await prisma.user.findUnique({
    where: { id: profileId },
  });
  if (!user) throw new AuthError('User not found', 404);

  let meta: Record<string, any> = {};
  try {
    const metaRow = await prisma.setting.findUnique({ where: { key: `profile_meta_${profileId}` } });
    if (metaRow?.value && typeof metaRow.value === 'object') {
      meta = metaRow.value as Record<string, any>;
    }
  } catch {
    // Non-blocking fallback if settings table is not present
  }
  const canonicalMemberships = await fetchAllUserMemberships(profileId, meta);

  const zoneMembers = canonicalMemberships
    .filter((m) => !m.hasHqAccess)
    .map((m) => ({
      id: m.id,
      userId: user.id,
      zoneId: m.organizationId,
      zoneName: m.organization?.name || m.organizationId,
      subgroupId: m.subgroupId,
      subgroupName: m.subgroup?.name,
      role: (m.role || 'member').toLowerCase(),
      status: (m.status || 'active').toLowerCase(),
    }));

  const hqMembers = canonicalMemberships
    .filter((m) => m.hasHqAccess)
    .map((m) => ({
      id: m.id,
      userId: user.id,
      hqGroupId: m.organizationId,
      role: (m.role || 'member').toLowerCase(),
      status: (m.status || 'active').toLowerCase(),
      userEmail: user.email,
      userName: [user.firstName, user.lastName].filter(Boolean).join(' ') || user.email || 'Member',
    }));

  const hqAdminMembership = canonicalMemberships.find((m) => isHQRole(m.role));
  const zoneAdminMembership = canonicalMemberships.find((m) => isZonalOrHQAdminRole(m.role));
  const anyAdminMembership = canonicalMemberships.find((m) => ADMIN_MEMBERSHIP_ROLES.has(m.role));
  const activeMembership = hqAdminMembership || zoneAdminMembership || anyAdminMembership || canonicalMemberships[0];

  const preferredZoneKey = String(meta?.activeZoneId || meta?.zone_code || meta?.zoneCode || '').trim().toLowerCase();
  const preferredZoneMembership = preferredZoneKey
    ? canonicalMemberships.find((m) =>
        String(m.organizationId || '').toLowerCase() === preferredZoneKey ||
        String(m.organization?.code || '').toLowerCase() === preferredZoneKey ||
        String(m.organization?.invitationCode || '').toLowerCase() === preferredZoneKey
      )
    : null;
  const zoneMembership = preferredZoneMembership || activeMembership;

  const hasHqAdmin = Boolean(
    hqAdminMembership ||
    isHQRole(meta?.role) ||
    isHQRole(meta?.administration) ||
    meta?.hasHqAccess ||
    meta?.has_hq_access
  );
  // HQ Admins keep hq_admin everywhere; non-HQ users who switch zones get their role in that specific zone
  const primaryRole = hasHqAdmin
    ? 'hq_admin'
    : preferredZoneMembership
      ? (preferredZoneMembership.role || 'member').toLowerCase()
      : (activeMembership?.role || 'member').toLowerCase();
  const primaryZoneId = zoneMembership?.organizationId || activeMembership?.organizationId || null;
  const primaryOrg = zoneMembership?.organization || activeMembership?.organization || canonicalMemberships[0]?.organization;
  const zoneCode = primaryOrg?.code || primaryOrg?.invitationCode || primaryZoneId;
  const zoneName = primaryOrg?.name || primaryZoneId;

  const churchesMap = new Map<string, { id: string; name: string; zoneId?: string | null }>();
  for (const m of canonicalMemberships) {
    const cid = m.subgroupId || m.groupId;
    if (cid && ADMIN_MEMBERSHIP_ROLES.has(m.role || '')) {
      churchesMap.set(String(cid), {
        id: String(cid),
        name: String(m.subgroup?.name || m.group?.name || m.subgroupName || m.groupName || 'Church'),
        zoneId: m.organizationId || primaryZoneId,
      });
    }
  }
  if (Array.isArray(meta.churches)) {
    for (const c of meta.churches) {
      const cid = String(c?.id || c?.churchId || c?.groupId || '').trim();
      if (cid && !churchesMap.has(cid)) {
        churchesMap.set(cid, {
          id: cid,
          name: String(c?.name || c?.churchName || c?.groupName || 'Church'),
          zoneId: c?.zoneId || c?.organizationId || primaryZoneId,
        });
      }
    }
  }
  if (meta.churchId && !churchesMap.has(String(meta.churchId))) {
    churchesMap.set(String(meta.churchId), {
      id: String(meta.churchId),
      name: String(meta.church || 'Church'),
      zoneId: primaryZoneId,
    });
  }
  const churches = Array.from(churchesMap.values());
  const firstChurchMembership = canonicalMemberships.find((m) => m.subgroupId || m.groupId);

  const username = meta.username || meta.alias || (user.email ? user.email.split('@')[0] : null);
  const middleName = meta.middle_name || meta.middleName || null;
  const gender = meta.gender || null;
  const birthday = meta.birthday || null;
  const region = meta.region || primaryOrg?.region || null;
  const churchId = churches[0]?.id || meta.churchId || firstChurchMembership?.subgroupId || null;
  const church = churches[0]?.name || meta.church || firstChurchMembership?.subgroup?.name || null;
  const churchName = church;
  const designation = meta.designation || 'Member';
  const administration = meta.administration || (hasHqAdmin ? 'Admin' : 'Member');
  const fullName = [user.firstName, user.lastName].filter(Boolean).join(' ') || user.email || 'Member';

  // Feature pass permissions:
  // - HQ Admins automatically have full access.
  // - Regular members and Zone Admins have Archive, Pre-Rehearsal, and Annotation OFF by default.
  // - Ongoing rehearsals are ON by default so members can rehearse active songs.
  const canAccessArchive = hasHqAdmin ? true : Boolean(meta.canSeeArchive ?? meta.canAccessArchive ?? meta.can_access_archive ?? false);
  const canAccessPreRehearsal = hasHqAdmin ? true : Boolean(meta.can_access_pre_rehearsal ?? meta.canAccessPreRehearsal ?? false);
  const canAnnotate = hasHqAdmin ? true : Boolean(meta.canAnnotate ?? false);
  const canAccessOngoing = meta.can_access_ongoing ?? meta.canAccessOngoing ?? true;

  return {
    id: user.id,
    uid: user.id,
    userId: user.id,
    email: user.email || '',
    role: primaryRole,
    zoneId: primaryZoneId,
    zone_id: primaryZoneId,
    zoneCode,
    zone_code: zoneCode,
    zoneName,
    zone_name: zoneName,
    firstName: user.firstName,
    lastName: user.lastName,
    first_name: user.firstName,
    last_name: user.lastName,
    middleName,
    middle_name: middleName,
    username,
    alias: username,
    name: fullName,
    displayName: fullName,
    gender,
    birthday,
    region,
    church,
    churchId,
    churchName,
    churches,
    designation,
    administration,
    voicePart: designation,
    voice_part: designation,
    avatar: user.avatarUrl || null,
    avatarUrl: user.avatarUrl || null,
    profile_image_url: user.avatarUrl || null,
    phone: user.phone || null,
    phoneNumber: user.phone || null,
    phone_number: user.phone || null,
    hasHqAccess: hasHqAdmin,
    has_hq_access: hasHqAdmin,
    canAccessArchive,
    can_access_archive: canAccessArchive,
    canAccessPreRehearsal,
    can_access_pre_rehearsal: canAccessPreRehearsal,
    canAccessOngoing,
    can_access_ongoing: canAccessOngoing,
    canAnnotate,
    can_annotate: canAnnotate,
    hiddenFeatures: hasHqAdmin
      ? {
          ...(meta.hiddenFeatures || {}),
          hideArchives: false,
          hidePreRehearsal: false,
          hideAnnotations: false,
          hideOngoing: !canAccessOngoing,
          hideMinisteredSongs: false,
        }
      : {
          ...(meta.hiddenFeatures || {}),
          hideArchives: !canAccessArchive,
          hidePreRehearsal: !canAccessPreRehearsal,
          hideAnnotations: !canAnnotate,
          hideOngoing: !canAccessOngoing,
          hideMinisteredSongs: false,
        },
    hidden_features: hasHqAdmin
      ? {
          ...(meta.hiddenFeatures || {}),
          hideArchives: false,
          hidePreRehearsal: false,
          hideAnnotations: false,
          hideOngoing: !canAccessOngoing,
          hideMinisteredSongs: false,
        }
      : {
          ...(meta.hiddenFeatures || {}),
          hideArchives: !canAccessArchive,
          hidePreRehearsal: !canAccessPreRehearsal,
          hideAnnotations: !canAnnotate,
          hideOngoing: !canAccessOngoing,
          hideMinisteredSongs: false,
        },
    adminScreens: Array.isArray(meta?.adminScreens)
      ? meta.adminScreens
      : (Array.isArray(meta?.admin_screens) ? meta.admin_screens : []),
    admin_screens: Array.isArray(meta?.adminScreens)
      ? meta.adminScreens
      : (Array.isArray(meta?.admin_screens) ? meta.admin_screens : []),
    memberships: canonicalMemberships,
    legacyMemberships: { zoneMembers, hqMembers },
    raw: meta,
    rawData: meta,
  };
}

export async function resetPasswordForEmail(email: string, newPassword: string): Promise<void> {
  if (!validatePasswordStrength(newPassword)) throw new AuthError('Password must be at least 8 characters', 400);
  const cleanEmail = email.toLowerCase().trim();
  const passwordHash = await hashPassword(newPassword);

  const user = await prisma.user.findFirst({
    where: { email: { equals: cleanEmail, mode: 'insensitive' } },
  });
  if (!user) throw new AuthError('User not found', 404);

  await prisma.authCredential.upsert({
    where: { userId: user.id },
    create: { userId: user.id, passwordHash },
    update: { passwordHash },
  });

  await prisma.refreshToken.deleteMany({ where: { userId: user.id } });
}

export async function getKingschatProfiles(
  kingschatId: string | null,
  email: string | null,
  username: string | null,
  selectedEmail: string | null,
  phone: string | null = null,
  selectedUserId: string | null = null,
): Promise<any[]> {
  const orConditions: any[] = [];
  if (selectedUserId) {
    orConditions.push({ id: selectedUserId });
  }
  if (kingschatId) {
    orConditions.push({ kingschatId: { equals: kingschatId, mode: 'insensitive' } });
    orConditions.push({ id: kingschatId });
  }
  if (email) {
    orConditions.push({ email: { equals: email.toLowerCase().trim(), mode: 'insensitive' } });
  }
  if (selectedEmail) {
    orConditions.push({ email: { equals: selectedEmail.toLowerCase().trim(), mode: 'insensitive' } });
  }
  if (username) {
    orConditions.push({ kingschatId: { equals: username.toLowerCase().trim(), mode: 'insensitive' } });
    orConditions.push({ email: { startsWith: `${username.toLowerCase().trim()}@`, mode: 'insensitive' } });
  }
  if (phone) {
    const cleanPhone = phone.replace(/[^\d+]/g, '');
    if (cleanPhone.length >= 7) {
      orConditions.push({ phone: { contains: cleanPhone.slice(-8) } });
    }
  }

  if (orConditions.length === 0) return [];

  let users = await prisma.user.findMany({
    where: {
      OR: orConditions,
    },
    include: {
      credential: true,
      memberships: { include: { organization: true, group: true } },
    },
    take: 10,
  });

  if (selectedUserId) {
    const directUser = users.find(u => u.id === selectedUserId);
    if (directUser) users = [directUser];
  } else if (selectedEmail) {
    users = users.filter(u => u.email?.toLowerCase().trim() === selectedEmail.toLowerCase().trim());
  }

  if (users.length === 1 && kingschatId && !users[0].kingschatId) {
    try {
      await prisma.user.update({
        where: { id: users[0].id },
        data: { kingschatId },
      });
      users[0].kingschatId = kingschatId;
    } catch {}
  }

  return users.map(profileFromUser);
}

export async function issueTokensForProfile(profile: any): Promise<AuthTokenResult> {
  return issueTokens(profile);
}
