/**
 * Pins the static facts of the re-baseline verifier: immutable / mutable column sets per entity, the ledger sign conventions, the closed
 * code list and the write-path / audit table (cross-checked against the source so the table cannot drift from the code).
 */
import { describe, expect, it } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { INTEGRATION_CONTRACT_VERSION, MIGRATION_REBASELINE_REASONS, MigrationRebaselinePayload } from '@norastock/contracts';
import { ENTITY_DEFS } from '../../../scripts/migration/lib/mapping.js';
import { MUST_BE_NULL } from '../../../scripts/migration/lib/privacy.js';
import {
  EVIDENCE_CLASSES, GAP_ALLOWED_TABLES, GAP_MAX_INTERVAL_MS, GAP_MAX_ROWS_PER_ORG, ENTITY_COLUMN_SPECS, LEDGER_CUSTODY_EVENT_TYPES, LEDGER_REPLAY_PATH_IDS, LEDGER_TRANSACTION_SHAPES, OPERATOR_REF_RE, SELF_HEAL_LOCATION, TERMINAL_CUSTODY_LOCATIONS, REBASELINE_CODES, REBASELINE_REASONS, UNAUDITED_PATH_IDS, VERIFICATION_FAILED_CODES, WRITE_PATHS, custodyEventEffects, signedDeltaOfPlainMovement,
} from '../../../scripts/migration/lib/rebaselineSpec.js';
import { exitCodeFor, validateRebaselineArgs } from '../../../scripts/migration/lib/rebaseline.js';

describe('immutable / mutable column sets (pinned)', () => {
  it('partition the importer columns of every entity exactly (nothing unclassified, nothing overlapping)', () => {
    expect(Object.keys(ENTITY_COLUMN_SPECS).sort()).toEqual(ENTITY_DEFS.map((d) => d.entity).sort());
    for (const def of ENTITY_DEFS) {
      const s = ENTITY_COLUMN_SPECS[def.entity as keyof typeof ENTITY_COLUMN_SPECS];
      expect(s.table).toBe(def.table);
      const all = [...s.immutable, ...s.mutable, ...s.ignoredRedacted];
      expect(new Set(all).size).toBe(all.length);
      expect([...all].sort()).toEqual([...def.columns].sort());
    }
  });

  it('the exact sets (a change here is a deliberate, reviewed act)', () => {
    const pin = (e: keyof typeof ENTITY_COLUMN_SPECS) => ({ immutable: [...ENTITY_COLUMN_SPECS[e].immutable], mutable: [...ENTITY_COLUMN_SPECS[e].mutable], ignoredRedacted: [...ENTITY_COLUMN_SPECS[e].ignoredRedacted] });
    expect(pin('units')).toEqual({ immutable: ['id', 'siteId', 'createdAt'], mutable: ['name', 'abbreviation', 'isActive', 'allowsFractionalQuantity', 'updatedAt'], ignoredRedacted: [] });
    expect(pin('locations')).toEqual({ immutable: ['id', 'siteId', 'createdAt'], mutable: ['name', 'normalizedName', 'isActive', 'isDefault', 'updatedAt'], ignoredRedacted: [] });
    expect(pin('suppliers').immutable).toEqual(['id', 'siteId', 'createdAt']);
    expect(pin('items').immutable).toEqual(['id', 'siteId', 'organizationId', 'createdAt']);
    expect(pin('items').mutable).toEqual(['name', 'category', 'unit', 'currentStock', 'minimumStock', 'maximumStock', 'unitCost', 'supplier', 'barcode', 'gtin', 'productIdScheme', 'productIdValue', 'notes', 'isActive', 'updatedAt', 'purchaseUnitId', 'consumptionUnitId', 'conversionFactor', 'trackingType']);
    expect(pin('batches').mutable).toEqual(['quantity', 'status', 'recalledAt', 'recallReference', 'notes', 'updatedAt']);
    expect(pin('batches').immutable).toEqual(['id', 'siteId', 'itemId', 'lotNo', 'serialNo', 'manufacturerBarcode', 'manufactureDate', 'expiryDate', 'receivedQuantity', 'unitCost', 'supplierId', 'receivedAt', 'createdAt']);
    expect(pin('purchaseInvoices').immutable).toEqual(['id', 'siteId', 'createdById', 'createdAt']);
    expect(pin('purchaseInvoiceItems').mutable).toEqual(['quantityInBaseUnit', 'updatedAt']);
    expect(pin('countSessions').immutable).toEqual(['id', 'siteId', 'startedById', 'scopeType', 'locationId', 'category', 'createdAt']);
    expect(pin('countLines').mutable).toEqual(['adjustmentTransactionId', 'updatedAt']);
    expect(pin('countLines').ignoredRedacted).toEqual(['note']);
    expect(pin('custodyRecords').immutable).toEqual(['id', 'siteId', 'itemId', 'batchId', 'qrCode', 'createdAt']);
    expect(pin('custodyRecords').mutable).toEqual(['location', 'physicalLocationId', 'custodianUserId', 'quantity', 'isActive', 'pendingAcceptanceForUserId', 'lastEventAt', 'updatedAt']);
    // ledgers: fully immutable apart from the redacted column(s)
    for (const e of ['transactions', 'custodyEvents', 'supplierTransactions'] as const) expect(ENTITY_COLUMN_SPECS[e].mutable).toEqual([]);
    expect(pin('transactions').ignoredRedacted).toEqual(['notes']);
    expect(pin('custodyEvents').ignoredRedacted).toEqual(['reason', 'overrideReason', 'externalVisitRef']);
    expect(pin('supplierTransactions').ignoredRedacted).toEqual(['description']);
    expect(ENTITY_COLUMN_SPECS.transactions.immutable).toContain('quantity');
    expect(ENTITY_COLUMN_SPECS.transactions.immutable).toContain('createdAt');
    expect(ENTITY_COLUMN_SPECS.custodyEvents.immutable).toContain('subjectRef');
  });

  it('every KVKK-redacted column of the privacy scan is either ignored (ledger) or mutable-explained (never immutable-compared)', () => {
    const asColumn: Record<string, string> = { appointmentId: 'externalVisitRef' };
    for (const [entity, cols] of Object.entries(MUST_BE_NULL)) {
      const spec = ENTITY_COLUMN_SPECS[entity as keyof typeof ENTITY_COLUMN_SPECS];
      if (!spec) continue; // recipes are not imported
      for (const c of cols) {
        const col = asColumn[c] ?? c;
        if (!ENTITY_DEFS.find((d) => d.entity === entity)!.columns.includes(col)) continue;
        expect(spec.immutable, `${entity}.${col}`).not.toContain(col);
      }
    }
  });
});

