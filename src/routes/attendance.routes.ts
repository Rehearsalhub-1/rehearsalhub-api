import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import prisma from '../lib/prisma';
import { requireAuth, requireTenantAdmin } from '../auth/auth.middleware';
import { broadcast, broadcastToUsers } from '../ws/wsServer';
import { sendExpoPushToUsers, shapeNotification } from './notifications.routes';
import {
  HQ_ALL_ZONE_IDS,
  buildClockInReminderPayload,
  canActAsAttendanceAdmin,
  evaluateCheckInSecurity,
  getCandidateGeofenceKeys,
  hasDelegatedAdminScreen,
  isHQGeofenceZone,
  parseQrTargetUserId,
  resolveEffectiveGeofence,
} from '../services/attendanceGeofence.logic';

const router = Router();

function shapeAttendance(row: any) {
  const user = row.user || {};
  const manualName = typeof row.qrCode === 'string' && row.qrCode.startsWith('manual:')
    ? row.qrCode.slice(7).trim()
    : '';
  const userName = manualName || [user.firstName, user.lastName].filter(Boolean).join(' ') || user.email || 'Singer';
  const checkInTime = row.checkInTime || row.scannedAt || row.createdAt;
  const d = checkInTime ? new Date(checkInTime) : null;
  const dateString = d ? d.toLocaleDateString('en-CA') : '';
  return {
    id: row.id,
    userId: row.userId,
    userName,
    userEmail: user.email || '',
    userAvatar: user.avatarUrl || null,
    eventName: row.eventName || 'Rehearsal',
    status: row.status || 'present',
    organizationId: row.organizationId,
    zoneId: row.organizationId,
    checkInTime,
    dateString,
    date_string: dateString,
    scannedAt: row.scannedAt || null,
    qrCode: manualName ? null : (row.qrCode || null),
    method: manualName ? 'manual' : (row.qrCode ? 'scanner' : undefined),
    isManual: Boolean(manualName),
    recordedById: row.recordedById || null,
    createdAt: row.createdAt,
  };
}

/** GET /attendance — List attendance */
router.get('/', requireAuth, async (req: Request, res: Response) => {
  try {
    const { zoneId, subGroupId, churchId, groupId, programId, limit, date, startDate, endDate, month } = req.query as Record<string, string>;
    const effectiveZoneId = zoneId || req.tenant?.effectiveZoneId || null;
    const effectiveChurchId = subGroupId || churchId || groupId || (req.tenant?.mode === 'church' ? req.tenant?.effectiveChurchId : null) || null;
    const isGlobal = req.tenant?.isHQAdmin && (req.tenant?.isGlobalView || !effectiveZoneId) && !effectiveChurchId;

    const whereClause: any = {};
    if (!isGlobal) {
      whereClause.organizationId = effectiveZoneId || 'zone-001';
    }
    if (effectiveChurchId) {
      whereClause.user = {
        memberships: {
          some: { groupId: effectiveChurchId },
        },
      };
    }
    if (programId) {
      whereClause.programId = programId;
    }

    // Date filtering support
    if (date) {
      const dayStart = new Date(`${date}T00:00:00.000Z`);
      const dayEnd = new Date(`${date}T23:59:59.999Z`);
      // 14-hour buffer to handle all international timezone shifts
      whereClause.OR = [
        { checkInTime: { gte: new Date(dayStart.getTime() - 14 * 3600 * 1000), lte: new Date(dayEnd.getTime() + 14 * 3600 * 1000) } },
        { createdAt: { gte: new Date(dayStart.getTime() - 14 * 3600 * 1000), lte: new Date(dayEnd.getTime() + 14 * 3600 * 1000) } },
      ];
    } else if (startDate || endDate) {
      const s = startDate ? new Date(startDate) : new Date('2020-01-01');
      const e = endDate ? new Date(endDate) : new Date('2099-12-31');
      whereClause.OR = [
        { checkInTime: { gte: s, lte: e } },
        { createdAt: { gte: s, lte: e } },
      ];
    } else if (month) {
      // e.g. "2026-10"
      const [year, m] = month.split('-').map(Number);
      const s = new Date(Date.UTC(year, m - 1, 1, 0, 0, 0));
      const e = new Date(Date.UTC(year, m, 0, 23, 59, 59, 999));
      whereClause.OR = [
        { checkInTime: { gte: s, lte: e } },
        { createdAt: { gte: s, lte: e } },
      ];
    }

    const takeLimit = limit === 'all'
      ? 100000
      : Math.min(parseInt(limit as string, 10) || 5000, 100000);

    const rows = await prisma.attendance.findMany({
      where: whereClause,
      include: {
        user: true,
      },
      orderBy: { checkInTime: 'desc' },
      take: takeLimit,
    });

    res.json({ success: true, count: rows.length, data: rows.map(shapeAttendance) });
  } catch (err) {
    console.error('[attendance:get]', err);
    res.status(500).json({ success: false, error: 'Failed to load attendance records' });
  }
});

