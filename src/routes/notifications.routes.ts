import { Router, Request, Response } from 'express';
import prisma from '../lib/prisma';
import { requireAuth, requireTenantAdmin } from '../auth/auth.middleware';
import { broadcast, broadcastToUsers } from '../ws/wsServer';

const router = Router();
const ACTIVE_STATUSES = ['ACTIVE', 'active'];

function resolveSenderName(sender: any, fallback = 'System'): string {
  if (!sender) return fallback;
  const full = [sender.firstName || sender.first_name, sender.lastName || sender.last_name]
    .filter(Boolean)
    .join(' ')
    .trim();
  return full || sender.name || sender.email || fallback;
}

export function shapeNotification(n: any, isRead = false, senderNameOverride?: string) {
  const senderName =
    senderNameOverride ||
    (n.sender ? resolveSenderName(n.sender, 'Admin') : null) ||
    n.senderName ||
    n.sender_name ||
    'System';
  const createdAt = n.createdAt || n.created_at || new Date().toISOString();
  const actionUrl = n.actionUrl || n.action_url || null;
  const orgId = n.organizationId || n.zoneId || null;

  return {
    id: n.id,
    title: n.title,
    message: n.body ?? n.message ?? '',
    body: n.body ?? n.message ?? '',
    type: n.type || 'info',
    category: n.category || 'general',
    priority: n.priority || 'normal',
    actionUrl,
    action_url: actionUrl,
    organizationId: orgId,
    zoneId: orgId,
    senderId: n.senderId || null,
    sender_id: n.senderId || null,
    senderName,
    sender_name: senderName,
    isRead: Boolean(isRead),
    is_read: Boolean(isRead),
    read: Boolean(isRead),
    createdAt,
    created_at: createdAt,
  };
}