describe('ledger sign conventions (NoraStock own: ledgerProperty.test.ts applyRow, reversal.ts, purchasing.ts)', () => {
  it('in +, out -, base-unit quantity preferred; adjustment is an absolute set (no plain delta)', () => {
    expect(signedDeltaOfPlainMovement('in', 5, null)).toBe(5);
    expect(signedDeltaOfPlainMovement('in', 2, 24)).toBe(24);
    expect(signedDeltaOfPlainMovement('out', 3, null)).toBe(-3);
    expect(signedDeltaOfPlainMovement('out', 1, 12)).toBe(-12);
    expect(signedDeltaOfPlainMovement('adjustment', 7, null)).toBeNull();
    expect(signedDeltaOfPlainMovement('weird', 7, null)).toBeNull();
  });

  it('custody event effects per type', () => {
    const fx = (e: Partial<Parameters<typeof custodyEventEffects>[0]>) => custodyEventEffects({ type: 'TRANSFER', fromLocation: 'WAREHOUSE', toLocation: 'STAFF', quantity: 2, reason: null, ...e });
    expect(fx({})).toEqual([{ location: 'WAREHOUSE', qty: -2 }, { location: 'STAFF', qty: 2 }]);
    expect(fx({ type: 'RECEIVE', fromLocation: null, toLocation: 'WAREHOUSE' })).toEqual([{ location: 'WAREHOUSE', qty: 2 }]);
    expect(fx({ type: 'TRANSFER', fromLocation: 'WAREHOUSE', toLocation: 'WAREHOUSE', reason: 'SPLIT_SOURCE:x' })).toEqual([]); // split source: nothing moved between labels
    expect(fx({ type: 'LOCATION_TRANSFER', fromLocation: 'WAREHOUSE', toLocation: 'WAREHOUSE' })).toEqual([]);
    expect(fx({ type: 'RECALL', fromLocation: 'STAFF', toLocation: 'STAFF' })).toEqual([]);
    expect(fx({ type: 'CONSUME', fromLocation: 'PRACTITIONER', toLocation: 'CONSUMED' })).toEqual([{ location: 'PRACTITIONER', qty: -2 }, { location: 'CONSUMED', qty: 2 }]);
    expect(fx({ type: 'ADJUSTMENT', fromLocation: 'WAREHOUSE', toLocation: 'WAREHOUSE', reason: 'purchase_invoice_cancellation:inv' })).toEqual([{ location: 'WAREHOUSE', qty: -2 }]);
    expect(fx({ type: 'ADJUSTMENT', fromLocation: 'WAREHOUSE', toLocation: 'WAREHOUSE', reason: 'UNIT_MATERIALIZE_SOURCE:req' })).toEqual([{ location: 'WAREHOUSE', qty: -2 }]);
    expect(fx({ type: 'ADJUSTMENT', fromLocation: 'WAREHOUSE', toLocation: 'WAREHOUSE', reason: 'UNIT_MATERIALIZE_UNIT:req:src' })).toEqual([{ location: 'WAREHOUSE', qty: 2 }]);
    expect(fx({ type: 'ADJUSTMENT', reason: 'something else' })).toBeNull(); // not modelled: never silently ignored
    expect(fx({ type: 'TRANSFER', fromLocation: null })).toBeNull();
  });
});

