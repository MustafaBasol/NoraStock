/**
 * Demo seed (development / staging only; see seedGuard.ts: refuses production, unset NODE_ENV and non-local databases).
 *
 *   npm run db:seed -w apps/api        # DEMO_PASSWORD overrides the default demo password
 *
 * Idempotent: users are created once (never overwritten), an organization is
 * seeded only if its slug does not exist yet (re-running never duplicates data).
 *
 * Accounting invariants the data respects (same as the application):
 *  - InventoryItem.currentStock = owned quantity in the consumption unit; for
 *    tracked items it equals the sum of the item's batch quantities.
 *  - Every stock change has an InventoryTransaction row (in/out, base-unit
 *    quantity in `quantityInBaseUnit`); purchase receipts reference their invoice.
 *  - Custody records exist only for the dental organization (plan with
 *    `inventory.pro`); custody movement never changes currentStock, and the
 *    quantities of the live custody parcels of an item add up to its stock.
 */
import { randomUUID } from 'node:crypto';
import type { StockRole } from '@prisma/client';
import prisma from '../src/db.js';
import type { Tx } from '../src/db.js';
import { hashPassword } from '../src/auth/password.js';
import { writeAuditLogInTx } from '../src/audit/auditLog.js';
import { assertSeedAllowed } from './seedGuard.js';

try {
  assertSeedAllowed(process.env);
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
}

const DEMO_PASSWORD = process.env.DEMO_PASSWORD ?? 'NoraStock-Demo-2026';
const DAY = 86_400_000;
const daysAgo = (n: number) => new Date(Date.now() - n * DAY);
const daysAhead = (n: number) => new Date(Date.now() + n * DAY);
const money = (n: number) => Math.round(n * 100) / 100;

// ── GTIN helper (EAN-13 with a valid check digit) ───────────────────────────
let gtinSeq = 100;
function nextGtin(prefix = '869'): string {
  const body = `${prefix}${String(++gtinSeq).padStart(9, '0')}`.slice(0, 12);
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += Number(body[i]) * (i % 2 === 0 ? 1 : 3);
  return `${body}${(10 - (sum % 10)) % 10}`;
}

// ── Item catalogue ──────────────────────────────────────────────────────────
/** Matches the DB CHECK constraint / trackingType.ts (the schema comment still says SERIAL|LOT_SERIAL). */
type Tracking = 'QUANTITY' | 'LOT' | 'SERIALIZED';
type UnitKey = 'adet' | 'kutu' | 'paket' | 'sise' | 'koli' | 'set';
type Receipt = {
  /** Quantity in the PURCHASE unit (SERIALIZED: number of serials, purchase unit = consumption unit). */
  qty: number;
  daysAgo: number;
  lotNo?: string;
  serials?: string[];
  expiryInDays?: number;
  /** true → received through the demo purchase invoice; false → opening balance. */
  invoice: boolean;
};
type Out = { qty: number; reason: string; daysAgo: number; lotNo?: string };
type ItemSpec = {
  key: string;
  name: string;
  category: string;
  tracking: Tracking;
  purchaseUnit: UnitKey;
  consumptionUnit: UnitKey;
  /** 1 purchase unit = factor consumption units. */
  factor: number;
  min: number;
  max: number;
  /** Net price per purchase unit (TRY). */
  price: number;
  vat: number;
  receipts: Receipt[];
  outs?: Out[];
  notes?: string;
};

const UNIT_NAMES: Record<UnitKey, { name: string; abbr: string; fractional: boolean }> = {
  adet: { name: 'Adet', abbr: 'ad', fractional: false },
  kutu: { name: 'Kutu', abbr: 'kt', fractional: false },
  paket: { name: 'Paket', abbr: 'pk', fractional: false },
  sise: { name: 'Şişe', abbr: 'şş', fractional: false },
  koli: { name: 'Koli', abbr: 'kl', fractional: false },
  set: { name: 'Set', abbr: 'st', fractional: false },
};

