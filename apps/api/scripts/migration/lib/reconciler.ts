/**
 * Reconciliation of a NoraStock target against a verified NoraMedi bundle.
 *
 * Two classes of finding:
 *  - FAIL checks  = migration errors (the target does not match the bundle, or the bundle disagrees with its own
 *    manifest). Any FAIL makes the report not-ok (non-zero exit).
 *  - sourceAnomalies = inconsistencies already present in the NoraMedi data (e.g. active custody exceeding stock,
 *    duplicate serials). They are reported separately and never fail the report: the migration must not "fix" them.
 *
 * modes:
 *  - pre-live (default): the target must equal the bundle exactly (rows, content, balances, no extra rows).
 *  - post-live: NoraStock already took live writes; balances/aggregates are NOT compared, mutable rows are compared
 *    on identity fields only, extra rows are tolerated. Ledgers (movements, custody events, supplier ledger) are always
 *    compared on every column.
 */
import { BUNDLE_ENTITIES, readAll, readBatches, readEntity, type Bundle } from './bundle.js';
import {
  ENTITY_DEFS, MappingError, SUBJECT_REF_RE, diffFields, round6, sameQty, terminalLocation,
  type Anomaly, type EntityDef, type TargetCtx,
} from './mapping.js';
import { chunk, type Queryable, type Rec } from './pgutil.js';
import { lookupUserMap, resolveTarget, TargetError } from './target.js';

export interface ReconcileOptions {
  issuer: string;
  mode: 'pre-live' | 'post-live';
  strict?: boolean;
}

export interface CheckResult {
  id: string;
  title: string;
  status: 'pass' | 'fail' | 'info';
  count: number;
  samples: string[];
}

export interface EntityReconcile {
  bundle: number;
  present: number;
  missing: number;
  extra: number | null;
  identical: number;
  differing: number;
}

export interface ReconcileReport {
  ok: boolean;
  mode: ReconcileOptions['mode'];
  organizationId: string;
  manifestSha256: string;
  generatedAt: string;
  entities: Record<string, EntityReconcile>;
  checks: CheckResult[];
  migrationErrors: number;
  sourceAnomalies: Anomaly[];
  sourceAnomaliesTotal: number;
}

const SAMPLE = 8;
const ANOMALY_CAP = 200;
const ACTIVE_CUSTODY = ['WAREHOUSE', 'STAFF', 'PRACTITIONER', 'IN_TRANSIT', 'RETURN_PENDING'];

class Checks {
  list: CheckResult[] = [];
  add(id: string, title: string, failures: string[], opts: { info?: boolean; total?: number } = {}): void {
    const count = opts.total ?? failures.length;
    this.list.push({ id, title, status: count === 0 ? 'pass' : opts.info ? 'info' : 'fail', count, samples: failures.slice(0, SAMPLE) });
  }
  info(id: string, title: string, note: string): void {
    this.list.push({ id, title, status: 'info', count: 0, samples: [note] });
  }
}

const NAMED_FIELDS: Record<string, Array<{ id: string; title: string; fields: string[] }>> = {
  items: [{ id: 'balances.item-currentStock', title: 'per-item currentStock equals the source', fields: ['currentStock'] }],
  batches: [{ id: 'balances.batch-quantity', title: 'per-batch quantity equals the source', fields: ['quantity'] }],
  custodyRecords: [{ id: 'custody.records', title: 'per-custody-record quantity & location equal the source', fields: ['quantity', 'location', 'isActive', 'physicalLocationId', 'custodianUserId', 'pendingAcceptanceForUserId'] }],
};
const LEDGER_CHECK: Record<string, { id: string; title: string }> = {
  transactions: { id: 'ledger.transactions', title: 'every movement present by id with identical quantity/type/createdAt (and all other columns)' },
  custodyEvents: { id: 'ledger.custodyEvents', title: 'every custody event present by id with identical content (subjectRef included)' },
  supplierTransactions: { id: 'ledger.supplierTransactions', title: 'every supplier ledger row present by id with identical content' },
};