/** GET /attendance/mine & /attendance/personal — Current user's records */
const handleGetMyAttendance = async (req: Request, res: Response) => {
  try {
    const userId = res.locals.auth.userId as string;
    const limit = Math.min(parseInt(req.query.limit as string, 10) || 1000, 5000);
    const rows = await prisma.attendance.findMany({
      where: { userId },
      include: { user: true },
      orderBy: { checkInTime: 'desc' },
      take: limit,
    });
    res.json({ success: true, count: rows.length, data: rows.map(shapeAttendance) });
  } catch (err) {
    console.error('[attendance/mine]', err);
    res.status(500).json({ success: false, error: 'Failed to fetch personal attendance' });
  }
};

router.get('/mine', requireAuth, handleGetMyAttendance);
router.get('/personal', requireAuth, handleGetMyAttendance);

/** GET /attendance/session — Get live clock-in status for a zone or church */
router.get('/session', requireAuth, async (req: Request, res: Response) => {
  try {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
    res.setHeader('Pragma', 'no-cache');
    res.setHeader('Expires', '0');

    const { zoneId, subGroupId, churchId } = req.query as { zoneId?: string; subGroupId?: string; churchId?: string };
    const effectiveChurchId = subGroupId || churchId || (req.tenant?.mode === 'church' ? req.tenant?.effectiveChurchId : null) || null;
    const effectiveScopeId = effectiveChurchId || zoneId || req.tenant?.effectiveZoneId || res.locals.auth?.zoneId || null;
    if (!effectiveScopeId) {
      return res.status(400).json({ success: false, error: 'zoneId query param or tenant scope is required' });
    }
    const key = `clockin_session_${effectiveScopeId}`;

    let setting = await prisma.setting.findUnique({ where: { key } });
    if (!setting && !effectiveChurchId && isHQGeofenceZone(effectiveScopeId) && effectiveScopeId !== 'zone-001') {
      setting = await prisma.setting.findUnique({ where: { key: 'clockin_session_zone-001' } });
    }
    const val: any = setting?.value || {};

    res.json({
      success: true,
      data: {
        zoneId: effectiveScopeId,
        isOpen: val.isOpen !== false, // Defaults to true if never explicitly closed
        lastToggledAt: val.lastToggledAt || null,
        lastReminderAt: val.lastReminderAt || null,
        toggledBy: val.toggledBy || null,
      },
    });
  } catch (err) {
    console.error('[attendance:session:get]', err);
    res.status(500).json({ success: false, error: 'Failed to check clock-in session' });
  }
});

