import { isHQRole } from '../auth/permissions';
import { isZonalOrHQAdminRole } from '../auth/auth.helpers';

/**
 * Formats a Prisma `User` (with memberships) + `profile_meta_<id>` settings
 * into the canonical API response shape consumed by web and mobile clients.
 */
export function formatUserProfile(u: any, metaInput?: any, requestedZone?: any) {
  const meta: Record<string, any> =
    metaInput && typeof metaInput === 'object' && !Array.isArray(metaInput) ? metaInput : {};
  const activeMemberships = (u.memberships || []).filter((m: any) => m.status === 'ACTIVE');

  const hqMembership = activeMemberships.find((m: any) => isHQRole(m.role));
  const zoneAdminMembership = activeMemberships.find((m: any) => isZonalOrHQAdminRole(m.role));
  const primaryMembership = hqMembership || zoneAdminMembership || activeMemberships[0];

  const validRequestedZone =
    typeof requestedZone === 'string' && requestedZone !== 'all' && requestedZone !== 'global'
      ? requestedZone
      : '';
  const rawZoneLookup = validRequestedZone || meta.activeZoneId || meta.zone_code || meta.zoneCode || '';
  const preferredZoneKey = String(rawZoneLookup).trim().toLowerCase();
  const preferredZoneMembership = preferredZoneKey
    ? activeMemberships.find(
        (m: any) =>
          String(m.organizationId || '').toLowerCase() === preferredZoneKey ||
          String(m.organization?.code || '').toLowerCase() === preferredZoneKey ||
          String(m.organization?.invitationCode || '').toLowerCase() === preferredZoneKey
      )
    : null;
  const activeZoneMembership = preferredZoneMembership || primaryMembership;

  const isUserHq =
    Boolean(hqMembership) ||
    isHQRole(meta.role) ||
    Boolean(meta.hasHqAccess) ||
    Boolean(meta.has_hq_access);

  const phone = u.phone || null;
  const avatar = u.avatarUrl || null;
  const zoneCode =
    activeZoneMembership?.organization?.code ||
    activeZoneMembership?.organization?.invitationCode ||
    activeZoneMembership?.organizationId ||
    null;

  const username = meta.username || meta.alias || (u.email ? u.email.split('@')[0] : null);
  const middleName = meta.middle_name || meta.middleName || null;
  const gender = meta.gender || null;
  const birthday = meta.birthday || null;
  const region = meta.region || activeZoneMembership?.organization?.region || null;
  const church = meta.church || activeZoneMembership?.group?.name || primaryMembership?.group?.name || null;
  const designation = meta.designation || activeZoneMembership?.voicePart || primaryMembership?.voicePart || 'Member';
  const administration = isUserHq
    ? meta.administration && meta.administration !== 'Member'
      ? meta.administration
      : 'HQ Admin'
    : meta.administration ||
      (activeZoneMembership?.role === 'ADMIN' || isZonalOrHQAdminRole(activeZoneMembership?.role)
        ? 'Admin'
        : 'Member');

  const fullName = [u.firstName, u.lastName].filter(Boolean).join(' ') || u.email || 'Member';

  // Scope non-HQ multi-zone users to their active/requested zone so privileges do not leak across zones
  const resolvedRole = isUserHq
    ? 'hq_admin'
    : preferredZoneMembership
      ? (preferredZoneMembership.role || 'MEMBER').toLowerCase()
      : (meta.role || primaryMembership?.role || 'MEMBER').toLowerCase();

  const canAnnotate = isUserHq
    ? true
    : (meta.canAnnotate ?? (meta.hiddenFeatures ? !meta.hiddenFeatures.hideAnnotations : false));
  const canAccessArchive = isUserHq
    ? true
    : (meta.canSeeArchive ?? meta.canAccessArchive ?? meta.can_access_archive ?? false);
  const canAccessPreRehearsal = isUserHq
    ? true
    : (meta.can_access_pre_rehearsal ?? meta.canAccessPreRehearsal ?? false);
  const canAccessOngoing = meta.can_access_ongoing ?? meta.canAccessOngoing ?? true;

  const hiddenFeatures = {
    hideArchives: isUserHq
      ? false
      : meta.canSeeArchive !== undefined ||
          meta.canAccessArchive !== undefined ||
          meta.can_access_archive !== undefined
        ? !(meta.canSeeArchive ?? meta.canAccessArchive ?? meta.can_access_archive)
        : (meta.hiddenFeatures?.hideArchives ?? true),
    hidePreRehearsal: isUserHq
      ? false
      : meta.can_access_pre_rehearsal !== undefined || meta.canAccessPreRehearsal !== undefined
        ? !(meta.can_access_pre_rehearsal ?? meta.canAccessPreRehearsal)
        : (meta.hiddenFeatures?.hidePreRehearsal ?? true),
    hideAnnotations: isUserHq
      ? false
      : meta.canAnnotate !== undefined
        ? !meta.canAnnotate
        : (meta.hiddenFeatures?.hideAnnotations ?? true),
    hideOngoing:
      meta.can_access_ongoing !== undefined || meta.canAccessOngoing !== undefined
        ? !(meta.can_access_ongoing ?? meta.canAccessOngoing)
        : (meta.hiddenFeatures?.hideOngoing ?? false),
    hideMinisteredSongs: false,
  };

  const adminScreens = Array.isArray(meta.adminScreens)
    ? meta.adminScreens
    : Array.isArray(meta.admin_screens)
      ? meta.admin_screens
      : [];

  return {
    id: u.id,
    uid: u.id,
    userId: u.id,
    name: fullName,
    displayName: fullName,
    firstName: u.firstName,
    lastName: u.lastName,
    first_name: u.firstName,
    last_name: u.lastName,
    middle_name: middleName,
    middleName,
    email: u.email,
    username,
    alias: username,
    phone,
    phoneNumber: phone,
    phone_number: phone,
    avatar,
    avatarUrl: avatar,
    profile_image_url: avatar,
    gender,
    birthday,
    region,
    church,
    designation,
    voicePart: designation,
    voice_part: designation,
    administration,
    kingschatId: u.kingschatId,
    kingschat_id: u.kingschatId,
    profileCompleted: u.profileCompleted ?? false,
    profile_completed: u.profileCompleted ?? false,
    role: resolvedRole,
    hasHqAccess: isUserHq,
    has_hq_access: isUserHq,
    zoneCode,
    zone_code: zoneCode,
    zoneId: activeZoneMembership?.organizationId || null,
    zone_id: activeZoneMembership?.organizationId || null,
    zoneName: activeZoneMembership?.organization?.name || null,
    canAnnotate,
    can_annotate: canAnnotate,
    canAccessArchive,
    can_access_archive: canAccessArchive,
    canSeeArchive: canAccessArchive,
    canAccessPreRehearsal,
    can_access_pre_rehearsal: canAccessPreRehearsal,
    canAccessOngoing,
    can_access_ongoing: canAccessOngoing,
    hiddenFeatures,
    hidden_features: hiddenFeatures,
    expoPushToken: meta.expoPushToken || meta.expo_push_token || null,
    expo_push_token: meta.expoPushToken || meta.expo_push_token || null,
    adminScreens,
    admin_screens: adminScreens,
    memberships: activeMemberships.map((m: any) => ({
      id: `${m.userId}_${m.organizationId}`,
      organizationId: m.organizationId,
      organizationName: m.organization?.name,
      zoneId: m.organizationId,
      zone_id: m.organizationId,
      zoneName: m.organization?.name,
      zoneCode: m.organization?.code,
      role: m.role,
      voicePart: m.voicePart,
      designation: m.voicePart,
      groupId: m.groupId,
      groupName: m.group?.name,
      status: m.status,
    })),
    createdAt: u.createdAt,
    created_at: u.createdAt,
    updatedAt: u.updatedAt,
    updated_at: u.updatedAt,
  };
}