/** [child table, child column, parent table] — all scoped by siteId equality. */
const RELATIONS: Array<[string, string, string]> = [
  ['InventoryItem', 'purchaseUnitId', 'InventoryUnit'], ['InventoryItem', 'consumptionUnitId', 'InventoryUnit'],
  ['InventoryBatch', 'itemId', 'InventoryItem'], ['InventoryBatch', 'supplierId', 'Supplier'],
  ['PurchaseInvoice', 'supplierId', 'Supplier'], ['PurchaseInvoice', 'receivingLocationId', 'InventoryLocation'],
  ['PurchaseInvoiceItem', 'invoiceId', 'PurchaseInvoice'], ['PurchaseInvoiceItem', 'inventoryItemId', 'InventoryItem'], ['PurchaseInvoiceItem', 'unitId', 'InventoryUnit'],
  ['InventoryTransaction', 'itemId', 'InventoryItem'], ['InventoryTransaction', 'batchId', 'InventoryBatch'], ['InventoryTransaction', 'locationId', 'InventoryLocation'], ['InventoryTransaction', 'unitId', 'InventoryUnit'],
  ['InventoryCustodyRecord', 'itemId', 'InventoryItem'], ['InventoryCustodyRecord', 'batchId', 'InventoryBatch'], ['InventoryCustodyRecord', 'physicalLocationId', 'InventoryLocation'],
  ['InventoryCustodyEvent', 'custodyRecordId', 'InventoryCustodyRecord'], ['InventoryCustodyEvent', 'itemId', 'InventoryItem'], ['InventoryCustodyEvent', 'batchId', 'InventoryBatch'],
  ['InventoryCustodyEvent', 'fromPhysicalLocationId', 'InventoryLocation'], ['InventoryCustodyEvent', 'toPhysicalLocationId', 'InventoryLocation'],
  ['InventoryCountSession', 'locationId', 'InventoryLocation'],
  ['InventoryCountLine', 'sessionId', 'InventoryCountSession'], ['InventoryCountLine', 'itemId', 'InventoryItem'], ['InventoryCountLine', 'batchId', 'InventoryBatch'], ['InventoryCountLine', 'adjustmentTransactionId', 'InventoryTransaction'],
  ['SupplierTransaction', 'supplierId', 'Supplier'],
];

const USER_COLUMNS: Array<[string, string]> = [
  ['InventoryTransaction', 'performedById'], ['SupplierTransaction', 'createdById'],
  ['PurchaseInvoice', 'createdById'], ['PurchaseInvoice', 'approvedById'], ['PurchaseInvoice', 'cancelledById'],
  ['InventoryCustodyRecord', 'custodianUserId'], ['InventoryCustodyRecord', 'pendingAcceptanceForUserId'],
  ['InventoryCustodyEvent', 'fromCustodianUserId'], ['InventoryCustodyEvent', 'toCustodianUserId'], ['InventoryCustodyEvent', 'actorUserId'],
  ['InventoryCountSession', 'startedById'], ['InventoryCountSession', 'approvedById'],
];

interface BundleScan {
  items: Map<string, { clinicId: string; currentStock: number }>;
  batchSumByItem: Map<string, number>;
  custodyByItem: Map<string, Map<string, number>>;
  custodyRecords: Rec[];
  batches: Rec[];
  txCountByClinic: Map<string, { count: number; byType: Map<string, number> }>;
}

async function scanBundle(bundle: Bundle): Promise<BundleScan> {
  const items = new Map<string, { clinicId: string; currentStock: number }>();
  for await (const r of readEntity(bundle, 'items')) items.set(r.id, { clinicId: r.clinicId, currentStock: r.currentStock });
  const batchSumByItem = new Map<string, number>();
  const batches: Rec[] = [];
  for await (const r of readEntity(bundle, 'batches')) {
    batchSumByItem.set(r.itemId, (batchSumByItem.get(r.itemId) ?? 0) + r.quantity);
    batches.push({ id: r.id, itemId: r.itemId, lotNo: r.lotNo, serialNo: r.serialNo, clinicId: r.clinicId });
  }
  const custodyByItem = new Map<string, Map<string, number>>();
  const custodyRecords: Rec[] = [];
  for await (const r of readEntity(bundle, 'custodyRecords')) {
    if (!custodyByItem.has(r.itemId)) custodyByItem.set(r.itemId, new Map());
    const m = custodyByItem.get(r.itemId)!;
    m.set(r.location, (m.get(r.location) ?? 0) + r.quantity);
    custodyRecords.push({ id: r.id, itemId: r.itemId, location: r.location, isActive: r.isActive, quantity: r.quantity, clinicId: r.clinicId });
  }
  const txCountByClinic = new Map<string, { count: number; byType: Map<string, number> }>();
  for await (const r of readEntity(bundle, 'transactions')) {
    let c = txCountByClinic.get(r.clinicId);
    if (!c) txCountByClinic.set(r.clinicId, (c = { count: 0, byType: new Map() }));
    c.count++;
    c.byType.set(r.type, (c.byType.get(r.type) ?? 0) + r.quantity);
  }
  return { items, batchSumByItem, custodyByItem, custodyRecords, batches, txCountByClinic };
}

