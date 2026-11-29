/**
 * Ledger property test (accounting review 2026-11): a fixed-seed random walk over every stock-moving path (native in/out/adjustment,
 * integration consume/reserve/commit/release/reverse/expiry, purchase-invoice approve/cancel, count approval, concurrent bursts).
 * After EVERY step the ledger replayed from InventoryTransaction must equal InventoryItem.currentStock, each reservation commit and
 * reversal happens exactly once, and reservation groups end in one uniform terminal status. Seeds are fixed => reproducible.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { prisma, resetDatabase } from '../../support/db.js';
import { api } from '../../support/http.js';
import { createMember } from '../../support/factories.js';
import { expireReservations } from '../../../src/services/consumption/reservations.js';
import { createCountSession, upsertCountLine, submitCountSession, approveCountSession } from '../../../src/services/inventory/countService.js';
import { createIntegration, createItem, federatedToken, provisionTenant, type TestIntegration } from '../integration/helpers.js';

let integ: TestIntegration; let t: Awaited<ReturnType<typeof provisionTenant>>; let tok: string; let owner: Awaited<ReturnType<typeof createMember>>;
const B = '/api/integration/v1';
const key = () => `key-${randomUUID()}`;
const ext = () => ({ source: 'noramedi', refType: 'proc', refId: randomUUID().slice(0, 8) });
const log = (...a: any[]) => { if (process.env.LEDGER_PROPERTY_VERBOSE) console.log('ledger-property', ...a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x)))); };
function rng(seed: number) { return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t2 = Math.imul(seed ^ (seed >>> 15), 1 | seed); t2 = (t2 + Math.imul(t2 ^ (t2 >>> 7), 61 | t2)) ^ t2; return ((t2 ^ (t2 >>> 14)) >>> 0) / 4294967296; }; }

beforeEach(async () => {
  await resetDatabase();
  integ = await createIntegration();
  t = await provisionTenant(integ);
  tok = (await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'owner' })).token;
  await prisma.organizationSubscription.upsert({ where: { organizationId: t.organizationId }, update: { planCode: 'enterprise', status: 'ACTIVE' }, create: { organizationId: t.organizationId, planCode: 'enterprise', status: 'ACTIVE' } });
  for (const f of ['procurement','inventory.pro']) { const n = await prisma.organizationEntitlement.updateMany({ where: { organizationId: t.organizationId, featureKey: f }, data: { enabled: true } }); if (!n.count) await prisma.organizationEntitlement.create({ data: { organizationId: t.organizationId, featureKey: f, enabled: true, source: 'MANUAL' } }); }
  owner = await createMember(t.organizationId, { role: 'OWNER' });
});
afterAll(() => prisma.$disconnect());

type Ledger = { id: string; itemId: string; type: string; quantity: number; quantityInBaseUnit: number | null; batchId: string | null; createdAt: Date; reason: string | null };
function applyRow(stock: number, r: Ledger): number {
  if (r.type === 'in') return stock + (r.quantityInBaseUnit ?? r.quantity);
  if (r.type === 'out') return stock - (r.quantityInBaseUnit ?? r.quantity);
  return r.quantity; // adjustment = set
}

async function runSeed(seed: number, steps: number) {
  const R = rng(seed);
  const pick = <T,>(a: T[]) => a[Math.floor(R() * a.length)]!;
  const items = [await createItem(t.s1, t.organizationId, { currentStock: 20, unit: 'ml' }), await createItem(t.s1, t.organizationId, { currentStock: 8, unit: 'ml' })];
  const supplier = await prisma.supplier.create({ data: { siteId: t.s1, name: 'S' } });
  const groups: string[] = []; const outs: string[] = []; const invoices: string[] = [];
  const q = { siteId: t.s1 };
  const N = api(owner.token);
  const expected = new Map(items.map((i) => [i.id, i.currentStock]));
  const seen = new Set<string>();
  const trace: string[] = [];
  const sync = async (label: string) => {
    const rows = (await prisma.inventoryTransaction.findMany({ where: { siteId: t.s1, id: { notIn: [...seen] } }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }] })) as unknown as Ledger[];
    for (const r of rows) { seen.add(r.id); expected.set(r.itemId, applyRow(expected.get(r.itemId)!, r)); }
    for (const it of items) {
      const s = (await prisma.inventoryItem.findUniqueOrThrow({ where: { id: it.id } })).currentStock;
      if (Math.abs(s - expected.get(it.id)!) > 1e-6) { log('DRIFT', 'seed', seed, 'after', label, 'item', it.id, 'stock', s, 'ledger-expected', expected.get(it.id), 'trace', trace.slice(-6).join(' ; ')); throw new Error('DRIFT'); }
    }
  };
  for (let i = 0; i < steps; i++) {
    const it = pick(items); const op = Math.floor(R() * 16); const qty = pick([1, 2, 3, 0.5, 5]);
    let label = `op${op}:${qty}`;
    try {
      switch (op) {
        case 0: await N.post(`/api/v1/inventory/${it.id}/transactions`).query(q).send({ type: 'in', quantity: qty, reason: 'purchase', unitCost: 3 }); break;
        case 1: await N.post(`/api/v1/inventory/${it.id}/transactions`).query(q).send({ type: 'out', quantity: qty, reason: 'usage' }); break;
        case 2: await N.post(`/api/v1/inventory/${it.id}/transactions`).query(q).send({ type: 'adjustment', quantity: pick([0, 3, 7, 12]), reason: 'correction' }); break;
        case 3: case 4: {
          const r = await api(tok).post(`${B}/consume`).send({ siteRef: 's1', external: ext(), idempotencyKey: key(), insufficientStockMode: op === 4 ? 'warn' : 'block', lines: [{ itemId: it.id, quantity: qty }] });
          if (r.status === 200) for (const m of r.body.movements) outs.push(m.movementId); break;
        }
        case 5: { const r = await api(tok).post(`${B}/reservations`).send({ siteRef: 's1', external: ext(), idempotencyKey: key(), lines: [{ itemId: it.id, quantity: qty }] }); if (r.status === 201) groups.push(r.body.reservationGroupId); break; }
        case 6: { if (!groups.length) break; const g = pick(groups); const r = await api(tok).post(`${B}/reservations/${g}/commit`).send({ siteRef: 's1', idempotencyKey: key() }); if (r.status === 200) for (const m of r.body.movements) outs.push(m.movementId); break; }
        case 7: { if (!groups.length) break; await api(tok).post(`${B}/reservations/${pick(groups)}/release`).send({ siteRef: 's1', idempotencyKey: key() }); break; }
        case 8: case 9: { if (!outs.length) break; await api(tok).post(`${B}/reversals`).send({ siteRef: 's1', idempotencyKey: key(), originalMovementId: pick(outs), reason: 'x' }); break; }
        case 10: { if (!groups.length) break; await prisma.stockReservation.updateMany({ where: { groupId: pick(groups) }, data: { expiresAt: new Date(Date.now() - 1000) } }); await expireReservations(); break; }
        case 11: { const r = await N.post('/api/v1/purchase-invoices').query(q).send({ supplierId: supplier.id, invoiceNo: `I-${randomUUID().slice(0, 6)}`, invoiceDate: '2026-06-01', items: [{ inventoryItemId: it.id, quantity: pick([1, 2, 4]), unitPrice: 10, vatRate: 0.1 }] });
          if (r.status === 201) { const a = await N.post(`/api/v1/purchase-invoices/${r.body.id}/approve`).query(q).send({}); if (a.status === 200) invoices.push(r.body.id); else log('approve fail', a.status, a.body.code); } else log('draft fail', r.status, JSON.stringify(r.body).slice(0, 150)); break; }
        case 12: { if (!invoices.length) break; await N.post(`/api/v1/purchase-invoices/${pick(invoices)}/cancel`).query(q).send({ reason: 'r' }); break; }
        case 13: { try { const s = await createCountSession({ siteId: t.s1, startedById: owner.user.id, scopeType: 'SITE' }); const cur = (await prisma.inventoryItem.findUniqueOrThrow({ where: { id: it.id } })).currentStock; await upsertCountLine({ siteId: t.s1, sessionId: s.id, itemId: it.id, countedQuantity: Math.max(0, Math.floor(cur) + pick([-1, 0, 2])) }); await submitCountSession(t.s1, s.id, 'cc'); await approveCountSession(t.s1, s.id, owner.user.id, 'cc'); } catch (e: any) { label += ' cnt:' + (e.code ?? e.message).slice(0, 40); } break; }
        case 14: { // concurrent delta burst
          const ps = Array.from({ length: 6 }, () => pick([0, 1, 3, 5, 8]));
          const reqs = ps.map((p) => p === 0 ? N.post(`/api/v1/inventory/${it.id}/transactions`).query(q).send({ type: 'in', quantity: 1, reason: 'purchase' }) : p === 1 ? N.post(`/api/v1/inventory/${it.id}/transactions`).query(q).send({ type: 'out', quantity: 1, reason: 'usage' })
            : p === 3 ? api(tok).post(`${B}/consume`).send({ siteRef: 's1', external: ext(), idempotencyKey: key(), lines: [{ itemId: it.id, quantity: 1 }] })
            : p === 5 ? api(tok).post(`${B}/reservations`).send({ siteRef: 's1', external: ext(), idempotencyKey: key(), lines: [{ itemId: it.id, quantity: 1 }] })
            : (outs.length ? api(tok).post(`${B}/reversals`).send({ siteRef: 's1', idempotencyKey: key(), originalMovementId: pick(outs), reason: 'x' }) : N.post(`/api/v1/inventory/${it.id}/transactions`).query(q).send({ type: 'in', quantity: 1, reason: 'purchase' })));
          const rs = await Promise.all(reqs); label += ' burst:' + rs.map((r) => r.status).join('/');
          for (const r of rs) { if (r.body?.reservationGroupId && r.status === 201) groups.push(r.body.reservationGroupId); if (r.status === 200) for (const m of r.body?.movements ?? []) outs.push(m.movementId); }
          break; }
        case 15: { // concurrent commit + native out on same item
          if (!groups.length) break; const g = pick(groups);
          const rs = await Promise.all([api(tok).post(`${B}/reservations/${g}/commit`).send({ siteRef: 's1', idempotencyKey: key() }), N.post(`/api/v1/inventory/${it.id}/transactions`).query(q).send({ type: 'out', quantity: 1, reason: 'usage' }), api(tok).post(`${B}/reservations/${g}/release`).send({ siteRef: 's1', idempotencyKey: key() })]);
          label += ' race:' + rs.map((r) => r.status).join('/'); for (const m of rs[0].body?.movements ?? []) outs.push(m.movementId); break; }
      }
    } catch (e: any) { label += ' EXC ' + e.message; }
    trace.push(label);
    await sync(label);
    // reservation invariant: each group has uniform terminal status & at most one 'reservation_committed' out per item
  }
  // exactly-once checks
  const commitOuts = await prisma.inventoryTransaction.groupBy({ by: ['referenceId', 'itemId'], where: { siteId: t.s1, referenceType: 'RESERVATION' }, _count: true });
  expect(commitOuts.every((g) => g._count === 1)).toBe(true);
  const revs = await prisma.inventoryTransaction.groupBy({ by: ['reversesTransactionId'], where: { siteId: t.s1, reversesTransactionId: { not: null } }, _count: true });
  expect(revs.every((g) => g._count === 1)).toBe(true);
  const rsv = await prisma.stockReservation.findMany({ where: { siteId: t.s1 } });
  const byG = new Map<string, Set<string>>(); for (const r of rsv) { (byG.get(r.groupId) ?? byG.set(r.groupId, new Set()).get(r.groupId)!).add(r.status); }
  expect([...byG.values()].every((s) => s.size === 1)).toBe(true);
  // fulfilled groups have matching outs
  for (const [g, s] of byG) { const n = await prisma.inventoryTransaction.count({ where: { siteId: t.s1, referenceType: 'RESERVATION', referenceId: g } }); if (s.has('FULFILLED') !== (n > 0)) throw new Error('fulfilled/out mismatch ' + g); }
  log('seed', seed, 'ok', 'ledger rows', seen.size, 'ops', trace.filter((x) => x.includes('EXC')).length, 'exc');
}

const SEEDS = Number(process.env.LEDGER_PROPERTY_SEEDS ?? 10);
const STEPS = Number(process.env.LEDGER_PROPERTY_STEPS ?? 80);

describe('ledger property', () => {
  for (const seed of Array.from({ length: SEEDS }, (_, i) => i + 1)) it(`seed ${seed}`, async () => { await runSeed(seed, STEPS); }, 120_000);
});
