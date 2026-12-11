import { Router, Request, Response } from 'express';
import prisma from '../lib/prisma';
import { requireAuth, requireTenantAdmin } from '../auth/auth.middleware';
import { canAccessAdmin } from '../auth/permissions';
import { broadcast } from '../ws/wsServer';
import {
  detectSubmissionContentChanges,
  notifyScopedAdminsOfSubmissionEvent,
  notifySubmitterOfSubmissionEvent,
} from '../services/submittedSongNotifications.service';

const router = Router();

function formatUserDisplayName(user: any, fallback = 'Member'): string {
  if (!user) return fallback;
  const firstName = user.firstName || user.first_name || '';
  const lastName = user.lastName || user.last_name || '';
  return [firstName, lastName].filter(Boolean).join(' ') || user.name || user.email || fallback;
}

function shapeSubmission(s: any, meta?: any) {
  const isApproved = (s.status || '').toLowerCase() === 'approved';
  const isRejected = (s.status || '').toLowerCase() === 'rejected';
  const submitter = s.roleAssignments?.find((r: any) => r.role === 'SUBMITTER' || r.role === 'LEAD_SINGER');
  const user = submitter?.user || {};
  const userFullName = formatUserDisplayName(user, s.writer || 'Member');
  const userEmail = user.email || '';
  const userAvatar = user.avatarUrl || user.profile_image_url || null;
  const conversation = Array.isArray(meta?.conversation) ? meta.conversation : [];

  return {
    id: s.id,
    userId: submitter?.userId || s.groupId || null,
    userName: userFullName,
    userEmail: userEmail,
    userAvatar: userAvatar,
    title: s.title || 'Untitled Song',
    artist: s.writer || userFullName,
    writer: s.writer || userFullName,
    lyrics: s.lyrics || '',
    audioUrl: s.audioFile || null,
    audioFile: s.audioFile || null,
    category: s.category || 'Submitted Songs',
    key: s.key || null,
    tempo: s.tempo || null,
    solfas: s.solfas || null,
    leadSinger: s.leadSinger || userFullName,
    conductor: s.conductor || null,
    notes: s.notes || meta?.notes || '',
    rejectNotes: meta?.rejectNotes || meta?.reviewNotes || null,
    reviewNotes: meta?.reviewNotes || meta?.rejectNotes || null,
    conversation,
    status: isApproved ? 'approved' : (isRejected ? 'rejected' : 'pending'),
    isUpdated: Boolean(meta?.isUpdated),
    updatedAfterApproval: Boolean(meta?.updatedAfterApproval),
    updatedFields: Array.isArray(meta?.updatedFields) ? meta.updatedFields : [],
    lastUpdatedByUserAt: meta?.lastUpdatedByUserAt || null,
    hasNewUserReply: Boolean(meta?.hasNewUserReply),
    adminSeen: meta?.adminSeen !== undefined ? Boolean(meta.adminSeen) : true,
    lastActionAt: meta?.lastActionAt || s.updatedAt || s.createdAt,
    organizationId: s.organizationId || 'zone-001',
    zoneId: s.organizationId || 'zone-001',
    churchId: meta?.churchId || null,
    zoneName: s.organization?.name || s.organizationId || null,
    submittedBy: {
      id: submitter?.userId || null,
      userId: submitter?.userId || null,
      name: userFullName,
      userName: userFullName,
      email: userEmail,
      avatarUrl: userAvatar,
    },
    submittedByEmail: userEmail,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

async function getMetasForSongIds(songIds: string[]) {
  if (!songIds.length) return new Map<string, any>();
  const keys = songIds.map(id => `submitted_song_meta_${id}`);
  const rows = await prisma.setting.findMany({
    where: { key: { in: keys } },
  });
  const map = new Map<string, any>();
  for (const r of rows) {
    map.set(r.key, r.value);
  }
  return map;
}

function resolveSubmitterUserId(song: any): string | null {
  const assignment = song.roleAssignments?.find((r: any) => r.role === 'SUBMITTER' || r.role === 'LEAD_SINGER');
  return assignment?.userId || song.groupId || null;
}

/** GET /submitted-songs — List submissions */
router.get('/', requireAuth, async (req: Request, res: Response) => {
  try {
    const { status, zoneId } = req.query as Record<string, string>;
    const targetZone = zoneId || req.tenant?.effectiveZoneId;

    const where: any = {
      OR: [
        { category: 'Submitted Songs' },
        { status: { in: ['pending', 'approved', 'rejected'] } },
      ],
    };

    if (status && status !== 'all') {
      where.status = status.toLowerCase();
    }

    if (targetZone && targetZone !== 'all' && targetZone !== 'global') {
      where.organizationId = targetZone;
    }

    const songs = await prisma.song.findMany({
      where,
      include: { organization: true, roleAssignments: { include: { user: true } } },
      orderBy: { createdAt: 'desc' },
      take: 250,
    });

    const metas = await getMetasForSongIds(songs.map(s => s.id));
    const shaped = songs.map(s => shapeSubmission(s, metas.get(`submitted_song_meta_${s.id}`)));

    res.json({ success: true, count: shaped.length, data: shaped });
  } catch (err) {
    console.error('[submitted-songs:get]', err);
    res.json({ success: true, count: 0, data: [] });
  }
});

/** GET /submitted-songs/mine */
router.get('/mine', requireAuth, async (req: Request, res: Response) => {
  try {
    const auth = res.locals.auth;
    const userId = auth?.userId;
    if (!userId) {
      return res.json({ success: true, count: 0, data: [] });
    }

    const whereConditions: any[] = [{ groupId: userId }];
    if (auth.firstName && auth.firstName.trim().length > 1) {
      whereConditions.push({
        writer: { contains: auth.firstName.trim(), mode: 'insensitive' },
      });
      whereConditions.push({
        leadSinger: { contains: auth.firstName.trim(), mode: 'insensitive' },
      });
    }

    const songs = await prisma.song.findMany({
      where: {
        OR: [
          { roleAssignments: { some: { userId } } },
          {
            category: 'Submitted Songs',
            OR: whereConditions,
          },
        ],
      },
      include: { organization: true, roleAssignments: { include: { user: true } } },
      orderBy: { createdAt: 'desc' },
      take: 100,
    });

    const metas = await getMetasForSongIds(songs.map(s => s.id));
    const shaped = songs.map(s => shapeSubmission(s, metas.get(`submitted_song_meta_${s.id}`)));

    res.json({ success: true, count: shaped.length, data: shaped });
  } catch (err) {
    console.error('[submitted-songs:mine]', err);
    res.json({ success: true, count: 0, data: [] });
  }
});

/** GET /submitted-songs/:id — Single submission */
router.get('/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const song = await prisma.song.findUnique({
      where: { id },
      include: { organization: true, roleAssignments: { include: { user: true } } },
    });
    if (!song) return res.status(404).json({ success: false, error: 'Submission not found' });

    const metaRow = await prisma.setting.findUnique({ where: { key: `submitted_song_meta_${id}` } });
    const formatted = shapeSubmission(song, metaRow?.value);
    res.json({ success: true, data: formatted });
  } catch (err) {
    console.error('[submitted-songs:getById]', err);
    res.status(500).json({ success: false, error: 'Failed to get submission' });
  }
});

