import { isHQRole, normalizeRole } from '../auth/permissions';

const HQ_ZONE_IDS = new Set([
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
]);

const HQ_ZONE_COMPACT = new Set(
  Array.from(HQ_ZONE_IDS).map((z) => z.replace(/[-_]/g, ''))
);

const ZONE_ADMIN_ROLES = new Set([
  'zone_admin',
  'zone_coordinator',
  'org_admin',
  'zone_leader',
  'coordinator',
  'choir_leader',
  'music_director',
  'leader',
]);

const CHURCH_ADMIN_ROLES = new Set([
  'church_coordinator',
  'church_admin',
  'subgroup_admin',
  'subgroup_coordinator',
  'subgroup_leader',
  'group_admin',
  'group_coordinator',
]);

export function isHQZoneId(zoneId?: string | null): boolean {
  if (!zoneId) return true;
  const clean = String(zoneId).toLowerCase().trim();
  if (!clean) return true;
  if (HQ_ZONE_IDS.has(clean)) return true;
  return HQ_ZONE_COMPACT.has(clean.replace(/[-_]/g, ''));
}

export function isZoneAdminRole(role: unknown): boolean {
  return ZONE_ADMIN_ROLES.has(normalizeRole(role));
}

export function isChurchAdminRole(role: unknown): boolean {
  return CHURCH_ADMIN_ROLES.has(normalizeRole(role));
}

export function hasSubmittedSongsScreen(adminScreens?: unknown): boolean {
  if (!Array.isArray(adminScreens)) return false;
  return adminScreens.some(
    (s) => String(s || '').toLowerCase().trim() === 'submitted_songs'
  );
}

/**
 * Pure tenancy check: determines whether a membership + optional delegated adminScreens
 * should receive admin notifications for a song submitted/updated in (targetZoneId, targetChurchId).
 *
 * Rules:
 * - Regular members without `'submitted_songs'` in `adminScreens` NEVER receive admin alerts.
 * - HQ zone submissions notify HQ admins + zone admins of that HQ zone + HQ members delegated `'submitted_songs'`.
 * - Regional zone submissions notify ONLY admins of THAT exact zone (plus matching church coordinators
 *   if `targetChurchId` is present, and zone members delegated `'submitted_songs'`).
 * - Admins of other regional zones NEVER receive cross-zone alerts.
 */
export function isSubmissionAdminRoleForScope(params: {
  role: unknown;
  organizationId?: string | null;
  groupId?: string | null;
  targetZoneId?: string | null;
  targetChurchId?: string | null;
  adminScreens?: unknown;
}): boolean {
  const {
    role,
    organizationId,
    groupId,
    targetZoneId,
    targetChurchId,
    adminScreens,
  } = params;

  const normRole = normalizeRole(role);
  const normOrg = String(organizationId || '').toLowerCase().trim();
  const normTargetZone = String(targetZoneId || 'zone-001').toLowerCase().trim();
  const normGroup = String(groupId || '').toLowerCase().trim();
  const normTargetChurch = String(targetChurchId || '').toLowerCase().trim();
  const hasDelegatedScreen = hasSubmittedSongsScreen(adminScreens);
  const targetIsHQ = isHQZoneId(normTargetZone);

  if (targetIsHQ) {
    if (isHQRole(normRole)) return true;
    if (normOrg && normOrg === normTargetZone && isZoneAdminRole(normRole)) return true;
    if (normOrg && isHQZoneId(normOrg) && hasDelegatedScreen) return true;
    if (normTargetChurch && normGroup && normGroup === normTargetChurch && isChurchAdminRole(normRole)) {
      return true;
    }
    return false;
  }

  // Regional zone: strictly scoped to matching organizationId
  if (!normOrg || normOrg !== normTargetZone) {
    return false;
  }

  if (isHQRole(normRole) || isZoneAdminRole(normRole)) {
    return true;
  }

  if (hasDelegatedScreen) {
    return true;
  }

  if (normTargetChurch && normGroup && normGroup === normTargetChurch && isChurchAdminRole(normRole)) {
    return true;
  }

  return false;
}

function normalizeComparable(val: unknown): string {
  if (val === undefined || val === null) return '';
  return String(val).trim();
}

/**
 * Compares incoming PATCH fields against existing song + meta to detect genuine content edits.
 * Returns human-readable labels of fields that actually changed (e.g. ['lyrics', 'audio']).
 */
