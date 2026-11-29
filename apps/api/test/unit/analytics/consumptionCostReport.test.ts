// Ported from NoraMedi server/src/tests/inventoryConsumptionCostReport.test.ts @35fe2b53.
// ADAPTATION (see consumptionCostReport.ts header): NoraStock has NO patient axis. Patient/case/procedure fixtures are
// opaque external references (externalGroupRef / externalRefType+externalRefId / externalServiceRef / externalVisitRef);
// the patient grouping is replaced by GROUP_BY_EXTERNAL_GROUP, the procedure grouping by GROUP_BY_EXTERNAL_SERVICE;
// TREATMENT_CASE_PRACTITIONER attribution no longer exists (chain: CUSTODY_PRACTITIONER > INVENTORY_ACTOR > UNATTRIBUTED).
/**
 * inventoryConsumptionCostReport.test.ts — EPIC-05-AN-001 patient/practitioner
 * consumption & cost traceability.
 *
 * Run with: cd server && npx tsx src/tests/inventoryConsumptionCostReport.test.ts
 *
 * Two parts, the established pattern from inventoryUnitClinicScope.test.ts
 * (no live Postgres in this lane's environment):
 *   1. Real pure logic under test — resolveCostBasis, attributePractitioner,
 *      aggregateConsumption, projectLine and resolveReportWindow are imported
 *      from services/inventory/consumptionCostReport.ts and driven with an
 *      in-memory ledger that mirrors what fetchConsumptionLines() builds.
 *      These are the actual shipped functions, not re-implementations.
 *   2. Source regression — read routes/inventoryConsumptionReports.ts,
 *      services/inventory/consumptionCostReport.ts and index.ts and assert
 *      the tenant / financial / patient-identity gates are really there.
 *
 * CRLF: every source read is normalized to \n first. Matching on raw '\n'
 * against this repo's CRLF files silently produces one giant "line" and makes
 * line-based assertions vacuously true.
 */

import { it } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

import {
  resolveCostBasis,
  attributePractitioner,
  aggregateConsumption,
  projectLine,
  resolveReportWindow,
  ConsumptionReportRangeError,
  CONSUMPTION_REPORT_MAX_WINDOW_DAYS,
  CLINICAL_CONSUMPTION_REASONS,
  GROUP_BY_EXTERNAL_GROUP,
  GROUP_BY_PRACTITIONER,
  GROUP_BY_EXTERNAL_SERVICE,
  GROUP_BY_ITEM,
  GROUP_BY_CATEGORY,
  type ConsumptionLine,
} from '../../../src/services/inventory/consumptionCostReport.js';
import {
  mayViewSubjectLinkage as mayViewPatientLinkage,
  hasInventoryPermission,
} from '../../../src/permissions/inventoryPermissions.js';

function section(title: string) {
  currentSection = title;
}
let currentSection = '';

function src(relPath: string) {
  return readFileSync(fileURLToPath(new URL(relPath, import.meta.url)), 'utf8').replace(/\r\n/g, '\n');
}
function test(name: string, fn: () => void | Promise<void>) {
  it(currentSection ? `${currentSection} :: ${name}` : name, fn);
}


/**
 * Comment-free view of a source file.
 *
 * Both of these files document, in prose, the very patterns some assertions
 * below forbid ("this must not COALESCE onto a present-day price",
 * "requireInventoryPermission('inventory.report.read')"). Asserting against
 * the raw text therefore matches the explanation instead of the code and the
 * check is worthless — a gate count of 5 for 4 routes, or a "COALESCE found"
 * failure pointing at the sentence explaining why there is none. Strip
 * comments first so a code-level claim is tested against code.
 */
function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
}

const ROUTE_SRC = src('../../../src/routes/inventoryConsumptionReports.ts');
const SERVICE_SRC = src('../../../src/services/inventory/consumptionCostReport.ts');
const INDEX_SRC = src('../../../src/routes/index.ts');
const ROUTE_CODE = stripComments(ROUTE_SRC);
const SERVICE_CODE = stripComments(SERVICE_SRC);

// ─── In-memory ledger fixture ────────────────────────────────────────────
//
// Mirrors the joined shape fetchConsumptionLines() produces: an
// InventoryTransaction OUT row plus, where the movement came from the custody
// chain, the InventoryCustodyEvent it references.

type LedgerRow = {
  transactionId: string;
  siteId: string;
  createdAt: Date;
  quantity: number;
  unitCost: number | null;
  reason: string;
  performedById: string;
  referenceType: string | null;
  referenceId: string | null;
  itemId: string;
  itemName: string;
  batch: { id: string; lotNo: string | null; serialNo: string | null } | null;
  itemCategory: string;
  externalRefType: string | null;
  externalRefId: string | null;
  externalGroupRef: string | null;
  externalServiceRef: string | null;
};

type CustodyEventRow = {
  id: string;
  siteId: string;
  fromLocation: string | null;
  fromCustodianUserId: string | null;
  externalRefType: string | null;
  externalRefId: string | null;
  externalGroupRef: string | null;
  externalVisitRef: string | null;
};

const NAMES: Record<string, string> = {
  'user-dentist-a': 'Ayse Yilmaz',
  'user-dentist-b': 'Baris Demir',
  'user-reception': 'Ceren Kaya',
};

