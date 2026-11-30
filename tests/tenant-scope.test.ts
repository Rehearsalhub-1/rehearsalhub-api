import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveTenantScope } from '../src/middleware/tenant.middleware';

function mockReq(headers: Record<string, string> = {}, query: Record<string, string> = {}) {
  return { headers, query } as any;
}

test('HQ Admin can switch freely between global, zone, and church scopes', () => {
  const auth = { userId: 'hq-1', role: 'hq_admin', zoneId: 'zone-001', churchId: null };

  const globalScope = resolveTenantScope(mockReq({ 'x-scope': 'global' }), auth);
  assert.equal(globalScope.mode, 'global');
  assert.equal(globalScope.isHQAdmin, true);
  assert.equal(globalScope.isGlobalView, true);
  assert.equal(globalScope.effectiveZoneId, null);

  const zoneScope = resolveTenantScope(mockReq({ 'x-zone-id': 'zone-048' }), auth);
  assert.equal(zoneScope.mode, 'zone');
  assert.equal(zoneScope.effectiveZoneId, 'zone-048');
  assert.equal(zoneScope.effectiveChurchId, null);

  const churchScope = resolveTenantScope(mockReq({ 'x-zone-id': 'zone-048', 'x-church-id': 'grp-1' }), auth);
  assert.equal(churchScope.mode, 'church');
  assert.equal(churchScope.effectiveZoneId, 'zone-048');
  assert.equal(churchScope.effectiveChurchId, 'grp-1');
});

test('Zone Admin defaults to JWT zone and can drill into a child church', () => {
  const auth = { userId: 'za-1', role: 'zone_admin', zoneId: 'zone-048', churchId: null };

  const defaultScope = resolveTenantScope(mockReq(), auth);
  assert.equal(defaultScope.mode, 'zone');
  assert.equal(defaultScope.isZoneAdmin, true);
  assert.equal(defaultScope.isHQAdmin, false);
  assert.equal(defaultScope.effectiveZoneId, 'zone-048');

  const churchScope = resolveTenantScope(mockReq({ 'x-scope': 'church', 'x-church-id': 'grp-9' }), auth);
  assert.equal(churchScope.mode, 'church');
  assert.equal(churchScope.effectiveChurchId, 'grp-9');
});

test('Church Coordinator resolves their assigned church and parent zone', () => {
  const auth = { userId: 'cc-1', role: 'church_coordinator', zoneId: 'zone-048', churchId: 'grp-5' };

  const scope = resolveTenantScope(mockReq(), auth);
  assert.equal(scope.mode, 'church');
  assert.equal(scope.isChurchCoordinator, true);
  assert.equal(scope.effectiveZoneId, 'zone-048');
  assert.equal(scope.effectiveChurchId, 'grp-5');
});

test('Regular member resolves zone scope without elevated flags', () => {
  const auth = { userId: 'm-1', role: 'member', zoneId: 'zone-001', churchId: null };

  const scope = resolveTenantScope(mockReq(), auth);
  assert.equal(scope.mode, 'zone');
  assert.equal(scope.isHQAdmin, false);
  assert.equal(scope.isZoneAdmin, false);
  assert.equal(scope.isChurchCoordinator, false);
  assert.equal(scope.effectiveZoneId, 'zone-001');
});

