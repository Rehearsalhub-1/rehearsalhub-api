import { canManageTenant } from '../auth/permissions';

const HQ_GEOFENCE_ZONE_IDS = new Set([
  'zone-001',
  'zone-002',
  'zone-003',
  'zone-004',
  'zone-005',
  'zone-orchestra',
  'zone-president',
  'zone-president-2',
  'zone-director',
  'zone-oftp',
  'zone-oftd',
  'zone-national',
  'zone-international',
  'zone-sa-1',
  'zone-boss',
  'hq',
  'global',
  'headquarters',
  'loveworld-singers-hq',
]);

const HQ_GEOFENCE_COMPACT = new Set(
  Array.from(HQ_GEOFENCE_ZONE_IDS).map((z) => z.replace(/[-_]/g, ''))
);

export const REMOTE_EXEMPT_USER_IDS = new Set([
  '8ILWjbl9IbgbuxBK9P23mB6pZBt1',
]);

export interface SettingRowLike {
  key: string;
  value: any;
  updatedAt?: Date | string | null;
}

/**
 * Strict HQ zone check for geofencing.
 * Unlike notification routing, empty/null zoneId returns `false` so unknown scopes
 * never silently inherit or overwrite HQ geofence state.
 */
export function isHQGeofenceZone(zoneId?: string | null): boolean {
  if (!zoneId) return false;
  const clean = String(zoneId).toLowerCase().trim();
  if (!clean) return false;
  if (HQ_GEOFENCE_ZONE_IDS.has(clean)) return true;
  return HQ_GEOFENCE_COMPACT.has(clean.replace(/[-_]/g, ''));
}

/**
 * Returns all PostgreSQL `settings.key` entries that must be written together
 * so Web Admin (`geofence_hq`) and Mobile Apps (`geofence_zone-001` / `geofence_hq`)
 * never drift out of sync again.
 */
export function getMirroredGeofenceKeys(key: string): string[] {
  const clean = String(key || '').trim();
  if (clean === 'geofence_hq' || clean === 'geofence_zone-001') {
    return ['geofence_hq', 'geofence_zone-001'];
  }
  return [clean];
}

/**
 * Candidate setting keys to query from Postgres for a given (orgId, churchId).
 */
export function getCandidateGeofenceKeys(params: {
  orgId?: string | null;
  churchId?: string | null;
}): string[] {
  const orgId = params.orgId ? String(params.orgId).trim() : '';
  const churchId = params.churchId ? String(params.churchId).trim() : '';
  const isHQ = isHQGeofenceZone(orgId);

  const raw = [
    churchId ? `geofence_${churchId}` : '',
    orgId ? `geofence_${orgId}` : '',
    isHQ ? 'geofence_hq' : '',
    isHQ ? 'geofence_zone-001' : '',
    isHQ ? 'geofence' : '',
  ].filter(Boolean);

  return Array.from(new Set(raw));
}

