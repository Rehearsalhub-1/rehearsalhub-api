import { Router, Request, Response } from 'express';
import prisma from '../lib/prisma';
import { requireAuth } from '../auth/auth.middleware';
import { canAccessAdmin } from '../auth/permissions';

const router = Router();

function requireMasterEditor(req: Request, res: Response, next: any): void {
  const role = String(res.locals.auth?.role || '').toLowerCase();
  const adminScreens = res.locals.auth?.adminScreens;
  if (!canAccessAdmin(role, adminScreens)) {
    res.status(403).json({ success: false, error: 'Forbidden' });
    return;
  }
  next();
}

// GET /master-songs — Returns official Public Master Songs with optional pagination & search
router.get('/', async (req: Request, res: Response) => {
  try {
    const page = Math.max(1, parseInt(req.query.page as string) || 1);
    const hasPagination = req.query.page !== undefined || req.query.limit !== undefined;
    const limitParam = req.query.limit ? parseInt(req.query.limit as string) : (req.query.page ? 50 : 0);
    const limit = limitParam > 0 ? Math.min(limitParam, 500) : undefined;
    const skip = limit && hasPagination ? (page - 1) * limit : undefined;
    const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';

    const where: any = { isMaster: true };
    if (search) {
      where.OR = [
        { title: { contains: search, mode: 'insensitive' } },
        { writer: { contains: search, mode: 'insensitive' } },
        { leadSinger: { contains: search, mode: 'insensitive' } },
        { category: { contains: search, mode: 'insensitive' } },
      ];
    }

    const [total, songs] = await Promise.all([
      hasPagination ? prisma.song.count({ where }) : Promise.resolve(0),
      prisma.song.findMany({
        where,
        include: {
          roleAssignments: { include: { user: true } },
          programSongs: {
            include: {
              program: {
                select: { id: true, name: true, bannerImage: true }
              }
            },
            take: 1,
          }
        },
        orderBy: { title: 'asc' },
        ...(skip !== undefined ? { skip } : {}),
        ...(limit !== undefined ? { take: limit } : {}),
      }),
    ]);

    const formattedSongs = songs.map((s: any) => {
      const primaryProgram = s.programSongs?.[0]?.program;
      const progName = primaryProgram?.name || null;
      const leadSingerRole = s.roleAssignments?.find(
        (r: any) => r.role === 'LEAD_SINGER' || r.role === 'lead_singer'
      );
      let resolvedLeadSinger = s.leadSinger || null;
      if (leadSingerRole?.user) {
        const u = leadSingerRole.user;
        const name = [u.firstName, u.lastName].filter(Boolean).join(' ') || u.name || u.email;
        if (name) resolvedLeadSinger = name;
      }

      const rawCategories = (s.audioUrls as any)?._categories;
      const resolvedCategories: string[] = Array.isArray(rawCategories) && rawCategories.length > 0
        ? rawCategories
        : (Array.isArray(s.categories) && s.categories.length > 0
          ? s.categories
          : (s.category ? [s.category] : ['Master Library']));
      const primaryCategory = s.category || resolvedCategories[0] || 'Master Library';

      return {
        id: s.id,
        programId: primaryProgram?.id || null,
        praiseNightId: primaryProgram?.id || null,
        program: progName,
        programName: progName,
        programBannerImage: primaryProgram?.bannerImage || null,
        title: s.title || '',
        key: s.key || null,
        tempo: s.tempo || null,
        lyrics: s.lyrics || null,
        writer: s.writer || null,
        solfas: s.solfas || null,
        category: primaryCategory,
        categories: resolvedCategories,
        imageUrl: s.imageUrl || (s as any).image_url || null,
        image: s.imageUrl || (s as any).image_url || null,
        audioFile: s.audioFile || null,
        audioUrls: s.audioUrls || (s.audioFile ? { full: s.audioFile } : null),
        customParts: (() => {
          const fromAudioUrls = (s.audioUrls as any)?._customParts;
          if (Array.isArray(fromAudioUrls) && fromAudioUrls.length > 0) return fromAudioUrls;
          if (Array.isArray(s.customParts) && s.customParts.length > 0) return s.customParts;
          if (s.customParts && typeof s.customParts === 'object') return Object.keys(s.customParts);
          const standardStems = new Set(['full', 'soprano', 'alto', 'tenor', 'bass', 'lead', 'instrumental', 'main', 'master']);
          const rawObj = (s.audioUrls && typeof s.audioUrls === 'object') ? s.audioUrls : {};
          const customKeys = Object.keys(rawObj).filter(k => !k.startsWith('_') && !standardStems.has(k.toLowerCase()));
          return customKeys.length > 0 ? customKeys : [];
        })(),
        conductor: s.conductor || null,
        conductorDocUrl: (s.audioUrls as any)?._conductorDocUrl || null,
        leadSinger: resolvedLeadSinger,
        drummer: s.drummer || null,
        bassGuitarist: s.bassGuitarist || null,
        leadKeyboardist: s.leadKeyboardist || null,
        leadGuitarist: s.leadGuitarist || null,
        status: s.status || 'active',
        isMaster: true,
        isMinistered: s.isMinistered,
        rehearsalCount: Math.max(0, parseInt(s.rehearsalCount ?? (s as any).rehearsal_count, 10) || 0),
        comments: (() => {
          if (!s.comments) return s.notes ? [{ id: `comment-${s.id}`, text: s.notes, date: s.updatedAt || s.createdAt, author: 'Coordinator' }] : [];
          if (typeof s.comments === 'string') {
            try {
              const p = JSON.parse(s.comments);
              return Array.isArray(p) ? p : [p];
            } catch {
              return [{ id: `comment-${s.id}`, text: s.comments, date: s.updatedAt || s.createdAt, author: 'Coordinator' }];
            }
          }
          return Array.isArray(s.comments) ? s.comments : [];
        })(),
        notes: s.notes || (typeof s.comments === 'string' && !s.comments.trim().startsWith('[') ? s.comments : ''),
        coordinatorComment: s.notes || (typeof s.comments === 'string' && !s.comments.trim().startsWith('[') ? s.comments : ''),
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
      };
    });

    res.json({
      success: true,
      count: formattedSongs.length,
      total: hasPagination ? total : formattedSongs.length,
      page: hasPagination ? page : 1,
      limit: limit || formattedSongs.length,
      hasMore: hasPagination ? (skip || 0) + formattedSongs.length < total : false,
      data: formattedSongs,
    });
  } catch (error) {
    console.error('Error fetching master songs:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch master songs' });
  }
});

