import prisma from '../lib/prisma';
import { broadcast } from '../ws/wsServer';
import { sendExpoPushToUsers, shapeNotification } from '../routes/notifications.routes';
import {
  isHQZoneId,
  isSubmissionAdminRoleForScope,
  buildSubmittedSongAdminNotification,
  SubmissionAdminEventType,
} from './submittedSongNotifications.logic';

export {
  isHQZoneId,
  isSubmissionAdminRoleForScope,
  detectSubmissionContentChanges,
  buildSubmittedSongAdminNotification,
} from './submittedSongNotifications.logic';

const ACTIVE_STATUSES = ['ACTIVE', 'active'];

const HQ_DB_ROLES = [
  'HQ_ADMIN', 'hq_admin',
  'SUPER_ADMIN', 'super_admin',
  'ADMIN', 'admin',
  'BOSS', 'boss',
  'PRESIDENT', 'president',
  'DIRECTOR', 'director',
  'OFTP', 'oftp',
  'EXECUTIVE', 'executive',
];

/**
 * Resolves active admin user IDs scoped strictly to the submitted song's zone/church.
 * Excludes the user who performed the action.
 */
export async function resolveSubmissionAdminRecipients(params: {
  zoneId?: string | null;
  churchId?: string | null;
  excludeUserId?: string | null;
}): Promise<string[]> {
  const targetZoneId = params.zoneId || 'zone-001';
  const targetChurchId = params.churchId || null;
  const excludeUserId = params.excludeUserId || null;
  const targetIsHQ = isHQZoneId(targetZoneId);

  // Pull candidate active memberships:
  // - For HQ zones: all HQ-role memberships + all memberships in the target HQ zone (to catch delegated adminScreens)
  // - For regional zones: ONLY memberships in that exact regional zone
  const whereClause: any = targetIsHQ
    ? {
        status: { in: ACTIVE_STATUSES },
        OR: [
          { role: { in: HQ_DB_ROLES } },
          { organizationId: targetZoneId },
          { organizationId: 'zone-001' },
        ],
      }
    : {
        status: { in: ACTIVE_STATUSES },
        organizationId: targetZoneId,
      };

  const memberships = await prisma.membership.findMany({
    where: whereClause,
    select: {
      userId: true,
      role: true,
      organizationId: true,
      groupId: true,
    },
  });

  if (memberships.length === 0) return [];

  // Load delegated `adminScreens` metadata for candidate users in one batch
  const candidateUserIds = Array.from(new Set(memberships.map((m) => m.userId).filter(Boolean)));
  const metaRows = await prisma.setting.findMany({
    where: {
      key: { in: candidateUserIds.map((uid) => `profile_meta_${uid}`) },
    },
    select: { key: true, value: true },
  });

  const adminScreensByUser = new Map<string, unknown>();
  for (const row of metaRows) {
    const uid = row.key.replace(/^profile_meta_/, '');
    const val: any = row.value;
    const screens = val?.adminScreens || val?.admin_screens;
    if (Array.isArray(screens) && screens.length > 0) {
      adminScreensByUser.set(uid, screens);
    }
  }

  const adminIds = new Set<string>();
  for (const m of memberships) {
    if (!m.userId || m.userId === excludeUserId) continue;
    const eligible = isSubmissionAdminRoleForScope({
      role: m.role,
      organizationId: m.organizationId,
      groupId: m.groupId,
      targetZoneId,
      targetChurchId,
      adminScreens: adminScreensByUser.get(m.userId),
    });
    if (eligible) {
      adminIds.add(m.userId);
    }
  }

  return Array.from(adminIds);
}

/**
 * Fire-and-forget notification to ONLY the scoped admins for a submitted song event.
 * Never creates an orphaned broadcast Notification row when zero admins match.
 */