/** POST /submitted-songs — Create song submission */
router.post('/', requireAuth, async (req: Request, res: Response) => {
  try {
    const auth = res.locals.auth;
    const id = `sub_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const {
      title,
      lyrics,
      notes,
      audioUrl,
      artist,
      writer,
      leadSinger,
      category,
      key,
      tempo,
      solfas,
      zoneId,
      churchId,
      subGroupId,
      groupId,
      submittedBy,
    } = req.body;
    const orgId = zoneId || req.tenant?.effectiveZoneId || auth?.zoneId || 'zone-001';
    const resolvedChurchId = churchId || subGroupId || groupId || req.tenant?.effectiveChurchId || auth?.churchId || null;

    if (orgId) {
      try {
        await prisma.organization.upsert({ where: { id: orgId }, update: {}, create: { id: orgId, name: orgId } });
      } catch {}
    }

    const submitterUser = auth?.userId
      ? await prisma.user.findUnique({
          where: { id: auth.userId },
          select: { id: true, firstName: true, lastName: true, email: true, avatarUrl: true },
        }).catch(() => null)
      : null;

    const resolvedSubmitterName =
      formatUserDisplayName(submitterUser, '') ||
      submittedBy?.userName ||
      submittedBy?.name ||
      writer ||
      artist ||
      'Member';

    const created = await prisma.song.create({
      data: {
        id,
        title: title || 'Untitled Submitted Song',
        writer: writer || artist || resolvedSubmitterName || 'Member',
        leadSinger: leadSinger || null,
        key: key || null,
        tempo: tempo || null,
        lyrics: lyrics || null,
        solfas: solfas || null,
        category: category || 'Submitted Songs',
        audioFile: audioUrl || null,
        status: 'pending',
        organizationId: orgId,
        groupId: null,
      },
      include: { organization: true },
    });

    if (auth?.userId) {
      try {
        await prisma.songRoleAssignment.create({
          data: {
            songId: id,
            userId: auth.userId,
            role: 'SUBMITTER',
          },
        });
      } catch (roleErr) {
        console.warn('[submitted-songs:role]', roleErr);
      }
    }

    const nowIso = new Date().toISOString();
    const initialMeta = {
      notes: notes || '',
      conversation: [],
      isUpdated: false,
      updatedAfterApproval: false,
      updatedFields: [],
      hasNewUserReply: false,
      adminSeen: false,
      lastActionAt: nowIso,
      ...(resolvedChurchId ? { churchId: resolvedChurchId } : {}),
    };

    await prisma.setting.upsert({
      where: { key: `submitted_song_meta_${id}` },
      create: { key: `submitted_song_meta_${id}`, value: initialMeta },
      update: { value: initialMeta },
    }).catch(() => {});

    const formatted = shapeSubmission(
      {
        ...created,
        roleAssignments: auth?.userId
          ? [{ userId: auth.userId, role: 'SUBMITTER', user: submitterUser || undefined }]
          : [],
      },
      initialMeta
    );
    broadcast('submitted_song', id, formatted);

    // Notify ONLY the scoped admins for this song's zone/church
    notifyScopedAdminsOfSubmissionEvent({
      eventType: 'submitted',
      songId: id,
      songTitle: created.title,
      submitterName: resolvedSubmitterName,
      senderUserId: auth?.userId || null,
      zoneId: orgId,
      churchId: resolvedChurchId,
    });

    res.json({ success: true, data: formatted });
  } catch (err: any) {
    console.error('[submitted-songs:post]', err);
    res.status(500).json({ success: false, error: err?.message || 'Failed to submit song' });
  }
});

/** POST /submitted-songs/:id/reply — Send coordinator or singer reply */
router.post('/:id/reply', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { message, senderName, replyTo } = req.body || {};
    const auth = res.locals.auth;

    if (!message || !String(message).trim()) {
      return res.status(400).json({ success: false, error: 'Message text is required' });
    }

    const song = await prisma.song.findUnique({
      where: { id },
      include: { organization: true, roleAssignments: { include: { user: true } } },
    });

    if (!song) {
      return res.status(404).json({ success: false, error: 'Song submission not found' });
    }

    const submitterUserId = resolveSubmitterUserId(song);
    const isAdminUser =
      canAccessAdmin(auth?.role, auth?.adminScreens) &&
      submitterUserId !== auth?.userId;
    const sender = isAdminUser ? 'admin' : 'user';

    const senderRecord = auth?.userId
      ? await prisma.user.findUnique({
          where: { id: auth.userId },
          select: { firstName: true, lastName: true, email: true },
        }).catch(() => null)
      : null;

    const defaultName =
      formatUserDisplayName(senderRecord, '') ||
      (isAdminUser ? 'Coordinator' : 'Singer');
    const resolvedSenderName = senderName?.trim() || defaultName;
    const nowIso = new Date().toISOString();

    const newMessage = {
      id: `msg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      sender,
      senderId: auth?.userId,
      senderName: resolvedSenderName,
      message: String(message).trim(),
      timestamp: nowIso,
      replyTo: replyTo || null,
    };

    const metaKey = `submitted_song_meta_${id}`;
    const metaRow = await prisma.setting.findUnique({ where: { key: metaKey } });
    const currentMeta = (metaRow?.value as any) || {};
    const currentConversation = Array.isArray(currentMeta.conversation) ? currentMeta.conversation : [];
    currentMeta.conversation = [...currentConversation, newMessage];
    currentMeta.lastActionAt = nowIso;

    if (isAdminUser) {
      currentMeta.hasNewUserReply = false;
      currentMeta.adminSeen = true;
    } else {
      currentMeta.hasNewUserReply = true;
      currentMeta.adminSeen = false;
    }

    await prisma.setting.upsert({
      where: { key: metaKey },
      create: { key: metaKey, value: currentMeta },
      update: { value: currentMeta },
    });

    const formatted = shapeSubmission(song, currentMeta);
    broadcast('submitted_song', id, formatted);

    if (isAdminUser && submitterUserId) {
      notifySubmitterOfSubmissionEvent({
        submitterUserId,
        senderUserId: auth?.userId || null,
        senderName: resolvedSenderName,
        organizationId: song.organizationId || 'zone-001',
        songId: id,
        title: 'Feedback on Submitted Song',
        body: `${resolvedSenderName}: "${newMessage.message.slice(0, 120)}"`,
        type: 'info',
        priority: 'normal',
      });
    } else if (!isAdminUser) {
      notifyScopedAdminsOfSubmissionEvent({
        eventType: 'reply',
        songId: id,
        songTitle: song.title,
        submitterName: resolvedSenderName,
        senderUserId: auth?.userId || null,
        zoneId: song.organizationId || 'zone-001',
        churchId: currentMeta.churchId || null,
        replySnippet: newMessage.message,
      });
    }

    res.json({ success: true, data: formatted, message: newMessage });
  } catch (err: any) {
    console.error('[submitted-songs:reply]', err);
    res.status(500).json({ success: false, error: err?.message || 'Failed to send reply' });
  }
});