/** POST /attendance/session/toggle — Open or close rehearsal clock-in */
router.post('/session/toggle', requireAuth, requireTenantAdmin, async (req: Request, res: Response) => {
  try {
    const auth = res.locals.auth;
    const { zoneId, subGroupId, churchId, isOpen } = req.body;
    const effectiveChurchId = subGroupId || churchId || (req.tenant?.mode === 'church' ? req.tenant?.effectiveChurchId : null) || null;
    const effectiveScopeId = effectiveChurchId || zoneId || req.tenant?.effectiveZoneId || res.locals.auth?.zoneId || null;
    if (!effectiveScopeId) {
      return res.status(400).json({ success: false, error: 'zoneId is required to toggle session' });
    }
    const key = `clockin_session_${effectiveScopeId}`;
    const existing = await prisma.setting.findUnique({ where: { key } }).catch(() => null);
    const prevVal: any = existing?.value && typeof existing.value === 'object' ? existing.value : {};

    const nextOpen = Boolean(isOpen);
    const updatedValue = {
      ...prevVal,
      isOpen: nextOpen,
      lastToggledAt: new Date().toISOString(),
      // Clear previous reminder timestamp when closing session so reopening starts fresh
      ...(nextOpen ? {} : { lastReminderAt: null }),
      toggledBy: auth.userId || auth.id || 'Coordinator',
    };

    await prisma.setting.upsert({
      where: { key },
      update: { value: updatedValue },
      create: { key, value: updatedValue },
    });

    const payload = {
      zoneId: effectiveScopeId,
      ...updatedValue,
    };
    broadcast('attendance_session', effectiveScopeId, payload);
    if (!effectiveChurchId && isHQGeofenceZone(effectiveScopeId)) {
      broadcast('attendance_session', 'zone-001', payload);
    }

    res.json({
      success: true,
      data: payload,
    });
  } catch (err) {
    console.error('[attendance:session:toggle]', err);
    res.status(500).json({ success: false, error: 'Failed to toggle clock-in session' });
  }
});