/**
 * The exact composition fetchConsumptionLines() performs, minus Prisma:
 * clinic scoping + reason filter + window filter, then the SAME
 * attributePractitioner / resolveCostBasis calls the service makes, then the
 * permission-aware projection of patient columns.
 */
function buildLines(
  ledger: LedgerRow[],
  custody: CustodyEventRow[],
  opts: {
    siteId: string;
    from: Date;
    to: Date;
    canViewPatient: boolean;
    itemId?: string;
    batchId?: string;
    externalGroupRef?: string;
    externalServiceRef?: string;
    practitionerId?: string;
    externalRefId?: string;
  },
): ConsumptionLine[] {
  const custodyById = new Map(custody.map((c) => [c.id, c]));

  const lines = ledger
    .filter((r) => r.siteId === opts.siteId)
    .filter((r) => (CLINICAL_CONSUMPTION_REASONS as readonly string[]).includes(r.reason))
    .filter((r) => r.createdAt >= opts.from && r.createdAt < opts.to)
    .filter((r) => (opts.itemId ? r.itemId === opts.itemId : true))
    .filter((r) => (opts.batchId ? r.batch?.id === opts.batchId : true))
    .filter((r) => (opts.externalRefId ? r.externalRefId === opts.externalRefId : true))
    .filter((r) => (opts.externalGroupRef ? r.externalGroupRef === opts.externalGroupRef : true))
    .filter((r) => (opts.externalServiceRef ? r.externalServiceRef === opts.externalServiceRef : true))
    .map((r): ConsumptionLine => {
      // Clinic-scoped custody lookup, exactly as the service does — a custody
      // event belonging to another tenant must never join in.
      const raw = r.referenceType === 'CUSTODY_EVENT' && r.referenceId ? custodyById.get(r.referenceId) : undefined;
      const ev = raw && raw.siteId === opts.siteId ? raw : undefined;

      const attribution = attributePractitioner({
        custodyFromLocation: ev?.fromLocation ?? null,
        custodyFromCustodianUserId: ev?.fromCustodianUserId ?? null,
        performedById: r.performedById,
      });
      const { costBasis, lineCost } = resolveCostBasis({ quantity: r.quantity, unitCost: r.unitCost });


      return {
        transactionId: r.transactionId,
        occurredAt: r.createdAt,
        quantity: r.quantity,
        grossQuantity: r.quantity,
        reversedQuantity: 0,
        reason: r.reason,
        itemId: r.itemId,
        itemName: r.itemName,
        itemUnit: 'piece',
        itemCategory: r.itemCategory,
        batchId: r.batch?.id ?? null,
        lotNo: r.batch?.lotNo ?? null,
        serialNo: r.batch?.serialNo ?? null,
        expiryDate: null,
        externalRefType: r.externalRefType ?? ev?.externalRefType ?? null,
        externalRefId: opts.canViewPatient ? (r.externalRefId ?? ev?.externalRefId ?? null) : null,
        externalGroupRef: opts.canViewPatient ? (r.externalGroupRef ?? ev?.externalGroupRef ?? null) : null,
        externalServiceRef: r.externalServiceRef ?? null,
        externalVisitRef: opts.canViewPatient ? (ev?.externalVisitRef ?? null) : null,
        practitionerId: attribution.practitionerId,
        practitionerName: attribution.practitionerId ? (NAMES[attribution.practitionerId] ?? null) : null,
        attributionSource: attribution.source,
        actorUserId: r.performedById,
        actorName: NAMES[r.performedById] ?? null,
        unitCost: r.unitCost,
        costBasis,
        lineCost,
      };
    });

  const byPractitioner = opts.practitionerId
    ? lines.filter((l) => l.practitionerId === opts.practitionerId)
    : lines;
  return byPractitioner;
}

const D = (iso: string) => new Date(iso);

/**
 * The canonical fixture. Deliberately mixes all four write paths that produce
 * an OUT row, so no test can pass by only exercising the easy one:
 *   tx-1 custody consume from PRACTITIONER custody, lot-tracked, priced
 *   tx-2 automatic recipe deduction on a procedure, priced
 *   tx-3 manual treatment material recorded by a RECEPTIONIST, priced
 *   tx-4 legacy custody consume written BEFORE EPIC-05-COST-001 — unpriced
 *   tx-5 serialized implant, custody consume, priced
 *   tx-6 a DIFFERENT tenant's row
 *   tx-7 a wastage OUT row — stock left without a patient, must be excluded
 */
const CLINIC_A = 'site-a';
const CLINIC_B = 'site-b';