/** PATCH /submitted-songs/:id/approve */
router.patch('/:id/approve', requireAuth, requireTenantAdmin, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const auth = res.locals.auth;
    const updated = await prisma.song.update({
      where: { id },
      data: { status: 'approved' },
      include: {
        organization: true,
        roleAssignments: { include: { user: true } },
      },
    });

    const metaKey = `submitted_song_meta_${id}`;
    const metaRow = await prisma.setting.findUnique({ where: { key: metaKey } });
    const currentMeta = (metaRow?.value as any) || {};
    const nowIso = new Date().toISOString();
    currentMeta.isUpdated = false;
    currentMeta.hasNewUserReply = false;
    currentMeta.adminSeen = true;
    currentMeta.approvedAt = nowIso;
    currentMeta.lastActionAt = nowIso;

    await prisma.setting.upsert({
      where: { key: metaKey },
      create: { key: metaKey, value: currentMeta },
      update: { value: currentMeta },
    }).catch(() => {});

    const formatted = shapeSubmission(updated, currentMeta);
    broadcast('submitted_song', id, formatted);

    const submitterUserId = resolveSubmitterUserId(updated);
    if (submitterUserId) {
      notifySubmitterOfSubmissionEvent({
        submitterUserId,
        senderUserId: auth?.userId || auth?.id || null,
        organizationId: updated.organizationId || 'zone-001',
        songId: id,
        title: 'Song Approved',
        body: `Your song "${updated.title}" has been approved for rehearsals!`,
        type: 'success',
        priority: 'high',
      });
    }

    res.json({ success: true, data: formatted });
  } catch (err) {
    console.error('[submitted-songs:approve]', err);
    res.status(500).json({ success: false, error: 'Failed to approve song' });
  }
});