const DENTAL_MERKEZ: ItemSpec[] = [
  { key: 'glove-latex-m', name: 'Lateks Muayene Eldiveni M (pudrasız)', category: 'consumable', tracking: 'QUANTITY', purchaseUnit: 'kutu', consumptionUnit: 'adet', factor: 100, min: 300, max: 2000, price: 180, vat: 10,
    receipts: [{ qty: 12, daysAgo: 40, invoice: true }], outs: [{ qty: 380, reason: 'usage', daysAgo: 25 }, { qty: 420, reason: 'usage', daysAgo: 9 }] },
  { key: 'glove-nitrile-l', name: 'Nitril Muayene Eldiveni L', category: 'consumable', tracking: 'QUANTITY', purchaseUnit: 'kutu', consumptionUnit: 'adet', factor: 100, min: 300, max: 2000, price: 210, vat: 10,
    receipts: [{ qty: 8, daysAgo: 40, invoice: true }], outs: [{ qty: 310, reason: 'usage', daysAgo: 20 }] },
  { key: 'mask-surgical', name: 'Cerrahi Yüz Maskesi 3 Katlı', category: 'consumable', tracking: 'QUANTITY', purchaseUnit: 'kutu', consumptionUnit: 'adet', factor: 50, min: 150, max: 1000, price: 65, vat: 10,
    receipts: [{ qty: 10, daysAgo: 40, invoice: true }], outs: [{ qty: 260, reason: 'usage', daysAgo: 14 }] },
  { key: 'gauze-10x10', name: 'Steril Gazlı Bez 10x10 cm', category: 'consumable', tracking: 'QUANTITY', purchaseUnit: 'paket', consumptionUnit: 'adet', factor: 20, min: 100, max: 800, price: 38, vat: 10,
    receipts: [{ qty: 15, daysAgo: 40, invoice: true }], outs: [{ qty: 90, reason: 'usage', daysAgo: 12 }] },
  { key: 'syringe-5ml', name: 'Enjektör 5 ml Luer Lock', category: 'consumable', tracking: 'QUANTITY', purchaseUnit: 'kutu', consumptionUnit: 'adet', factor: 100, min: 100, max: 600, price: 92, vat: 10,
    receipts: [{ qty: 4, daysAgo: 40, invoice: true }], outs: [{ qty: 130, reason: 'usage', daysAgo: 6 }] },
  { key: 'saliva-ejector', name: 'Aspiratör Ucu (tek kullanımlık)', category: 'consumable', tracking: 'QUANTITY', purchaseUnit: 'paket', consumptionUnit: 'adet', factor: 100, min: 200, max: 1200, price: 55, vat: 10,
    receipts: [{ qty: 6, daysAgo: 40, invoice: true }], outs: [{ qty: 480, reason: 'usage', daysAgo: 10 }],
    notes: 'Demo: stok minimumun altında (düşük stok uyarısı).' },
  { key: 'niti-files', name: 'NiTi Kanal Eğesi Seti (25 mm)', category: 'instrument', tracking: 'QUANTITY', purchaseUnit: 'set', consumptionUnit: 'set', factor: 1, min: 10, max: 60, price: 640, vat: 20,
    receipts: [{ qty: 24, daysAgo: 55, invoice: false }], outs: [{ qty: 7, reason: 'usage', daysAgo: 18 }] },
  { key: 'lidocaine-2', name: 'Lidokain %2 + Epinefrin Anestezi Kartuşu', category: 'medication', tracking: 'LOT', purchaseUnit: 'kutu', consumptionUnit: 'adet', factor: 50, min: 100, max: 600, price: 410, vat: 10,
    receipts: [
      { qty: 4, daysAgo: 150, lotNo: 'LDC-2511A', expiryInDays: 18, invoice: false },
      { qty: 6, daysAgo: 40, lotNo: 'LDC-2606B', expiryInDays: 330, invoice: true },
    ],
    outs: [{ qty: 130, reason: 'usage', daysAgo: 30, lotNo: 'LDC-2511A' }, { qty: 70, reason: 'usage', daysAgo: 8, lotNo: 'LDC-2606B' }] },
  { key: 'articaine', name: 'Artikain %4 + Epinefrin 1:100.000 Kartuş', category: 'medication', tracking: 'LOT', purchaseUnit: 'kutu', consumptionUnit: 'adet', factor: 50, min: 100, max: 500, price: 520, vat: 10,
    receipts: [{ qty: 5, daysAgo: 40, lotNo: 'ART-2603C', expiryInDays: 240, invoice: true }], outs: [{ qty: 85, reason: 'usage', daysAgo: 7, lotNo: 'ART-2603C' }] },
  { key: 'composite-a2', name: 'Nanohibrit Kompozit A2 (4 g şırınga)', category: 'material', tracking: 'LOT', purchaseUnit: 'adet', consumptionUnit: 'adet', factor: 1, min: 6, max: 40, price: 890, vat: 20,
    receipts: [
      { qty: 8, daysAgo: 200, lotNo: 'CMP-2509', expiryInDays: 42, invoice: false },
      { qty: 12, daysAgo: 40, lotNo: 'CMP-2610', expiryInDays: 400, invoice: true },
    ],
    outs: [{ qty: 3, reason: 'usage', daysAgo: 22, lotNo: 'CMP-2509' }, { qty: 2, reason: 'usage', daysAgo: 5, lotNo: 'CMP-2610' }] },
  { key: 'bonding', name: 'Universal Bonding Ajanı (5 ml)', category: 'material', tracking: 'LOT', purchaseUnit: 'sise', consumptionUnit: 'sise', factor: 1, min: 3, max: 20, price: 1250, vat: 20,
    receipts: [{ qty: 6, daysAgo: 70, lotNo: 'BND-2604', expiryInDays: 120, invoice: false }], outs: [{ qty: 2, reason: 'usage', daysAgo: 16, lotNo: 'BND-2604' }] },
  { key: 'implant-41-10', name: 'Titanyum İmplant 4.1 x 10 mm', category: 'implant', tracking: 'SERIALIZED', purchaseUnit: 'adet', consumptionUnit: 'adet', factor: 1, min: 2, max: 10, price: 3400, vat: 10,
    receipts: [{ qty: 4, daysAgo: 40, serials: ['IMP41-0001', 'IMP41-0002', 'IMP41-0003', 'IMP41-0004'], invoice: true }] },
  { key: 'implant-48-12', name: 'Titanyum İmplant 4.8 x 12 mm', category: 'implant', tracking: 'SERIALIZED', purchaseUnit: 'adet', consumptionUnit: 'adet', factor: 1, min: 2, max: 8, price: 3650, vat: 10,
    receipts: [{ qty: 3, daysAgo: 40, serials: ['IMP48-0001', 'IMP48-0002', 'IMP48-0003'], invoice: true }] },
  { key: 'membrane', name: 'Kolajen Membran 20 x 30 mm', category: 'implant', tracking: 'SERIALIZED', purchaseUnit: 'adet', consumptionUnit: 'adet', factor: 1, min: 1, max: 6, price: 2100, vat: 10,
    receipts: [{ qty: 2, daysAgo: 90, lotNo: 'MEM-2602', serials: ['MEM-2602-01', 'MEM-2602-02'], expiryInDays: 75, invoice: false }] },
];