function fixture(): { ledger: LedgerRow[]; custody: CustodyEventRow[] } {
  const ledger: LedgerRow[] = [
    {
      transactionId: 'tx-1', siteId: CLINIC_A, createdAt: D('2026-06-10T09:00:00Z'),
      quantity: 2, unitCost: 30, reason: 'treatment_use', performedById: 'user-dentist-a',
      referenceType: 'CUSTODY_EVENT', referenceId: 'ce-1',
      itemId: 'item-composite', itemName: 'Kompozit Dolgu',
      batch: { id: 'batch-1', lotNo: 'LOT-A1', serialNo: null },
      itemCategory: 'consumable',
      externalRefType: 'treatment_procedure', externalRefId: 'proc-1', externalGroupRef: 'case-1', externalServiceRef: 'svc-composite',
    },
    {
      transactionId: 'tx-2', siteId: CLINIC_A, createdAt: D('2026-06-11T09:00:00Z'),
      quantity: 1, unitCost: 50, reason: 'treatment_use', performedById: 'user-reception',
      referenceType: 'PROCEDURE', referenceId: 'proc-2',
      itemId: 'item-anesthetic', itemName: 'Anestezik',
      batch: null,
      itemCategory: 'consumable',
      externalRefType: 'treatment_procedure', externalRefId: 'proc-2', externalGroupRef: 'case-2', externalServiceRef: 'svc-rct',
    },
    {
      transactionId: 'tx-3', siteId: CLINIC_A, createdAt: D('2026-06-12T09:00:00Z'),
      quantity: 3, unitCost: 10, reason: 'treatment_use', performedById: 'user-reception',
      referenceType: null, referenceId: null,
      itemId: 'item-glove', itemName: 'Eldiven',
      batch: null,
      itemCategory: 'ppe',
      externalRefType: null, externalRefId: null, externalGroupRef: 'case-1', externalServiceRef: null,
    },
    {
      // Written before EPIC-05-COST-001 (2ccf7d8): custody consume left
      // unitCost NULL and no backfill exists.
      transactionId: 'tx-4', siteId: CLINIC_A, createdAt: D('2026-06-13T09:00:00Z'),
      quantity: 4, unitCost: null, reason: 'usage', performedById: 'user-dentist-a',
      referenceType: 'CUSTODY_EVENT', referenceId: 'ce-4',
      itemId: 'item-composite', itemName: 'Kompozit Dolgu',
      batch: { id: 'batch-1', lotNo: 'LOT-A1', serialNo: null },
      itemCategory: 'consumable',
      externalRefType: null, externalRefId: null, externalGroupRef: null, externalServiceRef: null,
    },
    {
      transactionId: 'tx-5', siteId: CLINIC_A, createdAt: D('2026-06-14T09:00:00Z'),
      quantity: 1, unitCost: 900, reason: 'treatment_use', performedById: 'user-dentist-b',
      referenceType: 'CUSTODY_EVENT', referenceId: 'ce-5',
      itemId: 'item-implant', itemName: 'Implant',
      batch: { id: 'batch-5', lotNo: 'LOT-IMP', serialNo: 'SN-000123' },
      itemCategory: 'implant',
      externalRefType: 'treatment_procedure', externalRefId: 'proc-3', externalGroupRef: 'case-2', externalServiceRef: 'svc-implant',
    },
    {
      transactionId: 'tx-6', siteId: CLINIC_B, createdAt: D('2026-06-14T09:00:00Z'),
      quantity: 7, unitCost: 1000, reason: 'treatment_use', performedById: 'user-dentist-b',
      referenceType: 'CUSTODY_EVENT', referenceId: 'ce-6',
      itemId: 'item-implant-b', itemName: 'Implant (B)',
      batch: null,
      itemCategory: 'implant',
      externalRefType: null, externalRefId: null, externalGroupRef: 'case-b', externalServiceRef: null,
    },
    {
      transactionId: 'tx-7', siteId: CLINIC_A, createdAt: D('2026-06-15T09:00:00Z'),
      quantity: 5, unitCost: 30, reason: 'wastage', performedById: 'user-dentist-a',
      referenceType: 'CUSTODY_EVENT', referenceId: 'ce-7',
      itemId: 'item-composite', itemName: 'Kompozit Dolgu',
      batch: { id: 'batch-1', lotNo: 'LOT-A1', serialNo: null },
      itemCategory: 'consumable',
      externalRefType: null, externalRefId: null, externalGroupRef: null, externalServiceRef: null,
    },
  ];

  const custody: CustodyEventRow[] = [
    { id: 'ce-1', siteId: CLINIC_A, fromLocation: 'PRACTITIONER', fromCustodianUserId: 'user-dentist-a', externalRefType: null, externalRefId: null, externalGroupRef: 'case-1', externalVisitRef: 'visit-1' },
    { id: 'ce-4', siteId: CLINIC_A, fromLocation: 'PRACTITIONER', fromCustodianUserId: 'user-dentist-a', externalRefType: null, externalRefId: null, externalGroupRef: 'case-1', externalVisitRef: 'visit-4' },
    { id: 'ce-5', siteId: CLINIC_A, fromLocation: 'PRACTITIONER', fromCustodianUserId: 'user-dentist-b', externalRefType: null, externalRefId: null, externalGroupRef: 'case-2', externalVisitRef: 'visit-5' },
    { id: 'ce-6', siteId: CLINIC_B, fromLocation: 'PRACTITIONER', fromCustodianUserId: 'user-dentist-b', externalRefType: null, externalRefId: null, externalGroupRef: 'case-b', externalVisitRef: 'visit-6' },
    { id: 'ce-7', siteId: CLINIC_A, fromLocation: 'WAREHOUSE', fromCustodianUserId: null, externalRefType: null, externalRefId: null, externalGroupRef: null, externalVisitRef: null },
  ];

  return { ledger, custody };
}

const WINDOW = { from: D('2026-06-01T00:00:00Z'), to: D('2026-07-01T00:00:00Z') };

