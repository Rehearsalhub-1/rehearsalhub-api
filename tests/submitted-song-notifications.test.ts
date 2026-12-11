import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isHQZoneId,
  isSubmissionAdminRoleForScope,
  detectSubmissionContentChanges,
  buildSubmittedSongAdminNotification,
} from '../src/services/submittedSongNotifications.logic';

test('isSubmissionAdminRoleForScope notifies ONLY matching zone/HQ/church admins', () => {
  // HQ zone submission -> HQ admin gets notified, regional admin & plain member do NOT
  assert.equal(isHQZoneId('zone-001'), true);
  assert.equal(
    isSubmissionAdminRoleForScope({ role: 'HQ_ADMIN', organizationId: 'zone-001', targetZoneId: 'zone-001' }),
    true
  );
  assert.equal(
    isSubmissionAdminRoleForScope({ role: 'ZONE_ADMIN', organizationId: 'zone-048', targetZoneId: 'zone-001' }),
    false
  );
  assert.equal(
    isSubmissionAdminRoleForScope({ role: 'MEMBER', organizationId: 'zone-001', targetZoneId: 'zone-001' }),
    false
  );
  // HQ member explicitly delegated 'submitted_songs' screen DOES get notified
  assert.equal(
    isSubmissionAdminRoleForScope({
      role: 'MEMBER',
      organizationId: 'zone-001',
      targetZoneId: 'zone-001',
      adminScreens: ['submitted_songs'],
    }),
    true
  );

  // Regional zone submission (zone-048) -> ONLY zone-048 admins (and matching church coordinators)
  assert.equal(isHQZoneId('zone-048'), false);
  assert.equal(
    isSubmissionAdminRoleForScope({ role: 'ZONE_ADMIN', organizationId: 'zone-048', targetZoneId: 'zone-048' }),
    true
  );
  assert.equal(
    isSubmissionAdminRoleForScope({ role: 'ZONE_ADMIN', organizationId: 'zone-006', targetZoneId: 'zone-048' }),
    false
  );
  assert.equal(
    isSubmissionAdminRoleForScope({ role: 'HQ_ADMIN', organizationId: 'zone-001', targetZoneId: 'zone-048' }),
    false
  );
  assert.equal(
    isSubmissionAdminRoleForScope({ role: 'MEMBER', organizationId: 'zone-048', targetZoneId: 'zone-048' }),
    false
  );
  assert.equal(
    isSubmissionAdminRoleForScope({
      role: 'CHURCH_COORDINATOR',
      organizationId: 'zone-048',
      groupId: 'church-lekki',
      targetZoneId: 'zone-048',
      targetChurchId: 'church-lekki',
    }),
    true
  );
  assert.equal(
    isSubmissionAdminRoleForScope({
      role: 'CHURCH_COORDINATOR',
      organizationId: 'zone-048',
      groupId: 'church-other',
      targetZoneId: 'zone-048',
      targetChurchId: 'church-lekki',
    }),
    false
  );
});

test('detectSubmissionContentChanges identifies edited fields and ignores adminSeen/status-only patches', () => {
  const existing = {
    title: 'The Child Is God',
    lyrics: 'Verse 1',
    writer: 'Sayra',
    audioFile: 'https://r2.dev/a.mp3',
  };

  assert.deepEqual(detectSubmissionContentChanges(existing, { adminSeen: true }, { notes: 'hi' }), []);
  assert.deepEqual(detectSubmissionContentChanges(existing, { status: 'approved' }, { notes: 'hi' }), []);
  assert.deepEqual(
    detectSubmissionContentChanges(
      existing,
      { lyrics: 'Verse 1 Updated', audioUrl: 'https://r2.dev/b.mp3', notes: 'new note' },
      { notes: 'hi' }
    ),
    ['lyrics', 'audio', 'notes']
  );
});

test('buildSubmittedSongAdminNotification produces battery-safe payloads without contentAvailable', () => {
  const built = buildSubmittedSongAdminNotification({
    eventType: 'updated_approved',
    songId: 'sub-1',
    songTitle: 'Worthy Is The Lamb',
    submitterName: 'John Doe',
    zoneId: 'zone-048',
    changedFields: ['lyrics', 'audio'],
  });

  assert.equal(built.title, 'Approved Song Updated');
  assert.match(built.body, /John Doe/);
  assert.match(built.body, /lyrics, audio/);
  assert.equal(built.category, 'song');
  assert.equal(built.actionUrl, '/pages/admin/submitted-songs');
  assert.equal(built.push.priority, 'default');
  assert.equal('contentAvailable' in (built.push as Record<string, unknown>), false);
});
