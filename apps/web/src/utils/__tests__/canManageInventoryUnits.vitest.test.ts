/**
 * canManageInventoryUnits.test.ts — EPIC-05-PROD-REMEDIATION-BATCH-001-R1
 * (controller review, Finding 7 remediation).
 *
 * Frontend/backend action-visibility parity: this predicate must accept
 * exactly the roles the backend's `inventoryUnits.ts` MANAGE_ROLES allows
 * (OWNER/ORG_ADMIN/SITE_MANAGER/WAREHOUSE_MANAGER), resolved against the
 * unit's own clinic — not the org-wide role — via getEffectiveRoleForClinic,
 * the same source Inventory.tsx uses for canViewInventoryUnits().
 *
 * Run: npx vitest run src/utils/__tests__/canManageInventoryUnits.test.ts
 */

import { describe, it, expect } from 'vitest';
import { canManageInventoryUnits, canViewInventoryUnits } from '../permissions';

function userWithRole(role: string) {
  return {
    role,
      } as any;
}

describe('canManageInventoryUnits — mirrors backend MANAGE_ROLES for POST/PUT /inventory-units', () => {
  it('admits OWNER, ORG_ADMIN, SITE_MANAGER, WAREHOUSE_MANAGER', () => {
    for (const role of ['OWNER', 'ORG_ADMIN', 'SITE_MANAGER', 'WAREHOUSE_MANAGER']) {
      expect(canManageInventoryUnits(userWithRole(role), 'site-A')).toBe(true);
    }
  });

  it('denies WAREHOUSE_STAFF and ASSISTANT (no contract evidence for manage access)', () => {
    for (const role of ['WAREHOUSE_STAFF', 'ASSISTANT']) {
      expect(canManageInventoryUnits(userWithRole(role), 'site-A')).toBe(false);
    }
  });

  it('denies FINANCE, PRACTITIONER, FRONT_DESK — these can VIEW units but must not manage them', () => {
    for (const role of ['FINANCE', 'PRACTITIONER', 'FRONT_DESK']) {
      expect(canViewInventoryUnits(userWithRole(role), 'site-A')).toBe(true);
      expect(canManageInventoryUnits(userWithRole(role), 'site-A')).toBe(false);
    }
  });

  it('with the server-computed verb list, access follows inventory.product.manage exactly', () => {
    expect(canManageInventoryUnits({ role: 'FRONT_DESK', permissions: ['inventory.product.manage'] }, 'site-A')).toBe(true);
    expect(canManageInventoryUnits({ role: 'OWNER', permissions: ['inventory.read'] }, 'site-A')).toBe(false);
  });

  it('fails closed for a missing user', () => {
    expect(canManageInventoryUnits(null)).toBe(false);
    expect(canViewInventoryUnits(undefined)).toBe(false);
  });
});
