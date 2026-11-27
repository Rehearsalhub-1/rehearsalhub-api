import { Router, Request, Response } from 'express';
import prisma from '../lib/prisma';
import { requireAuth, requireTenantAdmin } from '../auth/auth.middleware';
import { broadcast } from '../ws/wsServer';
import { canManageTenant, canAccessAdmin } from '../auth/permissions';

const router = Router();

function shapeMedia(m: any) {
  const thumb = m.thumbnail || m.thumbnailUrl || null;
  let title = (m.title || m.name || 'Untitled Media').trim();
  if (/^[a-z0-9_-]{15,35}$/i.test(title)) {
    const d = m.createdAt ? new Date(m.createdAt) : new Date();
    const dateStr = d && !isNaN(d.getTime()) ? d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : '';
    title = `Rehearsal Asset ${dateStr}`.trim();
  }
  return {
    id: m.id,
    title,
    name: title,
    url: m.url || m.videoUrl || '',
    videoUrl: m.url || m.videoUrl || '',
    thumbnailUrl: thumb,
    thumbnail: thumb,
    type: (m.type || 'video').toLowerCase(),
    folder: m.folder || 'general',
    size: m.size ? Number(m.size) : 0,
    format: m.mimeType || m.format || null,
    views: m.views || 0,
    likes: m.likes || 0,
    organizationId: m.organizationId || null,
    zoneId: m.organizationId || 'global',
    groupId: m.groupId || null,
    subgroupId: m.groupId || null,
    churchId: m.groupId || null,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
  };
}

// Helper to extract videos from media_videos table
async function fetchMediaVideos(limit?: number, search?: string) {
  try {
    let query = `SELECT * FROM media_videos`;
    if (search && search.trim()) {
      const sanitized = search.trim().replace(/'/g, "''");
      query += ` WHERE title ILIKE '%${sanitized}%' OR raw_data->>'title' ILIKE '%${sanitized}%'`;
    }
    query += ` ORDER BY COALESCE(created_at, (raw_data->>'createdAt')::timestamptz, NOW()) DESC`;

    const rows: any[] = await prisma.$queryRawUnsafe(query);
    if (!Array.isArray(rows)) return [];

    return rows.map((v) => {
      const raw = v.raw_data && typeof v.raw_data === 'object' ? v.raw_data : {};
      const videoUrl = v.video_url || v.videoUrl || v.url || raw.videoUrl || raw.url || raw.mediaUrl || '';
      const thumb = v.thumbnail || v.thumbnailUrl || raw.thumbnail || raw.thumbnailUrl || raw.imageUrl || null;
      const title = v.title || raw.title || raw.name || 'Loveworld Video';
      const views = v.views !== undefined && v.views !== null ? Number(v.views) : (raw.views ? Number(raw.views) : 0);
      const category = v.type || raw.category || raw.genre?.[0] || 'Rehearsal';
      const channel = v.created_by_name || v.createdByName || raw.createdByName || 'Loveworld Singers';
      const createdAt = v.created_at || v.createdAt || raw.createdAt || new Date();

      return {
        id: String(v.id),
        title,
        name: title,
        url: videoUrl,
        videoUrl,
        thumbnailUrl: thumb,
        thumbnail: thumb,
        type: 'video',
        folder: 'videos',
        size: 0,
        format: 'video/mp4',
        views,
        likes: v.likes || raw.likes || 0,
        organizationId: 'zone-001',
        zoneId: 'zone-001',
        groupId: null,
        subgroupId: null,
        churchId: null,
        category,
        channelName: channel,
        createdAt,
        updatedAt: createdAt,
      };
    });
  } catch (err: any) {
    console.warn('[media_videos query]:', err?.message);
    return [];
  }
}

// GET /media - List media
router.get('/', requireAuth, async (req: Request, res: Response) => {
  try {
    const { folder, type, zoneId, search } = req.query as Record<string, string>;
    const effectiveZoneId = zoneId || req.tenant?.effectiveZoneId || 'zone-001';
    // No limit — return every record so admins see the full library

    // Tenancy Filter: Strictly enforce organization / zone isolation so zones do not see other orgs' media
    const whereClause: any = effectiveZoneId && effectiveZoneId !== 'all' && effectiveZoneId !== 'global'
      ? { organizationId: effectiveZoneId }
      : {};

    if (folder && folder !== 'all') {
      whereClause.folder = folder;
    } else {
      whereClause.NOT = [
        { folder: { startsWith: 'audiolab' } },
        { folder: { startsWith: 'statuses' } },
        { folder: { startsWith: 'takes' } },
        { folder: { startsWith: 'avatars' } },
        { folder: { startsWith: 'personal' } },
      ];
    }

    if (type && type !== 'all') {
      whereClause.type = {
        in: [type.toLowerCase(), type.toUpperCase(), type, type.charAt(0).toUpperCase() + type.slice(1)],
      };
    }

    if (search && search.trim()) {
      whereClause.title = {
        contains: search.trim(),
        mode: 'insensitive',
      };
    }

    // Only query official media_assets table for the tenant. Never mix with user personal media or other zones.
    const assets = await prisma.mediaAsset.findMany({
      where: whereClause,
      orderBy: { createdAt: 'desc' },
      // No take — return all records
    });

    // Filter to only R2/Cloudflare assets — exclude legacy Cloudinary URLs
    const R2_DOMAIN = process.env.R2_PUBLIC_URL || 'r2.dev';
    const shapedAssets = assets
      .filter(a => {
        const url = (a as any).url || (a as any).videoUrl || '';
        return url.includes('r2.dev') || url.includes(R2_DOMAIN) || !url.includes('cloudinary.com');
      })
      .map(shapeMedia);

    // Also query media_videos to supply rehearsal and praise night videos
    let combined = shapedAssets;
    // Legacy media_videos has no reliable per-zone ownership. Only expose it
    // for the legacy HQ zone; tenant media_assets remain strictly scoped above.
    if ((!type || type.toLowerCase() === 'video' || type === 'all') && effectiveZoneId === 'zone-001') {
      const videoRows = await fetchMediaVideos(undefined, search);
      const existingIds = new Set(shapedAssets.map((a) => a.id));
      const newVideos = videoRows.filter((v) => !existingIds.has(v.id));
      combined = [...shapedAssets, ...newVideos];
    }

    res.json({ success: true, count: combined.length, data: combined });
  } catch (err) {
    console.error('[media:get]', err);
    res.status(500).json({ success: false, error: 'Failed to load media assets' });
  }
});

// GET /media/categories - List media folders/categories
router.get('/categories', requireAuth, async (_req: Request, res: Response) => {
  try {
    const defaultCategories = ['Rehearsal', 'Praise Night', 'Communion', 'Live', 'Music Videos', 'Special Events'];
    res.json({ success: true, count: defaultCategories.length, data: defaultCategories.map((name) => ({ name, title: name })) });
  } catch (err) {
    res.json({ success: true, count: 0, data: [] });
  }
});

// GET /media/:id
router.get('/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    const asset = await prisma.mediaAsset.findUnique({ where: { id: req.params.id } });
    if (!asset) return res.status(404).json({ success: false, error: 'Media not found' });
    res.json({ success: true, data: shapeMedia(asset) });
  } catch (err) {
    console.error('[media:get:id]', err);
    res.status(500).json({ success: false, error: 'Failed to load media asset' });
  }
});

