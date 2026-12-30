import { Router, Request, Response, NextFunction } from 'express';
import prisma from '../lib/prisma';
import { requireAuth } from '../auth/auth.middleware';
import { isHQRole } from '../auth/permissions';
import { broadcast } from '../ws/wsServer';
import { isHQGeofenceZone } from '../services/attendanceGeofence.logic';
import {
  cleanMediaDisplayTitle,
  deriveYouTubeThumbnail,
  inferEffectiveMediaType,
} from '../services/mediaClassification.logic';

const router = Router();

function requireHQMediaAdmin(req: Request, res: Response, next: NextFunction) {
  const auth = res.locals.auth;
  if (isHQRole(auth?.role) || Boolean(req.tenant?.isHQAdmin)) {
    return next();
  }
  return res.status(403).json({
    success: false,
    error: 'Forbidden: Only Headquarters administrators can manage Media Studio.',
  });
}

export interface MediaStudioMeta {
  description?: string;
  category?: string;
  vocalPart?: string;
  isFeatured?: boolean;
  visibility?: 'published' | 'unlisted';
}

function shapeMedia(m: any, meta?: MediaStudioMeta | null) {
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
  const visibility = meta?.visibility === 'unlisted' ? 'unlisted' : 'published';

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
    description: typeof meta?.description === 'string' ? meta.description : '',
    category: typeof meta?.category === 'string' && meta.category.trim() ? meta.category.trim() : null,
    vocalPart: typeof meta?.vocalPart === 'string' && meta.vocalPart.trim() ? meta.vocalPart.trim() : null,
    isFeatured: Boolean(meta?.isFeatured),
    visibility,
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

async function clearOtherFeaturedVideos(exceptMediaId: string) {
  try {
    const featuredRows = await prisma.setting.findMany({
      where: { key: { startsWith: 'media_meta_' } },
    });
    for (const row of featuredRows) {
      const val = row.value && typeof row.value === 'object' ? (row.value as any) : null;
      if (val?.isFeatured && row.key !== `media_meta_${exceptMediaId}`) {
        await prisma.setting.update({
          where: { key: row.key },
          data: { value: { ...val, isFeatured: false } },
        });
      }
    }
  } catch (err) {
    console.warn('[media:clearOtherFeaturedVideos]', err);
  }
}

// GET /media - List media
router.get('/', requireAuth, async (req: Request, res: Response) => {
  try {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    const { folder, type, zoneId, search, includeUnlisted } = req.query as Record<string, string>;
    const effectiveZoneId = zoneId || req.tenant?.effectiveZoneId || 'zone-001';
    const normalizedRequestedType = type ? type.trim().toLowerCase() : '';
    const showUnlisted = includeUnlisted === 'true' || includeUnlisted === '1';

    const andConditions: any[] = [];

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
    const r2Filtered = assets.filter((a) => {
      const url = (a as any).url || (a as any).videoUrl || '';
      return url.includes('r2.dev') || url.includes(R2_DOMAIN) || !url.includes('cloudinary.com');
    });

    const metaMap = new Map<string, MediaStudioMeta>();
    if (r2Filtered.length > 0) {
      const candidateIdsForMeta =
        normalizedRequestedType === 'video' || r2Filtered.length <= 400
          ? r2Filtered.map((a) => `media_meta_${a.id}`)
          : r2Filtered
              .filter(
                (a) =>
                  String(a.type || '').toLowerCase() === 'video' ||
                  String(a.folder || '').toLowerCase().startsWith('video') ||
                  /\.(mp4|mov|m4v|m3u8)$/i.test(a.url) ||
                  /youtube\.com|youtu\.be|vimeo\.com/i.test(a.url)
              )
              .map((a) => `media_meta_${a.id}`);

      if (candidateIdsForMeta.length > 0) {
        const metaRows = await prisma.setting
          .findMany({ where: { key: { in: candidateIdsForMeta } } })
          .catch(() => []);
        for (const row of metaRows) {
          if (row.value && typeof row.value === 'object') {
            metaMap.set(row.key.slice('media_meta_'.length), row.value as MediaStudioMeta);
          }
        }
      }
    }

    let shapedAssets = r2Filtered.map((a) => shapeMedia(a, metaMap.get(a.id)));

    if (normalizedRequestedType && normalizedRequestedType !== 'all') {
      shapedAssets = shapedAssets.filter((item) => item.type === normalizedRequestedType);
    }

    if (!showUnlisted) {
      shapedAssets = shapedAssets.filter((item) => item.visibility !== 'unlisted');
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
    const defaultCategories = ['Praise Night', 'Rehearsal', 'Vocal Parts', 'Specials'];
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
    const metaRow = await prisma.setting
      .findUnique({ where: { key: `media_meta_${asset.id}` } })
      .catch(() => null);
    const meta =
      metaRow?.value && typeof metaRow.value === 'object'
        ? (metaRow.value as MediaStudioMeta)
        : null;
    res.json({ success: true, data: shapeMedia(asset, meta) });
  } catch (err) {
    console.error('[media:get:id]', err);
    res.status(500).json({ success: false, error: 'Failed to load media asset' });
  }
});

// POST /media - Create media item (HQ Admins only)
router.post('/', requireAuth, requireHQMediaAdmin, async (req: Request, res: Response) => {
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

    const meta: MediaStudioMeta = {
      description: typeof body.description === 'string' ? body.description.trim() : '',
      category: typeof body.category === 'string' ? body.category.trim() : undefined,
      vocalPart: typeof body.vocalPart === 'string' ? body.vocalPart.trim() : undefined,
      isFeatured: Boolean(body.isFeatured),
      visibility: body.visibility === 'unlisted' ? 'unlisted' : 'published',
    };

    if (
      meta.description ||
      meta.category ||
      meta.vocalPart ||
      meta.isFeatured ||
      meta.visibility === 'unlisted'
    ) {
      if (meta.isFeatured) {
        await clearOtherFeaturedVideos(id);
      }
      await prisma.setting
        .upsert({
          where: { key: `media_meta_${id}` },
          create: { key: `media_meta_${id}`, value: meta as any },
          update: { value: meta as any },
        })
        .catch((e) => console.warn('[media:post:meta]', e));
    }

    const shaped = shapeMedia(created, meta);
    broadcast('media', orgId, shaped);
    broadcast('media', 'zone-001', shaped);
    res.status(201).json({ success: true, data: shaped });
  } catch (err) {
    console.error('[media:post]', err);
    res.status(500).json({ success: false, error: 'Failed to create media' });
  }
});

// PATCH /media/:id - Update media item (HQ Admins only)
router.patch('/:id', requireAuth, requireHQMediaAdmin, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const updates = req.body || {};

    const existing = await prisma.mediaAsset.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ success: false, error: 'Media not found' });

    const updateData: any = {};
    if (updates.title !== undefined || updates.name !== undefined) {
      updateData.title = String(updates.title ?? updates.name ?? '').trim() || existing.title;
    }
    if (updates.url !== undefined || updates.videoUrl !== undefined) {
      updateData.url = String(updates.url ?? updates.videoUrl ?? '').trim();
    }
    if (updates.thumbnailUrl !== undefined || updates.thumbnail !== undefined) {
      const nextThumb = updates.thumbnailUrl ?? updates.thumbnail;
      updateData.thumbnail = nextThumb ? String(nextThumb).trim() : null;
    }
    if (updates.type !== undefined) updateData.type = updates.type;
    if (updates.folder !== undefined) updateData.folder = updates.folder;

    const updated =
      Object.keys(updateData).length > 0
        ? await prisma.mediaAsset.update({
            where: { id },
            data: updateData,
          })
        : existing;

    const metaKey = `media_meta_${id}`;
    const existingMetaRow = await prisma.setting
      .findUnique({ where: { key: metaKey } })
      .catch(() => null);
    const prevMeta: MediaStudioMeta =
      existingMetaRow?.value && typeof existingMetaRow.value === 'object'
        ? (existingMetaRow.value as MediaStudioMeta)
        : {};

    const nextMeta: MediaStudioMeta = {
      ...prevMeta,
      ...(updates.description !== undefined
        ? { description: String(updates.description || '').trim() }
        : {}),
      ...(updates.category !== undefined
        ? { category: updates.category ? String(updates.category).trim() : '' }
        : {}),
      ...(updates.vocalPart !== undefined
        ? { vocalPart: updates.vocalPart ? String(updates.vocalPart).trim() : '' }
        : {}),
      ...(updates.isFeatured !== undefined ? { isFeatured: Boolean(updates.isFeatured) } : {}),
      ...(updates.visibility !== undefined
        ? { visibility: updates.visibility === 'unlisted' ? 'unlisted' : 'published' }
        : {}),
    };

    if (updates.isFeatured === true) {
      await clearOtherFeaturedVideos(id);
    }

    await prisma.setting
      .upsert({
        where: { key: metaKey },
        create: { key: metaKey, value: nextMeta as any },
        update: { value: nextMeta as any },
      })
      .catch((e) => console.warn('[media:patch:meta]', e));

    const shaped = shapeMedia(updated, nextMeta);
    broadcast('media', updated.organizationId || 'zone-001', shaped);
    broadcast('media', 'zone-001', shaped);
    res.json({ success: true, data: shaped });
  } catch (err) {
    console.error('[media:patch]', err);
    res.status(500).json({ success: false, error: 'Failed to update media' });
  }
});

// DELETE /media/:id - Delete media item (HQ Admins only)
router.delete('/:id', requireAuth, requireHQMediaAdmin, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const existing = await prisma.mediaAsset.findUnique({ where: { id } });
    if (!existing) return res.status(404).json({ success: false, error: 'Media not found' });

    await prisma.mediaAsset.delete({ where: { id } });
    await prisma.setting.deleteMany({ where: { key: `media_meta_${id}` } }).catch(() => {});
    broadcast('media', existing.organizationId || 'zone-001', { id, deleted: true });
    broadcast('media', 'zone-001', { id, deleted: true });
    res.json({ success: true, data: { id, deleted: true } });
  } catch (err) {
    console.error('[media:delete]', err);
    res.status(500).json({ success: false, error: 'Failed to delete media' });
  }
});

export default router;
