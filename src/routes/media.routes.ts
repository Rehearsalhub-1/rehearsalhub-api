import { Router, Request, Response } from 'express';
import prisma from '../lib/prisma';
import { requireAuth, requireAdminScreen } from '../auth/auth.middleware';
import { broadcast } from '../ws/wsServer';
import { isHQGeofenceZone } from '../services/attendanceGeofence.logic';
import {
  cleanMediaDisplayTitle,
  deriveYouTubeThumbnail,
  inferEffectiveMediaType,
} from '../services/mediaClassification.logic';

const router = Router();
const requireMediaEditor = requireAdminScreen('media', 'master_library', 'programs');

function shapeMedia(m: any) {
  const url = m.url || m.videoUrl || '';
  const effectiveType = inferEffectiveMediaType({
    type: m.type,
    folder: m.folder,
    url,
    mimeType: m.mimeType || m.format,
    title: m.title || m.name,
  });
  const thumb =
    m.thumbnail ||
    m.thumbnailUrl ||
    (effectiveType === 'video' ? deriveYouTubeThumbnail(url) : null) ||
    null;
  const fallbackPrefix = effectiveType === 'video' ? 'Rehearsal Video' : 'Rehearsal Asset';
  const title = cleanMediaDisplayTitle(m.title || m.name, m.createdAt, fallbackPrefix);

  return {
    id: m.id,
    title,
    name: title,
    url,
    videoUrl: effectiveType === 'video' ? url : (m.videoUrl || ''),
    thumbnailUrl: thumb,
    thumbnail: thumb,
    type: effectiveType,
    folder: m.folder || 'general',
    size: m.size ? Number(m.size) : 0,
    format: m.mimeType || m.format || null,
    views: m.views || 0,
    likes: m.likes || 0,
    organizationId: m.organizationId || null,
    zoneId: m.organizationId || 'zone-001',
    groupId: m.groupId || null,
    subgroupId: m.groupId || null,
    churchId: m.groupId || null,
    createdAt: m.createdAt,
    updatedAt: m.updatedAt,
  };
}

// GET /media - List media
router.get('/', requireAuth, async (req: Request, res: Response) => {
  try {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    const { folder, type, zoneId, search } = req.query as Record<string, string>;
    const effectiveZoneId = zoneId || req.tenant?.effectiveZoneId || 'zone-001';
    const normalizedRequestedType = type ? type.trim().toLowerCase() : '';

    const andConditions: any[] = [];

    // Tenancy Filter: Strictly isolate regional zones; HQ sub-groups share HQ ('zone-001' + null global HQ items)
    if (effectiveZoneId && effectiveZoneId !== 'all' && effectiveZoneId !== 'global') {
      if (isHQGeofenceZone(effectiveZoneId)) {
        const hqOrgs = Array.from(new Set([effectiveZoneId, 'zone-001']));
        andConditions.push({
          OR: [
            { organizationId: { in: hqOrgs } },
            { organizationId: null },
          ],
        });
      } else {
        andConditions.push({ organizationId: effectiveZoneId });
      }
    }

    if (folder && folder !== 'all') {
      andConditions.push({ folder });
    } else {
      andConditions.push({
        NOT: [
          { folder: { startsWith: 'audiolab' } },
          { folder: { startsWith: 'statuses' } },
          { folder: { startsWith: 'takes' } },
          { folder: { startsWith: 'avatars' } },
          { folder: { startsWith: 'personal' } },
        ],
      });
    }

    if (normalizedRequestedType && normalizedRequestedType !== 'all') {
      if (normalizedRequestedType === 'video') {
        // Capture explicit video types, video folders, MP4/MOV uploads, and YouTube/Vimeo links
        // even when legacy uploads defaulted the `type` column to 'AUDIO'.
        andConditions.push({
          OR: [
            { type: { in: ['video', 'VIDEO', 'Video'] } },
            { folder: { in: ['video', 'videos', 'VIDEO', 'VIDEOS'] } },
            { mimeType: { startsWith: 'video/', mode: 'insensitive' } },
            { mimeType: { in: ['mp4', 'MP4', 'mov', 'MOV', 'm4v', 'M4V'] } },
            { url: { contains: 'youtube.com', mode: 'insensitive' } },
            { url: { contains: 'youtu.be', mode: 'insensitive' } },
            { url: { contains: 'vimeo.com', mode: 'insensitive' } },
            { url: { endsWith: '.mp4', mode: 'insensitive' } },
            { url: { endsWith: '.mov', mode: 'insensitive' } },
            { url: { endsWith: '.m4v', mode: 'insensitive' } },
            { url: { endsWith: '.m3u8', mode: 'insensitive' } },
          ],
        });
      } else {
        andConditions.push({
          type: {
            in: [
              normalizedRequestedType,
              normalizedRequestedType.toUpperCase(),
              normalizedRequestedType.charAt(0).toUpperCase() + normalizedRequestedType.slice(1),
            ],
          },
        });
      }
    }

    if (search && search.trim()) {
      andConditions.push({
        title: {
          contains: search.trim(),
          mode: 'insensitive',
        },
      });
    }

    const whereClause = andConditions.length > 0 ? { AND: andConditions } : {};

    const assets = await prisma.mediaAsset.findMany({
      where: whereClause,
      orderBy: { createdAt: 'desc' },
    });

    const R2_DOMAIN = process.env.R2_PUBLIC_URL || 'r2.dev';
    let shapedAssets = assets
      .filter((a) => {
        const url = (a as any).url || (a as any).videoUrl || '';
        return url.includes('r2.dev') || url.includes(R2_DOMAIN) || !url.includes('cloudinary.com');
      })
      .map(shapeMedia);

    if (normalizedRequestedType && normalizedRequestedType !== 'all') {
      shapedAssets = shapedAssets.filter((item) => item.type === normalizedRequestedType);
    }

    res.json({ success: true, count: shapedAssets.length, data: shapedAssets });
  } catch (err) {
    console.error('[media:get]', err);
    res.status(500).json({ success: false, error: 'Failed to load media assets' });
  }
});

// GET /media/categories - List media folders/categories
router.get('/categories', requireAuth, async (_req: Request, res: Response) => {
  try {
    const defaultCategories = ['Rehearsal', 'Praise Night', 'Vocal Parts', 'Live', 'Special Events'];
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
router.post('/', requireAuth, requireMediaEditor, async (req: Request, res: Response) => {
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

    const mediaUrl = (body.url || body.videoUrl || '').trim();
    const effectiveType = inferEffectiveMediaType({
      type: body.type,
      folder: body.folder,
      url: mediaUrl,
      mimeType: body.format || body.mimeType,
      title: body.title || body.name,
    });
    const thumbnail =
      body.thumbnail ||
      body.thumbnailUrl ||
      (effectiveType === 'video' ? deriveYouTubeThumbnail(mediaUrl) : null) ||
      null;

    const created = await prisma.mediaAsset.create({
      data: {
        id,
        title: (body.title || body.name || 'Untitled Media').trim(),
        url: mediaUrl,
        thumbnail,
        type: effectiveType,
        folder: body.folder || (effectiveType === 'video' ? 'video' : 'general'),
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
router.patch('/:id', requireAuth, requireMediaEditor, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const auth = res.locals.auth;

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
router.delete('/:id', requireAuth, requireMediaEditor, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const auth = res.locals.auth;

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