const DENTAL_SUBE: ItemSpec[] = [
  { key: 'glove-latex-m', name: 'Lateks Muayene Eldiveni M (pudrasız)', category: 'consumable', tracking: 'QUANTITY', purchaseUnit: 'kutu', consumptionUnit: 'adet', factor: 100, min: 200, max: 1000, price: 180, vat: 10,
    receipts: [{ qty: 6, daysAgo: 30, invoice: false }], outs: [{ qty: 140, reason: 'usage', daysAgo: 11 }] },
  { key: 'mask-surgical', name: 'Cerrahi Yüz Maskesi 3 Katlı', category: 'consumable', tracking: 'QUANTITY', purchaseUnit: 'kutu', consumptionUnit: 'adet', factor: 50, min: 100, max: 500, price: 65, vat: 10,
    receipts: [{ qty: 5, daysAgo: 30, invoice: false }], outs: [{ qty: 90, reason: 'usage', daysAgo: 9 }] },
  { key: 'syringe-5ml', name: 'Enjektör 5 ml Luer Lock', category: 'consumable', tracking: 'QUANTITY', purchaseUnit: 'kutu', consumptionUnit: 'adet', factor: 100, min: 100, max: 400, price: 92, vat: 10,
    receipts: [{ qty: 3, daysAgo: 30, invoice: false }], outs: [{ qty: 60, reason: 'usage', daysAgo: 4 }] },
  { key: 'lidocaine-2', name: 'Lidokain %2 + Epinefrin Anestezi Kartuşu', category: 'medication', tracking: 'LOT', purchaseUnit: 'kutu', consumptionUnit: 'adet', factor: 50, min: 50, max: 300, price: 410, vat: 10,
    receipts: [{ qty: 3, daysAgo: 30, lotNo: 'LDC-2606B', expiryInDays: 330, invoice: false }], outs: [{ qty: 35, reason: 'usage', daysAgo: 6, lotNo: 'LDC-2606B' }] },
  { key: 'composite-a2', name: 'Nanohibrit Kompozit A2 (4 g şırınga)', category: 'material', tracking: 'LOT', purchaseUnit: 'adet', consumptionUnit: 'adet', factor: 1, min: 3, max: 20, price: 890, vat: 20,
    receipts: [{ qty: 6, daysAgo: 30, lotNo: 'CMP-2610', expiryInDays: 400, invoice: false }], outs: [{ qty: 1, reason: 'usage', daysAgo: 3, lotNo: 'CMP-2610' }] },
];

const RETAIL: ItemSpec[] = [
  { key: 'olive-oil', name: 'Naturel Sızma Zeytinyağı 1 L', category: 'food', tracking: 'QUANTITY', purchaseUnit: 'koli', consumptionUnit: 'adet', factor: 12, min: 24, max: 240, price: 2760, vat: 10,
    receipts: [{ qty: 10, daysAgo: 45, invoice: true }], outs: [{ qty: 61, reason: 'sale', daysAgo: 20 }, { qty: 33, reason: 'sale', daysAgo: 6 }] },
  { key: 'pasta', name: 'Makarna Burgu 500 g', category: 'food', tracking: 'QUANTITY', purchaseUnit: 'koli', consumptionUnit: 'adet', factor: 20, min: 40, max: 400, price: 260, vat: 10,
    receipts: [{ qty: 12, daysAgo: 45, invoice: true }], outs: [{ qty: 118, reason: 'sale', daysAgo: 18 }, { qty: 52, reason: 'sale', daysAgo: 5 }] },
  { key: 'tea', name: 'Siyah Çay 500 g', category: 'food', tracking: 'QUANTITY', purchaseUnit: 'koli', consumptionUnit: 'adet', factor: 12, min: 24, max: 200, price: 1320, vat: 10,
    receipts: [{ qty: 8, daysAgo: 45, invoice: true }], outs: [{ qty: 47, reason: 'sale', daysAgo: 15 }] },
  { key: 'sugar', name: 'Toz Şeker 1 kg', category: 'food', tracking: 'QUANTITY', purchaseUnit: 'koli', consumptionUnit: 'adet', factor: 10, min: 30, max: 300, price: 350, vat: 10,
    receipts: [{ qty: 15, daysAgo: 45, invoice: true }], outs: [{ qty: 77, reason: 'sale', daysAgo: 12 }] },
  { key: 'water', name: 'Kaynak Suyu 0,5 L', category: 'beverage', tracking: 'QUANTITY', purchaseUnit: 'koli', consumptionUnit: 'adet', factor: 24, min: 48, max: 480, price: 96, vat: 10,
    receipts: [{ qty: 20, daysAgo: 45, invoice: true }], outs: [{ qty: 190, reason: 'sale', daysAgo: 14 }, { qty: 88, reason: 'sale', daysAgo: 3 }] },
  { key: 'detergent', name: 'Çamaşır Deterjanı 2 L', category: 'household', tracking: 'QUANTITY', purchaseUnit: 'koli', consumptionUnit: 'adet', factor: 6, min: 12, max: 120, price: 840, vat: 20,
    receipts: [{ qty: 6, daysAgo: 45, invoice: true }], outs: [{ qty: 14, reason: 'sale', daysAgo: 10 }] },
  { key: 'paper-towel', name: 'Kağıt Havlu 6\'lı', category: 'household', tracking: 'QUANTITY', purchaseUnit: 'koli', consumptionUnit: 'paket', factor: 8, min: 16, max: 160, price: 520, vat: 20,
    receipts: [{ qty: 5, daysAgo: 45, invoice: true }], outs: [{ qty: 19, reason: 'sale', daysAgo: 8 }] },
  { key: 'battery-aa', name: 'Alkalin Pil AA 4\'lü', category: 'household', tracking: 'QUANTITY', purchaseUnit: 'koli', consumptionUnit: 'paket', factor: 24, min: 20, max: 120, price: 1680, vat: 20,
    receipts: [{ qty: 2, daysAgo: 45, invoice: true }], outs: [{ qty: 31, reason: 'sale', daysAgo: 9 }],
    notes: 'Demo: stok minimumun altında.' },
];