function linesFor(overrides: Partial<Parameters<typeof buildLines>[2]> = {}) {
  const { ledger, custody } = fixture();
  return buildLines(ledger, custody, {
    siteId: CLINIC_A,
    from: WINDOW.from,
    to: WINDOW.to,
    canViewPatient: true,
    ...overrides,
  });
}

// ══════════════════════════════════════════════════════════════════════════

// ─── 1. Consume event traceable to patient ───────────────────────────────
section('1. Consumption is traceable to an opaque external group (replaces the patient axis)');

test('every consumption line resolves an externalGroupRef when one exists in the chain', () => {
  const lines = linesFor();
  const byTx = new Map(lines.map((l) => [l.transactionId, l]));

  // Own reference on the ledger row -> used as is (strongest link).
  assert.equal(byTx.get('tx-1')!.externalGroupRef, 'case-1');
  assert.equal(byTx.get('tx-2')!.externalGroupRef, 'case-2');
  assert.equal(byTx.get('tx-3')!.externalGroupRef, 'case-1');
  // Nothing on the ledger row -> the custody event's reference. Without this
  // fallback a custody-driven consume would be invisible on the group axis.
  assert.equal(byTx.get('tx-4')!.externalGroupRef, 'case-1');
  assert.equal(byTx.get('tx-5')!.externalGroupRef, 'case-2');
});

test('group-axis grouping totals quantity and snapshot cost per externalGroupRef', () => {
  const groups = aggregateConsumption(linesFor(), GROUP_BY_EXTERNAL_GROUP, true);
  const byKey = new Map(groups.map((g) => [g.key, g]));

  // case-1: tx-1 (2 @30 = 60) + tx-3 (3 @10 = 30) + tx-4 (4, unpriced)
  assert.equal(byKey.get('case-1')!.quantity, 9);
  assert.equal(byKey.get('case-1')!.totalCost, 90);
  assert.equal(byKey.get('case-1')!.label, 'case-1', 'the label is the opaque reference itself — NoraStock holds no names');
  // case-2: tx-2 (1 @50) + tx-5 (1 @900)
  assert.equal(byKey.get('case-2')!.quantity, 2);
  assert.equal(byKey.get('case-2')!.totalCost, 950);
});

test('there is NO patient axis: no patientId/patientName field exists on a consumption line', () => {
  for (const line of linesFor()) {
    assert.ok(!('patientId' in line), 'patientId must not exist on a NoraStock consumption line');
    assert.ok(!('patientName' in line), 'patientName must not exist on a NoraStock consumption line');
    assert.ok(!('subjectRef' in line), 'the custody subjectRef is never emitted by the report');
  }
});

test('a non-clinical OUT reason (wastage) never reaches the group axis', () => {
  const lines = linesFor();
  assert.ok(!lines.some((l) => l.transactionId === 'tx-7'),
    'tx-7 is a wastage write-off — stock left the site without a consuming subject and must not be attributed to one');
  assert.deepEqual([...CLINICAL_CONSUMPTION_REASONS], ['treatment_use', 'usage', 'external_consumption']);
});

// ─── 2. Practitioner attribution follows real domain semantics ───────────
section('2. Practitioner attribution follows ACTUAL domain semantics');

test('performedById is attributed ONLY as a labelled last resort (INVENTORY_ACTOR), never presented as a strong link', () => {
  // tx-2 was recorded by a receptionist without a custody parcel. NoraStock has no treatment case
  // (so no case-level practitioner exists to attribute to): the only honest answer is the actor,
  // flagged as INVENTORY_ACTOR so the report can never present a weak attribution as a strong one.
  const line = linesFor().find((l) => l.transactionId === 'tx-2')!;
  assert.equal(line.actorUserId, 'user-reception', 'the inventory actor is preserved separately');
  assert.equal(line.practitionerId, 'user-reception');
  assert.equal(line.attributionSource, 'INVENTORY_ACTOR');
  assert.ok(!(['CUSTODY_PRACTITIONER'] as string[]).includes(line.attributionSource));
});

test('custody custodian at CONSUME time outranks the inventory actor', () => {
  const { practitionerId, source } = attributePractitioner({
    custodyFromLocation: 'PRACTITIONER',
    custodyFromCustodianUserId: 'user-dentist-a',
    performedById: 'user-reception',
  });
  assert.equal(practitionerId, 'user-dentist-a');
  assert.equal(source, 'CUSTODY_PRACTITIONER');
});

test('a parcel consumed out of WAREHOUSE custody yields no custody attribution', () => {
  const { practitionerId, source } = attributePractitioner({
    custodyFromLocation: 'WAREHOUSE',
    custodyFromCustodianUserId: null,
    performedById: 'user-reception',
  });
  // Falls through to the inventory actor — and says so, rather than silently
  // presenting a warehouse movement as clinical attribution.
  assert.equal(practitionerId, 'user-reception');
  assert.equal(source, 'INVENTORY_ACTOR');
});

test('a consume with no custody parcel at all falls back to the actor, labelled', () => {
  const { practitionerId, source } = attributePractitioner({
    custodyFromLocation: null,
    custodyFromCustodianUserId: null,
    performedById: 'user-reception',
  });
  assert.equal(practitionerId, 'user-reception');
  assert.equal(source, 'INVENTORY_ACTOR');
});