/** POST /attendance/check-in & POST /attendance */
const handleCheckIn = async (req: Request, res: Response) => {
  let targetUserId = res.locals.auth?.userId;
  try {
    const auth = res.locals.auth;
    const callerUserId = String(auth?.userId || '').trim();
    const callerIsAdmin = canActAsAttendanceAdmin(auth?.role, auth?.adminScreens);
    const {
      userId,
      targetUserId: bodyTargetUserId,
      user_name,
      userName,
      programId,
      eventName,
      qrCode,
      zoneId,
      churchId,
      subGroupId,
    } = req.body || {};

    // Preliminary anti-spoofing check before resolving memberships or geofences
    const preCheck = evaluateCheckInSecurity({
      callerUserId,
      callerRole: auth?.role,
      callerAdminScreens: auth?.adminScreens,
      body: req.body || {},
      isSessionOpen: true,
      geofenceValue: null,
    });
    if (!preCheck.ok) {
      return res.status(preCheck.status || 403).json({
        success: false,
        error: preCheck.error || 'Clock-in rejected.',
      });
    }

    targetUserId = preCheck.targetUserId;

    let effectiveChurchId = churchId || subGroupId || req.tenant?.effectiveChurchId || auth?.churchId || null;
    let orgId = zoneId || req.tenant?.effectiveZoneId || auth?.zoneId;
    if (orgId && String(orgId).startsWith('grp_')) {
      effectiveChurchId = effectiveChurchId || String(orgId);
      const grp = await prisma.group.findUnique({ where: { id: String(orgId) }, select: { organizationId: true } });
      orgId = grp?.organizationId || req.tenant?.effectiveZoneId || auth?.zoneId;
    }
    if (!orgId && effectiveChurchId) {
      const grp = await prisma.group.findUnique({ where: { id: String(effectiveChurchId) }, select: { organizationId: true } });
      orgId = grp?.organizationId || undefined;
    }
    if (!orgId) {
      const userMem = await prisma.membership.findFirst({
        where: { userId: targetUserId, status: { not: 'INACTIVE' } },
        select: { organizationId: true },
      });
      orgId = userMem?.organizationId;
    }
    if (!orgId) {
      return res.status(400).json({ success: false, error: 'Zone identification is required for attendance clock-in.' });
    }

    // Prevent non-admin singers from spoofing another zoneId or churchId to bypass their venue geofence
    if (!callerIsAdmin) {
      const jwtZoneId = auth?.zoneId ? String(auth.zoneId).trim() : '';
      const sameZoneOrBothHQ =
        (jwtZoneId && orgId === jwtZoneId) ||
        (jwtZoneId && isHQGeofenceZone(jwtZoneId) && isHQGeofenceZone(orgId));

      if (!sameZoneOrBothHQ) {
        const validZoneMembership = await prisma.membership.findFirst({
          where: {
            userId: callerUserId,
            organizationId: orgId,
            status: { not: 'INACTIVE' },
          },
          select: { id: true },
        });
        if (!validZoneMembership) {
          return res.status(403).json({
            success: false,
            error: 'Forbidden: You cannot clock into a zone you do not belong to.',
          });
        }
      }

      if (effectiveChurchId && effectiveChurchId !== auth?.churchId) {
        const validGroupMembership = await prisma.membership.findFirst({
          where: {
            userId: callerUserId,
            groupId: String(effectiveChurchId),
            status: { not: 'INACTIVE' },
          },
          select: { id: true },
        });
        if (!validGroupMembership) {
          effectiveChurchId = auth?.churchId || null;
        }
      }
    }

    const manualSingerName = (typeof user_name === 'string' && user_name.trim()) || (typeof userName === 'string' && userName.trim()) || '';
    const explicitOrQrUserId =
      (typeof userId === 'string' && userId.trim()) ||
      (typeof bodyTargetUserId === 'string' && bodyTargetUserId.trim()) ||
      parseQrTargetUserId(qrCode) ||
      '';

    let isUnmatchedManual = false;
    if (preCheck.allowManualNameLookup && !explicitOrQrUserId && manualSingerName) {
      // Admin manual check-in by name: try to resolve singer within the organization
      const parts = manualSingerName.split(/\s+/);
      const first = parts[0] || '';
      const last = parts.slice(1).join(' ');
      const matchedMembership = await prisma.membership.findFirst({
        where: {
          organizationId: orgId,
          ...(effectiveChurchId ? { groupId: effectiveChurchId } : {}),
          user: {
            firstName: { equals: first, mode: 'insensitive' },
            ...(last ? { lastName: { equals: last, mode: 'insensitive' } } : {}),
          },
        },
        select: { userId: true },
      });
      if (matchedMembership?.userId) {
        targetUserId = matchedMembership.userId;
      } else {
        isUnmatchedManual = true;
      }
    }

    const now = new Date();
    const id = (typeof req.body?.id === 'string' && req.body.id.trim())
      ? req.body.id.trim()
      : `att_${crypto.randomUUID()}`;

    // 1. Fetch rehearsal clock-in session state for this church or zone
    const sessionKey = `clockin_session_${effectiveChurchId || orgId}`;
    const sessionSetting = await prisma.setting.findUnique({ where: { key: sessionKey } });
    const sessionVal: any = sessionSetting?.value || {};
    const isSessionOpen = sessionVal.isOpen !== false;

    // 2. Fetch and resolve authoritative geofence (newest HQ geofence wins across geofence_hq & geofence_zone-001)
    const candidateKeys = getCandidateGeofenceKeys({
      orgId,
      churchId: effectiveChurchId,
    });
    const geofenceSettings = await prisma.setting.findMany({
      where: { key: { in: candidateKeys } },
    });
    const resolvedGeofence = resolveEffectiveGeofence({
      orgId,
      churchId: effectiveChurchId,
      settings: geofenceSettings,
    });
    const geoVal: any = resolvedGeofence?.value || null;

    const securityVerdict = evaluateCheckInSecurity({
      callerUserId,
      callerRole: auth?.role,
      callerAdminScreens: auth?.adminScreens,
      body: req.body || {},
      isSessionOpen,
      geofenceValue: geoVal,
      resolvedTargetUserId: targetUserId,
    });

    if (!securityVerdict.ok) {
      return res.status(securityVerdict.status || 403).json({
        success: false,
        error: securityVerdict.error || 'Clock-in rejected.',
      });
    }

    targetUserId = securityVerdict.targetUserId;

    // 3. Guard: Enforce ONLY ONCE A DAY clock-in rule (skip if unmatched manual entry by admin)
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    const endOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);

    if (!isUnmatchedManual) {
      const existingToday = await prisma.attendance.findFirst({
        where: {
          userId: targetUserId,
          organizationId: orgId,
          OR: [
            { checkInTime: { gte: startOfDay, lte: endOfDay } },
            { createdAt: { gte: startOfDay, lte: endOfDay } },
          ],
        },
        include: { user: true },
      });

      if (existingToday) {
        return res.status(409).json({
          success: false,
          error: 'You have already clocked in for today.',
          data: shapeAttendance(existingToday),
        });
      }
    }

    // 4. Resolve active program if any
    let resolvedProgramId: string | null = null;
    if (programId && typeof programId === 'string' && programId !== 'general_rehearsal') {
      const exists = await prisma.program.findUnique({ where: { id: programId } });
      if (exists) resolvedProgramId = programId;
    }
    if (!resolvedProgramId) {
      const activeProgram = await prisma.program.findFirst({
        where: {
          organizationId: orgId,
          ...(effectiveChurchId ? { groupId: effectiveChurchId } : {}),
          isActive: true,
        },
        select: { id: true },
      });
      resolvedProgramId = activeProgram?.id || null;
    }

    const effectiveQrCode = qrCode || (isUnmatchedManual && manualSingerName ? `manual:${manualSingerName}` : null);

    const inserted = await prisma.attendance.create({
      data: {
        id,
        organizationId: orgId,
        userId: targetUserId,
        programId: resolvedProgramId,
        eventName:
          (typeof eventName === 'string' && eventName.trim()) ||
          (typeof geoVal?.activeEventName === 'string' && geoVal.activeEventName.trim()) ||
          (resolvedProgramId ? 'Program Rehearsal' : 'General Rehearsal'),
        status: 'present',
        checkInTime: now,
        scannedAt: qrCode ? now : null,
        qrCode: effectiveQrCode,
        recordedById: auth.userId,
      },
      include: { user: true },
    });

    res.status(201).json({ success: true, message: 'Checked in successfully', data: shapeAttendance(inserted) });
  } catch (err: any) {
    if (err?.code === 'P2002') {
      try {
        const fallback = await prisma.attendance.findFirst({
          where: { userId: targetUserId },
          orderBy: { createdAt: 'desc' },
          include: { user: true },
        });
        if (fallback) {
          return res.status(200).json({
            success: true,
            message: 'Checked in successfully',
            data: shapeAttendance(fallback),
          });
        }
      } catch {}
    }
    console.error('[attendance:check-in]', err);
    res.status(500).json({ success: false, error: err?.message || 'Check-in failed' });
  }
};