describe('codes, arguments and exit codes', () => {
  it('closed code list and exit-code mapping (verification failures are 2, refusals / usage 1)', () => {
    expect(Object.values(REBASELINE_CODES).sort()).toEqual([
      'REBASELINE_BASELINE_AFTER_IMPORT', 'REBASELINE_BASELINE_COUNT_MISMATCH', 'REBASELINE_BASELINE_DIGEST_MISMATCH', 'REBASELINE_BUNDLE_CHECKSUM_MISMATCH', 'REBASELINE_BUNDLE_INVALID', 'REBASELINE_BUNDLE_NOT_BASELINE',
      'REBASELINE_BUNDLE_UNMAPPABLE', 'REBASELINE_CONCURRENT_MUTATION', 'REBASELINE_IMMUTABLE_CHANGED', 'REBASELINE_LEDGER_MISMATCH', 'REBASELINE_MISSING_LEGACY_ROW', 'REBASELINE_NOT_NEEDED',
      'REBASELINE_NO_ORIGINAL_IMPORT', 'REBASELINE_REASON_NOT_ALLOWED', 'REBASELINE_RUN_REVOKED', 'REBASELINE_TARGET_NOT_READY', 'REBASELINE_UNAUDITED_WRITE_PATH', 'REBASELINE_UNAUTHORIZED_ROW',
      'REBASELINE_UNEXPLAINED_CHANGE', 'REBASELINE_UNEXPLAINED_EXTRA', 'REBASELINE_USAGE',
      'REBASELINE_GAP_DIGEST_MISMATCH', 'REBASELINE_GAP_DUPLICATE', 'REBASELINE_GAP_INTERVAL_END_MISMATCH', 'REBASELINE_GAP_INTERVAL_TOO_LONG', 'REBASELINE_GAP_NOT_IMPORTED', 'REBASELINE_GAP_ROW_MISMATCH', 'REBASELINE_GAP_LEDGER_NOT_IMMUTABLE', 'REBASELINE_GAP_ROW_OUT_OF_INTERVAL', 'REBASELINE_GAP_TABLE_NOT_ALLOWED', 'REBASELINE_GAP_TOO_LARGE',
    ].sort());
    expect(exitCodeFor(null)).toBe(0);
    expect(exitCodeFor('REBASELINE_NO_ORIGINAL_IMPORT')).toBe(1);
    expect(exitCodeFor('REBASELINE_USAGE')).toBe(1);
    expect(exitCodeFor('REBASELINE_NOT_NEEDED')).toBe(1);
    expect(exitCodeFor('REBASELINE_LEDGER_MISMATCH')).toBe(2);
    expect(exitCodeFor('REBASELINE_GAP_LEDGER_NOT_IMMUTABLE')).toBe(2);
    expect(exitCodeFor('REBASELINE_UNAUDITED_WRITE_PATH:custody_transition')).toBe(2);
    expect(VERIFICATION_FAILED_CODES.has('REBASELINE_NOT_NEEDED')).toBe(false);
  });

  it('--reason is a closed list and --operator a token; contract and spec lists agree', () => {
    expect([...REBASELINE_REASONS]).toEqual([...MIGRATION_REBASELINE_REASONS]);
    for (const r of REBASELINE_REASONS) expect(() => validateRebaselineArgs(r, 'op.1:x-y_z'.replace('_', '-'))).not.toThrow();
    expect(() => validateRebaselineArgs('OTHER', 'op')).toThrow();
    expect(() => validateRebaselineArgs(undefined, 'op')).toThrow();
    expect(() => validateRebaselineArgs('PRE_ATTESTATION_IMPORT', 'free text')).toThrow();
    expect(() => validateRebaselineArgs('PRE_ATTESTATION_IMPORT', 'a'.repeat(201))).toThrow();
    expect(() => validateRebaselineArgs('PRE_ATTESTATION_IMPORT', undefined)).toThrow();
    expect(OPERATOR_REF_RE.test('a'.repeat(200))).toBe(true);
  });
});

