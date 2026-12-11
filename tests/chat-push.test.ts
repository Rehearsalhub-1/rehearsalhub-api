import test from 'node:test';
import assert from 'node:assert/strict';
import {
  formatChatMessagePreview,
  filterChatPushRecipients,
  buildChatPushPayload,
} from '../src/services/chatPush.logic';

test('formatChatMessagePreview formats text and media types like WhatsApp and skips system/call messages', () => {
  assert.equal(formatChatMessagePreview({ type: 'text', text: 'Rehearsal starts at 6pm!' }), 'Rehearsal starts at 6pm!');
  assert.equal(formatChatMessagePreview({ type: 'voice' }), '🎤 Voice note');
  assert.equal(formatChatMessagePreview({ type: 'image' }), '📷 Photo');
  assert.equal(formatChatMessagePreview({ type: 'image', text: '📷 Photo' }), '📷 Photo');
  assert.equal(formatChatMessagePreview({ type: 'image', text: '🎞️ GIF' }), '🎞️ GIF');
  assert.equal(formatChatMessagePreview({ type: 'image', text: 'Stage setup' }), '📷 Stage setup');
  assert.equal(formatChatMessagePreview({ type: 'image', viewOnce: true }), '🔁 View once photo');
  assert.equal(formatChatMessagePreview({ type: 'video', text: '🎥 Video' }), '🎥 Video');
  assert.equal(formatChatMessagePreview({ type: 'document', documentName: 'Lyrics.pdf' }), '📄 Lyrics.pdf');
  assert.equal(formatChatMessagePreview({ type: 'poll', text: '📊 Poll: Saturday time?' }), '📊 Poll: Saturday time?');
  assert.equal(formatChatMessagePreview({ type: 'contact_share', contactData: { name: 'Grace' } }), '📇 Contact: Grace');
  assert.equal(formatChatMessagePreview({ type: 'song_share', songData: { title: 'The Child Is God' } }), '🎵 Shared song: The Child Is God');
  assert.equal(formatChatMessagePreview({ type: 'playlist_share', playlistData: { name: 'Christmas Eve' } }), '📋 Shared playlist: Christmas Eve');
  assert.equal(formatChatMessagePreview({ type: 'gif' }), '🎞️ GIF');

  // Silent message types must never buzz
  assert.equal(formatChatMessagePreview({ type: 'system', text: 'Voice call started' }), null);
  assert.equal(formatChatMessagePreview({ type: 'group_call', text: 'Started a group call' }), null);
});

test('filterChatPushRecipients excludes sender, muted recipients, and users who blocked sender', () => {
  const recipients = filterChatPushRecipients({
    participantIds: ['u-sender', 'u-active-1', 'u-muted', 'u-blocked', 'u-active-2', 'u-active-1'],
    senderId: 'u-sender',
    mutedBy: ['u-muted'],
    blockedSenderUserIds: new Set(['u-blocked']),
  });

  assert.deepEqual(recipients, ['u-active-1', 'u-active-2']);
});

test('buildChatPushPayload builds lightweight, battery-safe DM and group payloads with per-chat collapse keys', () => {
  const dm = buildChatPushPayload({
    chatId: 'u1_u2',
    chatType: 'direct',
    chatTitle: 'Direct Message',
    senderId: 'u1',
    senderName: 'Sarah Ade',
    senderAvatar: 'https://cdn.example.com/sarah.jpg',
    preview: 'Are you on your way?',
  });

  assert.equal(dm.title, 'Sarah Ade');
  assert.equal(dm.body, 'Are you on your way?');
  assert.equal(dm.priority, 'default');
  assert.equal(dm.channelId, 'chat_messages');
  assert.equal(dm.collapseId, 'chat_u1_u2');
  assert.equal(dm.tag, 'chat_u1_u2');
  assert.equal('contentAvailable' in (dm as Record<string, unknown>), false);
  assert.equal(dm.data.type, 'chat');
  assert.equal(dm.data.chatId, 'u1_u2');
  assert.equal(dm.data.screen, 'ChatRoom');
  assert.equal(dm.data.params.room.id, 'u1_u2');
  assert.equal(dm.data.params.room.title, 'Sarah Ade');
  // Must stay far below APNs/FCM 4 KB limit
  assert.ok(Buffer.byteLength(JSON.stringify(dm), 'utf8') < 1024);

  const grp = buildChatPushPayload({
    chatId: 'group_choir_hq',
    chatType: 'group',
    chatTitle: 'HQ Sopranos',
    senderId: 'u1',
    senderName: 'Sarah Ade',
    preview: '🎤 Voice note',
  });

  assert.equal(grp.title, 'HQ Sopranos');
  assert.equal(grp.body, 'Sarah Ade: 🎤 Voice note');
  assert.equal(grp.collapseId, 'chat_group_choir_hq');
  assert.equal(grp.tag, 'chat_group_choir_hq');
  assert.equal(grp.data.params.room.isGroup, true);
  assert.equal(grp.data.params.room.title, 'HQ Sopranos');
});