/** PATCH /submitted-songs/:id/reject */
router.patch('/:id/reject', requireAuth, requireTenantAdmin, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const auth = res.locals.auth;
    const { notes, reason } = req.body || {};
    const rejectReason = (notes || reason || '').trim();

    const updated = await prisma.song.update({
      where: { id },
      data: { status: 'rejected' },
      include: {
        organization: true,
        roleAssignments: { include: { user: true } },
      },
    });

    const metaKey = `submitted_song_meta_${id}`;
    const metaRow = await prisma.setting.findUnique({ where: { key: metaKey } });
    const currentMeta = (metaRow?.value as any) || {};
    const nowIso = new Date().toISOString();
    if (rejectReason) {
      currentMeta.rejectNotes = rejectReason;
      currentMeta.reviewNotes = rejectReason;
    }
    currentMeta.isUpdated = false;
    currentMeta.hasNewUserReply = false;
    currentMeta.adminSeen = true;
    currentMeta.lastActionAt = nowIso;

    await prisma.setting.upsert({
      where: { key: metaKey },
      create: { key: metaKey, value: currentMeta },
      update: { value: currentMeta },
    });

    const formatted = shapeSubmission(updated, currentMeta);
    broadcast('submitted_song', id, formatted);

    const submitterUserId = resolveSubmitterUserId(updated);
    if (submitterUserId) {
      notifySubmitterOfSubmissionEvent({
        submitterUserId,
        senderUserId: auth?.userId || auth?.id || null,
        organizationId: updated.organizationId || 'zone-001',
        songId: id,
        title: 'Song Submission Update',
        body: rejectReason
          ? `Your song submission "${updated.title}" was not approved. Feedback: ${rejectReason}`
          : `Your song submission "${updated.title}" was not approved at this time.`,
        type: 'warning',
        priority: 'normal',
      });
    }

    res.json({ success: true, data: formatted });
  } catch (err) {
    console.error('[submitted-songs:reject]', err);
    res.status(500).json({ success: false, error: 'Failed to reject song' });
  }
});