describe('write-path / audit table', () => {
  const SRC = path.resolve(import.meta.dirname, '../../../src');
  const walk = (d: string): string[] => readdirSync(d).flatMap((n) => { const p = path.join(d, n); return statSync(p).isDirectory() ? walk(p) : p.endsWith('.ts') ? [p] : []; });
  const source = walk(SRC).map((f) => readFileSync(f, 'utf8')).join('\n');

  it('every audit action the table names is written by the code', () => {
    for (const p of WRITE_PATHS) for (const a of p.auditActions) expect(source.includes(`'${a}'`), `${p.id}: ${a}`).toBe(true);
  });

  it('path ids are unique and the UNAUDITED set is exactly the reported findings', () => {
    expect(new Set(WRITE_PATHS.map((p) => p.id)).size).toBe(WRITE_PATHS.length);
    expect([...UNAUDITED_PATH_IDS]).toEqual(['excel_import']);
    expect([...LEDGER_REPLAY_PATH_IDS].sort()).toEqual(['custody_consume', 'custody_transition', 'lot_receive', 'manual_stock_in']);
    expect(WRITE_PATHS.find((p) => p.id === 'location_default_selfheal')!.status).toBe('SELF_HEAL');
    for (const p of WRITE_PATHS) {
      if (p.status !== 'AUDITED' && p.status !== 'DERIVED') expect(p.auditActions).toEqual([]);
      else expect(p.auditActions.length).toBeGreaterThan(0);
    }
  });

  it('the unaudited claims are real: those code paths contain no audit write next to the ledger write', () => {
    const inv = readFileSync(path.join(SRC, 'routes/inventory.ts'), 'utf8');
    // the manual-movement audit is conditional on a negative movement or an adjustment, never on a plain stock-in
    expect(inv).toContain('if (reconciliation) {');
    expect(inv).toContain("if (txType === 'adjustment') {");
    const batches = readFileSync(path.join(SRC, 'routes/inventoryBatches.ts'), 'utf8');
    const receive = batches.slice(batches.indexOf('const batch = await tx.inventoryBatch.create'), batches.indexOf('return { batch, transaction, newStock'));
    expect(receive).not.toMatch(/writeAuditLog/);
    const custody = readFileSync(path.join(SRC, 'services/inventory/custodyService.ts'), 'utf8');
    const consume = custody.slice(custody.indexOf('const consumeMovement = await tx.inventoryTransaction.create'), custody.indexOf("eventType: 'custody.consumed'"));
    expect(consume).not.toMatch(/writeAuditLog/);
    expect(custody).toContain('if (opts.isOverride === true) {'); // the only audit of a plain transition
  });
});