// ── Per-site builder ────────────────────────────────────────────────────────
type SiteCtx = {
  tx: Tx;
  organizationId: string;
  siteId: string;
  actorId: string;
  /** Custody chain (plan with inventory.pro). */
  custody: boolean;
  supplierId: string;
  locationId: string | null;
  invoiceNo: string;
  invoiceSupplierName: string;
};

type Created = { itemId: string; spec: ItemSpec };
type LotBatch = { id: string; lotNo: string | null; serialNo: string | null; expiry: Date | null; qty: number };

async function seedSite(ctx: SiteCtx, specs: ItemSpec[]) {
  const { tx, siteId, organizationId, actorId } = ctx;
  const units = new Map<UnitKey, string>();
  for (const [key, u] of Object.entries(UNIT_NAMES) as Array<[UnitKey, (typeof UNIT_NAMES)[UnitKey]]>) {
    const row = await tx.inventoryUnit.create({ data: { siteId, name: u.name, abbreviation: u.abbr, allowsFractionalQuantity: u.fractional } });
    units.set(key, row.id);
  }

  const items: Created[] = [];
  const stock = new Map<string, number>();
  const unitCost = new Map<string, number>();
  const batches = new Map<string, LotBatch[]>(); // itemId → batches
  const parcels = new Map<string, Array<{ id: string; batchId: string | null; qty: number }>>();

  for (const spec of specs) {
    const item = await tx.inventoryItem.create({
      data: {
        siteId,
        organizationId,
        name: spec.name,
        category: spec.category,
        unit: 'piece',
        currentStock: 0,
        minimumStock: spec.min,
        maximumStock: spec.max,
        gtin: spec.tracking === 'SERIALIZED' ? null : nextGtin(),
        barcode: null,
        notes: spec.notes ?? null,
        purchaseUnitId: units.get(spec.purchaseUnit)!,
        consumptionUnitId: units.get(spec.consumptionUnit)!,
        conversionFactor: spec.factor,
        trackingType: spec.tracking,
      },
    });
    items.push({ itemId: item.id, spec });
    stock.set(item.id, 0);
    batches.set(item.id, []);
    parcels.set(item.id, []);
  }

  // Approved purchase invoice for the receipts flagged `invoice`.
  const invoiceReceipts = items.flatMap((c) => c.spec.receipts.filter((r) => r.invoice).map((r) => ({ c, r })));
  let invoiceId: string | null = null;
  if (invoiceReceipts.length > 0) {
    const lines = invoiceReceipts.map(({ c, r }) => {
      const net = money(r.qty * c.spec.price);
      const vat = money((net * c.spec.vat) / 100);
      return { c, r, net, vat, gross: money(net + vat) };
    });
    const subtotal = money(lines.reduce((s, l) => s + l.net, 0));
    const vatAmount = money(lines.reduce((s, l) => s + l.vat, 0));
    const total = money(subtotal + vatAmount);
    const invoice = await tx.purchaseInvoice.create({
      data: {
        siteId,
        supplierId: ctx.supplierId,
        invoiceNo: ctx.invoiceNo,
        invoiceDate: daysAgo(40),
        dueDate: daysAhead(20),
        subtotal,
        vatAmount,
        total,
        status: 'approved',
        notes: 'Demo satın alma faturası',
        approvedAt: daysAgo(40),
        approvedById: actorId,
        createdById: actorId,
        receivingLocationId: ctx.locationId,
      },
    });
    invoiceId = invoice.id;
    for (const l of lines) {
      const spec = l.c.spec;
      await tx.purchaseInvoiceItem.create({
        data: {
          siteId,
          invoiceId: invoice.id,
          inventoryItemId: l.c.itemId,
          description: spec.name,
          quantity: l.r.qty,
          unitId: units.get(spec.purchaseUnit)!,
          quantityInBaseUnit: l.r.qty * spec.factor,
          unitPrice: spec.price,
          vatRate: spec.vat,
          lineTotal: l.gross,
          batchLotNo: l.r.lotNo ?? null,
          serialNumbers: l.r.serials ?? [],
          expiryDate: l.r.expiryInDays != null ? daysAhead(l.r.expiryInDays) : null,
        },
      });
    }
    await tx.supplierTransaction.create({
      data: {
        siteId,
        supplierId: ctx.supplierId,
        type: 'debit',
        amount: total,
        description: `Satın alma faturası ${ctx.invoiceNo}`,
        referenceType: 'purchase_invoice',
        referenceId: invoice.id,
        dueDate: daysAhead(20),
        createdById: actorId,
      },
    });
  }

  const parcelFor = async (itemId: string, batchId: string | null, qty: number, reason: string, when: Date) => {
    if (!ctx.custody) return;
    const record = await tx.inventoryCustodyRecord.create({
      data: { siteId, itemId, batchId, qrCode: `NS-${randomUUID()}`, location: 'WAREHOUSE', physicalLocationId: ctx.locationId, quantity: qty, lastEventAt: when, createdAt: when },
    });
    await tx.inventoryCustodyEvent.create({
      data: { siteId, custodyRecordId: record.id, itemId, batchId, type: 'RECEIVE', toLocation: 'WAREHOUSE', toPhysicalLocationId: ctx.locationId, quantity: qty, reason, actorUserId: actorId, createdAt: when },
    });
    parcels.get(itemId)!.push({ id: record.id, batchId, qty });
  };

  // Receipts: batches (tracked), ledger rows, custody parcels.
  for (const c of items) {
    const { spec, itemId } = c;
    for (const r of spec.receipts) {
      const when = daysAgo(r.daysAgo);
      const viaInvoice = r.invoice && invoiceId;
      const reason = viaInvoice ? 'purchase' : 'opening_balance';
      const costPerBase = money((spec.price / spec.factor) * 10_000) / 10_000;
      const refs = viaInvoice ? { referenceType: 'purchase_invoice', referenceId: invoiceId! } : {};
      const note = viaInvoice ? `Satın alma faturası ${ctx.invoiceNo}` : 'Açılış bakiyesi';
      const expiry = r.expiryInDays != null ? daysAhead(r.expiryInDays) : null;
      const record = async (batchId: string | null, lineQty: number, baseQty: number, parcelReason: string) => {
        await tx.inventoryTransaction.create({
          data: {
            siteId, itemId, type: 'in', quantity: lineQty, unitCost: costPerBase, reason, performedById: actorId,
            unitId: units.get(spec.purchaseUnit)!, quantityInBaseUnit: baseQty, batchId, notes: note, createdAt: when, ...refs,
          },
        });
        stock.set(itemId, (stock.get(itemId) ?? 0) + baseQty);
        unitCost.set(itemId, costPerBase);
        await parcelFor(itemId, batchId, baseQty, parcelReason, when);
      };
      const parcelReason = viaInvoice ? `purchase_invoice:${invoiceId}` : 'opening_balance';

      if (spec.tracking === 'QUANTITY') {
        await record(null, r.qty, r.qty * spec.factor, parcelReason);
      } else if (spec.tracking === 'LOT') {
        const base = r.qty * spec.factor;
        const b = await tx.inventoryBatch.create({
          data: { siteId, itemId, lotNo: r.lotNo!, expiryDate: expiry, quantity: base, receivedQuantity: base, unitCost: costPerBase, supplierId: ctx.supplierId, receivedAt: when, createdAt: when },
        });
        batches.get(itemId)!.push({ id: b.id, lotNo: r.lotNo!, serialNo: null, expiry, qty: base });
        await record(b.id, r.qty, base, parcelReason);
      } else {
        // SERIALIZED (optionally with a lot): one batch (quantity 1) + one movement + one parcel per serial.
        for (const serial of r.serials!) {
          const b = await tx.inventoryBatch.create({
            data: { siteId, itemId, lotNo: r.lotNo ?? null, serialNo: serial, expiryDate: expiry, quantity: 1, receivedQuantity: 1, unitCost: costPerBase, supplierId: ctx.supplierId, receivedAt: when, createdAt: when },
          });
          batches.get(itemId)!.push({ id: b.id, lotNo: r.lotNo ?? null, serialNo: serial, expiry, qty: 1 });
          await record(b.id, 1, 1, parcelReason);
        }
      }
    }
  }

  // Manual stock-outs (usage / sale): FIFO over batches by expiry, then over warehouse parcels.
  for (const c of items) {
    for (const o of c.spec.outs ?? []) {
      const when = daysAgo(o.daysAgo);
      let remaining = o.qty;
      const bs = c.spec.tracking === 'QUANTITY' ? [null] : batches.get(c.itemId)!.filter((b) => !o.lotNo || b.lotNo === o.lotNo).sort((a, b) => (a.expiry?.getTime() ?? 9e15) - (b.expiry?.getTime() ?? 9e15));
      for (const b of bs) {
        if (remaining <= 0) break;
        const take = b ? Math.min(remaining, b.qty) : remaining;
        if (take <= 0) continue;
        await tx.inventoryTransaction.create({
          data: {
            siteId, itemId: c.itemId, type: 'out', quantity: take, unitCost: unitCost.get(c.itemId) ?? null, reason: o.reason, performedById: actorId,
            unitId: units.get(c.spec.consumptionUnit)!, quantityInBaseUnit: take, batchId: b?.id ?? null, createdAt: when,
          },
        });
        stock.set(c.itemId, (stock.get(c.itemId) ?? 0) - take);
        if (b) b.qty -= take;
        remaining -= take;
        // reconcile custody parcels (manual stock-out takes from warehouse parcels)
        let left = take;
        for (const p of parcels.get(c.itemId)!.filter((p) => p.qty > 0 && (b ? p.batchId === b.id : true))) {
          if (left <= 0) break;
          const t = Math.min(left, p.qty);
          p.qty -= t;
          left -= t;
          await tx.inventoryCustodyRecord.update({ where: { id: p.id }, data: { quantity: p.qty, isActive: p.qty > 0, lastEventAt: when } });
          await tx.inventoryCustodyEvent.create({
            data: { siteId, custodyRecordId: p.id, itemId: c.itemId, batchId: p.batchId, type: 'ADJUSTMENT', fromLocation: 'WAREHOUSE', toLocation: 'WAREHOUSE', quantity: t, reason: `manual_stock_out:${o.reason}`, actorUserId: actorId, createdAt: when },
          });
        }
      }
      if (remaining > 0) throw new Error(`seed: out of ${c.spec.key} exceeds stock`);
    }
  }

  return { items, stock, unitCost, batches, parcels, units };
}

