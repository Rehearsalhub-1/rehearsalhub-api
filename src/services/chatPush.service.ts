import prisma from '../lib/prisma';
import { sendExpoPushToUsers } from '../routes/notifications.routes';
import {
  formatChatMessagePreview,
  filterChatPushRecipients,
  buildChatPushPayload,
} from './chatPush.logic';

export {
  formatChatMessagePreview,
  filterChatPushRecipients,
  buildChatPushPayload,
};

/**
 * Fire-and-forget WhatsApp-style chat push dispatcher called right after
 * `POST /chats/:chatId/messages` saves a new message.
 *
 * - Works identically whether the message was sent from Mobile or Web.
 * - Respects per-chat mute settings (`chat_settings_<chatId>.mutedBy`) and user blocks (`blocked_users_<uid>`).
 * - Never writes to the main Bell Notifications inbox and never uses `contentAvailable: true`.
 */
export function notifyChatMessagePush(params: {
  chat: {
    id: string;
    type?: string | null;
    title?: string | null;
    participants?: Array<{ userId: string }>;
  };
  formattedMessage: {
    type?: string | null;
    text?: string | null;
    senderId: string;
    senderName?: string | null;
    senderAvatar?: string | null;
    imageUrl?: string | null;
    videoUrl?: string | null;
    audioUrl?: string | null;
    voiceUrl?: string | null;
    documentUrl?: string | null;
    documentName?: string | null;
    songData?: { title?: string | null } | null;
    playlistData?: { name?: string | null } | null;
    profileData?: { name?: string | null } | null;
    contactData?: { name?: string | null } | null;
    pollOptions?: unknown[] | null;
  };
  rawBody?: Record<string, any>;
}): void {
  const { chat, formattedMessage, rawBody } = params;
  const chatId = String(chat?.id || '').trim();
  const senderId = String(formattedMessage?.senderId || '').trim();
  if (!chatId || !senderId) return;

  const preview = formatChatMessagePreview({
    ...formattedMessage,
    viewOnce: Boolean(rawBody?.viewOnce || rawBody?.isViewOnce),
  });
  if (!preview) return;

  const rawParticipants = Array.isArray(chat.participants)
    ? chat.participants.map((p) => p.userId).filter(Boolean)
    : [];
  const otherCandidateIds = Array.from(
    new Set(rawParticipants.filter((uid) => uid !== senderId))
  );
  if (otherCandidateIds.length === 0) return;

  const isGroup =
    chat.type === 'group' ||
    chatId.startsWith('group_') ||
    rawParticipants.length > 2;
  const chatType: 'direct' | 'group' = isGroup ? 'group' : 'direct';

  void (async () => {
    try {
      // Load chat mute settings + recipient block lists in one batched query
      const keysToFetch = [
        `chat_settings_${chatId}`,
        ...otherCandidateIds.map((uid) => `blocked_users_${uid}`),
      ];
      const settingRows = await prisma.setting.findMany({
        where: { key: { in: keysToFetch } },
        select: { key: true, value: true },
      });

      let mutedBy: string[] = [];
      const blockedSenderUserIds = new Set<string>();
      for (const row of settingRows) {
        if (row.key === `chat_settings_${chatId}`) {
          const val: any = row.value;
          if (Array.isArray(val?.mutedBy)) {
            mutedBy = val.mutedBy.map(String);
          }
        } else if (row.key.startsWith('blocked_users_')) {
          const uid = row.key.slice('blocked_users_'.length);
          const list = Array.isArray(row.value) ? (row.value as unknown[]) : [];
          if (list.map(String).includes(senderId)) {
            blockedSenderUserIds.add(uid);
          }
        }
      }

      const recipients = filterChatPushRecipients({
        participantIds: otherCandidateIds,
        senderId,
        mutedBy,
        blockedSenderUserIds,
      });
      if (recipients.length === 0) return;

      const payload = buildChatPushPayload({
        chatId,
        chatType,
        chatTitle: chat.title || 'Group Chat',
        senderId,
        senderName: formattedMessage.senderName || 'Someone',
        senderAvatar: formattedMessage.senderAvatar || null,
        preview,
      });

      await sendExpoPushToUsers(recipients, payload);
    } catch (err) {
      console.warn('[chatPush] Failed to dispatch chat message push:', err);
    }
  })();
}