describe('ledger-replay pins (docs section 5)', () => {
  const SRC = path.resolve(import.meta.dirname, '../../../src');
  it('self-heal shape equals ensureDefaultLocationInTx; terminal locations equal the state machine; shapes are pinned', () => {
    const loc = readFileSync(path.join(SRC, 'services/inventory/locationService.ts'), 'utf8');
    expect(loc).toContain(`DEFAULT_LOCATION_NAME = '${SELF_HEAL_LOCATION.name}'`);
    expect(SELF_HEAL_LOCATION).toEqual({ name: 'Main Warehouse', normalizedName: 'main warehouse', isActive: true, isDefault: true });
    const sm = readFileSync(path.join(SRC, 'services/inventory/custodyStateMachine.ts'), 'utf8');
    const block = sm.slice(sm.indexOf('const TERMINAL_LOCATIONS'), sm.indexOf('export function isTerminalLocation'));
    for (const l of TERMINAL_CUSTODY_LOCATIONS) expect(block).toContain(`'${l}'`);
    expect([...TERMINAL_CUSTODY_LOCATIONS].sort()).toEqual(['CONSUMED', 'DAMAGED', 'EXPIRED', 'LOST']);
    expect([...LEDGER_TRANSACTION_SHAPES]).toEqual(['in:none', 'in:STOCK_MOVEMENT_REQUEST', 'in:batch', 'out:CUSTODY_EVENT']);
    expect([...LEDGER_CUSTODY_EVENT_TYPES].sort()).toEqual(['CONSUME', 'COUNT', 'DAMAGED', 'EXPIRED', 'HANDOVER', 'LOCATION_TRANSFER', 'LOST', 'RECALL', 'RECEIVE', 'RETURN', 'TRANSFER']);
  });
});

describe('contract 1.5.0 payload', () => {
  it('version and strict schema', () => {
    expect(INTEGRATION_CONTRACT_VERSION).toBe('1.5.0');
    const h = 'a'.repeat(64);
    const ok = {
      v: 1, kind: 'REBASELINE', runId: 'r', issuer: 'i', externalOrganizationId: 'o', organizationId: 'O', externalSiteId: 's', siteId: 'S', siteLinkMatches: true,
      reason: 'PRE_ATTESTATION_IMPORT', operatorRef: 'op', verifierVersion: 'v',
      original: { manifestSha256: h, exportedAt: 'x', importedAt: 'y', importAuditIds: ['a'] },
      baseline: { manifestSha256: h, exporterVersion: 'e', sourceKind: 'HISTORICAL_BACKUP', sourceEvidenceSha256: h, asOf: 'z' },
      evidenceClass: 'HISTORICAL_BACKUP', gap: null,
      tables: { InventoryItem: { rows: 1, idsSha256: h } }, current: { fingerprintSha256: h, rows: { InventoryItem: 1 }, nativeRows: {}, explainedChanges: 0 },
      status: 'COMPLETED', revokedAt: null, revokedReason: null, verifiedAt: 'v', supersededByLaterRun: false, issuedAt: 'i',
    };
    expect(MigrationRebaselinePayload.safeParse(ok).success).toBe(true);
    expect(MigrationRebaselinePayload.safeParse({ ...ok, kind: 'IMPORT' }).success).toBe(false);
    expect(MigrationRebaselinePayload.safeParse({ ...ok, extra: 1 }).success).toBe(false);
    expect(MigrationRebaselinePayload.safeParse({ ...ok, original: { ...ok.original, extra: 1 } }).success).toBe(false);
    expect(MigrationRebaselinePayload.safeParse({ ...ok, baseline: { ...ok.baseline, sourceKind: 'LIVE' } }).success).toBe(false);
    expect(MigrationRebaselinePayload.safeParse({ ...ok, reason: 'OTHER' }).success).toBe(false);
  });

  it('evidenceClass and gap are mandatory, strict and follow baseline in the pinned key order', () => {
    const h = 'a'.repeat(64);
    const gap = { table: 'InventoryTransaction', rows: 2, rowIdsSha256: h, rowsCanonicalSha256: h, intervalStart: 'a', intervalEnd: 'b' };
    const base = {
      v: 1, kind: 'REBASELINE', runId: 'r', issuer: 'i', externalOrganizationId: 'o', organizationId: 'O', externalSiteId: 's', siteId: 'S', siteLinkMatches: true,
      reason: 'PRE_ATTESTATION_IMPORT', operatorRef: 'op', verifierVersion: 'v',
      original: { manifestSha256: h, exportedAt: 'x', importedAt: 'y', importAuditIds: ['a'] },
      baseline: { manifestSha256: h, exporterVersion: 'e', sourceKind: 'HISTORICAL_BACKUP', sourceEvidenceSha256: h, asOf: 'z' },
      evidenceClass: 'HISTORICAL_BACKUP_CORROBORATED_GAP', gap,
      tables: {}, current: { fingerprintSha256: h, rows: {}, nativeRows: {}, explainedChanges: 0 },
      status: 'COMPLETED', revokedAt: null, revokedReason: null, verifiedAt: 'v', supersededByLaterRun: false, issuedAt: 'i',
    };
    const p = MigrationRebaselinePayload;
    expect(p.safeParse(base).success).toBe(true);
    expect(Object.keys(p.shape)).toEqual(['v', 'kind', 'runId', 'issuer', 'externalOrganizationId', 'organizationId', 'externalSiteId', 'siteId', 'siteLinkMatches', 'reason', 'operatorRef', 'verifierVersion', 'original', 'baseline', 'evidenceClass', 'gap', 'tables', 'current', 'status', 'revokedAt', 'revokedReason', 'verifiedAt', 'supersededByLaterRun', 'issuedAt']);
    const { evidenceClass: _e, ...noClass } = base; // eslint-disable-line @typescript-eslint/no-unused-vars
    expect(p.safeParse(noClass).success).toBe(false);
    const { gap: _g, ...noGap } = base; // eslint-disable-line @typescript-eslint/no-unused-vars
    expect(p.safeParse(noGap).success).toBe(false);
    expect(p.safeParse({ ...base, evidenceClass: 'ORIGINAL_IMPORT' }).success).toBe(false);
    expect(p.safeParse({ ...base, gap: { ...gap, extra: 1 } }).success).toBe(false);
    expect(p.safeParse({ ...base, gap: { ...gap, table: 'InventoryItem' } }).success).toBe(false);
    expect(p.safeParse({ ...base, gap: { ...gap, rows: 0 } }).success).toBe(false);
    expect(p.safeParse({ ...base, gap: { ...gap, rows: 21 } }).success).toBe(false);
    expect(p.safeParse({ ...base, evidenceClass: 'HISTORICAL_BACKUP', gap: null }).success).toBe(true);
  });
});

