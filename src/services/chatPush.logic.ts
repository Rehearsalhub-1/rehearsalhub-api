export interface ChatMessagePreviewInput {
  type?: string | null;
  text?: string | null;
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
  viewOnce?: boolean;
  isViewOnce?: boolean;
}

const SILENT_CHAT_MESSAGE_TYPES = new Set([
  'system',
  'group_call',
  'call',
  'call_log',
  'audit',
]);

function truncateText(text: string, maxLen = 160): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1).trimEnd()}…`;
}

/**
 * Produces a concise WhatsApp-style push preview for a newly sent chat message.
 * Returns `null` for silent/system message types (e.g. `system`, `group_call`)
 * that must not emit a chat push notification.
 */
export function formatChatMessagePreview(msg: ChatMessagePreviewInput): string | null {
  const msgType = String(msg.type || 'text').toLowerCase().trim();
  if (SILENT_CHAT_MESSAGE_TYPES.has(msgType)) {
    return null;
  }

  const rawText = typeof msg.text === 'string' ? msg.text.trim() : '';

  if (msgType === 'view_once' || msg.viewOnce || msg.isViewOnce) {
    return '🔁 View once photo';
  }
  if (msgType === 'voice') {
    return '🎤 Voice note';
  }
  if (msgType === 'audio') {
    if (!rawText || /^🎧\s*audio$/i.test(rawText)) return '🎧 Audio';
    return rawText.startsWith('🎧') ? truncateText(rawText, 120) : `🎧 ${truncateText(rawText, 120)}`;
  }
  if (msgType === 'gif' || rawText === '🎞️ GIF') {
    return '🎞️ GIF';
  }
  if (msgType === 'image' || msgType === 'photo' || (!rawText && msg.imageUrl)) {
    if (!rawText || /^📷\s*photo$/i.test(rawText)) return '📷 Photo';
    return rawText.startsWith('📷') ? truncateText(rawText, 120) : `📷 ${truncateText(rawText, 120)}`;
  }
  if (msgType === 'video' || (!rawText && msg.videoUrl)) {
    if (!rawText || /^🎥\s*video$/i.test(rawText)) return '🎥 Video';
    return rawText.startsWith('🎥') ? truncateText(rawText, 120) : `🎥 ${truncateText(rawText, 120)}`;
  }
  if (msgType === 'document' || (!rawText && msg.documentUrl)) {
    const docLabel = String(msg.documentName || rawText || 'Document').replace(/^📄\s*/, '').trim();
    return `📄 ${truncateText(docLabel || 'Document', 120)}`;
  }
  if (msgType === 'poll' || (Array.isArray(msg.pollOptions) && msg.pollOptions.length > 0)) {
    const cleanPoll = rawText.replace(/^📊\s*(poll\s*:\s*)?/i, '').trim();
    return cleanPoll ? `📊 Poll: ${truncateText(cleanPoll, 120)}` : '📊 Poll';
  }
  if (msgType === 'song_share' || msg.songData) {
    const songTitle = String(msg.songData?.title || '').trim();
    return songTitle ? `🎵 Shared song: ${truncateText(songTitle, 110)}` : '🎵 Shared a song';
  }
  if (msgType === 'playlist_share' || msg.playlistData) {
    const plName = String(msg.playlistData?.name || '').trim();
    return plName ? `📋 Shared playlist: ${truncateText(plName, 110)}` : '📋 Shared a playlist';
  }
  if (msgType === 'contact' || msgType === 'contact_share' || msgType === 'profile' || msg.contactData || msg.profileData) {
    const contactName = String(msg.contactData?.name || msg.profileData?.name || rawText.replace(/^📇\s*/, '')).trim();
    return contactName ? `📇 Contact: ${truncateText(contactName, 110)}` : '📇 Shared a contact';
  }
  if (msg.voiceUrl || msg.audioUrl) {
    return rawText ? `🎧 ${truncateText(rawText, 120)}` : '🎤 Voice note';
  }

  if (!rawText) return 'New message';
  return truncateText(rawText, 160);
}

/**
 * Filters chat participants to the exact set who should receive a push notification:
 * excludes the sender, anyone who muted the chat, and anyone who blocked the sender.
 */
export function filterChatPushRecipients(params: {
  participantIds: string[];
  senderId: string;
  mutedBy?: string[] | null;
  blockedSenderUserIds?: Set<string> | string[] | null;
}): string[] {
  const { participantIds, senderId, mutedBy, blockedSenderUserIds } = params;
  const mutedSet = new Set(Array.isArray(mutedBy) ? mutedBy.map(String) : []);
  const blockedSet =
    blockedSenderUserIds instanceof Set
      ? blockedSenderUserIds
      : new Set(Array.isArray(blockedSenderUserIds) ? blockedSenderUserIds.map(String) : []);

  const result = new Set<string>();
  for (const rawId of participantIds) {
    const uid = String(rawId || '').trim();
    if (!uid || uid === senderId) continue;
    if (mutedSet.has(uid)) continue;
    if (blockedSet.has(uid)) continue;
    result.add(uid);
  }
  return Array.from(result);
}

/**
 * Builds a battery-safe, WhatsApp-style Expo push payload for a chat message:
 * - Standard display push (`priority: 'default'`, dedicated `chat_messages` channel, NO `contentAvailable`).
 * - Per-conversation `collapseId` + Android `tag` (`chat_<chatId>`) so rapid messages in one chat
 *   update cleanly in place while different conversations stay separate.
 * - Tiny, APNs/FCM-safe `data` payload (< 1 KB) that works on BOTH new and older installed builds.
 */
export function buildChatPushPayload(params: {
  chatId: string;
  chatType: 'direct' | 'group';
  chatTitle?: string | null;
  senderId: string;
  senderName: string;
  senderAvatar?: string | null;
  preview: string;
}) {
  const {
    chatId,
    chatType,
    senderId,
    senderAvatar,
    preview,
  } = params;

  const isGroup = chatType === 'group';
  const cleanSender = String(params.senderName || 'Someone').trim() || 'Someone';
  const cleanGroupTitle = String(params.chatTitle || 'Group Chat').trim() || 'Group Chat';

  const title = isGroup ? cleanGroupTitle : cleanSender;
  const body = isGroup ? `${cleanSender}: ${preview}` : preview;
  const roomDisplayTitle = isGroup ? cleanGroupTitle : cleanSender;
  const collapseKey = `chat_${chatId}`;

  return {
    title,
    body,
    priority: 'default' as const,
    channelId: 'chat_messages',
    collapseId: collapseKey,
    tag: collapseKey,
    sound: 'default' as const,
    data: {
      type: 'chat',
      chatId,
      roomId: chatId,
      chatType,
      chatTitle: roomDisplayTitle,
      senderId,
      senderName: cleanSender,
      senderAvatar: senderAvatar || '',
      screen: 'ChatRoom',
      params: {
        chatId,
        roomId: chatId,
        room: {
          id: chatId,
          title: roomDisplayTitle,
          name: roomDisplayTitle,
          type: chatType,
          isGroup,
          avatar: isGroup ? null : (senderAvatar || null),
        },
      },
    },
  };
}
