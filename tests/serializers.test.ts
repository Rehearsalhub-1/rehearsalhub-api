import test from 'node:test';
import assert from 'node:assert/strict';
import { formatUserProfile } from '../src/serializers/profile.serializer';
import { shapeSong, resolveAudio } from '../src/serializers/song.serializer';

test('formatUserProfile preserves adminScreens and isolates non-HQ multi-zone roles', () => {
  const user = {
    id: 'usr-1',
    email: 'singer@example.com',
    firstName: 'Usman',
    lastName: 'Jonathan',
    phone: null,
    avatarUrl: null,
    profileCompleted: true,
    memberships: [
      {
        userId: 'usr-1',
        organizationId: 'zone-001',
        role: 'MEMBER',
        status: 'ACTIVE',
        organization: { id: 'zone-001', name: 'Loveworld Singers HQ', code: 'ZONE001' },
      },
      {
        userId: 'usr-1',
        organizationId: 'zone-048',
        role: 'ZONE_ADMIN',
        status: 'ACTIVE',
        organization: { id: 'zone-048', name: 'Lagos Zone 5', code: 'ZONE048' },
      },
    ],
  };

  // In zone-001, role must stay 'member' (zone-048 admin privilege must not leak)
  const hqZoneView = formatUserProfile(user, { adminScreens: ['master_library', 'media'] }, 'zone-001');
  assert.equal(hqZoneView.role, 'member');
  assert.equal(hqZoneView.hasHqAccess, false);
  assert.deepEqual(hqZoneView.adminScreens, ['master_library', 'media']);

  // In zone-048, role resolves to 'zone_admin'
  const zone48View = formatUserProfile(user, { adminScreens: [] }, 'zone-048');
  assert.equal(zone48View.role, 'zone_admin');
  assert.equal(zone48View.zoneId, 'zone-048');
});

test('formatUserProfile grants full feature passes for HQ_ADMIN membership', () => {
  const hqUser = {
    id: 'usr-hq',
    email: 'hq@example.com',
    firstName: 'Admin',
    lastName: 'User',
    memberships: [
      {
        userId: 'usr-hq',
        organizationId: 'zone-001',
        role: 'HQ_ADMIN',
        status: 'ACTIVE',
        organization: { id: 'zone-001', name: 'Loveworld Singers HQ', code: 'ZONE001' },
      },
    ],
  };

  const formatted = formatUserProfile(hqUser, {});
  assert.equal(formatted.role, 'hq_admin');
  assert.equal(formatted.hasHqAccess, true);
  assert.equal(formatted.canAccessArchive, true);
  assert.equal(formatted.canAnnotate, true);
  assert.equal(formatted.hiddenFeatures.hideArchives, false);
});

test('resolveAudio and shapeSong extract stems, conductorDocUrl, and customParts cleanly', () => {
  const rawSong = {
    id: 'song-1',
    title: 'Glory to the Lamb',
    key: 'G',
    tempo: '120',
    lyrics: '<p>Glory to the Lamb</p>',
    solfas: 'd r m f s',
    conductor: 'Pastor John',
    audioUrls: {
      full: 'https://cdn.example.com/full.mp3',
      soprano: 'https://cdn.example.com/soprano.mp3',
      _conductorDocUrl: 'https://docs.google.com/document/d/abc123/edit',
      _customParts: ['Choir 2'],
      'Choir 2': 'https://cdn.example.com/choir2.mp3',
      _categories: ['Praise', 'Worship'],
    },
    status: 'heard',
    isMaster: true,
    rehearsalCount: 4,
    comments: JSON.stringify([{ id: 'c1', text: 'Watch modulation at bridge', author: 'Director' }]),
  };

  const audio = resolveAudio(rawSong);
  assert.equal(audio.audioUrl, 'https://cdn.example.com/full.mp3');
  assert.equal(audio.audioUrls.soprano, 'https://cdn.example.com/soprano.mp3');

  const shaped = shapeSong(rawSong);
  assert.equal(shaped.conductorDocUrl, 'https://docs.google.com/document/d/abc123/edit');
  assert.deepEqual(shaped.customParts, ['Choir 2']);
  assert.deepEqual(shaped.categories, ['Praise', 'Worship']);
  assert.equal(shaped.isHeard, true);
  assert.equal(shaped.rehearsalCount, 4);
  assert.equal(shaped.comments.length, 1);
  assert.equal(shaped.coordinatorComment, 'Watch modulation at bridge');
});

test('resolveAudio ignores internal metadata flags like unheard or zone-001 as audio URLs', () => {
  const songWithCorruptedFull = {
    id: 'song-unheard-1',
    title: 'Feel It Everywhere',
    audioFile: 'unheard',
    audioUrls: {
      full: 'unheard',
      _preLiveStatus: 'unheard',
      _liveZoneId: 'zone-001',
      _categories: ['New Christmas songs'],
      _conductorDocUrl: 'https://docs.google.com/document/d/xyz/edit',
    },
    status: 'unheard',
  };

  const resolved = resolveAudio(songWithCorruptedFull);
  assert.equal(resolved.audioUrl, '');
  assert.equal(resolved.audioUrls.full, undefined);
  assert.equal((resolved.audioUrls as any)._conductorDocUrl, 'https://docs.google.com/document/d/xyz/edit');

  const shaped = shapeSong(songWithCorruptedFull);
  assert.equal(shaped.audioFile, '');
  assert.equal(shaped.audioUrl, '');
  assert.equal(shaped.conductorDocUrl, 'https://docs.google.com/document/d/xyz/edit');

  const songWithOnlyMetaKeys = {
    id: 'song-no-audio',
    title: 'In Your Image',
    audioFile: null,
    audioUrls: {
      _preLiveStatus: 'unheard',
      _liveZoneId: 'zone-001',
    },
  };
  assert.equal(resolveAudio(songWithOnlyMetaKeys).audioUrl, '');
});

