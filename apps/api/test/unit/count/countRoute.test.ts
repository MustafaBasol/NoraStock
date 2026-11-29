/**
 * Pure (no DB) checks for the count surface: the live approve-route gate, the role matrix invariant the
 * NoraMedi DB suite asserted ("every role holding inventory.count.approve also holds inventory.adjust"),
 * and the error type contract. Origin: NoraMedi inventoryCountReconciliationDb.test.ts sections 4 / 4b (pure parts).
 */
import { describe, expect, it } from 'vitest';
import { APPROVE_REQUIRED_PERMISSIONS } from '../../../src/routes/inventoryCount.js';
import { InventoryCountError } from '../../../src/services/inventory/countService.js';
import { STOCK_ROLES } from '../../../src/permissions/roles.js';
import { hasInventoryPermission, ROLE_INVENTORY_PERMISSIONS } from '../../../src/permissions/inventoryPermissions.js';

describe('count: route gate and permission matrix', () => {
  it('approval requires count + count.approve + adjust, spelled out on the route', () => {
    expect([...APPROVE_REQUIRED_PERMISSIONS].sort()).toEqual(['inventory.adjust', 'inventory.count', 'inventory.count.approve']);
  });

  it('matrix invariant: every role holding inventory.count.approve also holds inventory.count and inventory.adjust', () => {
    for (const role of STOCK_ROLES) {
      if (hasInventoryPermission(role, 'inventory.count.approve')) {
        expect(hasInventoryPermission(role, 'inventory.adjust'), `${role} approve without adjust`).toBe(true);
        expect(hasInventoryPermission(role, 'inventory.count'), `${role} approve without count`).toBe(true);
      }
    }
  });

  it('WAREHOUSE_STAFF counts but cannot approve; ASSISTANT and VIEWER cannot count', () => {
    expect(hasInventoryPermission('WAREHOUSE_STAFF', 'inventory.count')).toBe(true);
    expect(hasInventoryPermission('WAREHOUSE_STAFF', 'inventory.count.approve')).toBe(false);
    expect(hasInventoryPermission('ASSISTANT', 'inventory.count')).toBe(false);
    expect(hasInventoryPermission('VIEWER', 'inventory.count')).toBe(false);
    expect(Object.keys(ROLE_INVENTORY_PERMISSIONS)).toContain('WAREHOUSE_MANAGER');
  });

  it('InventoryCountError carries code, status and extra', () => {
    const e = new InventoryCountError('INVENTORY_COUNT_STALE', 'm', 409, { staleLineIds: ['a'] });
    expect(e).toMatchObject({ code: 'INVENTORY_COUNT_STALE', statusCode: 409, extra: { staleLineIds: ['a'] }, name: 'InventoryCountError' });
    expect(new InventoryCountError('INVENTORY_COUNT_INVALID_STATE', 'x').statusCode).toBe(400);
  });
});