// ── Users / organizations ───────────────────────────────────────────────────
async function ensureUser(email: string, name: string, passwordHash: string, extra: { isPlatformAdmin?: boolean } = {}) {
  const existing = await prisma.user.findUnique({ where: { email } });
  if (existing) {
    if (extra.isPlatformAdmin && !existing.isPlatformAdmin) await prisma.user.update({ where: { id: existing.id }, data: { isPlatformAdmin: true } });
    return existing;
  }
  return prisma.user.create({ data: { email, name, passwordHash, locale: 'tr', emailVerifiedAt: new Date(), isPlatformAdmin: extra.isPlatformAdmin ?? false } });
}

async function ensureMembership(tx: Tx, organizationId: string, userId: string, role: StockRole, siteIds: string[], allSites = false) {
  const m =
    (await tx.membership.findUnique({ where: { organizationId_userId: { organizationId, userId } } })) ??
    (await tx.membership.create({ data: { organizationId, userId, role, allSites } }));
  for (const siteId of allSites ? [] : siteIds) {
    const has = await tx.siteAccess.findUnique({ where: { membershipId_siteId: { membershipId: m.id, siteId } } });
    if (!has) await tx.siteAccess.create({ data: { membershipId: m.id, organizationId, siteId, userId, role } });
  }
}

