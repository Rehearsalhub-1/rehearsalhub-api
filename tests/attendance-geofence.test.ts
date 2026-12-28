import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildClockInReminderPayload,
  evaluateCheckInSecurity,
  getCandidateGeofenceKeys,
  getMirroredGeofenceKeys,
  isHQGeofenceZone,
  parseQrTargetUserId,
  resolveEffectiveGeofence,
} from '../src/services/attendanceGeofence.logic';

const NEW_HQ_GEOFENCE = {
  radius: 100,
  zoneId: 'zone-001',
  latitude: 6.763026,
  longitude: 3.429059,
  isEnabled: true,
  venueName: 'Oasis Hall',
  activeEventName: 'CHRISTMAS EVE SERVICE REHEARSALS',
  updatedAt: '2026-12-24T15:45:37.990Z',
};

const STALE_ZONE_001_GEOFENCE = {
  scope: 'zone',
  radius: 1000,
  zoneId: 'zone-001',
  latitude: 6.758073,
  longitude: 3.431576,
  isEnabled: true,
  venueName: 'Oasis Hall',
  activeEventName: 'CHRISTMAS EVE SERVICE REHEARSALS',
  updatedAt: '2026-12-09T08:34:17.817Z',
};

test('isHQGeofenceZone recognizes all HQ zones and rejects regional or empty zones', () => {
  assert.equal(isHQGeofenceZone('zone-001'), true);
  assert.equal(isHQGeofenceZone('zone-003'), true);
  assert.equal(isHQGeofenceZone('zone-orchestra'), true);
  assert.equal(isHQGeofenceZone('zone-president-2'), true);
  assert.equal(isHQGeofenceZone('hq'), true);
  assert.equal(isHQGeofenceZone('loveworld-singers-hq'), true);

  assert.equal(isHQGeofenceZone('zone-048'), false);
  assert.equal(isHQGeofenceZone('ce-lagos-zone-2'), false);
  assert.equal(isHQGeofenceZone(''), false);
  assert.equal(isHQGeofenceZone(null), false);
  assert.equal(isHQGeofenceZone(undefined), false);
});

test('getMirroredGeofenceKeys mirrors geofence_hq and geofence_zone-001 bidirectionally', () => {
  assert.deepEqual(getMirroredGeofenceKeys('geofence_hq'), [
    'geofence_hq',
    'geofence_zone-001',
  ]);
  assert.deepEqual(getMirroredGeofenceKeys('geofence_zone-001'), [
    'geofence_hq',
    'geofence_zone-001',
  ]);
  assert.deepEqual(getMirroredGeofenceKeys('geofence_zone-048'), [
    'geofence_zone-048',
  ]);
});

test('resolveEffectiveGeofence picks fresh geofence_hq (100m) over stale geofence_zone-001 (1000m) for HQ zones', () => {
  const settings = [
    { key: 'geofence_zone-001', value: STALE_ZONE_001_GEOFENCE },
    { key: 'geofence_hq', value: NEW_HQ_GEOFENCE },
  ];

  for (const hqZone of ['zone-001', 'zone-002', 'zone-orchestra', 'hq']) {
    const resolved = resolveEffectiveGeofence({ orgId: hqZone, settings });
    assert.ok(resolved, `expected geofence for ${hqZone}`);
    assert.equal(resolved.key, 'geofence_hq');
    assert.equal(resolved.value.radius, 100);
    assert.equal(resolved.value.latitude, 6.763026);
  }
});

test('resolveEffectiveGeofence isolates regional zones from HQ geofence and prioritizes church geofence', () => {
  const regionalGeofence = {
    radius: 150,
    zoneId: 'zone-048',
    latitude: 6.5244,
    longitude: 3.3792,
    isEnabled: true,
    venueName: 'Zonal Auditorium',
    updatedAt: '2026-12-20T10:00:00.000Z',
  };
  const churchGeofence = {
    radius: 80,
    churchId: 'grp_church_1',
    latitude: 6.6018,
    longitude: 3.3515,
    isEnabled: true,
    venueName: 'Ikeja Church Hall',
    updatedAt: '2026-12-21T10:00:00.000Z',
  };

  // Regional zone without its own setting never inherits HQ geofence
  const unconfiguredRegional = resolveEffectiveGeofence({
    orgId: 'zone-099',
    settings: [{ key: 'geofence_hq', value: NEW_HQ_GEOFENCE }],
  });
  assert.equal(unconfiguredRegional, null);

  // Regional zone with its own setting resolves its exact setting
  const configuredRegional = resolveEffectiveGeofence({
    orgId: 'zone-048',
    settings: [
      { key: 'geofence_hq', value: NEW_HQ_GEOFENCE },
      { key: 'geofence_zone-048', value: regionalGeofence },
    ],
  });
  assert.equal(configuredRegional?.key, 'geofence_zone-048');
  assert.equal(configuredRegional?.value.radius, 150);

  // Church geofence takes priority when churchId is active
  const churchResolved = resolveEffectiveGeofence({
    orgId: 'zone-048',
    churchId: 'grp_church_1',
    settings: [
      { key: 'geofence_zone-048', value: regionalGeofence },
      { key: 'geofence_grp_church_1', value: churchGeofence },
    ],
  });
  assert.equal(churchResolved?.key, 'geofence_grp_church_1');
  assert.equal(churchResolved?.value.radius, 80);

  // Candidate keys include HQ fallbacks only for HQ zones
  assert.ok(getCandidateGeofenceKeys({ orgId: 'zone-orchestra' }).includes('geofence_hq'));
  assert.equal(getCandidateGeofenceKeys({ orgId: 'zone-048' }).includes('geofence_hq'), false);
});