export function parseSettingTimestampMs(row?: SettingRowLike | null): number {
  if (!row) return 0;
  const valUpdated = row.value && typeof row.value === 'object' ? row.value.updatedAt : null;
  if (typeof valUpdated === 'number' && Number.isFinite(valUpdated)) {
    return valUpdated;
  }
  if (typeof valUpdated === 'string' && valUpdated.trim()) {
    const parsed = Date.parse(valUpdated);
    if (!Number.isNaN(parsed)) return parsed;
  }
  if (row.updatedAt instanceof Date) {
    const ms = row.updatedAt.getTime();
    if (!Number.isNaN(ms)) return ms;
  }
  if (typeof row.updatedAt === 'string' && row.updatedAt.trim()) {
    const parsed = Date.parse(row.updatedAt);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return 0;
}

function hasUsableGeofenceValue(val: any): boolean {
  if (!val || typeof val !== 'object') return false;
  if (val.latitude != null && val.longitude != null) return true;
  if (typeof val.isEnabled === 'boolean') return true;
  if (typeof val.activeEventName === 'string' && val.activeEventName.trim()) return true;
  return false;
}

/**
 * Resolves the authoritative geofence setting for a zone/church:
 * 1. Explicit church geofence (`geofence_<churchId>`) takes precedence when in church scope.
 * 2. For any HQ zone (`zone-001`, `zone-002`..`zone-005`, `zone-orchestra`, `hq`, etc.),
 *    picks the MOST RECENTLY UPDATED HQ geofence among `geofence_hq`, `geofence_zone-001`,
 *    `geofence_<orgId>`, and `geofence` (tie-breaking in favor of exact sub-zone key, then `geofence_hq`).
 * 3. For regional zones, strictly resolves ONLY `geofence_<orgId>` (never falls back to HQ).
 */
export function resolveEffectiveGeofence(params: {
  orgId?: string | null;
  churchId?: string | null;
  settings: SettingRowLike[];
}): { key: string; value: any } | null {
  const orgId = params.orgId ? String(params.orgId).trim() : '';
  const churchId = params.churchId ? String(params.churchId).trim() : '';
  const rows = Array.isArray(params.settings)
    ? params.settings.filter((r) => r && hasUsableGeofenceValue(r.value))
    : [];

  if (rows.length === 0) return null;

  if (churchId) {
    const churchKey = `geofence_${churchId}`;
    const churchMatch = rows.find((r) => r.key === churchKey);
    if (churchMatch) {
      return { key: churchMatch.key, value: churchMatch.value };
    }
  }

  if (isHQGeofenceZone(orgId)) {
    const specificOrgKey = orgId ? `geofence_${orgId}` : '';
    const priorityOrder = Array.from(
      new Set(
        [
          specificOrgKey && specificOrgKey !== 'geofence_zone-001' ? specificOrgKey : '',
          'geofence_hq',
          'geofence_zone-001',
          'geofence',
        ].filter(Boolean)
      )
    );

    const hqCandidates = rows.filter((r) => priorityOrder.includes(r.key));
    if (hqCandidates.length === 0) return null;

    hqCandidates.sort((a, b) => {
      const timeDiff = parseSettingTimestampMs(b) - parseSettingTimestampMs(a);
      if (timeDiff !== 0) return timeDiff;
      return priorityOrder.indexOf(a.key) - priorityOrder.indexOf(b.key);
    });

    return { key: hqCandidates[0].key, value: hqCandidates[0].value };
  }

  if (!orgId) return null;
  const regionalKey = `geofence_${orgId}`;
  const regionalMatch = rows.find((r) => r.key === regionalKey);
  return regionalMatch ? { key: regionalMatch.key, value: regionalMatch.value } : null;
}

export function calculateDistanceMeters(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number
): number {
  const R = 6371e3;
  const f1 = (lat1 * Math.PI) / 180;
  const f2 = (lat2 * Math.PI) / 180;
  const df = ((lat2 - lat1) * Math.PI) / 180;
  const dl = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(df / 2) * Math.sin(df / 2) +
    Math.cos(f1) * Math.cos(f2) * Math.sin(dl / 2) * Math.sin(dl / 2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  return R * c;
}

export function hasDelegatedAdminScreen(
  adminScreens: unknown,
  screenId: string
): boolean {
  if (!Array.isArray(adminScreens)) return false;
  const target = screenId.toLowerCase().trim();
  return adminScreens.some((s) => String(s || '').toLowerCase().trim() === target);
}

export function canActAsAttendanceAdmin(
  role: unknown,
  adminScreens?: unknown
): boolean {
  return canManageTenant(role) || hasDelegatedAdminScreen(adminScreens, 'attendance');
}

/**
 * Extracts embedded singer userId from QR payloads such as:
 * - `LW-ATTEND-<uid>-<timestamp>-<nonce>`
 * - `LW-MANUAL-<uid>-<timestamp>-<nonce>`
 * - JSON `{"userId":"..."}`
 */
export function parseQrTargetUserId(qrCode?: unknown): string | null {
  if (typeof qrCode !== 'string' || !qrCode.trim()) return null;
  const raw = qrCode.trim();

  if (raw.startsWith('LW-ATTEND-') || raw.startsWith('LW-MANUAL-')) {
    const parts = raw.split('-');
    if (parts.length >= 5 && /^\d{10,15}$/.test(parts[parts.length - 2])) {
      const uid = parts.slice(2, parts.length - 2).join('-').trim();
      return uid || null;
    }
    const uid = (parts[2] || '').trim();
    return uid || null;
  }

  if (raw.startsWith('{')) {
    try {
      const parsed = JSON.parse(raw);
      const uid = String(parsed?.userId || parsed?.uid || parsed?.user_id || '').trim();
      return uid || null;
    } catch {
      return null;
    }
  }

  return null;
}

export interface CheckInSecurityEvaluation {
  ok: boolean;
  status?: number;
  error?: string;
  targetUserId: string;
  callerIsAdmin: boolean;
  isPrivilegedAdminCheckIn: boolean;
  allowManualNameLookup: boolean;
  isRemoteExempt: boolean;
}

export const HQ_ALL_ZONE_IDS = Array.from(HQ_GEOFENCE_ZONE_IDS);

export function buildClockInReminderPayload(params?: {
  title?: string | null;
  message?: string | null;
  notificationId?: string | null;
  zoneId?: string | null;
  churchId?: string | null;
}) {
  const title =
    (typeof params?.title === 'string' && params.title.trim()) ||
    'Remember to Clock In';
  const body =
    (typeof params?.message === 'string' && params.message.trim()) ||
    'Remember to clock in';
  const scopeKey = params?.churchId || params?.zoneId || 'zone-001';
  const notificationId = params?.notificationId || null;

  const data = {
    notificationId,
    type: 'clockin_reminder',
    category: 'reminder',
    actionUrl: '/pages/attendance',
    screen: 'Settings',
    params: { openClockIn: true },
    zoneId: params?.zoneId || null,
    churchId: params?.churchId || null,
  };

  return {
    title,
    body,
    type: 'info' as const,
    category: 'reminder' as const,
    priority: 'high' as const,
    actionUrl: '/pages/attendance',
    data,
    push: {
      title,
      body,
      priority: 'high' as const,
      channelId: 'default',
      sound: 'default' as const,
      collapseId: `clockin_reminder_${scopeKey}`,
      tag: `clockin_reminder_${scopeKey}`,
      data,
    },
  };
}

/**
 * Evaluates identity, anti-spoofing, mock-GPS, and geofence distance constraints
 * for `POST /attendance` and `POST /attendance/check-in`.
 */
export function evaluateCheckInSecurity(params: {
  callerUserId: string;
  callerRole: unknown;
  callerAdminScreens?: unknown;
  body: Record<string, any>;
  isSessionOpen: boolean;
  geofenceValue?: any;
  resolvedTargetUserId?: string;
}): CheckInSecurityEvaluation {
  const callerUserId = String(params.callerUserId || '').trim();
  const callerIsAdmin = canActAsAttendanceAdmin(
    params.callerRole,
    params.callerAdminScreens
  );
  const body = params.body || {};

  const requestedMethod =
    typeof body.method === 'string' ? body.method.toLowerCase().trim() : '';
  const hasQrCode = typeof body.qrCode === 'string' && body.qrCode.trim().length > 0;
  const qrUserId = parseQrTargetUserId(body.qrCode);
  const explicitUserId =
    (typeof body.userId === 'string' && body.userId.trim()) ||
    (typeof body.targetUserId === 'string' && body.targetUserId.trim()) ||
    '';
  const manualSingerName =
    (typeof body.user_name === 'string' && body.user_name.trim()) ||
    (typeof body.userName === 'string' && body.userName.trim()) ||
    '';

  if (!callerIsAdmin) {
    if (requestedMethod === 'manual' || requestedMethod === 'scanner') {
      return {
        ok: false,
        status: 403,
        error: 'Forbidden: Only coordinators and admins can perform manual or scanner check-ins.',
        targetUserId: callerUserId,
        callerIsAdmin: false,
        isPrivilegedAdminCheckIn: false,
        allowManualNameLookup: false,
        isRemoteExempt: false,
      };
    }

    if (hasQrCode) {
      return {
        ok: false,
        status: 403,
        error: 'Forbidden: Only coordinators and admins can scan attendance QR codes.',
        targetUserId: callerUserId,
        callerIsAdmin: false,
        isPrivilegedAdminCheckIn: false,
        allowManualNameLookup: false,
        isRemoteExempt: false,
      };
    }

    if (explicitUserId && explicitUserId !== callerUserId) {
      return {
        ok: false,
        status: 403,
        error: 'Forbidden: You can only clock in for your own account.',
        targetUserId: callerUserId,
        callerIsAdmin: false,
        isPrivilegedAdminCheckIn: false,
        allowManualNameLookup: false,
        isRemoteExempt: false,
      };
    }
  }

  const isPrivilegedAdminCheckIn =
    callerIsAdmin &&
    (requestedMethod === 'manual' ||
      requestedMethod === 'scanner' ||
      hasQrCode ||
      (Boolean(explicitUserId) && explicitUserId !== callerUserId) ||
      (!explicitUserId && Boolean(manualSingerName)));

  const allowManualNameLookup =
    isPrivilegedAdminCheckIn && !explicitUserId && !qrUserId && Boolean(manualSingerName);

  const targetUserId = callerIsAdmin
    ? params.resolvedTargetUserId || explicitUserId || qrUserId || callerUserId
    : callerUserId;

  const isRemoteExempt =
    REMOTE_EXEMPT_USER_IDS.has(targetUserId) || isPrivilegedAdminCheckIn;

  // 1. Mock / simulated GPS rejection
  const isMockedFlag =
    body.isMocked === true ||
    body.mocked === true ||
    body.isMocked === 'true' ||
    body.mocked === 'true';

  if (!isRemoteExempt && isMockedFlag) {
    return {
      ok: false,
      status: 403,
      error: 'Simulated location or mock GPS detected. Clock-in rejected.',
      targetUserId,
      callerIsAdmin,
      isPrivilegedAdminCheckIn,
      allowManualNameLookup,
      isRemoteExempt,
    };
  }

  // 2. Closed rehearsal session check (only privileged admin scanner/manual overrides closed session)
  if (!params.isSessionOpen && !isPrivilegedAdminCheckIn) {
    return {
      ok: false,
      status: 403,
      error: 'Clock-in is currently closed for this rehearsal. Late arrivals cannot check in.',
      targetUserId,
      callerIsAdmin,
      isPrivilegedAdminCheckIn,
      allowManualNameLookup,
      isRemoteExempt,
    };
  }

  // 3. Hardware GPS geofence check
  const geoVal = params.geofenceValue;
  if (
    !isRemoteExempt &&
    geoVal &&
    typeof geoVal === 'object' &&
    geoVal.isEnabled !== false &&
    geoVal.latitude != null &&
    geoVal.longitude != null
  ) {
    const venueLat = Number(geoVal.latitude);
    const venueLon = Number(geoVal.longitude);

    if (Number.isFinite(venueLat) && Number.isFinite(venueLon)) {
      const hasLat =
        body.latitude !== undefined && body.latitude !== null && body.latitude !== '';
      const hasLon =
        body.longitude !== undefined && body.longitude !== null && body.longitude !== '';
      const userLat = hasLat ? Number(body.latitude) : NaN;
      const userLon = hasLon ? Number(body.longitude) : NaN;

      if (!Number.isFinite(userLat) || !Number.isFinite(userLon)) {
        return {
          ok: false,
          status: 400,
          error: 'Location coordinates are required to verify attendance at the rehearsal venue.',
          targetUserId,
          callerIsAdmin,
          isPrivilegedAdminCheckIn,
          allowManualNameLookup,
          isRemoteExempt,
        };
      }

      if (userLat < -90 || userLat > 90 || userLon < -180 || userLon > 180) {
        return {
          ok: false,
          status: 400,
          error: 'Invalid GPS coordinates received. Please enable high-accuracy location and try again.',
          targetUserId,
          callerIsAdmin,
          isPrivilegedAdminCheckIn,
          allowManualNameLookup,
          isRemoteExempt,
        };
      }

      if (Math.abs(userLat) < 0.0001 && Math.abs(userLon) < 0.0001) {
        return {
          ok: false,
          status: 403,
          error: 'Invalid or simulated GPS coordinates detected. Clock-in rejected.',
          targetUserId,
          callerIsAdmin,
          isPrivilegedAdminCheckIn,
          allowManualNameLookup,
          isRemoteExempt,
        };
      }

      const parsedRadius = Number(geoVal.radius);
      const allowedRadius =
        Number.isFinite(parsedRadius) && parsedRadius > 0 ? parsedRadius : 250;
      const distance = calculateDistanceMeters(userLat, userLon, venueLat, venueLon);

      if (distance > allowedRadius) {
        return {
          ok: false,
          status: 403,
          error: `You are outside the rehearsal venue (${Math.round(distance)}m away from ${geoVal.venueName || 'venue'}). Maximum allowed distance is ${Math.round(allowedRadius)}m.`,
          targetUserId,
          callerIsAdmin,
          isPrivilegedAdminCheckIn,
          allowManualNameLookup,
          isRemoteExempt,
        };
      }
    }
  }

  return {
    ok: true,
    targetUserId,
    callerIsAdmin,
    isPrivilegedAdminCheckIn,
    allowManualNameLookup,
    isRemoteExempt,
  };
}