const DEMO_DOMAIN = 'demo.norastock.local';

async function seedDental(passwordHash: string): Promise<boolean> {
  const slug = 'nora-demo-dental';
  if (await prisma.organization.findUnique({ where: { slug } })) return false;
  const roleUsers: Array<[string, StockRole, string]> = [
    ['owner', 'OWNER', 'Demo Owner'],
    ['org-admin', 'ORG_ADMIN', 'Demo Org Admin'],
    ['site-manager', 'SITE_MANAGER', 'Demo Site Manager'],
    ['warehouse-manager', 'WAREHOUSE_MANAGER', 'Demo Warehouse Manager'],
    ['warehouse-staff', 'WAREHOUSE_STAFF', 'Demo Warehouse Staff'],
    ['practitioner', 'PRACTITIONER', 'Demo Practitioner'],
    ['assistant', 'ASSISTANT', 'Demo Assistant'],
    ['front-desk', 'FRONT_DESK', 'Demo Front Desk'],
    ['finance', 'FINANCE', 'Demo Finance'],
    ['viewer', 'VIEWER', 'Demo Viewer'],
  ];
  const users = new Map<string, Awaited<ReturnType<typeof ensureUser>>>();
  for (const [local, , name] of roleUsers) users.set(local, await ensureUser(`${local}@${DEMO_DOMAIN}`, name, passwordHash));

  await prisma.$transaction(
    async (tx) => {
      const org = await tx.organization.create({ data: { name: 'Nora Demo Dental', slug, industry: 'DENTAL', defaultLocale: 'tr' } });
      const merkez = await tx.site.create({ data: { organizationId: org.id, name: 'Merkez Klinik', code: 'MRK', address: 'Atatürk Cad. No:12, Kadıköy / İstanbul' } });
      const sube = await tx.site.create({ data: { organizationId: org.id, name: 'Şube Klinik', code: 'SUB', address: 'Bağdat Cad. No:88, Maltepe / İstanbul' } });
      await tx.organizationSubscription.create({ data: { organizationId: org.id, planCode: 'professional', status: 'ACTIVE', currentPeriodEnd: daysAhead(335) } });

      const access: Record<string, { sites: string[]; all?: boolean }> = {
        owner: { sites: [], all: true },
        'org-admin': { sites: [], all: true },
        'site-manager': { sites: [merkez.id, sube.id] },
        'warehouse-manager': { sites: [merkez.id] },
        'warehouse-staff': { sites: [merkez.id] },
        practitioner: { sites: [merkez.id, sube.id] },
        assistant: { sites: [merkez.id] },
        'front-desk': { sites: [merkez.id] },
        finance: { sites: [merkez.id] },
        viewer: { sites: [merkez.id, sube.id] },
      };
      for (const [local, role] of roleUsers.map(([l, r]) => [l, r] as const)) {
        await ensureMembership(tx, org.id, users.get(local)!.id, role, access[local]!.sites, access[local]!.all ?? false);
      }

      const actor = users.get('warehouse-manager')!;
      const practitioner = users.get('practitioner')!;

      const mkLocations = async (siteId: string, names: string[]) => {
        const rows = [];
        for (const [i, name] of names.entries()) {
          rows.push(await tx.inventoryLocation.create({ data: { siteId, name, normalizedName: name.toLocaleLowerCase('tr'), isDefault: i === 0 } }));
        }
        return rows;
      };
      const [anaDepo] = await mkLocations(merkez.id, ['Ana Depo', 'Sterilizasyon Odası', 'Koltuk 1 Dolabı']);
      const [subeDepo] = await mkLocations(sube.id, ['Şube Depo']);
      const dentalDepo = await tx.supplier.create({ data: { siteId: merkez.id, name: 'Dental Depo A.Ş.', taxNumber: '1234567890', taxOffice: 'Kadıköy', contactName: 'Mehmet Yıldız', phone: '+90 216 555 01 01', email: 'siparis@dentaldepo.example', paymentTermDays: 30 } });
      await tx.supplier.create({ data: { siteId: merkez.id, name: 'Implant Medikal Ltd. Şti.', taxNumber: '9876543210', taxOffice: 'Şişli', contactName: 'Ayşe Demir', phone: '+90 212 555 02 02', email: 'satis@implantmedikal.example', paymentTermDays: 45 } });
      const subeDepoSupplier = await tx.supplier.create({ data: { siteId: sube.id, name: 'Dental Depo A.Ş.', taxNumber: '1234567890', taxOffice: 'Kadıköy', paymentTermDays: 30 } });

      const m = await seedSite(
        { tx, organizationId: org.id, siteId: merkez.id, actorId: actor.id, custody: true, supplierId: dentalDepo.id, locationId: anaDepo!.id, invoiceNo: 'DD-2026-0412', invoiceSupplierName: 'Dental Depo A.Ş.' },
        DENTAL_MERKEZ,
      );
      const s = await seedSite(
        { tx, organizationId: org.id, siteId: sube.id, actorId: actor.id, custody: true, supplierId: subeDepoSupplier.id, locationId: subeDepo!.id, invoiceNo: 'DD-2026-0413', invoiceSupplierName: 'Dental Depo A.Ş.' },
        DENTAL_SUBE,
      );

      // Custody chain sample (implant serial IMP41-0003): RECEIVE → HANDOVER → CONSUME, plus IMP41-0004 held by the practitioner.
      const implant = m.items.find((c) => c.spec.key === 'implant-41-10')!;
      const implantBatches = m.batches.get(implant.itemId)!;
      const consumeBatch = implantBatches.find((b) => b.serialNo === 'IMP41-0003')!;
      const heldBatch = implantBatches.find((b) => b.serialNo === 'IMP41-0004')!;
      const parcelOf = (batchId: string) => m.parcels.get(implant.itemId)!.find((p) => p.batchId === batchId)!;

      const handover = async (batchId: string, when: Date) => {
        const p = parcelOf(batchId);
        await tx.inventoryCustodyRecord.update({ where: { id: p.id }, data: { location: 'PRACTITIONER', custodianUserId: practitioner.id, physicalLocationId: null, lastEventAt: when } });
        await tx.inventoryCustodyEvent.create({
          data: { siteId: merkez.id, custodyRecordId: p.id, itemId: implant.itemId, batchId, type: 'HANDOVER', fromLocation: 'WAREHOUSE', toLocation: 'PRACTITIONER', toCustodianUserId: practitioner.id, fromPhysicalLocationId: anaDepo!.id, quantity: 1, reason: 'demo handover', actorUserId: actor.id, createdAt: when },
        });
        return p;
      };
      await handover(heldBatch.id, daysAgo(2));
      const consumedParcel = await handover(consumeBatch.id, daysAgo(5));
      const consumeAt = daysAgo(4);
      await tx.inventoryTransaction.create({
        data: {
          siteId: merkez.id, itemId: implant.itemId, type: 'out', quantity: 1, unitCost: m.unitCost.get(implant.itemId) ?? null, reason: 'consume', performedById: practitioner.id,
          unitId: m.units.get('adet')!, quantityInBaseUnit: 1, batchId: consumeBatch.id, referenceType: 'custody_record', referenceId: consumedParcel.id,
          externalSource: 'noramedi', externalRefType: 'treatment_procedure', externalRefId: 'demo-procedure-0001', externalGroupRef: 'demo-case-0001', createdAt: consumeAt,
        },
      });
      await tx.inventoryCustodyRecord.update({ where: { id: consumedParcel.id }, data: { location: 'CONSUMED', custodianUserId: null, isActive: false, lastEventAt: consumeAt } });
      await tx.inventoryCustodyEvent.create({
        data: {
          siteId: merkez.id, custodyRecordId: consumedParcel.id, itemId: implant.itemId, batchId: consumeBatch.id, type: 'CONSUME', fromLocation: 'PRACTITIONER', fromCustodianUserId: practitioner.id, toLocation: 'CONSUMED', quantity: 1,
          reason: 'demo consume', subjectRef: 'demo-subject-0001', externalSource: 'noramedi', externalRefType: 'treatment_procedure', externalRefId: 'demo-procedure-0001', externalGroupRef: 'demo-case-0001', externalVisitRef: 'demo-visit-0001', actorUserId: practitioner.id, createdAt: consumeAt,
        },
      });
      consumeBatch.qty = 0;
      m.stock.set(implant.itemId, (m.stock.get(implant.itemId) ?? 0) - 1);

      // Finalize balances: currentStock + batch quantities/status + weighted cost.
      for (const built of [m, s]) {
        for (const c of built.items) {
          const bs = built.batches.get(c.itemId)!;
          for (const b of bs) await tx.inventoryBatch.update({ where: { id: b.id }, data: { quantity: b.qty, status: b.qty === 0 ? 'depleted' : 'active' } });
          const total = bs.length > 0 ? bs.reduce((sum, b) => sum + b.qty, 0) : (built.stock.get(c.itemId) ?? 0);
          if (bs.length > 0 && total !== (built.stock.get(c.itemId) ?? 0)) throw new Error(`seed: ledger/batch mismatch for ${c.spec.key}`);
          await tx.inventoryItem.update({ where: { id: c.itemId }, data: { currentStock: total, unitCost: built.unitCost.get(c.itemId) ?? null } });
        }
      }

      // Kit + reservation sample.
      const kit = await tx.consumptionKit.create({ data: { siteId: merkez.id, name: 'Kompozit Dolgu Seti', externalKey: 'demo-composite-filling' } });
      for (const [key, qty] of [['glove-latex-m', 2], ['composite-a2', 1], ['bonding', 1], ['saliva-ejector', 2]] as const) {
        await tx.consumptionKitLine.create({ data: { kitId: kit.id, itemId: m.items.find((c) => c.spec.key === key)!.itemId, quantity: qty } });
      }
      const lido = m.items.find((c) => c.spec.key === 'lidocaine-2')!;
      await tx.stockReservation.create({
        data: { siteId: merkez.id, itemId: lido.itemId, quantity: 4, groupId: randomUUID(), externalSource: 'noramedi', externalRefType: 'treatment_procedure', externalRefId: 'demo-procedure-0002', expiresAt: daysAhead(3), createdById: practitioner.id },
      });

      // Low-stock / near-expiry notifications for managers.
      for (const local of ['owner', 'site-manager', 'warehouse-manager']) {
        const userId = users.get(local)!.id;
        for (const c of m.items) {
          const total = bsTotal(m, c.itemId);
          if (total < c.spec.min) {
            await tx.notification.create({ data: { organizationId: org.id, siteId: merkez.id, userId, type: 'inventory.low_stock', title: `Düşük stok: ${c.spec.name}`, body: `Mevcut ${total}, minimum ${c.spec.min}.`, data: { itemId: c.itemId } } });
          }
        }
        await tx.notification.create({ data: { organizationId: org.id, siteId: merkez.id, userId, type: 'inventory.expiring', title: 'Yaklaşan son kullanma tarihi', body: 'LDC-2511A (Lidokain) 18 gün içinde sona eriyor.' } });
      }

      await writeAuditLogInTx(tx, { organizationId: org.id, actorType: 'SYSTEM', action: 'seed.organization_created', entityType: 'Organization', entityId: org.id, metadata: { slug } });
    },
    { timeout: 120_000, maxWait: 30_000 },
  );
  return true;
}