describe('corroborated-gap hard bounds (SPEC-011-CORROBORATED-GAP section 2; NOT configurable)', () => {
  it('the constants are pinned: any change is a reviewed act (the same values are pinned in NoraMedi)', () => {
    expect([...EVIDENCE_CLASSES]).toEqual(['HISTORICAL_BACKUP', 'HISTORICAL_BACKUP_CORROBORATED_GAP']);
    expect([...GAP_ALLOWED_TABLES]).toEqual(['InventoryTransaction']);
    expect(GAP_MAX_ROWS_PER_ORG).toBe(20);
    expect(GAP_MAX_INTERVAL_MS).toBe(3_600_000);
  });
  it('no CLI flag or environment variable can override a bound', () => {
    const lib = path.resolve(import.meta.dirname, '../../../scripts/migration');
    for (const f of ['rebaseline.ts', 'lib/rebaseline.ts', 'lib/rebaselineSpec.ts']) {
      const src = readFileSync(path.join(lib, f), 'utf8');
      expect(src).not.toMatch(/process\.env[^\n]*GAP/i);
      expect(src).not.toMatch(/--[a-z-]*gap[a-z-]*/i);
    }
  });
  it('the gap refusal codes exist; verification failures exit 2, bound violations exit 1', () => {
    for (const c of ['INTERVAL_END_MISMATCH', 'ROW_OUT_OF_INTERVAL', 'DUPLICATE', 'DIGEST_MISMATCH', 'NOT_IMPORTED', 'ROW_MISMATCH']) expect(exitCodeFor(`REBASELINE_GAP_${c}`)).toBe(2);
    for (const c of ['TABLE_NOT_ALLOWED', 'TOO_LARGE', 'INTERVAL_TOO_LONG']) { expect(REBASELINE_CODES[`GAP_${c}` as keyof typeof REBASELINE_CODES]).toBe(`REBASELINE_GAP_${c}`); expect(exitCodeFor(`REBASELINE_GAP_${c}`)).toBe(1); }
  });
});