export function notifyScopedAdminsOfSubmissionEvent(params: {
  eventType: SubmissionAdminEventType;
  songId: string;
  songTitle: string;
  submitterName: string;
  senderUserId?: string | null;
  zoneId?: string | null;
  churchId?: string | null;
  changedFields?: string[];
  replySnippet?: string;
}): void {
  void (async () => {
    try {
      const targetZoneId = params.zoneId || 'zone-001';
      const adminIds = await resolveSubmissionAdminRecipients({
        zoneId: targetZoneId,
        churchId: params.churchId || null,
        excludeUserId: params.senderUserId || null,
      });

      // CRITICAL: Never create a Notification without deliveries, or GET /notifications
      // would treat it as an org-wide broadcast visible to regular members.
      if (adminIds.length === 0) return;

      const existingAdmins = await prisma.user.findMany({
        where: { id: { in: adminIds } },
        select: { id: true },
      });
      const validAdminIds = existingAdmins.map((u) => u.id);
      if (validAdminIds.length === 0) return;

      let validOrgId: string | null = null;
      if (targetZoneId && targetZoneId !== 'all' && targetZoneId !== 'global') {
        const org = await prisma.organization.findUnique({
          where: { id: targetZoneId },
          select: { id: true },
        });
        if (org) validOrgId = org.id;
      }

      let validSenderId: string | null = null;
      if (params.senderUserId) {
        const sender = await prisma.user.findUnique({
          where: { id: params.senderUserId },
          select: { id: true },
        });
        if (sender) validSenderId = sender.id;
      }

      const built = buildSubmittedSongAdminNotification({
        eventType: params.eventType,
        songId: params.songId,
        songTitle: params.songTitle,
        submitterName: params.submitterName,
        zoneId: targetZoneId,
        churchId: params.churchId || null,
        changedFields: params.changedFields,
        replySnippet: params.replySnippet,
      });

      const notifId = `notif_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const notif = await prisma.notification.create({
        data: {
          id: notifId,
          title: built.title,
          body: built.body,
          type: built.type,
          category: built.category,
          priority: built.priority,
          actionUrl: built.actionUrl,
          organizationId: validOrgId,
          senderId: validSenderId,
        },
      });

      await prisma.notificationDelivery.createMany({
        data: validAdminIds.map((uid) => ({
          id: `del_${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${uid}`,
          notificationId: notifId,
          userId: uid,
          isRead: false,
        })),
        skipDuplicates: true,
      });

      const shaped = shapeNotification(notif, false, params.submitterName);
      for (const uid of validAdminIds) {
        broadcast('notifications', uid, shaped);
      }

      await sendExpoPushToUsers(validAdminIds, {
        ...built.push,
        data: {
          ...built.push.data,
          notificationId: notifId,
        },
      });
    } catch (err) {
      console.warn('[submittedSongNotifications] Failed to notify admins:', err);
    }
  })();
}

/**
 * Privately notifies the singer who submitted a song when an admin approves, rejects, or replies.
 */
export function notifySubmitterOfSubmissionEvent(params: {
  submitterUserId?: string | null;
  senderUserId?: string | null;
  senderName?: string | null;
  organizationId?: string | null;
  songId: string;
  title: string;
  body: string;
  type: 'success' | 'warning' | 'info';
  priority?: 'normal' | 'high';
}): void {
  const { submitterUserId, senderUserId } = params;
  if (!submitterUserId || submitterUserId === senderUserId) return;

  void (async () => {
    try {
      const targetUser = await prisma.user.findUnique({
        where: { id: submitterUserId },
        select: { id: true },
      });
      if (!targetUser) return;

      let validOrgId: string | null = null;
      if (params.organizationId) {
        const org = await prisma.organization.findUnique({
          where: { id: params.organizationId },
          select: { id: true },
        });
        if (org) validOrgId = org.id;
      }

      let validSenderId: string | null = null;
      if (senderUserId) {
        const sender = await prisma.user.findUnique({
          where: { id: senderUserId },
          select: { id: true },
        });
        if (sender) validSenderId = sender.id;
      }

      const notifId = `notif_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const notif = await prisma.notification.create({
        data: {
          id: notifId,
          title: params.title,
          body: params.body,
          type: params.type,
          category: 'song',
          priority: params.priority || 'normal',
          actionUrl: '/pages/submit-song',
          organizationId: validOrgId,
          senderId: validSenderId,
        },
      });

      await prisma.notificationDelivery.create({
        data: {
          id: `del_${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${submitterUserId}`,
          notificationId: notifId,
          userId: submitterUserId,
          isRead: false,
        },
      });

      const shaped = shapeNotification(notif, false, params.senderName || 'Music Team');
      broadcast('notifications', submitterUserId, shaped);

      await sendExpoPushToUsers([submitterUserId], {
        title: params.title,
        body: params.body,
        priority: 'default',
        channelId: 'default',
        sound: 'default',
        data: {
          notificationId: notifId,
          category: 'song',
          type: 'submitted_song_update',
          songId: params.songId,
          actionUrl: '/pages/submit-song',
          screen: 'SubmitSong',
        },
      });
    } catch (err) {
      console.warn('[submittedSongNotifications] Failed to notify submitter:', err);
    }
  })();
}