export async function runReconcile(db: Queryable, bundle: Bundle, opts: ReconcileOptions): Promise<ReconcileReport> {
  const checks = new Checks();
  const anomalies: Anomaly[] = [];
  let anomaliesTotal = 0;
  const pushAnomaly = (a: Anomaly): void => {
    anomaliesTotal++;
    if (anomalies.length < ANOMALY_CAP) anomalies.push(a);
  };
  const pre = opts.mode === 'pre-live';
  const entities: Record<string, EntityReconcile> = {};
  const base = { mode: opts.mode, manifestSha256: bundle.manifestSha256, generatedAt: new Date().toISOString() };

  // 1. target readiness ---------------------------------------------------------------------------------------
  let target;
  try {
    target = await resolveTarget(db, bundle, opts.issuer);
    checks.add('target.links', 'organization, tenant link and every clinic site link are provisioned', []);
  } catch (e) {
    if (!(e instanceof TargetError)) throw e;
    checks.add('target.links', 'organization, tenant link and every clinic site link are provisioned', e.problems);
    return finish(base, bundle.manifest.organizationId, entities, checks, anomalies, anomaliesTotal);
  }

  // 2. users --------------------------------------------------------------------------------------------------
  const bundleUsers = await readAll(bundle, 'users');
  const known = await lookupUserMap(db, target, bundleUsers.map((u) => u.id));
  const userIdBySource = new Map<string, string>();
  const userProblems: string[] = [];
  for (const u of bundleUsers) {
    const k = known.get(u.id);
    if (!k) { userProblems.push(`${u.id}: no ExternalIdentity`); continue; }
    if (k.organizationId !== target.organizationId) { userProblems.push(`${u.id}: identity belongs to another organization`); continue; }
    userIdBySource.set(u.id, k.userId);
  }
  if (userIdBySource.size) {
    const mem = (await db.query('SELECT "userId" FROM "Membership" WHERE "organizationId" = $1 AND "userId" = ANY($2)', [target.organizationId, [...userIdBySource.values()]])).rows.map((r) => r.userId as string);
    const memSet = new Set(mem);
    for (const [src, dst] of userIdBySource) if (!memSet.has(dst)) userProblems.push(`${src}: no membership in the organization`);
  }
  checks.add('users.mapping', 'every exported user maps to a federated NoraStock user with a membership', userProblems);

  const ctx: TargetCtx = { organizationId: target.organizationId, siteIdByClinic: target.siteIdByClinic, userIdBySource };

  // 3. bundle self-consistency vs manifest aggregates (independent SQL aggregates taken at export) ----------------
  const scan = await scanBundle(bundle);
  const aggProblems: string[] = [];
  const m = bundle.manifest.reconciliation;
  if (scan.items.size !== Object.keys(m.perItem).length) aggProblems.push(`items: ${scan.items.size} rows vs ${Object.keys(m.perItem).length} in manifest aggregates`);
  for (const [id, it] of scan.items) {
    const mi = m.perItem[id];
    if (!mi) { aggProblems.push(`item ${id}: absent from manifest aggregates`); continue; }
    if (!sameQty(round6(it.currentStock), mi.currentStock)) aggProblems.push(`item ${id}: currentStock ${it.currentStock} != manifest ${mi.currentStock}`);
    if (!sameQty(round6(scan.batchSumByItem.get(id) ?? 0), mi.batchQuantitySum)) aggProblems.push(`item ${id}: batch quantity sum differs from manifest`);
    const cm = scan.custodyByItem.get(id) ?? new Map<string, number>();
    for (const loc of new Set([...cm.keys(), ...Object.keys(mi.custodyQuantityByLocation)])) {
      if (!sameQty(round6(cm.get(loc) ?? 0), mi.custodyQuantityByLocation[loc] ?? 0)) aggProblems.push(`item ${id}: custody ${loc} sum differs from manifest`);
    }
  }
  for (const [clinicId, ms] of Object.entries(m.perSite)) {
    const tx = scan.txCountByClinic.get(clinicId) ?? { count: 0, byType: new Map<string, number>() };
    if (tx.count !== ms.transactionCount) aggProblems.push(`clinic ${clinicId}: ${tx.count} movements vs manifest ${ms.transactionCount}`);
    for (const type of new Set([...tx.byType.keys(), ...Object.keys(ms.transactionQuantityByType)])) {
      if (!sameQty(round6(tx.byType.get(type) ?? 0), ms.transactionQuantityByType[type] ?? 0)) aggProblems.push(`clinic ${clinicId}: movement quantity sum for ${type} differs from manifest`);
    }
  }
  checks.add('bundle.aggregates', 'bundle rows agree with the manifest aggregates (per-item currentStock / batch / custody sums, movement totals)', aggProblems);

  // 4. per-entity comparison -----------------------------------------------------------------------------------
  const privacyProblems: string[] = [];
  for (const def of ENTITY_DEFS) {
    const er: EntityReconcile = { bundle: 0, present: 0, missing: 0, extra: null, identical: 0, differing: 0 };
    const compare = def.ledger || pre || opts.strict ? def.columns.filter((c) => c !== 'id') : def.stable;
    const diffByField = new Map<string, string[]>();
    const mappingErrors: string[] = [];
    const missing: string[] = [];
    for await (const batch of readBatches(bundle, def.entity, 1000)) {
      const mapped: Rec[] = [];
      for (const src of batch) {
        er.bundle++;
        const an: Anomaly[] = [];
        try { mapped.push(def.map(src, ctx, an)); } catch (e) {
          if (!(e instanceof MappingError)) throw e;
          mappingErrors.push(`${String(src.id)}: ${e.code}`);
        }
      }
      const existing = new Map<string, Rec>();
      for (const part of chunk(mapped.map((x) => String(x.id)), 1000)) {
        const rows = (await db.query(`SELECT ${def.columns.map((c) => `"${c}"`).join(', ')} FROM "${def.table}" WHERE id = ANY($1)`, [part])).rows;
        for (const r of rows) existing.set(String(r.id), r);
      }
      for (const mr of mapped) {
        const ex = existing.get(String(mr.id));
        if (!ex) { er.missing++; missing.push(String(mr.id)); continue; }
        er.present++;
        const fields = diffFields(mr, ex, compare);
        if (fields.length === 0) er.identical++;
        else {
          er.differing++;
          for (const f of fields) {
            if (!diffByField.has(f)) diffByField.set(f, []);
            diffByField.get(f)!.push(`${mr.id}: expected ${JSON.stringify(mr[f])} got ${JSON.stringify(ex[f])}`);
          }
        }
      }
    }
    // extras: rows of the scope that are not in the bundle (a clean cutover target holds none)
    const cnt = (await db.query(`SELECT count(*)::int AS n FROM "${def.table}" WHERE "siteId" = ANY($1)`, [target.siteIds])).rows[0]!.n as number;
    er.extra = cnt - er.present;
    entities[def.entity] = er;

    const rowsTitle = `${def.entity}: every bundle row present in the target (count equals the manifest)`;
    checks.add(`counts.${def.entity}`, rowsTitle, [...mappingErrors.map((x) => `mapping ${x}`), ...missing.map((x) => `missing ${x}`)], { total: mappingErrors.length + er.missing });
    if (er.bundle !== bundle.manifest.rowCounts[def.entity]) {
      checks.add(`counts.${def.entity}.manifest`, `${def.entity}: bundle rows equal the manifest row count`, [`${er.bundle} != ${bundle.manifest.rowCounts[def.entity]}`]);
    }
    if (pre) checks.add(`extras.${def.entity}`, `${def.entity}: the target holds no rows outside the bundle (pre-live)`, er.extra > 0 ? [`${er.extra} extra row(s) in the migrated sites`] : []);

    // named content / balance / ledger checks
    const named = NAMED_FIELDS[def.entity] ?? [];
    const namedFields = new Set(named.flatMap((n) => n.fields));
    for (const n of named) {
      if (!pre) { checks.info(n.id, n.title, 'skipped in post-live mode (live writes legitimately move balances)'); continue; }
      const samples = n.fields.flatMap((f) => (diffByField.get(f) ?? []).map((s) => `${f} ${s}`));
      checks.add(n.id, n.title, samples);
    }
    const ledger = LEDGER_CHECK[def.entity];
    if (ledger) {
      const all = [...diffByField.entries()].flatMap(([f, l]) => l.map((s) => `${f} ${s}`));
      checks.add(ledger.id, ledger.title, all);
    } else {
      const rest = [...diffByField.entries()].filter(([f]) => !namedFields.has(f)).flatMap(([f, l]) => l.map((s) => `${f} ${s}`));
      checks.add(`content.${def.entity}`, `${def.entity}: content equals the bundle (${pre || opts.strict ? 'all columns' : 'identity columns'})`, rest);
    }
  }

  // 5. site totals vs manifest (pre-live only) ---------------------------------------------------------------
  if (pre) {
    const totalProblems: string[] = [];
    for (const [clinicId, ms] of Object.entries(m.perSite)) {
      const siteId = target.siteIdByClinic.get(clinicId)!;
      const q = async (sql: string) => (await db.query(sql, [siteId])).rows;
      const it = (await q('SELECT count(*)::int AS n, COALESCE(SUM("currentStock"),0)::float8 AS s FROM "InventoryItem" WHERE "siteId" = $1'))[0]!;
      if (it.n !== ms.itemCount) totalProblems.push(`${clinicId}: ${it.n} items vs manifest ${ms.itemCount}`);
      if (!sameQty(round6(it.s), ms.currentStockSum)) totalProblems.push(`${clinicId}: Σ currentStock ${round6(it.s)} vs manifest ${ms.currentStockSum}`);
      const bq = (await q('SELECT COALESCE(SUM(quantity),0)::float8 AS s FROM "InventoryBatch" WHERE "siteId" = $1'))[0]!;
      if (!sameQty(round6(bq.s), ms.batchQuantitySum)) totalProblems.push(`${clinicId}: Σ batch quantity ${round6(bq.s)} vs manifest ${ms.batchQuantitySum}`);
      const cu = await q('SELECT location, SUM(quantity)::float8 AS s FROM "InventoryCustodyRecord" WHERE "siteId" = $1 GROUP BY location');
      const cuMap = new Map(cu.map((r) => [r.location as string, r.s as number]));
      for (const loc of new Set([...cuMap.keys(), ...Object.keys(ms.custodyQuantityByLocation)])) {
        if (!sameQty(round6(cuMap.get(loc) ?? 0), ms.custodyQuantityByLocation[loc] ?? 0)) totalProblems.push(`${clinicId}: Σ custody ${loc} ${round6(cuMap.get(loc) ?? 0)} vs manifest ${ms.custodyQuantityByLocation[loc] ?? 0}`);
      }
      const tx = await q('SELECT type, count(*)::int AS n, SUM(quantity)::float8 AS s FROM "InventoryTransaction" WHERE "siteId" = $1 GROUP BY type');
      const txCount = tx.reduce((a, r) => a + (r.n as number), 0);
      if (txCount !== ms.transactionCount) totalProblems.push(`${clinicId}: ${txCount} movements vs manifest ${ms.transactionCount}`);
      for (const r of tx) if (!sameQty(round6(r.s), ms.transactionQuantityByType[r.type] ?? 0)) totalProblems.push(`${clinicId}: Σ ${r.type} quantity ${round6(r.s)} vs manifest ${ms.transactionQuantityByType[r.type] ?? 0}`);
    }
    checks.add('totals.sites', 'per-site totals (stock, batches, custody by location, movements) equal the manifest', totalProblems);
  } else {
    checks.info('totals.sites', 'per-site totals equal the manifest', 'skipped in post-live mode');
  }

  // 6. serial uniqueness + lot/serial set equality --------------------------------------------------------------
  const dupTarget = (await db.query(
    `SELECT "siteId", "itemId", "serialNo", count(*)::int AS n FROM "InventoryBatch" WHERE "siteId" = ANY($1) AND "serialNo" IS NOT NULL GROUP BY 1,2,3 HAVING count(*) > 1`,
    [target.siteIds],
  )).rows.map((r) => `${r.itemId}/${r.serialNo} x${r.n}`);
  checks.add('serials.unique', 'serial numbers are unique per item in the target', dupTarget);
  const seenSerial = new Map<string, number>();
  for (const b of scan.batches) if (b.serialNo != null) { const k = `${b.itemId}|${b.serialNo}`; seenSerial.set(k, (seenSerial.get(k) ?? 0) + 1); }
  for (const [k, n] of seenSerial) if (n > 1) pushAnomaly({ code: 'SOURCE_DUPLICATE_SERIAL', entity: 'batches', id: k, message: `serial appears ${n} times for the item in the source` });

  const tBatches = (await db.query('SELECT id, "itemId", "lotNo", "serialNo" FROM "InventoryBatch" WHERE "siteId" = ANY($1)', [target.siteIds])).rows;
  const tSet = new Map<string, Set<string>>();
  for (const b of tBatches) { if (!tSet.has(b.itemId)) tSet.set(b.itemId, new Set()); tSet.get(b.itemId)!.add(`${b.id}|${b.lotNo ?? ''}|${b.serialNo ?? ''}`); }
  const bSet = new Map<string, Set<string>>();
  for (const b of scan.batches) { if (!bSet.has(b.itemId)) bSet.set(b.itemId, new Set()); bSet.get(b.itemId)!.add(`${b.id}|${b.lotNo ?? ''}|${b.serialNo ?? ''}`); }
  const setProblems: string[] = [];
  for (const [itemId, bs] of bSet) {
    const ts = tSet.get(itemId) ?? new Set<string>();
    for (const x of bs) if (!ts.has(x)) setProblems.push(`item ${itemId}: lot/serial ${x} missing or different in target`);
    if (pre) for (const x of ts) if (!bs.has(x)) setProblems.push(`item ${itemId}: unexpected lot/serial ${x} in target`);
  }
  if (pre) for (const itemId of tSet.keys()) if (!bSet.has(itemId)) setProblems.push(`item ${itemId}: lots/serials in target but none in bundle`);
  checks.add('lots.set-equality', 'per-item lot/serial sets equal the bundle', setProblems);

  // 7. custody active/terminal consistency; source anomalies reported apart -----------------------------------------
  const consistency = (records: Rec[], stock: Map<string, number>) => {
    const bad = new Map<string, string>();
    const activeSum = new Map<string, number>();
    for (const r of records) {
      const terminal = terminalLocation(r.location);
      if (terminal === !!r.isActive) bad.set(`record:${r.id}`, `custody record ${r.id} location ${r.location} isActive=${r.isActive}`);
      if (r.isActive && ACTIVE_CUSTODY.includes(r.location)) activeSum.set(r.itemId, (activeSum.get(r.itemId) ?? 0) + r.quantity);
    }
    for (const [itemId, sum] of activeSum) {
      const st = stock.get(itemId);
      if (st !== undefined && sum > st + 1e-6) bad.set(`item:${itemId}`, `item ${itemId}: active custody ${round6(sum)} > currentStock ${st}`);
    }
    return bad;
  };
  const srcViol = consistency(scan.custodyRecords, new Map([...scan.items].map(([id, v]) => [id, v.currentStock])));
  for (const [k, msg] of srcViol) pushAnomaly({ code: k.startsWith('item:') ? 'SOURCE_CUSTODY_EXCEEDS_STOCK' : 'SOURCE_CUSTODY_ACTIVE_TERMINAL_MISMATCH', entity: 'custodyRecords', id: k, message: msg });
  if (pre) {
    const tRecords = (await db.query('SELECT id, "itemId", location, "isActive", quantity FROM "InventoryCustodyRecord" WHERE "siteId" = ANY($1)', [target.siteIds])).rows;
    const tStock = new Map((await db.query('SELECT id, "currentStock" FROM "InventoryItem" WHERE "siteId" = ANY($1)', [target.siteIds])).rows.map((r) => [r.id as string, r.currentStock as number]));
    const tViol = consistency(tRecords, tStock);
    checks.add('custody.consistency', 'active custody is consistent with terminal state and stock (target adds no new violation beyond the source)', [...tViol].filter(([k]) => !srcViol.has(k)).map(([, v]) => v));
  } else {
    checks.info('custody.consistency', 'custody consistency in the target', 'skipped in post-live mode');
  }

  // 8. referential integrity in the target (same-site) -----------------------------------------------------------
  const refProblems: string[] = [];
  for (const [child, colName, parent] of RELATIONS) {
    const n = (await db.query(
      `SELECT count(*)::int AS n FROM "${child}" c LEFT JOIN "${parent}" p ON p.id = c."${colName}"
        WHERE c."siteId" = ANY($1) AND c."${colName}" IS NOT NULL AND (p.id IS NULL OR p."siteId" <> c."siteId")`,
      [target.siteIds],
    )).rows[0]!.n as number;
    if (n) refProblems.push(`${child}.${colName} -> ${parent}: ${n} dangling or cross-site reference(s)`);
  }
  for (const [child, colName] of USER_COLUMNS) {
    const n = (await db.query(
      `SELECT count(*)::int AS n FROM "${child}" c LEFT JOIN "Membership" m ON m."userId" = c."${colName}" AND m."organizationId" = $2
        WHERE c."siteId" = ANY($1) AND c."${colName}" IS NOT NULL AND m.id IS NULL`,
      [target.siteIds, target.organizationId],
    )).rows[0]!.n as number;
    if (n) refProblems.push(`${child}.${colName} -> User: ${n} reference(s) to a user without membership in the organization`);
  }
  checks.add('refs.integrity', 'all references resolve inside the same site/organization', refProblems);

  // 9. privacy -----------------------------------------------------------------------------------------------------
  const badRefs = (await db.query(
    `SELECT count(*)::int AS n FROM "InventoryCustodyEvent" WHERE "siteId" = ANY($1) AND "subjectRef" IS NOT NULL AND "subjectRef" !~ '^nm1_[0-9a-f]{40}$'`,
    [target.siteIds],
  )).rows[0]!.n as number;
  if (badRefs) privacyProblems.push(`${badRefs} custody event(s) with a subjectRef that is not an nm1_ pseudonym`);
  let bundleSubjects = 0;
  for await (const e of readEntity(bundle, 'custodyEvents')) {
    if ('patientId' in e) privacyProblems.push(`bundle event ${e.id} carries patientId`);
    if (e.subjectRef != null) { bundleSubjects++; if (!SUBJECT_REF_RE.test(e.subjectRef)) privacyProblems.push(`bundle event ${e.id} has a malformed subjectRef`); }
  }
  checks.add('privacy.subjectRef', 'no raw patient id: every custody subject is an nm1_ pseudonym', privacyProblems);

  void BUNDLE_ENTITIES;
  return finish(base, target.organizationId, entities, checks, anomalies, anomaliesTotal);
}

