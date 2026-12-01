// SEC (staging finding, NoraMedi M4 parity): custody read projection of lot expiry / cost by permission.
import { describe, it } from 'vitest';
import assert from 'node:assert/strict';
import { inventoryPermissionsForRole, projectCustodyBatchFields } from '../../../src/permissions/inventoryPermissions.js';

const row = () => ({
  id: 'c1',
  lotNo: 'L1',
  expiryDate: new Date('2030-01-01T00:00:00Z'),
  isExpired: false,
  isExpiringSoon: true,
  manufactureDate: new Date('2025-01-01T00:00:00Z'),
  unitCost: 12.5,
  batch: { id: 'b1', lotNo: 'L1', expiryDate: new Date('2030-01-01T00:00:00Z'), unitCost: 3 },
  events: [{ type: 'TRANSFER', at: new Date('2026-01-01T00:00:00Z'), batch: { expiryDate: new Date('2030-01-01T00:00:00Z') } }],
});

describe('projectCustodyBatchFields', () => {
  it('ASSISTANT (no expiry.read, no cost.read): strips flat and nested expiry/cost fields, keeps everything else and Dates elsewhere', () => {
    const perms = inventoryPermissionsForRole('ASSISTANT');
    assert.equal(perms.has('inventory.expiry.read'), false);
    const out = projectCustodyBatchFields([row()], perms)[0] as Record<string, any>;
    for (const k of ['expiryDate', 'manufactureDate', 'isExpired', 'isExpiringSoon', 'unitCost']) assert.equal(k in out, false, k);
    assert.deepEqual(out.batch, { id: 'b1', lotNo: 'L1' });
    assert.equal('expiryDate' in out.events[0].batch, false);
    assert.equal(out.lotNo, 'L1');
    assert.ok(out.events[0].at instanceof Date);
  });

  it('does not mutate its input', () => {
    const r = row();
    projectCustodyBatchFields(r, inventoryPermissionsForRole('ASSISTANT'));
    assert.ok(r.expiryDate instanceof Date);
    assert.equal(r.batch.unitCost, 3);
  });

  it('WAREHOUSE_MANAGER (expiry.read + cost.read): pass-through, same reference', () => {
    const r = row();
    assert.equal(projectCustodyBatchFields(r, inventoryPermissionsForRole('WAREHOUSE_MANAGER')), r);
  });

  it('WAREHOUSE_STAFF (expiry.read, no cost.read): expiry kept, cost removed at every depth', () => {
    const out = projectCustodyBatchFields(row(), inventoryPermissionsForRole('WAREHOUSE_STAFF')) as Record<string, any>;
    assert.ok(out.expiryDate instanceof Date);
    assert.ok(out.batch.expiryDate instanceof Date);
    assert.equal('unitCost' in out, false);
    assert.equal('unitCost' in out.batch, false);
  });

  it('OWNER sees both', () => {
    const r = row();
    assert.equal(projectCustodyBatchFields(r, inventoryPermissionsForRole('OWNER')), r);
  });
});
