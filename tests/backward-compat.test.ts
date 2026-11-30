process.env.JWT_SECRET = process.env.JWT_SECRET || 'test_jwt_secret_key_for_testing_12345';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://dummy:dummy@localhost:5432/dummy';

import test from 'node:test';
import assert from 'node:assert/strict';
import * as authService from '../src/auth/auth.service';
import { formatUserProfile } from '../src/serializers/profile.serializer';
import { shapeSong } from '../src/serializers/song.serializer';

test('auth.service preserves all legacy re-exports for downstream routes', () => {
  assert.equal(typeof authService.isZonalOrHQAdminRole, 'function');
  assert.equal(typeof authService.AuthError, 'function');
  assert.equal(typeof authService.hashRefreshToken, 'function');
  assert.equal(typeof authService.verifyRefreshTokenMatch, 'function');
  assert.equal(typeof authService.tokenRole, 'function');
  assert.equal(typeof authService.profileFromUser, 'function');
  assert.equal(typeof authService.fetchAllUserMemberships, 'function');
  assert.ok(authService.ADMIN_MEMBERSHIP_ROLES instanceof Set);
});

test('formatUserProfile preserves all legacy camelCase and snake_case keys for older mobile builds', () => {
  const user = {
    id: 'u_compat_1',
    email: 'compat@example.com',
    firstName: 'Grace',
    lastName: 'Choir',
    phone: '+2348000000000',
    avatarUrl: 'https://cdn.example.com/avatar.jpg',
    kingschatId: 'kc_123',
    profileCompleted: true,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-02T00:00:00Z'),
    memberships: [
      {
        userId: 'u_compat_1',
        organizationId: 'zone-001',
        role: 'MEMBER',
        voicePart: 'Soprano',
        status: 'ACTIVE',
        organization: { id: 'zone-001', name: 'Loveworld Singers HQ', code: 'ZONE001', region: 'Headquarters' },
        group: { id: 'grp_1', name: 'Main Choir' },
      },
    ],
  };

  const out = formatUserProfile(user, {
    canSeeArchive: true,
    canAnnotate: true,
    can_access_pre_rehearsal: true,
    adminScreens: ['media'],
  });

  // Identity aliases
  assert.equal(out.id, 'u_compat_1');
  assert.equal(out.uid, 'u_compat_1');
  assert.equal(out.userId, 'u_compat_1');
  assert.equal(out.firstName, 'Grace');
  assert.equal(out.first_name, 'Grace');
  assert.equal(out.lastName, 'Choir');
  assert.equal(out.last_name, 'Choir');
  assert.equal(out.avatar, 'https://cdn.example.com/avatar.jpg');
  assert.equal(out.avatarUrl, 'https://cdn.example.com/avatar.jpg');
  assert.equal(out.profile_image_url, 'https://cdn.example.com/avatar.jpg');

  // Zone & feature pass aliases
  assert.equal(out.zoneId, 'zone-001');
  assert.equal(out.zone_id, 'zone-001');
  assert.equal(out.zoneCode, 'ZONE001');
  assert.equal(out.zone_code, 'ZONE001');
  assert.equal(out.canAccessArchive, true);
  assert.equal(out.can_access_archive, true);
  assert.equal(out.canSeeArchive, true);
  assert.equal(out.canAnnotate, true);
  assert.equal(out.can_annotate, true);
  assert.equal(out.canAccessPreRehearsal, true);
  assert.equal(out.can_access_pre_rehearsal, true);
  assert.equal(out.hiddenFeatures.hideArchives, false);
  assert.equal(out.hidden_features.hideArchives, false);
  assert.deepEqual(out.adminScreens, ['media']);
  assert.deepEqual(out.admin_screens, ['media']);
});

test('shapeSong preserves all legacy song response keys for older mobile and web clients', () => {
  const out = shapeSong({
    id: 'song_compat_1',
    title: 'Worthy Is The Lamb',
    key: 'E',
    tempo: '95',
    lyrics: 'Worthy is the Lamb',
    solfas: 'd m s',
    audioFile: 'https://cdn.example.com/worthy.mp3',
    status: 'live',
    isActive: true,
    isMaster: false,
    isMinistered: true,
    organizationId: 'zone-001',
    groupId: 'grp_1',
    programSongs: [{ order: 2, program: { id: 'prog_1', name: 'Praise Night 10', bannerImage: null } }],
    notes: 'Sing softly on verse 1',
  });

  assert.equal(out.id, 'song_compat_1');
  assert.equal(out.praiseNightId, 'prog_1');
  assert.equal(out.programId, 'prog_1');
  assert.equal(out.program, 'Praise Night 10');
  assert.equal(out.programName, 'Praise Night 10');
  assert.equal(out.audioFile, 'https://cdn.example.com/worthy.mp3');
  assert.equal(out.audioUrl, 'https://cdn.example.com/worthy.mp3');
  assert.equal(out.audioUrls?.full, 'https://cdn.example.com/worthy.mp3');
  assert.equal(out.solfa, 'd m s');
  assert.equal(out.solfas, 'd m s');
  assert.equal(out.isActive, true);
  assert.equal(out.isLive, true);
  assert.equal(out.organizationId, 'zone-001');
  assert.equal(out.zoneId, 'zone-001');
  assert.equal(out.groupId, 'grp_1');
  assert.equal(out.subGroupId, 'grp_1');
  assert.equal(out.notes, 'Sing softly on verse 1');
  assert.equal(out.coordinatorComment, 'Sing softly on verse 1');
  assert.equal(out.comments.length, 1);
});

