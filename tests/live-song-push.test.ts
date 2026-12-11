import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LIVE_SONG_PUSH_COOLDOWN_MS,
  resetLiveSongPushCooldowns,
  shouldDispatchLiveSongPush,
  buildLiveSongPushPayload,
} from '../src/services/liveSongPush.logic';

test('shouldDispatchLiveSongPush only fires on not-live -> live transitions', () => {
  resetLiveSongPushCooldowns();
  const t0 = 1_700_000_000_000;

  // Editing an already-live song must NOT re-notify
  assert.equal(
    shouldDispatchLiveSongPush({ songId: 'song-1', wasLive: true, isNowLive: true, now: t0 }),
    false
  );

  // Turning a live song OFF must NOT notify
  assert.equal(
    shouldDispatchLiveSongPush({ songId: 'song-1', wasLive: true, isNowLive: false, now: t0 }),
    false
  );

  // Regular edit on a non-live song must NOT notify
  assert.equal(
    shouldDispatchLiveSongPush({ songId: 'song-1', wasLive: false, isNowLive: false, now: t0 }),
    false
  );

  // Missing songId must NOT notify
  assert.equal(
    shouldDispatchLiveSongPush({ songId: '', wasLive: false, isNowLive: true, now: t0 }),
    false
  );

  // Genuine transition from not-live -> live MUST fire
  assert.equal(
    shouldDispatchLiveSongPush({ songId: 'song-1', wasLive: false, isNowLive: true, now: t0 }),
    true
  );
});

test('shouldDispatchLiveSongPush enforces a 5-minute per-song cooldown without blocking other songs', () => {
  resetLiveSongPushCooldowns();
  const t0 = 1_700_000_000_000;

  assert.equal(
    shouldDispatchLiveSongPush({ songId: 'song-a', wasLive: false, isNowLive: true, now: t0 }),
    true
  );

  // Rapid soundcheck re-toggle within 5 minutes is suppressed
  assert.equal(
    shouldDispatchLiveSongPush({
      songId: 'song-a',
      wasLive: false,
      isNowLive: true,
      now: t0 + LIVE_SONG_PUSH_COOLDOWN_MS - 1_000,
    }),
    false
  );

  // A different song going live immediately is NOT blocked by song-a's cooldown
  assert.equal(
    shouldDispatchLiveSongPush({
      songId: 'song-b',
      wasLive: false,
      isNowLive: true,
      now: t0 + 10_000,
    }),
    true
  );

  // Once the 5-minute cooldown expires, song-a can notify again
  assert.equal(
    shouldDispatchLiveSongPush({
      songId: 'song-a',
      wasLive: false,
      isNowLive: true,
      now: t0 + LIVE_SONG_PUSH_COOLDOWN_MS,
    }),
    true
  );
});

test('buildLiveSongPushPayload creates a battery-safe display push with Option B Player deep-link and fallback', () => {
  const payload = buildLiveSongPushPayload({
    song: {
      id: 'song-live-42',
      title: 'Worthy Is The Lamb',
      programId: 'prog-9',
      programName: 'August Praise Night',
    },
    zoneId: 'zone-001',
    churchId: null,
  });

  // Battery-safe display notification checks
  assert.equal(payload.priority, 'default');
  assert.equal(payload.channelId, 'live_songs');
  assert.equal(payload.sound, 'default');
  assert.equal(payload.collapseId, 'live_song_zone-001');
  assert.equal(payload.tag, 'live_song_zone-001');
  assert.equal('contentAvailable' in (payload as Record<string, unknown>), false);
  assert.equal('_collapseId' in (payload as Record<string, unknown>), false);

  // Title & copy
  assert.equal(payload.title, 'Now Live: Worthy Is The Lamb');
  assert.match(payload.body, /August Praise Night/);

  // Option B deep-link payload + backward-compatible fallback screen for older builds
  assert.equal(payload.data.type, 'live_song');
  assert.equal(payload.data.songId, 'song-live-42');
  assert.equal(payload.data.songTitle, 'Worthy Is The Lamb');
  assert.equal(payload.data.programId, 'prog-9');
  assert.equal(payload.data.zoneId, 'zone-001');
  assert.equal(payload.data.churchId, null);
  assert.equal(payload.data.screen, 'Rehearsal');
  assert.deepEqual(payload.data.params, { songId: 'song-live-42', fromLive: true });
});

test('buildLiveSongPushPayload scopes collapseId to churchId when church-scoped', () => {
  const payload = buildLiveSongPushPayload({
    song: { id: 'song-c1', title: 'Bless The Lord' },
    zoneId: 'zone-048',
    churchId: 'church-lekki-1',
  });

  assert.equal(payload.collapseId, 'live_song_church-lekki-1');
  assert.equal(payload.tag, 'live_song_church-lekki-1');
  assert.equal(payload.data.churchId, 'church-lekki-1');
  assert.equal(payload.data.zoneId, 'zone-048');
  assert.equal(payload.body, 'Tap to open lyrics, audio & conductor guide');
});