// GET /master-songs/:id
router.get('/:id', async (req: Request, res: Response) => {
  try {
    const s = await prisma.song.findUnique({
      where: { id: req.params.id },
      include: {
        roleAssignments: { include: { user: true } },
        programSongs: {
          include: {
            program: {
              select: { id: true, name: true, bannerImage: true }
            }
          },
          take: 1,
        }
      }
    });
    if (!s) return res.status(404).json({ success: false, error: 'Song not found' });

    const primaryProgram = s.programSongs?.[0]?.program;
    const progName = primaryProgram?.name || null;
    const leadSingerRole = s.roleAssignments?.find(
      (r: any) => r.role === 'LEAD_SINGER' || r.role === 'lead_singer'
    );
    let resolvedLeadSinger = s.leadSinger || null;
    if (leadSingerRole?.user) {
      const u: any = leadSingerRole.user;
      const name = [u.firstName, u.lastName].filter(Boolean).join(' ') || u.name || u.email;
      if (name) resolvedLeadSinger = name;
    }

    const rawCategories = (s.audioUrls as any)?._categories;
    const resolvedCategories: string[] = Array.isArray(rawCategories) && rawCategories.length > 0
      ? rawCategories
      : (Array.isArray((s as any).categories) && (s as any).categories.length > 0
        ? (s as any).categories
        : (s.category ? [s.category] : ['Master Library']));
    const primaryCategory = s.category || resolvedCategories[0] || 'Master Library';

    res.json({
      success: true,
      data: {
        ...s,
        programId: primaryProgram?.id || null,
        praiseNightId: primaryProgram?.id || null,
        program: progName,
        programName: progName,
        programBannerImage: primaryProgram?.bannerImage || null,
        category: primaryCategory,
        categories: resolvedCategories,
        leadSinger: resolvedLeadSinger,
        conductorDocUrl: (s.audioUrls as any)?._conductorDocUrl || null,
      }
    });
  } catch (error) {
    console.error('Error fetching song:', error);
    res.status(500).json({ success: false, error: 'Failed to fetch song' });
  }
});