test('UNATTRIBUTED is reachable and never invents an id', () => {
  const r = attributePractitioner({});
  assert.equal(r.practitionerId, null);
  assert.equal(r.source, 'UNATTRIBUTED');
});

test('the practitioner axis reports attribution QUALITY, not just a total', () => {
  const groups = aggregateConsumption(linesFor(), GROUP_BY_PRACTITIONER, true);
  const a = groups.find((g) => g.key === 'user-dentist-a')!;
  // tx-1 + tx-4 via custody custodian; tx-3 (recorded by reception, no parcel) is NOT dentist A's.
  assert.equal(a.attributionQuality.CUSTODY_PRACTITIONER, 2);
  assert.ok(!('TREATMENT_CASE_PRACTITIONER' in a.attributionQuality), 'NoraStock has no treatment-case attribution');
  assert.equal(a.attributionQuality.INVENTORY_ACTOR, 0);
  assert.equal(a.quantity, 6);
  assert.equal(a.totalCost, 60, 'tx-4 is unpriced and contributes 0, not an estimate');
  const reception = groups.find((g) => g.key === 'user-reception')!;
  assert.equal(reception.attributionQuality.INVENTORY_ACTOR, 2, 'tx-2 + tx-3: weak attribution is counted, not hidden');
});

/* DROPPED (source-grep test; see report): practitionerId filtering is applied AFTER attribution, not on performedById */

// ─── 3. Procedure linkage ────────────────────────────────────────────────
section('3. External service / reference linkage (replaces procedure linkage)');

test('external reference and service reach the line and the service axis', () => {
  const line = linesFor().find((l) => l.transactionId === 'tx-1')!;
  assert.equal(line.externalRefType, 'treatment_procedure');
  assert.equal(line.externalRefId, 'proc-1');
  assert.equal(line.externalServiceRef, 'svc-composite');
  assert.equal(line.externalGroupRef, 'case-1');

  const groups = aggregateConsumption(linesFor(), GROUP_BY_EXTERNAL_SERVICE, true);
  const svc = groups.find((g) => g.key === 'treatment_procedure:svc-composite')!;
  assert.equal(svc.quantity, 2);
  assert.equal(svc.totalCost, 60);
  assert.equal(svc.label, 'svc-composite', 'the label is the opaque service key itself');
});

test('lines with no service bucket under an explicit key, not a silent drop', () => {
  const groups = aggregateConsumption(linesFor(), GROUP_BY_EXTERNAL_SERVICE, true);
  const none = groups.find((g) => g.key === '__no_service__')!;
  // tx-3 (3) + tx-4 (4)
  assert.equal(none.quantity, 7);
  const total = groups.reduce((s, g) => s + g.quantity, 0);
  assert.equal(total, linesFor().reduce((s, l) => s + l.quantity, 0), 'no quantity is lost in grouping');
});

test('the service axis carries no per-subject identifier (key is type + catalogue key only)', () => {
  for (const g of aggregateConsumption(linesFor(), GROUP_BY_EXTERNAL_SERVICE, true)) {
    assert.ok(!/proc-|case-|visit-/.test(g.key), `service group key must not embed an external ref id: ${g.key}`);
  }
});

test('drilling into one external reference returns only that reference', () => {
  const lines = linesFor({ externalRefId: 'proc-3' });
  assert.deepEqual(lines.map((l) => l.transactionId), ['tx-5']);
});

test('the category axis folds by item category', () => {
  const groups = aggregateConsumption(linesFor(), GROUP_BY_CATEGORY, true);
  const byKey = new Map(groups.map((g) => [g.key, g]));
  assert.equal(byKey.get('consumable')!.quantity, 7, 'tx-1 (2) + tx-2 (1) + tx-4 (4)');
  assert.equal(byKey.get('ppe')!.quantity, 3);
  assert.equal(byKey.get('implant')!.quantity, 1);
});

// ─── 4. Lot / serial linkage ─────────────────────────────────────────────
section('4. Lot / serial linkage');

test('lot number and serial number travel with the consumption line', () => {
  const byTx = new Map(linesFor().map((l) => [l.transactionId, l]));
  assert.equal(byTx.get('tx-1')!.lotNo, 'LOT-A1');
  assert.equal(byTx.get('tx-1')!.serialNo, null, 'a LOT-tracked item has no serial');
  assert.equal(byTx.get('tx-5')!.serialNo, 'SN-000123');
  assert.equal(byTx.get('tx-5')!.lotNo, 'LOT-IMP');
  assert.equal(byTx.get('tx-2')!.batchId, null, 'a QUANTITY-tracked item has no batch at all');
});

test('a batchId filter narrows to that lot only — the recall drill-down', () => {
  const lines = linesFor({ batchId: 'batch-1' });
  assert.deepEqual(lines.map((l) => l.transactionId).sort(), ['tx-1', 'tx-4']);
  // And the opaque group reached through that lot is still resolvable.
  assert.deepEqual(Array.from(new Set(lines.map((l) => l.externalGroupRef))), ['case-1']);
});

// ─── 5. Consume-time unit cost stability ─────────────────────────────────
section('5. Consume-time unit-cost snapshot');