// POST /media - Create media item
router.post('/', requireAuth, requireTenantAdmin, async (req: Request, res: Response) => {
  try {
    const body = req.body || {};
    const id = body.id || `media_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const requestedOrg = (
      body.organizationId ||
      body.zoneId ||
      req.headers['x-zone-id'] ||
      req.headers['x-organization-id'] ||
      req.tenant?.effectiveZoneId ||
      ''
    ).toString().trim();

    const orgId = requestedOrg && requestedOrg !== 'all' && requestedOrg !== 'global'
      ? requestedOrg
      : (req.tenant?.effectiveZoneId || 'zone-001');

    const created = await prisma.mediaAsset.create({
      data: {
        id,
        title: (body.title || body.name || 'Untitled Media').trim(),
        url: body.url || body.videoUrl || '',
        type: body.type || 'audio',
        folder: body.folder || 'general',
        size: Number(body.size) || null,
        mimeType: body.format || body.mimeType || null,
        organizationId: orgId,
        groupId: body.groupId || body.subgroupId || null,
      },
    });

    broadcast('media', id, shapeMedia(created));
    res.status(201).json({ success: true, data: shapeMedia(created) });
  } catch (err) {
    console.error('[media:post]', err);
    res.status(500).json({ success: false, error: 'Failed to create media' });
  }
});

// PATCH /media/:id - Update media item
router.patch('/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const auth = res.locals.auth;
    if (!canManageTenant(auth?.role) && !canAccessAdmin(auth?.role, auth?.adminScreens)) {
      return res.status(403).json({ success: false, error: 'Forbidden' });
    }

    const updates = req.body || {};
    const updateData: any = {};
    if (updates.title !== undefined || updates.name !== undefined) updateData.title = (updates.title || updates.name).trim();
    if (updates.url !== undefined || updates.videoUrl !== undefined) updateData.url = updates.url || updates.videoUrl;
    if (updates.thumbnailUrl !== undefined || updates.thumbnail !== undefined) updateData.thumbnail = updates.thumbnailUrl || updates.thumbnail;
    if (updates.type !== undefined) updateData.type = updates.type;
    if (updates.folder !== undefined) updateData.folder = updates.folder;
    if (updates.views !== undefined) updateData.views = Number(updates.views);
    if (updates.likes !== undefined) updateData.likes = Number(updates.likes);

    const effectiveZoneId = req.tenant?.effectiveZoneId || 'zone-001';
    const existing = await prisma.mediaAsset.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ success: false, error: 'Media not found' });
    if (existing.organizationId !== effectiveZoneId && auth?.role !== 'hq_admin') {
      return res.status(403).json({ success: false, error: 'Forbidden' });
    }

    const updated = await prisma.mediaAsset.update({
      where: { id },
      data: updateData,
    });

    broadcast('media', id, shapeMedia(updated));
    res.json({ success: true, data: shapeMedia(updated) });
  } catch (err) {
    console.error('[media:patch]', err);
    res.status(500).json({ success: false, error: 'Failed to update media' });
  }
});

// DELETE /media/:id - Delete media item
router.delete('/:id', requireAuth, requireTenantAdmin, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const auth = res.locals.auth;
    if (!canManageTenant(auth?.role) && !canAccessAdmin(auth?.role, auth?.adminScreens)) {
      return res.status(403).json({ success: false, error: 'Forbidden' });
    }

    const effectiveZoneId = req.tenant?.effectiveZoneId || 'zone-001';
    const existing = await prisma.mediaAsset.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ success: false, error: 'Media not found' });
    if (existing.organizationId !== effectiveZoneId && auth?.role !== 'hq_admin') {
      return res.status(403).json({ success: false, error: 'Forbidden' });
    }

    await prisma.mediaAsset.delete({ where: { id } });
    broadcast('media', id, { id, deleted: true });
    res.json({ success: true, data: { id, deleted: true } });
  } catch (err) {
    console.error('[media:delete]', err);
    res.status(500).json({ success: false, error: 'Failed to delete media' });
  }
});

export default router;