/** PATCH /submitted-songs/:id — Update song submission (singer edits, adminSeen, or status change) */
router.patch('/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const body = req.body || {};
    const auth = res.locals.auth;

    const existing = await prisma.song.findUnique({
      where: { id },
      include: { organization: true, roleAssignments: { include: { user: true } } },
    });
    if (!existing) return res.status(404).json({ success: false, error: 'Submission not found' });

    const metaKey = `submitted_song_meta_${id}`;
    const metaRow = await prisma.setting.findUnique({ where: { key: metaKey } });
    const currentMeta: Record<string, any> = (metaRow?.value as any) ? { ...(metaRow?.value as any) } : {};

    const prevStatus = (existing.status || 'pending').toLowerCase();
    const changedFields = detectSubmissionContentChanges(existing, body, currentMeta);
    const nowIso = new Date().toISOString();

    const data: Record<string, any> = {};
    if (body.title !== undefined) data.title = body.title;
    if (body.writer !== undefined) data.writer = body.writer;
    if (body.lyrics !== undefined) data.lyrics = body.lyrics;
    if (body.key !== undefined) data.key = body.key;
    if (body.tempo !== undefined) data.tempo = body.tempo;
    if (body.solfas !== undefined) data.solfas = body.solfas;
    if (body.leadSinger !== undefined) data.leadSinger = body.leadSinger;
    if (body.audioUrl !== undefined || body.audioFile !== undefined) data.audioFile = body.audioUrl || body.audioFile;
    if (body.status !== undefined) data.status = String(body.status).toLowerCase();

    let updated = existing;
    if (Object.keys(data).length > 0) {
      updated = await prisma.song.update({
        where: { id },
        data,
        include: { organization: true, roleAssignments: { include: { user: true } } },
      });
    }

    let metaChanged = false;
    let appendedUserReply: string | null = null;

    if (Array.isArray(body.conversation)) {
      const prevLen = Array.isArray(currentMeta.conversation) ? currentMeta.conversation.length : 0;
      currentMeta.conversation = body.conversation;
      metaChanged = true;

      if (body.conversation.length > prevLen) {
        const lastMsg = body.conversation[body.conversation.length - 1];
        if (lastMsg && lastMsg.sender === 'user') {
          currentMeta.hasNewUserReply = true;
          currentMeta.adminSeen = false;
          currentMeta.lastActionAt = nowIso;
          appendedUserReply = String(lastMsg.message || '').trim();
        }
      }
    }

    if (body.notes !== undefined) {
      currentMeta.notes = body.notes;
      metaChanged = true;
    }
    if (body.reviewNotes !== undefined || body.rejectNotes !== undefined) {
      currentMeta.reviewNotes = body.reviewNotes || body.rejectNotes;
      currentMeta.rejectNotes = body.rejectNotes || body.reviewNotes;
      metaChanged = true;
    }

    const nextStatus = (updated.status || prevStatus).toLowerCase();
    const statusChangedByAdmin =
      body.status !== undefined &&
      nextStatus !== prevStatus &&
      (nextStatus === 'approved' || nextStatus === 'rejected');

    // 1. Admin explicitly marking a submission as seen (clears UPDATED & NEW REPLY badges)
    if (body.adminSeen === true && changedFields.length === 0) {
      currentMeta.adminSeen = true;
      currentMeta.isUpdated = false;
      currentMeta.hasNewUserReply = false;
      currentMeta.adminSeenAt = nowIso;
      currentMeta.adminSeenBy = auth?.userId || null;
      metaChanged = true;
    }

    // 2. Status transition via PATCH /:id (e.g., from older mobile admin builds)
    if (statusChangedByAdmin) {
      currentMeta.isUpdated = false;
      currentMeta.hasNewUserReply = false;
      currentMeta.adminSeen = true;
      currentMeta.lastActionAt = nowIso;
      if (nextStatus === 'approved') {
        currentMeta.approvedAt = nowIso;
      }
      metaChanged = true;
    }

    // 3. Content edit (singer updated an approved or pending song -> set UPDATED badge!)
    if (changedFields.length > 0 && body.adminSeen !== true && !statusChangedByAdmin) {
      currentMeta.isUpdated = true;
      currentMeta.adminSeen = false;
      currentMeta.lastUpdatedByUserAt = nowIso;
      currentMeta.lastActionAt = nowIso;
      currentMeta.updatedFields = changedFields;
      if (prevStatus === 'approved' && nextStatus === 'approved') {
        currentMeta.updatedAfterApproval = true;
      }
      metaChanged = true;
    }

    if (metaChanged) {
      await prisma.setting.upsert({
        where: { key: metaKey },
        create: { key: metaKey, value: currentMeta },
        update: { value: currentMeta },
      });
    }

    const formatted = shapeSubmission(updated, currentMeta);
    broadcast('submitted_song', id, formatted);

    // Fire notifications cleanly after persistence
    const submitterUserId = resolveSubmitterUserId(updated);

    if (statusChangedByAdmin && submitterUserId) {
      const rejectReason = String(body.rejectNotes || body.reviewNotes || '').trim();
      notifySubmitterOfSubmissionEvent({
        submitterUserId,
        senderUserId: auth?.userId || null,
        organizationId: updated.organizationId || 'zone-001',
        songId: id,
        title: nextStatus === 'approved' ? 'Song Approved' : 'Song Submission Update',
        body:
          nextStatus === 'approved'
            ? `Your song "${updated.title}" has been approved for rehearsals!`
            : rejectReason
              ? `Your song submission "${updated.title}" was not approved. Feedback: ${rejectReason}`
              : `Your song submission "${updated.title}" was not approved at this time.`,
        type: nextStatus === 'approved' ? 'success' : 'warning',
        priority: nextStatus === 'approved' ? 'high' : 'normal',
      });
    } else if (changedFields.length > 0 && body.adminSeen !== true) {
      const editorUser = auth?.userId
        ? await prisma.user.findUnique({
            where: { id: auth.userId },
            select: { firstName: true, lastName: true, email: true },
          }).catch(() => null)
        : null;
      const editorName = formatUserDisplayName(editorUser, formatted.userName || 'A singer');

      notifyScopedAdminsOfSubmissionEvent({
        eventType: prevStatus === 'approved' ? 'updated_approved' : 'updated',
        songId: id,
        songTitle: updated.title,
        submitterName: editorName,
        senderUserId: auth?.userId || null,
        zoneId: updated.organizationId || 'zone-001',
        churchId: currentMeta.churchId || null,
        changedFields,
      });
    } else if (appendedUserReply) {
      const replierUser = auth?.userId
        ? await prisma.user.findUnique({
            where: { id: auth.userId },
            select: { firstName: true, lastName: true, email: true },
          }).catch(() => null)
        : null;
      const replierName = formatUserDisplayName(replierUser, formatted.userName || 'A singer');

      notifyScopedAdminsOfSubmissionEvent({
        eventType: 'reply',
        songId: id,
        songTitle: updated.title,
        submitterName: replierName,
        senderUserId: auth?.userId || null,
        zoneId: updated.organizationId || 'zone-001',
        churchId: currentMeta.churchId || null,
        replySnippet: appendedUserReply,
      });
    }

    res.json({ success: true, message: 'Submission updated', data: formatted });
  } catch (err) {
    console.error('[submitted-songs:patch]', err);
    res.status(500).json({ success: false, error: 'Failed to update submission' });
  }
});

/** DELETE /submitted-songs/:id — Delete submission */
router.delete('/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await prisma.song.findUnique({ where: { id } });
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Submission not found' });
    }

    await prisma.$transaction([
      prisma.songRoleAssignment.deleteMany({ where: { songId: id } }),
      prisma.programSong.deleteMany({ where: { songId: id } }),
      prisma.songCategory.deleteMany({ where: { songId: id } }),
      prisma.playlistItem.deleteMany({ where: { songId: id } }),
      prisma.mediaDoodle.deleteMany({ where: { songId: id } }),
      prisma.userSongNote.deleteMany({ where: { songId: id } }),
      prisma.songHistory.deleteMany({ where: { songId: id } }),
      prisma.song.delete({ where: { id } }),
    ]);
    await prisma.setting.delete({ where: { key: `submitted_song_meta_${id}` } }).catch(() => {});

    broadcast('submitted_song', id, { id, deleted: true });
    res.json({ success: true, message: 'Submission deleted' });
  } catch (err: any) {
    console.error('[submitted-songs:delete]', err);
    res.status(500).json({ success: false, error: err?.message || 'Failed to delete submission' });
  }
});

export default router;