function bsTotal(built: Awaited<ReturnType<typeof seedSite>>, itemId: string): number {
  const bs = built.batches.get(itemId)!;
  return bs.length > 0 ? bs.reduce((s, b) => s + b.qty, 0) : (built.stock.get(itemId) ?? 0);
}

async function seedRetail(passwordHash: string, ownerId: string): Promise<boolean> {
  const slug = 'demo-retail-store';
  if (await prisma.organization.findUnique({ where: { slug } })) return false;
  const manager = await ensureUser(`retail-manager@${DEMO_DOMAIN}`, 'Demo Retail Manager', passwordHash);
  const staff = await ensureUser(`retail-staff@${DEMO_DOMAIN}`, 'Demo Retail Staff', passwordHash);
  await prisma.$transaction(
    async (tx) => {
      const org = await tx.organization.create({ data: { name: 'Demo Retail Store', slug, industry: 'RETAIL', defaultLocale: 'tr' } });
      const store = await tx.site.create({ data: { organizationId: org.id, name: 'Demo Market Şubesi', code: 'MKT' } });
      // Starter plan: core inventory + procurement, no `inventory.pro` (so no lots/custody).
      await tx.organizationSubscription.create({ data: { organizationId: org.id, planCode: 'starter', status: 'ACTIVE', currentPeriodEnd: daysAhead(300) } });
      await ensureMembership(tx, org.id, ownerId, 'OWNER', [], true);
      await ensureMembership(tx, org.id, manager.id, 'SITE_MANAGER', [store.id]);
      await ensureMembership(tx, org.id, staff.id, 'WAREHOUSE_STAFF', [store.id]);
      const supplier = await tx.supplier.create({ data: { siteId: store.id, name: 'Anadolu Toptan Gıda', taxNumber: '5555555555', taxOffice: 'Ankara', paymentTermDays: 15, email: 'siparis@anadolutoptan.example' } });
      await tx.supplier.create({ data: { siteId: store.id, name: 'Yıldız Temizlik Ürünleri', paymentTermDays: 30 } });
      const built = await seedSite(
        { tx, organizationId: org.id, siteId: store.id, actorId: manager.id, custody: false, supplierId: supplier.id, locationId: null, invoiceNo: 'ATG-2026-1187', invoiceSupplierName: 'Anadolu Toptan Gıda' },
        RETAIL,
      );
      for (const c of built.items) {
        const total = built.stock.get(c.itemId) ?? 0;
        await tx.inventoryItem.update({ where: { id: c.itemId }, data: { currentStock: total, unitCost: built.unitCost.get(c.itemId) ?? null } });
        if (total < c.spec.min) {
          await tx.notification.create({ data: { organizationId: org.id, siteId: store.id, userId: manager.id, type: 'inventory.low_stock', title: `Düşük stok: ${c.spec.name}`, body: `Mevcut ${total}, minimum ${c.spec.min}.`, data: { itemId: c.itemId } } });
        }
      }
      await writeAuditLogInTx(tx, { organizationId: org.id, actorType: 'SYSTEM', action: 'seed.organization_created', entityType: 'Organization', entityId: org.id, metadata: { slug } });
    },
    { timeout: 120_000, maxWait: 30_000 },
  );
  return true;
}

async function main() {
  const passwordHash = await hashPassword(DEMO_PASSWORD);
  await ensureUser(`admin@${DEMO_DOMAIN}`, 'Platform Admin', passwordHash, { isPlatformAdmin: true });
  const dentalCreated = await seedDental(passwordHash);
  const owner = await prisma.user.findUniqueOrThrow({ where: { email: `owner@${DEMO_DOMAIN}` } });
  const retailCreated = await seedRetail(passwordHash, owner.id);
  console.log(`Nora Demo Dental: ${dentalCreated ? 'created' : 'already present (skipped)'}`);
  console.log(`Demo Retail Store: ${retailCreated ? 'created' : 'already present (skipped)'}`);
  console.log(`Demo logins (password from DEMO_PASSWORD, default "NoraStock-Demo-2026"): owner@${DEMO_DOMAIN}, admin@${DEMO_DOMAIN} (platform admin), <role>@${DEMO_DOMAIN}`);
}

main()
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  })
  .finally(() => prisma.$disconnect());

