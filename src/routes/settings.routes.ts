import { Router, Request, Response } from 'express';
import { z } from 'zod';
import prisma from '../lib/prisma';
import { requireAuth } from '../auth/auth.middleware';
import { canManageAllTenants, canManageTenant } from '../auth/permissions';
import { broadcast } from '../ws/wsServer';
import {
  getMirroredGeofenceKeys,
  hasDelegatedAdminScreen,
  isHQGeofenceZone,
  resolveEffectiveGeofence,
} from '../services/attendanceGeofence.logic';

const router = Router();
const idSchema = z.string().min(1).max(200);

function canUpdateSettingKey(key: string, role: unknown, adminScreens?: unknown): boolean {
  if (canManageAllTenants(role)) return true;
  if (key === 'geofence' || key.startsWith('geofence_')) {
    return canManageTenant(role) || hasDelegatedAdminScreen(adminScreens, 'geofence');
  }
  if (key.startsWith('clockin_session_')) {
    return canManageTenant(role) || hasDelegatedAdminScreen(adminScreens, 'attendance');
  }
  if (key.startsWith('master_')) {
    return canManageTenant(role);
  }
  return false;
}

function isHQGeofenceSettingKey(key: string): boolean {
  if (key === 'geofence' || key === 'geofence_hq' || key === 'geofence_zone-001') {
    return true;
  }
  if (key.startsWith('geofence_')) {
    return isHQGeofenceZone(key.slice('geofence_'.length));
  }
  return false;
}

/** GET /settings/:id */
router.get('/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    // Never cache settings/geofence reads so venue updates take effect immediately everywhere
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    const parsed = idSchema.safeParse(req.params.id);
    if (!parsed.success) return res.status(400).json({ success: false, error: 'Invalid id' });
    const key = parsed.data;

    if (isHQGeofenceSettingKey(key)) {
      const requestedZone =
        key === 'geofence' || key === 'geofence_hq'
          ? 'zone-001'
          : key.slice('geofence_'.length);
      const keysToCheck = Array.from(
        new Set([key, 'geofence_hq', 'geofence_zone-001', 'geofence'])
      );
      const rows = await prisma.setting.findMany({
        where: { key: { in: keysToCheck } },
      });
      const resolved = resolveEffectiveGeofence({
        orgId: requestedZone,
        settings: rows,
      });
      if (!resolved) return res.json({ success: true, data: null });
      const val = typeof resolved.value === 'object' ? (resolved.value as any) : {};
      return res.json({
        success: true,
        data: {
          id: key,
          ...val,
        },
      });
    }

    const row = await prisma.setting.findUnique({ where: { key } });
    if (!row) return res.json({ success: true, data: null });
    const val = typeof row.value === 'object' ? (row.value as any) : {};
    res.json({
      success: true,
      data: {
        id: row.key,
        ...val,
      },
    });
  } catch (err) {
    console.error('[settings/:id:get]', err);
    res.status(500).json({ success: false, error: 'Failed to load settings' });
  }
});

/** PUT /settings/:id */
router.put('/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    const parsed = idSchema.safeParse(req.params.id);
    if (!parsed.success) return res.status(400).json({ success: false, error: 'Invalid id' });

    const key = parsed.data;
    if (!canUpdateSettingKey(key, res.locals.auth?.role, res.locals.auth?.adminScreens)) {
      return res.status(403).json({ success: false, error: 'Forbidden: Insufficient permissions to update settings' });
    }

    const bodyData =
      key === 'geofence' || key.startsWith('geofence_')
        ? { ...(req.body || {}), updatedAt: new Date().toISOString() }
        : req.body || {};

    const targetKeys = getMirroredGeofenceKeys(key);
    let primaryUpdated: any = null;
    for (const targetKey of targetKeys) {
      const saved = await prisma.setting.upsert({
        where: { key: targetKey },
        update: { value: bodyData },
        create: { key: targetKey, value: bodyData },
      });
      if (targetKey === key) primaryUpdated = saved;
      broadcast('settings', targetKey, saved.value);
    }

    res.json({ success: true, data: (primaryUpdated?.value ?? bodyData) });
  } catch (err) {
    console.error('[settings/:id:put]', err);
    res.status(500).json({ success: false, error: 'Failed to update settings' });
  }
});

/** PATCH /settings/:id */
router.patch('/:id', requireAuth, async (req: Request, res: Response) => {
  try {
    const parsed = idSchema.safeParse(req.params.id);
    if (!parsed.success) return res.status(400).json({ success: false, error: 'Invalid id' });

    const key = parsed.data;
    if (!canUpdateSettingKey(key, res.locals.auth?.role, res.locals.auth?.adminScreens)) {
      return res.status(403).json({ success: false, error: 'Forbidden: Insufficient permissions to update settings' });
    }

    const bodyData = req.body || {};
    const targetKeys = getMirroredGeofenceKeys(key);

    // Read base state from requested key (or its HQ mirror if requested key didn't exist yet)
    const existingRows = await prisma.setting.findMany({
      where: { key: { in: targetKeys } },
    });
    const baseRow =
      existingRows.find((r) => r.key === key) || existingRows[0] || null;
    const prevVal =
      baseRow && typeof baseRow.value === 'object' ? (baseRow.value as any) : {};
    const nextVal =
      key === 'geofence' || key.startsWith('geofence_')
        ? { ...prevVal, ...bodyData, updatedAt: new Date().toISOString() }
        : { ...prevVal, ...bodyData };

    let primaryUpdated: any = null;
    for (const targetKey of targetKeys) {
      const saved = await prisma.setting.upsert({
        where: { key: targetKey },
        update: { value: nextVal },
        create: { key: targetKey, value: nextVal },
      });
      if (targetKey === key) primaryUpdated = saved;
      broadcast('settings', targetKey, saved.value);
    }

    res.json({ success: true, data: (primaryUpdated?.value ?? nextVal) });
  } catch (err) {
    console.error('[settings/:id:patch]', err);
    res.status(500).json({ success: false, error: 'Failed to update settings' });
  }
});

export default router;