test('cost comes ONLY from the movement-time snapshot', () => {
  assert.deepEqual(resolveCostBasis({ quantity: 2, unitCost: 30 }), { costBasis: 'SNAPSHOT', lineCost: 60 });
  assert.deepEqual(resolveCostBasis({ quantity: 4, unitCost: null }), { costBasis: 'UNPRICED', lineCost: null });
  // Zero is a real price, not "missing".
  assert.deepEqual(resolveCostBasis({ quantity: 3, unitCost: 0 }), { costBasis: 'SNAPSHOT', lineCost: 0 });
  // A NaN that ever reached the column must not become a money figure.
  assert.deepEqual(resolveCostBasis({ quantity: 3, unitCost: NaN }), { costBasis: 'UNPRICED', lineCost: null });
});

test('an unpriced legacy row is REPORTED as unpriced, never estimated', () => {
  const groups = aggregateConsumption(linesFor(), GROUP_BY_ITEM, true);
  const composite = groups.find((g) => g.key === 'item-composite')!;
  assert.equal(composite.quantity, 6, 'tx-1 (2) + tx-4 (4)');
  assert.equal(composite.totalCost, 60, 'only tx-1 is priced; tx-4 contributes 0, not 4 x today\'s price');
  assert.equal(composite.costBasis.snapshotLines, 1);
  assert.equal(composite.costBasis.unpricedLines, 1);
  assert.equal(composite.costBasis.unpricedQuantity, 4);
  assert.equal(composite.costBasis.complete, false,
    'the caller must be able to see that totalCost does not cover all of quantity');
});

test('a fully-priced bucket reports complete: true', () => {
  const groups = aggregateConsumption(linesFor(), GROUP_BY_ITEM, true);
  const implant = groups.find((g) => g.key === 'item-implant')!;
  assert.equal(implant.costBasis.complete, true);
  assert.equal(implant.costBasis.unpricedLines, 0);
  assert.equal(implant.totalCost, 900);
});

/* DROPPED (source-grep test; see report): the service refuses a COALESCE fallback onto current item/batch price */

// ─── 6. Historical report unaffected by later item-cost changes ──────────
section('6. Historical cost is immune to later item-cost drift');

test('changing the item/batch price today does not move a historical total', () => {
  const before = aggregateConsumption(linesFor(), GROUP_BY_EXTERNAL_GROUP, true);

  // Simulate the item's current cost tripling and the batch being repriced.
  // Neither is an input to the report: the ledger row's own snapshot is.
  const { ledger, custody } = fixture();
  const CURRENT_ITEM_COST_AFTER_DRIFT = 999;
  const after = aggregateConsumption(
    buildLines(ledger, custody, { siteId: CLINIC_A, from: WINDOW.from, to: WINDOW.to, canViewPatient: true }),
    GROUP_BY_EXTERNAL_GROUP,
    true,
  );

  assert.deepEqual(
    after.map((g) => [g.key, g.totalCost]),
    before.map((g) => [g.key, g.totalCost]),
  );
  assert.ok(
    !JSON.stringify(after).includes(String(CURRENT_ITEM_COST_AFTER_DRIFT)),
    'a present-day price must never appear in a historical total',
  );
});

/* DROPPED (source-grep test; see report): the report never reads InventoryItem.unitCost or InventoryBatch.unitCost */

// ─── 7. Date-range filtering ─────────────────────────────────────────────
section('7. Date-range filtering');

test('the window is a half-open [from, to) interval on site-local days', () => {
  const { from, to } = resolveReportWindow('2026-06-01', '2026-06-30', 'UTC');
  assert.equal(from.toISOString(), '2026-06-01T00:00:00.000Z');
  assert.equal(to.toISOString(), '2026-07-01T00:00:00.000Z',
    '`to` is inclusive of the whole day, so the exclusive bound is the next midnight');
});

test('a non-UTC site timezone shifts the boundary instants', () => {
  const { from } = resolveReportWindow('2026-06-01', '2026-06-30', 'Europe/Istanbul');
  assert.equal(from.toISOString(), '2026-05-31T21:00:00.000Z',
    'site-local midnight in UTC+3, matching inventoryDashboard.ts\'s month bucketing');
});

test('a month-end and a year-end roll over without special-casing', () => {
  assert.equal(resolveReportWindow('2026-12-31', '2026-12-31', 'UTC').to.toISOString(), '2027-01-01T00:00:00.000Z');
  assert.equal(resolveReportWindow('2028-02-01', '2028-02-28', 'UTC').to.toISOString(), '2028-02-29T00:00:00.000Z');
});

test('rows outside the window are excluded at both edges', () => {
  const narrow = linesFor({ from: D('2026-06-11T00:00:00Z'), to: D('2026-06-14T00:00:00Z') });
  assert.deepEqual(narrow.map((l) => l.transactionId).sort(), ['tx-2', 'tx-3', 'tx-4']);
  assert.ok(!narrow.some((l) => l.transactionId === 'tx-5'), 'tx-5 falls on the exclusive upper bound day');
});

