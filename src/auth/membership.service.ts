import prisma from '../lib/prisma';
import { isHQRole } from './permissions';

let orgLookupCache: { orgMap: Map<string, any>; orgCodeMap: Map<string, any>; expiresAt: number } | null = null;

async function getCachedOrganizations() {
  const now = Date.now();
  if (orgLookupCache && orgLookupCache.expiresAt > now) {
    return orgLookupCache;
  }
  const allOrgs = await prisma.organization.findMany().catch(() => []);
  const orgMap = new Map<string, any>();
  const orgCodeMap = new Map<string, any>();
  for (const o of allOrgs) {
    if (o.id) orgMap.set(o.id.toLowerCase(), o);
    const code = o.invitationCode || o.code;
    if (code) orgCodeMap.set(code.toUpperCase(), o);
  }
  orgLookupCache = { orgMap, orgCodeMap, expiresAt: now + 10 * 60 * 1000 };
  return orgLookupCache;
}

function shapeOrganization(org: any, fallbackOrgId: string) {
  if (org) {
    return {
      id: org.id,
      name: org.name,
      code: org.code,
      country: org.country,
      region: org.region,
      isHq: org.isHq,
      invitationCode: org.invitationCode,
    };
  }
  return {
    id: fallbackOrgId,
    name: fallbackOrgId,
    code: fallbackOrgId,
    country: null,
    region: null,
    isHq: fallbackOrgId === 'zone-001',
    invitationCode: fallbackOrgId,
  };
}

/**
 * Resolves all active/pending memberships for a user across relational
 * `memberships`, multi-church coordinator metadata (`profile_meta_<id>`),
 * and any fallback `zone_code` present on legacy profile data.
 */
export async function fetchAllUserMemberships(userId: string, userRawData?: any) {
  const dbMemberships = await prisma.membership.findMany({
    where: { userId, status: { in: ['ACTIVE', 'active', 'PENDING', 'pending'] } },
    include: {
      organization: true,
      group: true,
    },
  }).catch(() => []);

  const combinedMap = new Map<string, any>();
  const seenChurchIds = new Set<string>();

  for (const m of dbMemberships) {
    const orgId = m.organizationId;
    const subgroupObj = (m as any).group
      ? {
          id: (m as any).group.id,
          name: (m as any).group.name,
          type: (m as any).group.type,
          status: (m as any).group.status,
        }
      : null;

    if (m.groupId) {
      seenChurchIds.add(m.groupId);
    }

    const mapKey = `${orgId.toLowerCase()}:${m.groupId || 'zone'}`;
    combinedMap.set(mapKey, {
      id: m.id,
      userId: m.userId,
      organizationId: orgId,
      groupId: m.groupId,
      subgroupId: m.groupId,
      groupName: subgroupObj?.name || null,
      subgroupName: subgroupObj?.name || null,
      role: m.role || 'MEMBER',
      status: m.status || 'ACTIVE',
      hasHqAccess: isHQRole(m.role || ''),
      organization: shapeOrganization((m as any).organization, orgId),
      group: subgroupObj,
      subgroup: subgroupObj,
    });
  }

  // Merge additional coordinated churches stored in profile_meta_<userId>
  try {
    let meta: any = userRawData && typeof userRawData === 'object' ? userRawData : null;
    if (!meta || (!meta.churches && !meta.churchId)) {
      const metaRow = await prisma.setting.findUnique({ where: { key: `profile_meta_${userId}` } });
      if (metaRow?.value && typeof metaRow.value === 'object') {
        meta = metaRow.value;
      }
    }

    if (meta) {
      const extraChurchIds = new Set<string>();
      if (Array.isArray(meta.churches)) {
        for (const c of meta.churches) {
          const cid = String(c?.id || c?.churchId || c?.groupId || '').trim();
          if (cid && !seenChurchIds.has(cid)) {
            extraChurchIds.add(cid);
          }
        }
      }
      if (meta.churchId && !seenChurchIds.has(String(meta.churchId))) {
        const roleLower = String(meta.role || '').toLowerCase();
        if (roleLower.includes('coord') || roleLower.includes('admin') || Array.isArray(meta.churches)) {
          extraChurchIds.add(String(meta.churchId));
        }
      }

      if (extraChurchIds.size > 0) {
        const extraGroups = await prisma.group.findMany({
          where: { id: { in: Array.from(extraChurchIds) } },
          include: { organization: true },
        }).catch(() => []);

        for (const g of extraGroups) {
          const orgId = g.organizationId;
          const subgroupObj = {
            id: g.id,
            name: g.name,
            type: g.type,
            status: g.status,
          };
          const mapKey = `${orgId.toLowerCase()}:${g.id}`;
          if (!combinedMap.has(mapKey)) {
            combinedMap.set(mapKey, {
              id: `meta_church_${g.id}`,
              userId,
              organizationId: orgId,
              groupId: g.id,
              subgroupId: g.id,
              groupName: g.name,
              subgroupName: g.name,
              role: 'GROUP_ADMIN',
              status: 'ACTIVE',
              hasHqAccess: false,
              organization: shapeOrganization((g as any).organization, orgId),
              group: subgroupObj,
              subgroup: subgroupObj,
            });
          }
        }
      }
    }
  } catch {
    // Non-blocking fallback
  }

  // Fallback to rawData zone_code if no relational memberships exist yet
  if (dbMemberships.length === 0 && combinedMap.size === 0) {
    const rawZoneCode = userRawData?.zone_code || userRawData?.zoneCode || userRawData?.zone_id || userRawData?.zoneId;
    if (rawZoneCode) {
      const { orgMap, orgCodeMap } = await getCachedOrganizations();
      const org: any = orgMap.get(String(rawZoneCode).toLowerCase()) || orgCodeMap.get(String(rawZoneCode).toUpperCase());
      const effectiveOrgId = org?.id || rawZoneCode;
      const key = String(effectiveOrgId).toLowerCase();
      if (!combinedMap.has(key)) {
        combinedMap.set(key, {
          id: `raw_${effectiveOrgId}`,
          userId,
          organizationId: effectiveOrgId,
          groupId: null,
          subgroupId: null,
          role: 'MEMBER',
          status: 'ACTIVE',
          hasHqAccess: false,
          organization: shapeOrganization(org, effectiveOrgId),
          group: null,
          subgroup: null,
        });
      }
    }
  }

  return Array.from(combinedMap.values());
}