router.post('/check-in', requireAuth, handleCheckIn);
router.post('/', requireAuth, handleCheckIn);

/** POST /attendance/manual — Admin adds manual entry */
router.post('/manual', requireAuth, requireTenantAdmin, async (req: Request, res: Response) => {
  try {
    const auth = res.locals.auth;
    const { userId, user_name, userName, programId, eventName, status = 'present', zoneId, churchId, subGroupId } = req.body;
    const manualSingerName = (typeof user_name === 'string' && user_name.trim()) || (typeof userName === 'string' && userName.trim()) || '';
    const resolvedUserId = userId || auth?.userId;
    if (!resolvedUserId) return res.status(400).json({ success: false, error: 'userId is required' });

    const id = `att_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    let orgId = zoneId || req.tenant?.effectiveZoneId || auth?.zoneId;
    if (orgId && String(orgId).startsWith('grp_')) {
      const grp = await prisma.group.findUnique({ where: { id: String(orgId) }, select: { organizationId: true } });
      orgId = grp?.organizationId || req.tenant?.effectiveZoneId || auth?.zoneId;
    }
    if (!orgId && (churchId || subGroupId)) {
      const grp = await prisma.group.findUnique({ where: { id: String(churchId || subGroupId) }, select: { organizationId: true } });
      orgId = grp?.organizationId || undefined;
    }
    if (!orgId) {
      const userMem = await prisma.membership.findFirst({
        where: { userId: resolvedUserId, status: 'ACTIVE' },
        select: { organizationId: true },
      });
      orgId = userMem?.organizationId;
    }
    if (!orgId) {
      return res.status(400).json({ success: false, error: 'Zone identification is required for attendance recording.' });
    }
    const now = new Date();

    const inserted = await prisma.attendance.create({
      data: {
        id,
        organizationId: orgId,
        userId: resolvedUserId,
        programId: programId || null,
        eventName: eventName || 'Rehearsal',
        status,
        checkInTime: now,
        qrCode: !userId && manualSingerName ? `manual:${manualSingerName}` : null,
        recordedById: auth.userId,
      },
      include: { user: true },
    });

    res.status(201).json({ success: true, message: 'Manual attendance recorded', data: shapeAttendance(inserted) });
  } catch (err: any) {
    console.error('[attendance:manual]', err);
    res.status(500).json({ success: false, error: err?.message || 'Failed to save attendance' });
  }
});

/** PATCH /attendance/:id — Admin update attendance record */
router.patch('/:id', requireAuth, requireTenantAdmin, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    const { eventName, status } = req.body;

    const updated = await prisma.attendance.update({
      where: { id },
      data: {
        ...(eventName !== undefined ? { eventName } : {}),
        ...(status !== undefined ? { status } : {}),
      },
      include: { user: true },
    });

    res.json({ success: true, message: 'Attendance record updated', data: shapeAttendance(updated) });
  } catch (err) {
    console.error('[attendance:patch]', err);
    res.status(500).json({ success: false, error: 'Failed to update record' });
  }
});

/** DELETE /attendance/:id — Delete attendance record */
router.delete('/:id', requireAuth, requireTenantAdmin, async (req: Request, res: Response) => {
  try {
    const { id } = req.params;
    await prisma.attendance.delete({ where: { id } });
    res.json({ success: true, message: 'Attendance record deleted' });
  } catch (err) {
    console.error('[attendance:delete]', err);
    res.status(500).json({ success: false, error: 'Failed to delete attendance' });
  }
});

/** GET /attendance/code — Get current attendance check-in code */
router.get('/code', requireAuth, async (req: Request, res: Response) => {
  try {
    const effectiveZoneId = req.query.zoneId || req.tenant?.effectiveZoneId || 'zone-001';
    const key = `attendance_code_${effectiveZoneId}`;
    const setting = await prisma.setting.findUnique({ where: { key } });
    const val = setting?.value && typeof setting.value === 'object' ? (setting.value as any) : {};
    res.json({ success: true, data: { code: val.code || '', active: val.active ?? false, zoneId: effectiveZoneId } });
  } catch (err) {
    console.error('[attendance/code:GET]', err);
    res.json({ success: true, data: { code: '', active: false } });
  }
});

/** POST /attendance/code — Set or toggle attendance check-in code */
router.post('/code', requireAuth, requireTenantAdmin, async (req: Request, res: Response) => {
  try {
    const { code, active, zoneId } = req.body;
    const effectiveZoneId = zoneId || req.tenant?.effectiveZoneId || 'zone-001';
    const key = `attendance_code_${effectiveZoneId}`;

    const updated = await prisma.setting.upsert({
      where: { key },
      update: {
        value: {
          code: code || '',
          active: active ?? true,
          updatedAt: new Date().toISOString(),
        },
      },
      create: {
        key,
        value: {
          code: code || '',
          active: active ?? true,
          updatedAt: new Date().toISOString(),
        },
      },
    });

    res.json({ success: true, data: updated.value });
  } catch (err) {
    console.error('[attendance/code:POST]', err);
    res.status(500).json({ success: false, error: 'Failed to update attendance code' });
  }
});

/** POST /attendance/remind — Send "Remember to clock in" push & in-app reminder to singers */
router.post('/remind', requireAuth, requireTenantAdmin, async (req: Request, res: Response) => {
  try {
    const auth = res.locals.auth;
    const canRemind =
      canActAsAttendanceAdmin(auth?.role, auth?.adminScreens) ||
      hasDelegatedAdminScreen(auth?.adminScreens, 'geofence') ||
      hasDelegatedAdminScreen(auth?.adminScreens, 'notifications');

    if (!canRemind) {
      return res.status(403).json({
        success: false,
        error: 'Forbidden: Only coordinators and admins can send clock-in reminders.',
      });
    }

    const {
      zoneId,
      churchId,
      subGroupId,
      groupId,
      title,
      message,
      body,
      includeAlreadyClockedIn = false,
    } = req.body || {};

    const effectiveChurchId =
      churchId ||
      subGroupId ||
      groupId ||
      (req.tenant?.mode === 'church' ? req.tenant?.effectiveChurchId : null) ||
      null;

    let effectiveOrgId =
      zoneId ||
      req.tenant?.effectiveZoneId ||
      auth?.zoneId ||
      'zone-001';

    if (effectiveOrgId === 'global' || effectiveOrgId === 'all' || effectiveOrgId === 'hq') {
      effectiveOrgId = 'zone-001';
    }

    if (!effectiveOrgId && effectiveChurchId) {
      const grp = await prisma.group.findUnique({
        where: { id: String(effectiveChurchId) },
        select: { organizationId: true },
      });
      effectiveOrgId = grp?.organizationId || 'zone-001';
    }

    // Block sending a clock-in reminder when clock-in is currently CLOSED for this scope
    const sessionScopeId = effectiveChurchId || effectiveOrgId;
    const sessionKey = `clockin_session_${sessionScopeId}`;
    let sessionRow = await prisma.setting.findUnique({ where: { key: sessionKey } }).catch(() => null);
    if (!sessionRow && !effectiveChurchId && isHQGeofenceZone(sessionScopeId) && sessionScopeId !== 'zone-001') {
      sessionRow = await prisma.setting.findUnique({ where: { key: 'clockin_session_zone-001' } }).catch(() => null);
    }
    const sessionVal: any = sessionRow?.value && typeof sessionRow.value === 'object' ? sessionRow.value : {};
    if (sessionVal.isOpen === false) {
      return res.status(400).json({
        success: false,
        error: 'Clock-in is currently CLOSED. Please open clock-in first before sending a reminder.',
      });
    }

    // Record lastReminderAt on the session so Android users opening the app shortly after still get alerted
    const nowReminderIso = new Date().toISOString();
    const nextSessionVal = {
      ...sessionVal,
      isOpen: true,
      lastReminderAt: nowReminderIso,
    };
    await prisma.setting
      .upsert({
        where: { key: sessionKey },
        update: { value: nextSessionVal },
        create: { key: sessionKey, value: nextSessionVal },
      })
      .catch(() => {});

    const orgRecord = await prisma.organization
      .findUnique({ where: { id: effectiveOrgId }, select: { id: true } })
      .catch(() => null);
    const validOrgId = orgRecord?.id || null;

    const ACTIVE_STATUSES = ['ACTIVE', 'active'];
    let targetMembers: Array<{ userId: string }> = [];
    let scopeChannel: string = validOrgId || 'zone-001';

    if (effectiveChurchId) {
      targetMembers = await prisma.membership.findMany({
        where: {
          groupId: String(effectiveChurchId),
          status: { in: ACTIVE_STATUSES },
        },
        select: { userId: true },
      });
      scopeChannel = `church_${effectiveChurchId}`;
    } else if (isHQGeofenceZone(effectiveOrgId) && effectiveOrgId === 'zone-001') {
      targetMembers = await prisma.membership.findMany({
        where: {
          organizationId: { in: HQ_ALL_ZONE_IDS },
          status: { in: ACTIVE_STATUSES },
        },
        select: { userId: true },
      });
      scopeChannel = 'zone-001';
    } else {
      targetMembers = await prisma.membership.findMany({
        where: {
          organizationId: effectiveOrgId,
          status: { in: ACTIVE_STATUSES },
        },
        select: { userId: true },
      });
      scopeChannel = effectiveOrgId;
    }

    const senderId = String(auth?.userId || auth?.id || '').trim();
    let candidateUserIds = Array.from(
      new Set(targetMembers.map((m) => m.userId).filter((uid) => Boolean(uid) && uid !== senderId))
    );

    let skippedAlreadyClockedInCount = 0;
    if (!includeAlreadyClockedIn && candidateUserIds.length > 0) {
      const now = new Date();
      const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
      const endOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
      const clockedInToday = await prisma.attendance.findMany({
        where: {
          userId: { in: candidateUserIds },
          ...(effectiveChurchId
            ? {}
            : isHQGeofenceZone(effectiveOrgId) && effectiveOrgId === 'zone-001'
            ? { organizationId: { in: HQ_ALL_ZONE_IDS } }
            : { organizationId: effectiveOrgId }),
          OR: [
            { checkInTime: { gte: startOfDay, lte: endOfDay } },
            { createdAt: { gte: startOfDay, lte: endOfDay } },
          ],
        },
        select: { userId: true },
      });
      const alreadySet = new Set(clockedInToday.map((a) => a.userId));
      const beforeCount = candidateUserIds.length;
      candidateUserIds = candidateUserIds.filter((uid) => !alreadySet.has(uid));
      skippedAlreadyClockedInCount = beforeCount - candidateUserIds.length;
    }

    let validRecipientIds: string[] = [];
    if (candidateUserIds.length > 0) {
      const existingUsers = await prisma.user.findMany({
        where: { id: { in: candidateUserIds } },
        select: { id: true },
      });
      validRecipientIds = existingUsers.map((u) => u.id);
    }

    let validSenderId: string | null = null;
    let senderName = 'Admin';
    if (senderId) {
      const sUser = await prisma.user
        .findUnique({
          where: { id: senderId },
          select: { id: true, firstName: true, lastName: true, email: true },
        })
        .catch(() => null);
      if (sUser) {
        validSenderId = sUser.id;
        senderName =
          [sUser.firstName, sUser.lastName].filter(Boolean).join(' ').trim() ||
          sUser.email ||
          'Admin';
      }
    }

    const notifId = `notif_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    const reminder = buildClockInReminderPayload({
      title,
      message: message || body,
      notificationId: notifId,
      zoneId: effectiveOrgId,
      churchId: effectiveChurchId,
    });

    const notif = await prisma.notification.create({
      data: {
        id: notifId,
        title: reminder.title,
        body: reminder.body,
        type: reminder.type,
        category: reminder.category,
        priority: reminder.priority,
        actionUrl: reminder.actionUrl,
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
        console.warn('[attendance:remind:deliveries]', delErr);
      }
    }

    const shaped = {
      ...shapeNotification(notif, false, senderName),
      data: reminder.data,
    };

    if (scopeChannel) {
      broadcast('notifications', scopeChannel, shaped);
    }
    if (validRecipientIds.length > 0) {
      broadcastToUsers('notifications', validRecipientIds, shaped);
      sendExpoPushToUsers(validRecipientIds, reminder.push).catch((e) =>
        console.warn('[ExpoPush:clockin_reminder]', e)
      );
    }

    res.status(201).json({
      success: true,
      message: 'Clock-in reminder sent',
      recipientCount: validRecipientIds.length,
      skippedAlreadyClockedInCount,
      data: shaped,
    });
  } catch (err: any) {
    console.error('[attendance:remind]', err);
    res.status(500).json({
      success: false,
      error: err?.message || 'Failed to send clock-in reminder',
    });
  }
});

export default router;