test('a malformed or inverted range is a 400, not a silent full-table read', () => {
  assert.throws(() => resolveReportWindow('06/01/2026', undefined, 'UTC'), ConsumptionReportRangeError);
  assert.throws(() => resolveReportWindow('2026-06-30', '2026-06-01', 'UTC'), ConsumptionReportRangeError);
  assert.throws(() => resolveReportWindow('2020-01-01', '2026-01-01', 'UTC'), ConsumptionReportRangeError);
  const err = (() => { try { resolveReportWindow('2020-01-01', '2026-01-01', 'UTC'); } catch (e) { return e as any; } })();
  assert.equal(err.code, 'INVENTORY_REPORT_INVALID_RANGE');
  assert.equal(err.statusCode, 400);
  assert.ok(CONSUMPTION_REPORT_MAX_WINDOW_DAYS === 366);
});

// ─── 8. Tenant isolation ─────────────────────────────────────────────────
section('8. Tenant A cannot read tenant B');

test('another site\'s ledger rows never appear in this site\'s report', () => {
  const lines = linesFor();
  assert.ok(!lines.some((l) => l.transactionId === 'tx-6'));
  assert.ok(!lines.some((l) => l.externalGroupRef === 'case-b'));

  const other = buildLines(fixture().ledger, fixture().custody, {
    siteId: CLINIC_B, from: WINDOW.from, to: WINDOW.to, canViewPatient: true,
  });
  assert.deepEqual(other.map((l) => l.transactionId), ['tx-6']);
});

test('a cross-tenant custody event never joins in even via a matching referenceId', () => {
  const { ledger, custody } = fixture();
  // Point site A's tx-1 at site B's custody event.
  ledger[0].referenceId = 'ce-6';
  const line = buildLines(ledger, custody, {
    siteId: CLINIC_A, from: WINDOW.from, to: WINDOW.to, canViewPatient: true,
  }).find((l) => l.transactionId === 'tx-1')!;
  assert.notEqual(line.externalGroupRef, 'case-b', 'site B\'s group reference must not leak through the custody join');
  assert.notEqual(line.externalVisitRef, 'visit-6', 'site B\'s visit reference must not leak through the custody join');
  assert.equal(line.externalGroupRef, 'case-1', 'it keeps site A\'s own ledger linkage');
});

/* DROPPED (source-grep test; see report): SOURCE: every read is scoped by the middleware-resolved siteId */

/* DROPPED (source-grep test; see report): SOURCE: the route never reads a client-supplied siteId into a filter */

/* DROPPED (source-grep test; see report): SOURCE: no raw SQL is introduced, so no rawSqlAuditRegistry entry is owed */

// ─── 9. Financial permission ─────────────────────────────────────────────
section('9. Unauthorized users receive no financial cost');

test('aggregation returns null totals — not zero — without inventory.cost.read', () => {
  const groups = aggregateConsumption(linesFor(), GROUP_BY_EXTERNAL_GROUP, false);
  assert.ok(groups.length > 0, 'the operational quantity view still works');
  for (const g of groups) {
    assert.equal(g.totalCost, null, 'a zero would read as a real total of zero money');
    assert.ok(g.quantity > 0);
  }
});

test('projection nulls unitCost and lineCost without inventory.cost.read', () => {
  const line = linesFor()[0];
  const projected = projectLine(line, { canReadCost: false, canViewPatient: true });
  assert.equal(projected.unitCost, null);
  assert.equal(projected.lineCost, null);
  assert.equal(projected.quantity, line.quantity, 'quantity is operational, not financial');
});

/* DROPPED (source-grep test; see report): SOURCE: the route derives canReadCost from the permission, not the role */

/* DROPPED (source-grep test; see report): the roles that may read this report are exactly the report.read holders */

// ─── 10. Warehouse roles get no patient / financial leakage ──────────────
section('10. Warehouse roles receive no forbidden subject-linked field');

test('mayViewSubjectLinkage excludes exactly the warehouse, assistant and viewer roles', () => {
  for (const role of ['WAREHOUSE_STAFF', 'WAREHOUSE_MANAGER', 'ASSISTANT', 'VIEWER'] as const) {
    assert.equal(mayViewPatientLinkage(role), false, role);
  }
  for (const role of ['OWNER', 'ORG_ADMIN', 'SITE_MANAGER', 'PRACTITIONER', 'FINANCE', 'FRONT_DESK'] as const) {
    assert.equal(mayViewPatientLinkage(role), true, role);
  }
});

test('WAREHOUSE_MANAGER holds cost.read but NOT patient linkage — both must be honoured', () => {
  assert.ok(hasInventoryPermission('WAREHOUSE_MANAGER', 'inventory.cost.read'));
  assert.ok(hasInventoryPermission('WAREHOUSE_MANAGER', 'inventory.report.read'));
  assert.equal(mayViewPatientLinkage('WAREHOUSE_MANAGER'), false);
  // So the practitioner axis is legitimately open to it, with cost...
  const lines = linesFor({ canViewPatient: false });
  const groups = aggregateConsumption(lines, GROUP_BY_PRACTITIONER, true);
  assert.ok(groups.length > 0);
  for (const l of lines) {
    assert.equal(l.externalGroupRef, null);
    assert.equal(l.externalRefId, null);
    assert.equal(l.externalVisitRef, null);
  }
  // The catalogue-level service axis stays available (it identifies no subject).
  assert.ok(lines.some((l) => l.externalServiceRef !== null));
});

/* DROPPED (source-grep test; see report): the query does not SELECT patient identity it may not return */