function finish(
  base: { mode: ReconcileOptions['mode']; manifestSha256: string; generatedAt: string },
  organizationId: string,
  entities: Record<string, EntityReconcile>,
  checks: Checks,
  anomalies: Anomaly[],
  anomaliesTotal: number,
): ReconcileReport {
  const migrationErrors = checks.list.filter((c) => c.status === 'fail').reduce((n, c) => n + Math.max(1, c.count), 0);
  return { ok: migrationErrors === 0, ...base, organizationId, entities, checks: checks.list, migrationErrors, sourceAnomalies: anomalies, sourceAnomaliesTotal: anomaliesTotal };
}

export function formatReconcileSummary(r: ReconcileReport): string {
  const lines: string[] = [];
  lines.push(`Reconciliation (${r.mode}) organization ${r.organizationId} manifest ${r.manifestSha256.slice(0, 16)}...`);
  lines.push('entity                 bundle  present  missing    extra identical differing');
  for (const [n, e] of Object.entries(r.entities)) {
    lines.push(`${n.padEnd(22)} ${String(e.bundle).padStart(6)} ${String(e.present).padStart(8)} ${String(e.missing).padStart(8)} ${String(e.extra ?? '-').padStart(8)} ${String(e.identical).padStart(9)} ${String(e.differing).padStart(9)}`);
  }
  for (const c of r.checks) {
    if (c.status === 'pass') continue;
    lines.push(`[${c.status.toUpperCase()}] ${c.id}: ${c.title}`);
    for (const s of c.samples) lines.push(`    ${s}`);
    if (c.count > c.samples.length) lines.push(`    ... ${c.count - c.samples.length} more`);
  }
  const passed = r.checks.filter((c) => c.status === 'pass').length;
  lines.push(`checks: ${passed} passed, ${r.checks.filter((c) => c.status === 'fail').length} failed, ${r.checks.filter((c) => c.status === 'info').length} info`);
  if (r.sourceAnomaliesTotal) {
    lines.push(`SOURCE ANOMALIES (present in NoraMedi, not migration errors): ${r.sourceAnomaliesTotal}`);
    for (const a of r.sourceAnomalies.slice(0, 10)) lines.push(`    ${a.code} ${a.id}: ${a.message}`);
  }
  lines.push(r.ok ? 'RECONCILIATION: CLEAN' : `RECONCILIATION: MISMATCH (${r.migrationErrors} migration error(s))`);
  return lines.join('\n');
}