// POST /master-songs
router.post('/', requireAuth, requireMasterEditor, async (req: Request, res: Response) => {
  try {
    const body = req.body || {};
    const songId = body.id || `master_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;

    const categoriesList: string[] = Array.isArray(body.categories) && body.categories.length > 0
      ? body.categories.map((c: any) => String(c).trim()).filter(Boolean)
      : (body.category ? [String(body.category).trim()].filter(Boolean) : ['Master Library']);
    const primaryCategory = categoriesList[0] || 'Master Library';

    let urls = body.audioUrls || body.audio_urls || null;
    const customList = Array.isArray(body.customParts)
      ? body.customParts
      : (body.customParts && typeof body.customParts === 'object' ? Object.keys(body.customParts) : null);
    if (!urls || typeof urls !== 'object') {
      urls = urls ? { full: urls } : {};
    }
    if (customList && customList.length > 0) {
      urls = { ...urls, _customParts: customList };
    }
    if (body.conductorDocUrl !== undefined && String(body.conductorDocUrl).trim()) {
      urls = { ...urls, _conductorDocUrl: String(body.conductorDocUrl).trim() };
    }
    urls = { ...urls, _categories: categoriesList };

    const row = await prisma.song.create({
      data: {
        id: songId,
        title: body.title || 'Untitled Master Song',
        key: body.key || null,
        tempo: body.tempo || null,
        lyrics: body.lyrics || null,
        writer: body.writer || null,
        category: primaryCategory,
        audioFile: body.audioFile || body.audio_file || null,
        audioUrls: urls,
        conductor: body.conductor || null,
        leadSinger: body.leadSinger || body.lead_singer || null,
        drummer: body.drummer || null,
        bassGuitarist: body.bassGuitarist || body.bass_guitarist || null,
        leadKeyboardist: body.leadKeyboardist || body.lead_keyboardist || null,
        leadGuitarist: body.leadGuitarist || body.lead_guitarist || null,
        solfas: body.solfas || body.solfa || null,
        isMaster: true,
        isMinistered: true,
        status: body.status || 'active',
      },
    });

    res.status(201).json({
      success: true,
      message: 'Master song created',
      data: {
        ...row,
        category: primaryCategory,
        categories: categoriesList,
      }
    });
  } catch (err) {
    console.error('[master POST]', err);
    res.status(500).json({ success: false, error: 'Failed to create master song' });
  }
});

// PATCH /master-songs/:id
router.patch('/:id', requireAuth, requireMasterEditor, async (req: Request, res: Response) => {
  try {
    const songId = req.params.id;
    const body = req.body || {};

    const existing = await prisma.song.findUnique({ where: { id: songId } });
    if (!existing) return res.status(404).json({ success: false, error: 'Master song not found' });

    const data: Record<string, any> = {};
    if (body.title !== undefined) data.title = body.title;
    if (body.key !== undefined) data.key = body.key;
    if (body.tempo !== undefined) data.tempo = body.tempo;
    if (body.lyrics !== undefined) data.lyrics = body.lyrics;
    if (body.writer !== undefined) data.writer = body.writer;
    if (body.audioFile !== undefined || body.audio_file !== undefined) data.audioFile = body.audioFile || body.audio_file;
    if (body.audioUrls !== undefined || body.audio_urls !== undefined) data.audioUrls = body.audioUrls || body.audio_urls;

    if (body.customParts !== undefined) {
      const customList = Array.isArray(body.customParts)
        ? body.customParts
        : (body.customParts && typeof body.customParts === 'object' ? Object.keys(body.customParts) : []);
      const currentUrls = ((data.audioUrls !== undefined ? data.audioUrls : existing.audioUrls) || {}) as Record<string, any>;
      data.audioUrls = { ...currentUrls, _customParts: customList };
    }
    if (body.conductorDocUrl !== undefined) {
      const currentUrls = ((data.audioUrls !== undefined ? data.audioUrls : existing.audioUrls) || {}) as Record<string, any>;
      data.audioUrls = { ...currentUrls, _conductorDocUrl: body.conductorDocUrl ? String(body.conductorDocUrl).trim() : '' };
    }

    if (body.categories !== undefined && Array.isArray(body.categories)) {
      const cleanCategories = body.categories.map((c: any) => String(c).trim()).filter(Boolean);
      data.category = cleanCategories[0] || body.category || existing.category || 'Master Library';
      const currentUrls = ((data.audioUrls !== undefined ? data.audioUrls : existing.audioUrls) || {}) as Record<string, any>;
      data.audioUrls = { ...currentUrls, _categories: cleanCategories };
    } else if (body.category !== undefined) {
      data.category = body.category;
      const currentUrls = ((data.audioUrls !== undefined ? data.audioUrls : existing.audioUrls) || {}) as Record<string, any>;
      const existingCats = Array.isArray(currentUrls._categories) ? currentUrls._categories : [];
      if (existingCats.length <= 1) {
        data.audioUrls = { ...currentUrls, _categories: [body.category] };
      }
    }

    if (body.conductor !== undefined) data.conductor = body.conductor;
    if (body.leadSinger !== undefined || body.lead_singer !== undefined) data.leadSinger = body.leadSinger || body.lead_singer;
    if (body.drummer !== undefined) data.drummer = body.drummer;
    if (body.bassGuitarist !== undefined || body.bass_guitarist !== undefined) data.bassGuitarist = body.bassGuitarist || body.bass_guitarist;
    if (body.leadKeyboardist !== undefined || body.lead_keyboardist !== undefined) data.leadKeyboardist = body.leadKeyboardist || body.lead_keyboardist;
    if (body.leadGuitarist !== undefined || body.lead_guitarist !== undefined) data.leadGuitarist = body.leadGuitarist || body.lead_guitarist;
    if (body.solfas !== undefined || body.solfa !== undefined) data.solfas = body.solfas || body.solfa;
    if (body.status !== undefined) data.status = body.status;
    if (body.rehearsalCount !== undefined || body.rehearsal_count !== undefined) {
      data.rehearsalCount = Math.max(0, parseInt(body.rehearsalCount ?? body.rehearsal_count, 10) || 0);
    }
    if (body.comments !== undefined || body.notes !== undefined || body.coordinatorComment !== undefined) {
      const commentText = body.notes || body.coordinatorComment || (typeof body.comments === 'string' ? body.comments : '');
      data.comments = typeof body.comments === 'object' ? JSON.stringify(body.comments) : (body.comments || commentText);
      data.notes = commentText;
    }

    const updated = await prisma.song.update({ where: { id: songId }, data });
    const rawCategories = (updated.audioUrls as any)?._categories;
    const resolvedCategories: string[] = Array.isArray(rawCategories) && rawCategories.length > 0
      ? rawCategories
      : (updated.category ? [updated.category] : ['Master Library']);

    res.json({
      success: true,
      message: 'Master song updated',
      data: {
        ...updated,
        category: updated.category || resolvedCategories[0] || 'Master Library',
        categories: resolvedCategories,
      }
    });
  } catch (err) {
    console.error('[master PATCH]', err);
    res.status(500).json({ success: false, error: 'Failed to update master song' });
  }
});

// DELETE /master-songs/:id
router.delete('/:id', requireAuth, requireMasterEditor, async (req: Request, res: Response) => {
  try {
    await prisma.song.delete({ where: { id: req.params.id } });
    res.json({ success: true, message: 'Master song deleted' });
  } catch (err) {
    console.error('[master DELETE]', err);
    res.status(500).json({ success: false, error: 'Failed to delete master song' });
  }
});

export default router;
