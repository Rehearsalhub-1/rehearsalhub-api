process.env.JWT_SECRET = process.env.JWT_SECRET || 'test_jwt_secret_key_for_testing_12345';
process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgresql://dummy:dummy@localhost:5432/dummy';

import test from 'node:test';
import assert from 'node:assert/strict';
import { canAccessAdmin, canManageTenant, canManageChurches, isHQRole } from '../src/auth/permissions';
import { signAccessToken, verifyAccessToken } from '../src/auth/token';
import { requireTenantAdmin, requireAdminScreen } from '../src/auth/auth.middleware';

test('role hierarchy helpers evaluate admin, tenant, and church permissions accurately', () => {
  assert.equal(isHQRole('hq_admin'), true);
  assert.equal(isHQRole('super_admin'), true);
  assert.equal(isHQRole('zone_admin'), false);
  assert.equal(isHQRole('member'), false);

  assert.equal(canManageTenant('hq_admin'), true);
  assert.equal(canManageTenant('zone_admin'), true);
  assert.equal(canManageTenant('church_coordinator'), true);
  assert.equal(canManageTenant('member'), false);

  assert.equal(canManageChurches('hq_admin'), true);
  assert.equal(canManageChurches('zone_admin'), true);
  assert.equal(canManageChurches('church_coordinator'), false);
  assert.equal(canManageChurches('member'), false);
});

test('canAccessAdmin grants access to members with adminScreens and blocks plain members', () => {
  assert.equal(canAccessAdmin('member', ['master_library', 'media']), true);
  assert.equal(canAccessAdmin('member', ['attendance']), true);
  assert.equal(canAccessAdmin('member', []), false);
  assert.equal(canAccessAdmin('member', undefined), false);
  assert.equal(canAccessAdmin('member'), false);

  assert.equal(canAccessAdmin('zone_admin', []), true);
  assert.equal(canAccessAdmin('hq_admin', []), true);
});

test('JWT signAccessToken and verifyAccessToken preserve adminScreens claims', () => {
  const token = signAccessToken({
    sub: 'usr_test_123',
    role: 'member',
    zoneId: 'zone-001',
    churchId: 'church-abc',
    adminScreens: ['master_library', 'media'],
  });

  const payload = verifyAccessToken(token);
  assert.equal(payload.sub, 'usr_test_123');
  assert.equal(payload.role, 'member');
  assert.equal(payload.zoneId, 'zone-001');
  assert.equal(payload.churchId, 'church-abc');
  assert.deepEqual(payload.adminScreens, ['master_library', 'media']);
});

test('requireAdminScreen enforces exact screen matching for restricted members', () => {
  const masterGuard = requireAdminScreen('master_library');
  const attendanceGuard = requireAdminScreen('attendance');

  const createMockRes = (auth: any) => {
    const state = { status: 200, body: null as any, nextCalled: false };
    const res = {
      locals: { auth },
      status(code: number) {
        state.status = code;
        return {
          json(payload: any) {
            state.body = payload;
          },
        };
      },
    } as any;
    return { res, state };
  };

  // Restricted member with master_library + media passes master_library guard
  const allowed = createMockRes({ userId: 'u1', role: 'member', adminScreens: ['master_library', 'media'] });
  masterGuard({} as any, allowed.res, () => { allowed.state.nextCalled = true; });
  assert.equal(allowed.state.nextCalled, true);

  // Same member is blocked from attendance guard
  const denied = createMockRes({ userId: 'u1', role: 'member', adminScreens: ['master_library', 'media'] });
  attendanceGuard({} as any, denied.res, () => { denied.state.nextCalled = true; });
  assert.equal(denied.state.nextCalled, false);
  assert.equal(denied.state.status, 403);

  // Full HQ admin passes any screen guard regardless of adminScreens
  const hq = createMockRes({ userId: 'u2', role: 'hq_admin', adminScreens: [] });
  attendanceGuard({} as any, hq.res, () => { hq.state.nextCalled = true; });
  assert.equal(hq.state.nextCalled, true);

  // Regular member with empty adminScreens is blocked
  const member = createMockRes({ userId: 'u3', role: 'member', adminScreens: [] });
  masterGuard({} as any, member.res, () => { member.state.nextCalled = true; });
  assert.equal(member.state.nextCalled, false);
  assert.equal(member.state.status, 403);
});

test('requireTenantAdmin permits restricted screen members and full admins', (_t, done) => {
  const res = {
    locals: {
      auth: {
        userId: 'usr_restricted',
        role: 'member',
        adminScreens: ['media'],
      },
    },
  } as any;

  requireTenantAdmin({} as any, res, () => {
    assert.ok(true);
    done();
  });
});