test('evaluateCheckInSecurity allows singer inside 100m venue and blocks singer 615m away at old pin', () => {
  // Inside Oasis Hall (~15m away)
  const inside = evaluateCheckInSecurity({
    callerUserId: 'singer_1',
    callerRole: 'member',
    body: {
      userId: 'singer_1',
      userName: 'Grace Singer',
      latitude: 6.7631,
      longitude: 3.4291,
      isMocked: false,
    },
    isSessionOpen: true,
    geofenceValue: NEW_HQ_GEOFENCE,
  });
  assert.equal(inside.ok, true);
  assert.equal(inside.targetUserId, 'singer_1');

  // At old Dec 9 pin (~615m away) — previously slipped through stale 1000m geofence_zone-001!
  const outside = evaluateCheckInSecurity({
    callerUserId: 'singer_2',
    callerRole: 'member',
    body: {
      userId: 'singer_2',
      userName: 'Distant Singer',
      latitude: 6.758073,
      longitude: 3.431576,
      isMocked: false,
    },
    isSessionOpen: true,
    geofenceValue: NEW_HQ_GEOFENCE,
  });
  assert.equal(outside.ok, false);
  assert.equal(outside.status, 403);
  assert.match(outside.error || '', /outside the rehearsal venue/i);
});

test('evaluateCheckInSecurity blocks mock GPS, missing GPS, (0,0) fake coords, and non-admin spoofing', () => {
  // Mock GPS app
  const mocked = evaluateCheckInSecurity({
    callerUserId: 'singer_1',
    callerRole: 'member',
    body: {
      latitude: 6.763026,
      longitude: 3.429059,
      isMocked: true,
    },
    isSessionOpen: true,
    geofenceValue: NEW_HQ_GEOFENCE,
  });
  assert.equal(mocked.ok, false);
  assert.equal(mocked.status, 403);
  assert.match(mocked.error || '', /mock GPS/i);

  // Missing GPS coordinates (e.g. direct API call or VPN-only without GPS)
  const noCoords = evaluateCheckInSecurity({
    callerUserId: 'singer_1',
    callerRole: 'member',
    body: { userId: 'singer_1' },
    isSessionOpen: true,
    geofenceValue: NEW_HQ_GEOFENCE,
  });
  assert.equal(noCoords.ok, false);
  assert.equal(noCoords.status, 400);

  // Null Island (0, 0) spoofed coordinates
  const nullIsland = evaluateCheckInSecurity({
    callerUserId: 'singer_1',
    callerRole: 'member',
    body: { latitude: 0, longitude: 0 },
    isSessionOpen: true,
    geofenceValue: NEW_HQ_GEOFENCE,
  });
  assert.equal(nullIsland.ok, false);
  assert.equal(nullIsland.status, 403);

  // Regular member spoofing method: 'manual' or 'scanner' to bypass geofence
  const spoofManual = evaluateCheckInSecurity({
    callerUserId: 'singer_1',
    callerRole: 'member',
    body: { method: 'manual', userId: 'singer_1' },
    isSessionOpen: true,
    geofenceValue: NEW_HQ_GEOFENCE,
  });
  assert.equal(spoofManual.ok, false);
  assert.equal(spoofManual.status, 403);

  // Regular member trying to clock in another user
  const spoofOtherUser = evaluateCheckInSecurity({
    callerUserId: 'singer_1',
    callerRole: 'member',
    body: {
      userId: 'singer_friend',
      latitude: 6.763026,
      longitude: 3.429059,
    },
    isSessionOpen: true,
    geofenceValue: NEW_HQ_GEOFENCE,
  });
  assert.equal(spoofOtherUser.ok, false);
  assert.equal(spoofOtherUser.status, 403);
});

test('evaluateCheckInSecurity permits verified admin QR scanner and manual check-ins', () => {
  const qrToken = 'LW-ATTEND-user_abc_123-1797937342108-x9k2';
  assert.equal(parseQrTargetUserId(qrToken), 'user_abc_123');

  // Web QR scanner payload (qrCode only, no method or coordinates)
  const adminQrScan = evaluateCheckInSecurity({
    callerUserId: 'coord_1',
    callerRole: 'zone_coordinator',
    body: {
      qrCode: qrToken,
      eventName: 'Rehearsal',
    },
    isSessionOpen: false,
    geofenceValue: NEW_HQ_GEOFENCE,
  });
  assert.equal(adminQrScan.ok, true);
  assert.equal(adminQrScan.isPrivilegedAdminCheckIn, true);
  assert.equal(adminQrScan.targetUserId, 'user_abc_123');

  // Delegated attendance screen member performing manual check-in
  const delegatedAdminManual = evaluateCheckInSecurity({
    callerUserId: 'helper_1',
    callerRole: 'member',
    callerAdminScreens: ['attendance'],
    body: {
      user_name: 'David Adeyemi',
      method: 'manual',
    },
    isSessionOpen: true,
    geofenceValue: NEW_HQ_GEOFENCE,
  });
  assert.equal(delegatedAdminManual.ok, true);
  assert.equal(delegatedAdminManual.allowManualNameLookup, true);
});

test('buildClockInReminderPayload defaults to "Remember to clock in" and deep-links to Settings clock-in', () => {
  const reminder = buildClockInReminderPayload({
    notificationId: 'notif_123',
    zoneId: 'zone-001',
  });
  assert.equal(reminder.title, 'Remember to Clock In');
  assert.equal(reminder.body, 'Remember to clock in');
  assert.equal(reminder.push.priority, 'high');
  assert.equal(reminder.push.data.screen, 'Settings');
  assert.equal(reminder.push.data.params.openClockIn, true);
});

