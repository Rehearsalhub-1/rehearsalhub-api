import prisma from '../lib/prisma';
import { sendExpoPushToUsers } from '../routes/notifications.routes';
import {
  LIVE_SONG_PUSH_COOLDOWN_MS,
  resetLiveSongPushCooldowns,
  shouldDispatchLiveSongPush,
  buildLiveSongPushPayload,
} from './liveSongPush.logic';

export {
  LIVE_SONG_PUSH_COOLDOWN_MS,
  resetLiveSongPushCooldowns,
  shouldDispatchLiveSongPush,
  buildLiveSongPushPayload,
};

/**
 * Resolves active recipient user IDs strictly scoped to the song's church or zone,
 * excluding the administrator who triggered Go Live.
 */
async function resolveLiveSongRecipients(params: {
  zoneId?: string | null;
  churchId?: string | null;
  excludeUserId?: string | null;
}): Promise<string[]> {
  const { zoneId, churchId, excludeUserId } = params;
  const activeStatuses = ['ACTIVE', 'active'];

  let memberships: Array<{ userId: string }> = [];
  if (churchId) {
    memberships = await prisma.membership.findMany({
      where: {
        groupId: churchId,
        status: { in: activeStatuses },
      },
      select: { userId: true },
    });
  } else {
    const targetOrgId =
      zoneId && zoneId !== 'all' && zoneId !== 'global' ? zoneId : 'zone-001';
    memberships = await prisma.membership.findMany({
      where: {
        organizationId: targetOrgId,
        status: { in: activeStatuses },
      },
      select: { userId: true },
    });
  }

  const unique = new Set<string>();
  for (const m of memberships) {
    if (m.userId && m.userId !== excludeUserId) {
      unique.add(m.userId);
    }
  }
  return Array.from(unique);
}

/**
 * Fire-and-forget entry point invoked by song routes after a song update completes.
 * Never blocks the HTTP response and never wakes the mobile JS engine in the background.
 */
export function notifyLiveSongIfTransitioned(params: {
  song: any;
  wasLive: boolean;
  isNowLive: boolean;
  zoneId?: string | null;
  churchId?: string | null;
  triggeredByUserId?: string | null;
}): void {
  const songId = String(params.song?.id || '');
  if (
    !shouldDispatchLiveSongPush({
      songId,
      wasLive: params.wasLive,
      isNowLive: params.isNowLive,
    })
  ) {
    return;
  }

  const effectiveZoneId =
    params.zoneId || params.song?.organizationId || params.song?.zoneId || 'zone-001';
  const effectiveChurchId =
    params.churchId || params.song?.groupId || params.song?.subGroupId || null;

  const payload = buildLiveSongPushPayload({
    song: params.song,
    zoneId: effectiveZoneId,
    churchId: effectiveChurchId,
  });

  // Fire-and-forget dispatch so Go Live HTTP response stays instant
  void (async () => {
    try {
      const recipients = await resolveLiveSongRecipients({
        zoneId: effectiveZoneId,
        churchId: effectiveChurchId,
        excludeUserId: params.triggeredByUserId || null,
      });
      if (recipients.length === 0) return;
      await sendExpoPushToUsers(recipients, payload);
    } catch (err) {
      console.warn('[liveSongPush] Failed to dispatch live song push:', err);
    }
  })();
}
