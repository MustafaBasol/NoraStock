/**
 * The inventory service layer rides the shared client (x-organization-id / x-site-id headers carry the tenant), so a
 * legacy `clinicId` query param or body field must NEVER reach the wire.
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';

const calls: { method: string; url: string; data?: any; cfg?: any }[] = [];
vi.mock('../../lib/api', () => {
  const rec = (method: string) => (url: string, a?: any, b?: any) => {
    const hasBody = method === 'post' || method === 'put' || method === 'patch';
    calls.push({ method, url, data: hasBody ? a : undefined, cfg: hasBody ? b : a });
    return Promise.resolve({ data: {} });
  };
  return { api: { get: rec('get'), post: rec('post'), put: rec('put'), patch: rec('patch'), delete: rec('delete') }, apiErrorCode: vi.fn() };
});

import { inventoryService, inventoryBatchService, inventoryCustodyService, supplierService } from '../api';

beforeEach(() => { calls.length = 0; });

describe('inventory service layer — tenant fields never reach the wire', () => {
  it('strips clinicId from query params', async () => {
    await inventoryService.getAll({ clinicId: 'c1', search: 'glove', page: 2 });
    expect(calls[0]).toMatchObject({ method: 'get', url: '/inventory' });
    expect(calls[0].cfg.params).toEqual({ search: 'glove', page: 2 });
  });

  it('strips clinicId from request bodies but keeps every other field', async () => {
    await inventoryService.create({ clinicId: 'c1', name: 'Gloves', unit: 'box' });
    expect(calls[0].data).toEqual({ name: 'Gloves', unit: 'box' });
    await supplierService.update('s1', { clinicId: 'c1', name: 'Acme' });
    expect(calls[1].data).toEqual({ name: 'Acme' });
  });

  it('strips the per-call clinicId option of batch endpoints', async () => {
    await inventoryBatchService.getForItem('i1', { clinicId: 'c9' });
    expect(calls[0].url).toBe('/inventory/items/i1/batches');
    expect(JSON.stringify(calls[0].cfg ?? {})).not.toContain('c9');
  });

  it('leaves FormData uploads untouched', async () => {
    const file = new File(['x'], 'stock.xlsx');
    await inventoryService.importPreview(file, 'c1');
    expect(calls[0].url).toBe('/inventory/import/preview');
    expect(calls[0].data).toBeInstanceOf(FormData);
    expect(calls[0].cfg.params).toEqual({});
  });

  it('consume carries the generic external reference, not clinical ids', async () => {
    await inventoryCustodyService.consume({ custodyRecordIds: ['r1'], externalRefType: 'ticket', externalRefId: 'T-1', externalGroupRef: null });
    expect(calls[0]).toMatchObject({ method: 'post', url: '/inventory/custody/consume' });
    expect(calls[0].data).toEqual({ custodyRecordIds: ['r1'], externalRefType: 'ticket', externalRefId: 'T-1', externalGroupRef: null });
  });
});
