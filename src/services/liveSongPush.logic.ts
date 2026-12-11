/** Per-song push cooldown to prevent soundcheck double-tap spam (5 minutes). */
export const LIVE_SONG_PUSH_COOLDOWN_MS = 5 * 60 * 1000;

const lastNotifiedAtBySong = new Map<string, number>();

export function resetLiveSongPushCooldowns(): void {
  lastNotifiedAtBySong.clear();
}

function pruneExpiredCooldowns(now: number): void {
  if (lastNotifiedAtBySong.size < 200) return;
  for (const [key, ts] of lastNotifiedAtBySong.entries()) {
    if (now - ts >= LIVE_SONG_PUSH_COOLDOWN_MS) {
      lastNotifiedAtBySong.delete(key);
    }
  }
}

/**
 * Pure guardrail check for deciding whether a live-song push should fire:
 * - Only fires on a true transition from not-live -> live (`!wasLive && isNowLive`).
 * - Enforces a per-song cooldown so accidental rapid toggles never spam singers.
 */
export function shouldDispatchLiveSongPush(params: {
  songId: string;
  wasLive: boolean;
  isNowLive: boolean;
  now?: number;
}): boolean {
  const { songId, wasLive, isNowLive } = params;
  if (!songId || wasLive || !isNowLive) return false;

  const now = params.now ?? Date.now();
  pruneExpiredCooldowns(now);

  const lastSent = lastNotifiedAtBySong.get(songId);
  if (lastSent !== undefined && now - lastSent < LIVE_SONG_PUSH_COOLDOWN_MS) {
    return false;
  }

  lastNotifiedAtBySong.set(songId, now);
  return true;
}

/**
 * Builds the standard display-only Expo push payload (no `contentAvailable: true`
 * background wake) with Option B Player deep-link data and safe fallback for older builds.
 */
export function buildLiveSongPushPayload(params: {
  song: any;
  zoneId?: string | null;
  churchId?: string | null;
}) {
  const { song, zoneId, churchId } = params;
  const songId = String(song?.id || '');
  const songTitle = String(song?.title || 'Live Song').trim();
  const programName = String(song?.programName || song?.program || '').trim();
  const programId = song?.programId || song?.praiseNightId || null;
  const scopeKey = churchId || zoneId || 'zone-001';

  return {
    title: `Now Live: ${songTitle}`,
    body: programName
      ? `${programName} • Tap to open lyrics, audio & guide`
      : 'Tap to open lyrics, audio & conductor guide',
    priority: 'default' as const,
    channelId: 'live_songs',
    collapseId: `live_song_${scopeKey}`,
    tag: `live_song_${scopeKey}`,
    sound: 'default' as const,
    data: {
      type: 'live_song',
      songId,
      songTitle,
      programId,
      programName: programName || null,
      zoneId: zoneId || null,
      churchId: churchId || null,
      // Safe fallback route for older installed builds that only check `data.screen`
      screen: 'Rehearsal',
      params: { songId, fromLive: true },
    },
  };
}