/** GET /notifications — Get notifications for current user */
router.get('/', requireAuth, async (req: Request, res: Response) => {
  try {
    // Prevent OS/HTTP ETag caching so read/unread state updates reflect immediately on Home bell dot
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    const auth = res.locals.auth;
    const userId = auth.userId as string;
    const effectiveOrgId = req.tenant?.effectiveZoneId || auth.zoneId || 'zone-001';

    // Load user's dismissed & broadcast-read notification IDs (persisted in profile_meta without schema changes)
    const metaRow = await prisma.setting
      .findUnique({ where: { key: `profile_meta_${userId}` } })
      .catch(() => null);
    const metaVal: any = metaRow?.value && typeof metaRow.value === 'object' ? metaRow.value : {};
    const dismissedSet = new Set<string>(
      Array.isArray(metaVal.dismissedNotificationIds)
        ? metaVal.dismissedNotificationIds.map(String)
        : []
    );
    const readBroadcastSet = new Set<string>(
      Array.isArray(metaVal.readBroadcastIds)
        ? metaVal.readBroadcastIds.map(String)
        : []
    );

    const notSelfSenderFilter = {
      OR: [{ senderId: null }, { senderId: { not: userId } }],
    };

    // 1. Fetch direct deliveries for this user (exclude notifications sent by oneself,
    // while keeping system notifications where senderId IS NULL)
    const directDeliveries = await prisma.notificationDelivery.findMany({
      where: {
        userId,
        notification: notSelfSenderFilter,
      },
      include: {
        notification: {
          include: {
            sender: { select: { firstName: true, lastName: true, email: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
      take: 60,
    });

    const directNotifIds = new Set(directDeliveries.map((d) => d.notificationId));

    // 2. Fetch organization broadcasts (global 'zone-001' or tenant-specific)
    // Exclude notifications targeted directly to specific individuals (deliveries is not empty)
    // and exclude notifications initiated by oneself or belonging to chat/call signaling
    const EXCLUDED_BROADCAST_CATEGORIES = ['call', 'call_ring', 'call_end', 'call_reject', 'chat', 'message'];

    const broadcasts = await prisma.notification.findMany({
      where: {
        AND: [
          {
            OR: [
              { organizationId: effectiveOrgId },
              { organizationId: 'zone-001' },
              { organizationId: null },
            ],
          },
          notSelfSenderFilter,
          { category: { notIn: EXCLUDED_BROADCAST_CATEGORIES } },
          ...(directNotifIds.size > 0 ? [{ id: { notIn: Array.from(directNotifIds) } }] : []),
          { deliveries: { none: {} } },
        ],
      },
      include: {
        sender: { select: { firstName: true, lastName: true, email: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    });

    const result: any[] = [];

    for (const d of directDeliveries) {
      if (d.notification && !dismissedSet.has(d.notification.id)) {
        result.push(shapeNotification(d.notification, d.isRead));
      }
    }

    for (const b of broadcasts) {
      if (!dismissedSet.has(b.id)) {
        result.push(shapeNotification(b, readBroadcastSet.has(b.id)));
      }
    }

    result.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

    res.json({ success: true, count: result.length, data: result });
  } catch (err) {
    console.error('[notifications:get]', err);
    res.status(500).json({ success: false, error: 'Failed to load notifications' });
  }
});

/** Helper to dispatch Expo push notifications to a set of user IDs */
export async function sendExpoPushToUsers(
  userIds: string[],
  payload: {
    title: string;
    body: string;
    data?: Record<string, any>;
    priority?: 'default' | 'normal' | 'high';
    channelId?: string;
    collapseId?: string;
    tag?: string;
    sound?: 'default' | null;
  }
) {
  if (!userIds.length) return;
  try {
    const metaKeys = userIds.map((id) => `profile_meta_${id}`);
    const settings = await prisma.setting.findMany({
      where: { key: { in: metaKeys } },
    });

    const pushMessages: any[] = [];
    const seenTokens = new Set<string>();
    for (const s of settings) {
      const val: any = s.value;
      const token = val?.expoPushToken || val?.expo_push_token;
      if (token && typeof token === 'string' && token.startsWith('ExponentPushToken') && !seenTokens.has(token)) {
        seenTokens.add(token);
        const msg: Record<string, any> = {
          to: token,
          sound: payload.sound === undefined ? 'default' : payload.sound,
          title: payload.title || 'Loveworld Singers Notification',
          body: payload.body || '',
          data: payload.data || {},
        };
        if (payload.priority) msg.priority = payload.priority;
        if (payload.channelId) msg.channelId = payload.channelId;
        if (payload.collapseId) msg.collapseId = payload.collapseId;
        if (payload.tag) msg.tag = payload.tag;
        pushMessages.push(msg);
      }
    }

    if (pushMessages.length > 0) {
      for (let i = 0; i < pushMessages.length; i += 100) {
        const chunk = pushMessages.slice(i, i + 100);
        try {
          const resp = await fetch('https://exp.host/--/api/v2/push/send', {
            method: 'POST',
            headers: {
              Accept: 'application/json',
              'Accept-encoding': 'gzip, deflate',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(chunk),
          });
          if (!resp.ok) {
            const errText = await resp.text().catch(() => '');
            console.warn(`[ExpoPush] HTTP ${resp.status}: ${errText.slice(0, 300)}`);
          } else {
            const json: any = await resp.json().catch(() => null);
            if (Array.isArray(json?.data)) {
              const failed = json.data.filter((t: any) => t?.status === 'error');
              if (failed.length > 0) {
                console.warn(
                  `[ExpoPush] ${failed.length}/${chunk.length} push ticket(s) failed:`,
                  failed.slice(0, 3).map((f: any) => f.message || f.details?.error)
                );
              }
            }
          }
        } catch (err) {
          console.warn('[ExpoPush] Dispatch chunk failed:', err);
        }
      }
    }
  } catch (pushErr) {
    console.warn('[sendExpoPushToUsers]', pushErr);
  }
}

/** POST /notifications & POST /notifications/broadcast — Broadcast / Send notification */
const handleCreateNotification = async (req: Request, res: Response) => {
  try {
    const auth = res.locals.auth;
    const {
      title,
      body,
      message,
      type = 'info',
      category = 'general',
      priority = 'normal',
      actionUrl,
      targetUserId,
      userId: bodyUserId,
      targetEmail,
      email: bodyEmail,
      targetOrgId,
      zoneId: bodyZoneId,
      targetChurchId,
      churchId: bodyChurchId,
      subGroupId: bodySubGroupId,
      groupId,
      targetAudience,
      target_audience,
    } = req.body;

    const text = (body || message || title || '').trim();
    if (!text) {
      return res.status(400).json({ success: false, error: 'Notification message is required' });
    }

    const effectiveAudience = targetAudience || target_audience;
    const resolvedEmail = (targetEmail || bodyEmail || '').trim().toLowerCase();
    let resolvedTargetUserId: string | null = targetUserId || bodyUserId || null;

    if (!resolvedTargetUserId && (effectiveAudience === 'individual' || resolvedEmail)) {
      if (!resolvedEmail) {
        return res.status(400).json({ success: false, error: 'Recipient email or user ID is required' });
      }
      const matchedUser = await prisma.user.findFirst({
        where: { email: { equals: resolvedEmail, mode: 'insensitive' } },
        select: { id: true },
      });
      if (!matchedUser) {
        return res.status(404).json({ success: false, error: `No singer found with email "${resolvedEmail}".` });
      }
      resolvedTargetUserId = matchedUser.id;
    }

    const resolvedChurchId =
      targetChurchId ||
      bodyChurchId ||
      bodySubGroupId ||
      groupId ||
      (effectiveAudience === 'church' ? targetOrgId : undefined) ||
      null;

    const candidateOrgId =
      (!resolvedChurchId && (targetOrgId || bodyZoneId))
        ? (targetOrgId || bodyZoneId)
        : (req.tenant?.effectiveZoneId || auth.zoneId || 'zone-001');

    // Validate foreign keys to avoid P2003 constraint violations
    let validOrgId: string | null = null;
    if (candidateOrgId && candidateOrgId !== 'global' && candidateOrgId !== 'all') {
      const org = await prisma.organization.findUnique({ where: { id: candidateOrgId }, select: { id: true } });
      if (org) validOrgId = org.id;
    }

    let validSenderId: string | null = null;
    let senderName = 'Admin';
    const sId = auth.userId || auth.id;
    if (sId) {
      const sUser = await prisma.user.findUnique({
        where: { id: sId },
        select: { id: true, firstName: true, lastName: true, email: true },
      });
      if (sUser) {
        validSenderId = sUser.id;
        senderName = resolveSenderName(sUser, 'Admin');
      }
    }

    const notifId = `notif_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    let recipientUserIds: string[] = [];
    let scopeChannel: string | null = null;

    if (resolvedTargetUserId) {
      const targetUser = await prisma.user.findUnique({ where: { id: resolvedTargetUserId }, select: { id: true } });
      if (!targetUser) {
        return res.status(404).json({ success: false, error: 'Recipient user not found' });
      }
      recipientUserIds = [targetUser.id];
    } else if (resolvedChurchId) {
      const churchMembers = await prisma.membership.findMany({
        where: {
          groupId: resolvedChurchId,
          status: { in: ACTIVE_STATUSES },
        },
        select: { userId: true },
      });
      recipientUserIds = Array.from(new Set(churchMembers.map((m) => m.userId)));
      scopeChannel = `church_${resolvedChurchId}`;
    } else if (validOrgId && effectiveAudience !== 'all' && candidateOrgId !== 'global' && candidateOrgId !== 'all') {
      const zoneMembers = await prisma.membership.findMany({
        where: {
          organizationId: validOrgId,
          status: { in: ACTIVE_STATUSES },
        },
        select: { userId: true },
      });
      recipientUserIds = Array.from(new Set(zoneMembers.map((m) => m.userId)));
      scopeChannel = validOrgId;
    } else {
      // Global / HQ all-singers broadcast
      const allMembers = await prisma.membership.findMany({
        where: { status: { in: ACTIVE_STATUSES } },
        select: { userId: true },
        distinct: ['userId'],
      });
      recipientUserIds = allMembers.map((m) => m.userId);
      scopeChannel = validOrgId || 'global';
    }

    // Exclude sender from recipients so they don't receive their own broadcast
    if (!resolvedTargetUserId && sId) {
      recipientUserIds = recipientUserIds.filter((uid) => uid && uid !== sId);
    }

    // Verify recipient user IDs exist in prisma.user to prevent FK constraint violations
    let validRecipientIds: string[] = [];
    if (recipientUserIds.length > 0) {
      const existingUsers = await prisma.user.findMany({
        where: { id: { in: recipientUserIds } },
        select: { id: true },
      });
      validRecipientIds = existingUsers.map((u) => u.id);
    }

    const notif = await prisma.notification.create({
      data: {
        id: notifId,
        title: title || 'Notification',
        body: text,
        type,
        category,
        priority,
        actionUrl: actionUrl || null,
        organizationId: validOrgId,
        senderId: validSenderId,
      },
    });

    if (validRecipientIds.length > 0) {
      try {
        await prisma.notificationDelivery.createMany({
          data: validRecipientIds.map((uid) => ({
            id: `del_${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${uid}`,
            notificationId: notifId,
            userId: uid,
            isRead: false,
          })),
          skipDuplicates: true,
        });
      } catch (delErr) {
        console.warn('[notifications:createManyDeliveries]', delErr);
      }
    }

    const isClockInNotice =
      /\bclock[\s-]?in\b/i.test(`${title || ''} ${text}`) ||
      (typeof actionUrl === 'string' && actionUrl.includes('attendance'));

    const pushData = {
      notificationId: notifId,
      category,
      type: isClockInNotice ? 'clockin_reminder' : type,
      actionUrl: actionUrl || (isClockInNotice ? '/pages/attendance' : null),
      screen: isClockInNotice ? 'Settings' : 'Notifications',
      ...(isClockInNotice ? { params: { openClockIn: true } } : {}),
    };

    const shaped = {
      ...shapeNotification(notif, false, senderName),
      data: pushData,
    };
    if (scopeChannel) {
      broadcast('notifications', scopeChannel, shaped);
    }
    if (validRecipientIds.length > 0) {
      broadcastToUsers('notifications', validRecipientIds, shaped);

      sendExpoPushToUsers(validRecipientIds, {
        title: title || 'Notification',
        body: text,
        priority: priority === 'high' || isClockInNotice ? 'high' : 'default',
        channelId: 'default',
        sound: 'default',
        data: pushData,
      }).catch((e) => console.warn('[ExpoPush:broadcast]', e));
    }

    res.status(201).json({ success: true, data: shaped, recipientCount: validRecipientIds.length });
  } catch (err) {
    console.error('[notifications:create]', err);
    res.status(500).json({ success: false, error: 'Failed to create notification' });
  }
};

router.post('/', requireAuth, requireTenantAdmin, handleCreateNotification);
router.post('/broadcast', requireAuth, requireTenantAdmin, handleCreateNotification);

/** GET /notifications/sent — List admin-composed announcements sent by this admin.
 *  Excludes call signals, chat messages, and system noise. */
router.get('/sent', requireAuth, requireTenantAdmin, async (req: Request, res: Response) => {
  try {
    const auth = res.locals.auth;
    const adminId = auth.userId || auth.id;

    const ADMIN_CATEGORIES = ['rehearsal', 'announcement', 'reminder', 'admin', 'general', 'praise_night', 'system'];
    const EXCLUDED_CATEGORIES = ['call', 'call_ring', 'call_end', 'call_reject', 'chat', 'message'];

    const notifs = await prisma.notification.findMany({
      where: {
        senderId: adminId,
        category: {
          in: ADMIN_CATEGORIES,
          notIn: EXCLUDED_CATEGORIES,
        },
        title: { not: '' },
      },
      orderBy: { createdAt: 'desc' },
      take: 100,
      include: {
        sender: { select: { firstName: true, lastName: true, email: true } },
        deliveries: {
          select: { id: true, userId: true, isRead: true },
        },
      },
    });

    const data = notifs.map((n) => ({
      ...shapeNotification(n, false),
      recipientCount: (n as any).deliveries?.length ?? 0,
      readCount: ((n as any).deliveries ?? []).filter((d: any) => d.isRead).length,
    }));

    res.json({ success: true, count: data.length, data });
  } catch (err) {
    console.error('[notifications:sent]', err);
    res.status(500).json({ success: false, error: 'Failed to load sent notifications' });
  }
});

/** POST /notifications/send — Dispatch peer-to-peer / system push & websocket notifications */
router.post('/send', requireAuth, async (req: Request, res: Response) => {
  try {
    const auth = res.locals.auth;
    const { recipientIds, title, body, data } = req.body;
    const userIds: string[] = Array.isArray(recipientIds) ? recipientIds : [recipientIds].filter(Boolean);
    if (!userIds.length) {
      return res.status(400).json({ success: false, error: 'recipientIds are required' });
    }

    const isCallPush = !!(
      data?.callId ||
      data?.type === 'call' ||
      data?.screen === 'Call' ||
      data?.screen === 'IncomingCall'
    );
    const isLegacyChatPush =
      !isCallPush && (data?.type === 'chat' || data?.screen === 'ChatRoom');
    if (isLegacyChatPush) {
      // Server-side POST /chats/:chatId/messages now owns WhatsApp-style chat push delivery.
      // Acknowledge legacy mobile client chat-push requests without duplicating pushes or
      // cluttering the main Bell Notifications inbox.
      return res.json({ success: true, count: userIds.length, deduplicated: true });
    }

    const nowIso = new Date().toISOString();

    // 1. Broadcast real-time websocket event to each recipient
    for (const uid of userIds) {
      broadcast('notifications', uid, {
        id: `notif_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        title,
        body,
        message: body,
        data,
        isRead: false,
        is_read: false,
        createdAt: nowIso,
        created_at: nowIso,
      });
      if (data?.type === 'call' || data?.screen === 'Call' || data?.callId) {
        broadcast('calls', uid, {
          type: 'incoming_call',
          call: {
            id: data?.callId,
            callerName: data?.senderName || title,
            callerAvatar: data?.senderAvatar,
            type: data?.callType || 'voice',
            chatId: data?.chatId,
            roomId: data?.callId,
          },
        });
      }
    }

    // 2. Fetch Expo push tokens from settings table and dispatch to Expo Push API (chunked by 100)
    try {
      const metaKeys = userIds.map((id) => `profile_meta_${id}`);
      const settings = await prisma.setting.findMany({
        where: { key: { in: metaKeys } },
      });

      const isCallPush = !!(data?.callId || data?.type === 'call' || data?.screen === 'Call');
      const pushMessages: any[] = [];
      const seenTokens = new Set<string>();
      for (const s of settings) {
        const val: any = s.value;
        const token = val?.expoPushToken || val?.expo_push_token;
        if (token && typeof token === 'string' && token.startsWith('ExponentPushToken') && !seenTokens.has(token)) {
          seenTokens.add(token);
          if (isCallPush) {
            pushMessages.push({
              to: token,
              sound: 'default',
              title: title || 'Incoming Call',
              body: body || 'Someone is calling you.',
              priority: 'high',
              channelId: 'incoming_calls',
              categoryId: 'incoming_call',
              contentAvailable: true,
              data: {
                ...(data || {}),
                type: data?.type || 'call',
                callId: data?.callId,
                callType: data?.callType || 'voice',
                callerName: data?.senderName || title || 'Unknown',
                callerAvatar: data?.senderAvatar || '',
                chatId: data?.chatId || '',
                screen: 'IncomingCall',
              },
            });
          } else {
            pushMessages.push({
              to: token,
              sound: 'default',
              title: title || 'New Notification',
              body: body || '',
              priority: 'default',
              channelId: 'default',
              data: data || {},
            });
          }
        }
      }

      if (pushMessages.length > 0) {
        for (let i = 0; i < pushMessages.length; i += 100) {
          const chunk = pushMessages.slice(i, i + 100);
          fetch('https://exp.host/--/api/v2/push/send', {
            method: 'POST',
            headers: {
              Accept: 'application/json',
              'Accept-encoding': 'gzip, deflate',
              'Content-Type': 'application/json',
            },
            body: JSON.stringify(chunk),
          }).catch((err) => console.warn('[ExpoPush] Dispatch failed:', err));
        }
      }
    } catch (pushErr) {
      console.warn('[notifications:send:expo]', pushErr);
    }

    // 3. Persist notification and delivery records for user inboxes
    const isCallSignaling = data?.type === 'call_ring' || data?.type === 'call_end' || data?.type === 'call_reject';
    if (!isCallSignaling) {
      try {
        const recipientUids = userIds.filter((uid) => uid && uid !== auth.userId);
        if (recipientUids.length > 0) {
          const existingUsers = await prisma.user.findMany({
            where: { id: { in: recipientUids } },
            select: { id: true },
          });
          const validIds = existingUsers.map((u) => u.id);

          if (validIds.length > 0) {
            const notifId = `notif_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
            const category = data?.category || (data?.type === 'call' ? 'call' : (data?.chatId ? 'chat' : 'general'));
            const actionUrl = data?.actionUrl || (data?.chatId ? `chat/${data.chatId}` : null);

            await prisma.notification.create({
              data: {
                id: notifId,
                title: title || 'New Notification',
                body: body || '',
                type: data?.type || 'info',
                category,
                actionUrl,
                organizationId: req.tenant?.effectiveZoneId || 'zone-001',
                senderId: auth.userId,
              },
            });

            await prisma.notificationDelivery.createMany({
              data: validIds.map((uid) => ({
                id: `del_${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${uid}`,
                notificationId: notifId,
                userId: uid,
                isRead: false,
              })),
              skipDuplicates: true,
            }).catch(() => {});
          }
        }
      } catch (dbErr) {
        console.warn('[notifications:send:db]', dbErr);
      }
    }

    res.json({ success: true, count: userIds.length });
  } catch (err) {
    console.error('[notifications:send]', err);
    res.status(500).json({ success: false, error: 'Failed to send notifications' });
  }
});

async function persistSingleNotificationReadState(
  userId: string,
  notifId: string,
  isRead: boolean
) {
  const now = new Date();
  const existingUserDelivery = await prisma.notificationDelivery.findUnique({
    where: { notificationId_userId: { notificationId: notifId, userId } },
    select: { id: true },
  });

  if (existingUserDelivery) {
    await prisma.notificationDelivery.update({
      where: { notificationId_userId: { notificationId: notifId, userId } },
      data: { isRead, readAt: isRead ? now : null },
    });
    return;
  }

  // Check if this notification uses NotificationDelivery rows at all.
  // Pure 0-delivery broadcasts stay 0-delivery so marking read for one user
  // never hides the broadcast from other users (`deliveries: { none: {} }`).
  const anyDelivery = await prisma.notificationDelivery.findFirst({
    where: { notificationId: notifId },
    select: { id: true },
  });

  if (anyDelivery) {
    await prisma.notificationDelivery.upsert({
      where: { notificationId_userId: { notificationId: notifId, userId } },
      create: {
        id: `del_${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${userId}`,
        notificationId: notifId,
        userId,
        isRead,
        readAt: isRead ? now : null,
      },
      update: { isRead, readAt: isRead ? now : null },
    });
    return;
  }

  const metaKey = `profile_meta_${userId}`;
  const metaRow = await prisma.setting.findUnique({ where: { key: metaKey } }).catch(() => null);
  const metaVal: Record<string, any> =
    metaRow?.value && typeof metaRow.value === 'object' ? { ...(metaRow.value as any) } : {};
  const prevRead: string[] = Array.isArray(metaVal.readBroadcastIds)
    ? metaVal.readBroadcastIds.map(String)
    : [];
  const readSet = new Set(prevRead);
  if (isRead) {
    readSet.add(notifId);
  } else {
    readSet.delete(notifId);
  }
  metaVal.readBroadcastIds = Array.from(readSet).slice(-300);
  await prisma.setting.upsert({
    where: { key: metaKey },
    create: { key: metaKey, value: metaVal },
    update: { value: metaVal },
  });
}

/** POST /notifications/mark-read — Mark a single notification as read */
router.post('/mark-read', requireAuth, async (req: Request, res: Response) => {
  try {
    const userId = res.locals.auth.userId as string;
    const notifId = req.body.notificationId || req.body.id;
    if (!notifId) {
      return res.status(400).json({ success: false, error: 'notificationId is required' });
    }

    await persistSingleNotificationReadState(userId, String(notifId), true);

    res.json({ success: true, message: 'Notification marked as read' });
  } catch (err) {
    console.error('[notifications/mark-read]', err);
    res.status(500).json({ success: false, error: 'Failed to mark notification read' });
  }
});

/** POST /notifications/mark-all-read & PATCH /notifications/read-all */
const markAllRead = async (req: Request, res: Response) => {
  try {
    const auth = res.locals.auth || {};
    const userId = auth.userId as string;
    const effectiveOrgId = (req as any).tenant?.effectiveZoneId || auth.zoneId || 'zone-001';

    await prisma.notificationDelivery.updateMany({
      where: { userId },
      data: { isRead: true, readAt: new Date() },
    });

    try {
      const existingDeliveries = await prisma.notificationDelivery.findMany({
        where: { userId },
        select: { notificationId: true },
      });
      const deliveredIds = new Set(existingDeliveries.map((d) => d.notificationId));

      const unrecordedBroadcasts = await prisma.notification.findMany({
        where: {
          AND: [
            {
              OR: [
                { organizationId: effectiveOrgId },
                { organizationId: 'zone-001' },
                { organizationId: null },
              ],
            },
            { OR: [{ senderId: null }, { senderId: { not: userId } }] },
            ...(deliveredIds.size > 0 ? [{ id: { notIn: Array.from(deliveredIds) } }] : []),
            { deliveries: { none: {} } },
          ],
        },
        select: { id: true },
        take: 100,
      });

      if (unrecordedBroadcasts.length > 0) {
        const metaKey = `profile_meta_${userId}`;
        const metaRow = await prisma.setting.findUnique({ where: { key: metaKey } }).catch(() => null);
        const metaVal: Record<string, any> =
          metaRow?.value && typeof metaRow.value === 'object' ? { ...(metaRow.value as any) } : {};
        const prevRead: string[] = Array.isArray(metaVal.readBroadcastIds)
          ? metaVal.readBroadcastIds.map(String)
          : [];
        const merged = Array.from(
          new Set([...prevRead, ...unrecordedBroadcasts.map((b) => String(b.id))])
        ).slice(-300);
        metaVal.readBroadcastIds = merged;
        await prisma.setting.upsert({
          where: { key: metaKey },
          create: { key: metaKey, value: metaVal },
          update: { value: metaVal },
        }).catch(() => {});
      }
    } catch (broadcastErr) {
      console.warn('[notifications/mark-all-read:broadcasts]', broadcastErr);
    }

    res.json({ success: true, message: 'All notifications marked as read' });
  } catch (err) {
    console.error('[notifications/mark-all-read]', err);
    res.status(500).json({ success: false, error: 'Failed to mark all read' });
  }
};
router.post('/mark-all-read', requireAuth, markAllRead);
router.post('/read-all', requireAuth, markAllRead);
router.patch('/read-all', requireAuth, markAllRead);

/** PATCH /notifications/:id — Mark specific notification as read/unread */
router.patch('/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    const notifId = req.params.id;
    if (notifId === 'read-all' || notifId === 'mark-all-read') {
      return markAllRead(req, res);
    }

    const userId = res.locals.auth.userId as string;
    const rawRead =
      req.body.is_read !== undefined
        ? req.body.is_read
        : req.body.isRead !== undefined
          ? req.body.isRead
          : req.body.read;
    const isRead = rawRead !== undefined ? Boolean(rawRead) : true;

    await persistSingleNotificationReadState(userId, notifId, isRead);

    res.json({ success: true, message: `Notification marked as ${isRead ? 'read' : 'unread'}` });
  } catch (err) {
    console.error('[notifications:PATCH:id]', err);
    res.status(500).json({ success: false, error: 'Failed to update notification' });
  }
});

/** DELETE /notifications/:id */
router.delete('/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    const userId = res.locals.auth.userId as string;
    const role = String(res.locals.auth?.role || '').toLowerCase();
    const isHqAdmin = role === 'hq_admin' || role === 'admin' || role === 'super_admin' || role === 'boss';
    const { id } = req.params;

    const existing = await prisma.notification.findUnique({
      where: { id },
      select: { id: true, senderId: true },
    });

    // Permanent delete when an admin deletes their own sent announcement (or HQ admin requests permanent delete)
    if (existing && (existing.senderId === userId || (isHqAdmin && req.query.permanent === 'true'))) {
      await prisma.notification.deleteMany({ where: { id } });
      return res.json({ success: true, message: 'Notification deleted permanently' });
    }

    // Dismiss for user: mark delivery read AND record in profile_meta so it stays hidden on refresh
    await persistSingleNotificationReadState(userId, id, true).catch(() => {});

    const metaKey = `profile_meta_${userId}`;
    const metaRow = await prisma.setting.findUnique({ where: { key: metaKey } }).catch(() => null);
    const metaVal: Record<string, any> =
      metaRow?.value && typeof metaRow.value === 'object' ? { ...(metaRow.value as any) } : {};
    const prevDismissed: string[] = Array.isArray(metaVal.dismissedNotificationIds)
      ? metaVal.dismissedNotificationIds.map(String)
      : [];
    if (!prevDismissed.includes(id)) {
      metaVal.dismissedNotificationIds = [...prevDismissed, id].slice(-200);
      await prisma.setting.upsert({
        where: { key: metaKey },
        create: { key: metaKey, value: metaVal },
        update: { value: metaVal },
      }).catch(() => {});
    }

    res.json({ success: true, message: 'Notification dismissed' });
  } catch (err) {
    console.error('[notifications/delete]', err);
    res.status(500).json({ success: false, error: 'Failed to delete notification' });
  }
});

export default router;