export function detectSubmissionContentChanges(
  existing: Record<string, any>,
  body: Record<string, any>,
  existingMeta?: Record<string, any> | null
): string[] {
  const changed: string[] = [];

  if (body.title !== undefined && normalizeComparable(body.title) !== normalizeComparable(existing.title)) {
    changed.push('title');
  }
  if (body.lyrics !== undefined && normalizeComparable(body.lyrics) !== normalizeComparable(existing.lyrics)) {
    changed.push('lyrics');
  }
  if (body.writer !== undefined && normalizeComparable(body.writer) !== normalizeComparable(existing.writer)) {
    changed.push('writer');
  }
  if (body.leadSinger !== undefined && normalizeComparable(body.leadSinger) !== normalizeComparable(existing.leadSinger)) {
    changed.push('lead singer');
  }
  if (body.key !== undefined && normalizeComparable(body.key) !== normalizeComparable(existing.key)) {
    changed.push('key');
  }
  if (body.tempo !== undefined && normalizeComparable(body.tempo) !== normalizeComparable(existing.tempo)) {
    changed.push('tempo');
  }
  if (body.solfas !== undefined && normalizeComparable(body.solfas) !== normalizeComparable(existing.solfas)) {
    changed.push('solfas');
  }

  const incomingAudio = body.audioUrl !== undefined ? body.audioUrl : body.audioFile;
  if (incomingAudio !== undefined && normalizeComparable(incomingAudio) !== normalizeComparable(existing.audioFile)) {
    changed.push('audio');
  }

  const existingNotes = existingMeta?.notes ?? existing.notes ?? '';
  if (body.notes !== undefined && normalizeComparable(body.notes) !== normalizeComparable(existingNotes)) {
    changed.push('notes');
  }

  return changed;
}

export type SubmissionAdminEventType =
  | 'submitted'
  | 'updated_approved'
  | 'updated'
  | 'reply';

/**
 * Builds the in-app + battery-safe Expo push notification payload for scoped admins.
 * Never sets `contentAvailable: true`.
 */
export function buildSubmittedSongAdminNotification(params: {
  eventType: SubmissionAdminEventType;
  songId: string;
  songTitle: string;
  submitterName: string;
  zoneId?: string | null;
  churchId?: string | null;
  changedFields?: string[];
  replySnippet?: string;
}) {
  const {
    eventType,
    songId,
    songTitle,
    submitterName,
    zoneId,
    churchId,
    changedFields,
    replySnippet,
  } = params;

  const cleanTitle = String(songTitle || 'Untitled Song').trim();
  const cleanSubmitter = String(submitterName || 'A singer').trim();
  const fieldsText =
    Array.isArray(changedFields) && changedFields.length > 0
      ? ` (${changedFields.join(', ')})`
      : '';

  let title = 'New Song Submission';
  let body = `${cleanSubmitter} submitted "${cleanTitle}" for review.`;
  let type: 'info' | 'warning' = 'info';

  if (eventType === 'updated_approved') {
    title = 'Approved Song Updated';
    body = `${cleanSubmitter} updated approved song "${cleanTitle}"${fieldsText}.`;
    type = 'warning';
  } else if (eventType === 'updated') {
    title = 'Submitted Song Updated';
    body = `${cleanSubmitter} updated "${cleanTitle}"${fieldsText}.`;
    type = 'info';
  } else if (eventType === 'reply') {
    title = 'New Reply on Song Submission';
    const snippet = String(replySnippet || '').trim().slice(0, 120);
    body = snippet
      ? `${cleanSubmitter} on "${cleanTitle}": "${snippet}"`
      : `${cleanSubmitter} replied on "${cleanTitle}".`;
    type = 'info';
  }

  return {
    title,
    body,
    type,
    category: 'song' as const,
    priority: 'normal' as const,
    actionUrl: '/pages/admin/submitted-songs',
    push: {
      title,
      body,
      priority: 'default' as const,
      channelId: 'default',
      sound: 'default' as const,
      data: {
        type: 'submitted_song',
        action: eventType,
        category: 'song',
        songId,
        songTitle: cleanTitle,
        zoneId: zoneId || null,
        churchId: churchId || null,
        actionUrl: '/pages/admin/submitted-songs',
        screen: 'Notifications',
      },
    },
  };
}
