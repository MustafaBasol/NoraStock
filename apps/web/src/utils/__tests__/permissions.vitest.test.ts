import { describe, expect, it } from 'vitest';
import { ROLE_INVENTORY_PERMISSIONS } from '../inventoryRoleMatrix';
import {
  canManageInventory, canManageInventoryProcurement, canScanInventory, canTransferInventoryCustody, canViewInventory,
  canViewInventoryCostReports, canViewMyCustody, canViewWarehouseSelfCustody, normalizeRole,
} from '../permissions';

describe('NoraStock role names', () => {
  it('normalizes NoraMedi aliases to the neutral role names', () => {
    expect(normalizeRole('CLINIC_MANAGER')).toBe('SITE_MANAGER');
    expect(normalizeRole('dentist')).toBe('PRACTITIONER');
    expect(normalizeRole('receptionist')).toBe('FRONT_DESK');
    expect(normalizeRole('billing')).toBe('FINANCE');
    expect(normalizeRole('viewer')).toBe('VIEWER');
    expect(normalizeRole('NOT_A_ROLE')).toBeNull();
    expect(normalizeRole(null)).toBeNull();
  });
});

describe('verb-driven gates', () => {
  it('the server-computed permission list wins over the role projection', () => {
    expect(canScanInventory({ role: 'OWNER', permissions: [] })).toBe(false);
    expect(canScanInventory({ role: 'VIEWER', permissions: ['inventory.scan'] })).toBe(true);
    expect(canTransferInventoryCustody({ role: 'WAREHOUSE_STAFF', permissions: new Set(['inventory.read']) })).toBe(false);
  });

  it('VIEWER can read but never mutate or see costs', () => {
    const u = { role: 'VIEWER' };
    expect(canViewInventory(u)).toBe(true);
    for (const gate of [canScanInventory, canTransferInventoryCustody, canManageInventory, canManageInventoryProcurement, canViewInventoryCostReports, canViewMyCustody]) {
      expect(gate(u)).toBe(false);
    }
  });

  it('procurement needs BOTH supplier.manage and purchase.manage', () => {
    expect(canManageInventoryProcurement({ role: 'X', permissions: ['inventory.supplier.manage'] })).toBe(false);
    expect(canManageInventoryProcurement({ role: 'X', permissions: ['inventory.supplier.manage', 'inventory.purchase.manage'] })).toBe(true);
  });

  it('warehouse self-custody is a warehouse-role concept', () => {
    expect(canViewWarehouseSelfCustody({ role: 'WAREHOUSE_STAFF' })).toBe(true);
    expect(canViewWarehouseSelfCustody({ role: 'OWNER' })).toBe(false);
  });

  it('fails closed without a user', () => {
    expect(canViewInventory(null)).toBe(false);
    expect(canManageInventory(undefined)).toBe(false);
  });

  it('the role projection mirrors the documented matrix edges', () => {
    expect(ROLE_INVENTORY_PERMISSIONS.FINANCE.has('inventory.cost.read')).toBe(true);
    expect(ROLE_INVENTORY_PERMISSIONS.FRONT_DESK.has('inventory.consume')).toBe(false);
    expect(ROLE_INVENTORY_PERMISSIONS.PRACTITIONER.has('inventory.consume')).toBe(true);
    expect(ROLE_INVENTORY_PERMISSIONS.WAREHOUSE_STAFF.has('inventory.consume')).toBe(false);
  });
});