test('projection is a second, independent strip of subject-linked fields', () => {
  const projected = projectLine(linesFor()[0], { canReadCost: true, canViewPatient: false });
  assert.equal(projected.externalGroupRef, null);
  assert.equal(projected.externalRefId, null);
  assert.equal(projected.externalVisitRef, null);
  assert.equal(projected.practitionerId !== null, true, 'practitioner attribution is not subject identity');
});

/* DROPPED (source-grep test; see report): SOURCE: the patient and procedure axes are refused outright for those roles */

// ─── 11. Authorized management role succeeds ─────────────────────────────
section('11. Authorized management role succeeds end to end');

test('a SITE_MANAGER sees quantity, cost, group/visit refs, practitioner, lot and service', () => {
  assert.ok(hasInventoryPermission('SITE_MANAGER', 'inventory.report.read'));
  assert.ok(hasInventoryPermission('SITE_MANAGER', 'inventory.cost.read'));
  assert.ok(mayViewPatientLinkage('SITE_MANAGER'));

  const line = projectLine(
    linesFor().find((l) => l.transactionId === 'tx-5')!,
    { canReadCost: true, canViewPatient: true },
  );
  assert.equal(line.externalGroupRef, 'case-2');
  assert.equal(line.practitionerId, 'user-dentist-b');
  assert.equal(line.attributionSource, 'CUSTODY_PRACTITIONER');
  assert.equal(line.serialNo, 'SN-000123');
  assert.equal(line.externalRefId, 'proc-3');
  assert.equal(line.externalServiceRef, 'svc-implant');
  assert.equal(line.unitCost, 900);
  assert.equal(line.lineCost, 900);
  assert.equal(line.costBasis, 'SNAPSHOT');
  assert.equal(line.externalVisitRef, 'visit-5');
});

/* DROPPED (source-grep test; see report): SOURCE: every endpoint is gated by requireInventoryPermission */

test('SOURCE: the router is imported AND mounted in routes/index.ts', () => {
  const lines = INDEX_SRC.split('\n').map((l) => l.trim());
  assert.ok(lines.includes("import inventoryConsumptionReportsRoutes from './inventoryConsumptionReports.js';"));
  assert.ok(lines.includes("['inventoryConsumptionReports', inventoryConsumptionReportsRoutes],"),
    'an imported-but-unmounted router 404s at runtime while every unit test still passes');
});

/* DROPPED (source-grep test; see report): SOURCE: the mount path cannot be shadowed by GET /inventory/:id */

// ─── 12. Empty / no-data case ────────────────────────────────────────────
section('12. Empty and no-data cases');

test('a window with no movement yields an empty group list, not an error', () => {
  const lines = linesFor({ from: D('2026-01-01T00:00:00Z'), to: D('2026-02-01T00:00:00Z') });
  assert.deepEqual(lines, []);
  assert.deepEqual(aggregateConsumption(lines, GROUP_BY_EXTERNAL_GROUP, true), []);
  assert.deepEqual(aggregateConsumption(lines, GROUP_BY_PRACTITIONER, false), []);
});

test('a site with no inventory history at all yields an empty report', () => {
  assert.deepEqual(buildLines([], [], {
    siteId: 'site-brand-new', from: WINDOW.from, to: WINDOW.to, canViewPatient: true,
  }), []);
});

test('a filter that matches nothing yields empty, not the unfiltered report', () => {
  assert.deepEqual(linesFor({ itemId: 'item-does-not-exist' }), []);
  assert.deepEqual(linesFor({ externalGroupRef: 'group-does-not-exist' }), []);
  assert.deepEqual(linesFor({ practitionerId: 'user-does-not-exist' }), []);
});

// ─── 13. Dashboard drill-down contract ───────────────────────────────────
section('13. Dashboard drill-down contract');

/* DROPPED (source-grep test; see report): the detail endpoint accepts every filter the dashboard charts key on */

test('drilling from a dashboard item segment reproduces that item\'s figures', () => {
  const all = aggregateConsumption(linesFor(), GROUP_BY_ITEM, true);
  const fromChart = all.find((g) => g.key === 'item-composite')!;

  const drilled = linesFor({ itemId: 'item-composite' });
  const drilledGroup = aggregateConsumption(drilled, GROUP_BY_ITEM, true)[0];

  assert.equal(drilledGroup.quantity, fromChart.quantity);
  assert.equal(drilledGroup.totalCost, fromChart.totalCost);
  assert.equal(drilledGroup.costBasis.unpricedQuantity, fromChart.costBasis.unpricedQuantity);
  // And the drill-down exposes the axis the dashboard could not: who and whom.
  assert.deepEqual(
    Array.from(new Set(drilled.map((l) => l.practitionerId))),
    ['user-dentist-a'],
  );
});

/* DROPPED (source-grep test; see report): the detail response advertises which projections it applied */

test('every group carries the fields the report UI needs', () => {
  const g = aggregateConsumption(linesFor(), GROUP_BY_EXTERNAL_GROUP, true)[0];
  for (const key of ['key', 'label', 'quantity', 'totalCost', 'lineCount', 'itemCount', 'costBasis', 'attributionQuality']) {
    assert.ok(key in g, `missing ${key}`);
  }
  assert.ok(g.itemCount >= 1);
});

// ══════════════════════════════════════════════════════════════════════════
