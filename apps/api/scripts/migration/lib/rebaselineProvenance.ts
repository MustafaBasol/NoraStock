/**
 * Provenance of NATIVE NoraStock rows and of CHANGES to imported rows (re-baseline step 6 + 7, docs/migration/rebaseline.md §2.1).
 *
 * A row or change is explained ONLY when a referencing AuditLog row exists, belongs to the same organization (the loader filters by
 * organizationId) and was written after the original import (the loader filters by createdAt > originalImportedAt) - directly (entityId or a
 * metadata key) or through a stored reference to an explained parent (transaction.referenceType/referenceId, a custody event's reason anchor,
 * a parent FK). Rows of the paths that write no audit and have no audited parent (WRITE_PATHS status UNAUDITED) are reported by path id and
 * fail closed: this module never whitelists them. Pure: no database access (the caller loads the rows and the audit evidence).
 */
import type { Rec } from './pgutil.js';
import { signedDeltaOfPlainMovement, type ImportedEntity } from './rebaselineSpec.js';

export interface Audit {
  id: string;
  action: string;
  entityType: string | null;
  entityId: string | null;
  siteId: string | null;
  createdAt: string;
  metadata: Rec;
}

export interface Explanation {
  path: string;
  audit: Audit | null;
}

export interface ProvenanceInput {
  audits: readonly Audit[];
  /** Current rows (by id) of the organization's sites, per imported entity. */
  db: Readonly<Record<ImportedEntity, ReadonlyMap<string, Rec>>>;
  /** Ids present in the (reconstructed) baseline bundle, per imported entity. */
  baselineIds: Readonly<Record<ImportedEntity, ReadonlySet<string>>>;
}

const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};
const asArray = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const sameLoc = (a: unknown, b: unknown): boolean => (a ?? null) === (b ?? null);

const CUSTODY_TRANSITION_TYPES = new Set(['TRANSFER', 'HANDOVER', 'RETURN', 'CONSUME', 'LOST', 'DAMAGED', 'EXPIRED', 'LOCATION_TRANSFER', 'RECEIVE', 'COUNT']);

export class Provenance {
  private readonly byKey = new Map<string, Audit[]>();
  private readonly byAction = new Map<string, Audit[]>();
  private readonly auditsByEntity = new Map<string, Audit[]>();
  private readonly memo = new Map<string, Explanation | null>();
  private readonly used = new Set<string>();
  readonly nativeIds: Record<ImportedEntity, string[]>;
  private readonly nativeTxByItem = new Map<string, Rec[]>();
  private readonly nativeTxByBatch = new Map<string, Rec[]>();
  private readonly nativeEventsByRecord = new Map<string, Rec[]>();
  private readonly consumePrefixes = new Map<string, Audit>();
  private readonly counterpartEvent = new Map<string, Audit>();

  constructor(private readonly input: ProvenanceInput) {
    for (const a of input.audits) {
      push(this.byAction, a.action, a);
      if (a.entityId) {
        push(this.byKey, `${a.action}\u0000${a.entityId}`, a);
        push(this.auditsByEntity, a.entityId, a);
      }
      const m = a.metadata ?? {};
      if (a.action === 'inventory_custody_override') {
        if (typeof m.custodyEventId === 'string') this.counterpartEvent.set(m.custodyEventId, a);
      }
    }
    const entities = Object.keys(input.db) as ImportedEntity[];
    this.nativeIds = Object.fromEntries(entities.map((e) => [e, [...input.db[e].keys()].filter((id) => !input.baselineIds[e].has(id)).sort()])) as Record<ImportedEntity, string[]>;
    for (const id of this.nativeIds.transactions) {
      const t = input.db.transactions.get(id)!;
      push(this.nativeTxByItem, String(t.itemId), t);
      if (t.batchId) push(this.nativeTxByBatch, String(t.batchId), t);
    }
    for (const id of this.nativeIds.custodyEvents) {
      const e = input.db.custodyEvents.get(id)!;
      push(this.nativeEventsByRecord, String(e.custodyRecordId), e);
    }
    // prefix of the idempotency key of every movement explained directly by a stock.consumed audit
    for (const id of this.nativeIds.transactions) {
      const t = input.db.transactions.get(id)!;
      const a = this.aud('stock.consumed', id, t.siteId);
      if (a.length > 0 && typeof t.idempotencyKey === 'string') this.consumePrefixes.set(keyPrefix(t.idempotencyKey), a[0]!);
    }
  }

  // ── audit lookup ────────────────────────────────────────────────────────────
  /** Audits of (action, entityId) whose siteId is null or equal to the row's site (an audit of another site never explains this row). */
  aud(action: string, entityId: string | null | undefined, siteId: string | null | undefined): Audit[] {
    if (!entityId) return [];
    return (this.byKey.get(`${action}\u0000${entityId}`) ?? []).filter((a) => a.siteId === null || siteId == null || a.siteId === siteId);
  }
  private anyAuditFor(entityId: string, siteId: string): boolean {
    return (this.auditsByEntity.get(entityId) ?? []).some((a) => a.siteId === null || a.siteId === siteId);
  }
  auditsOfAction(action: string): readonly Audit[] {
    return this.byAction.get(action) ?? [];
  }

  // ── explanation of native rows ───────────────────────────────────────────────
  /** Explanation of a native row, or null (-> unaudited path / unexplained). Memoised; custody events and ledger rows may refer to each other. */
  explanationOf(entity: ImportedEntity, id: string): Explanation | null {
    const k = `${entity}\u0000${id}`;
    if (this.memo.has(k)) return this.memo.get(k)!;
    this.memo.set(k, null); // cycle guard
    const row = this.input.db[entity].get(id);
    const r = row ? this.explainRow(entity, row) : null;
    this.memo.set(k, r);
    return r;
  }

  private explainRow(entity: ImportedEntity, row: Rec): Explanation | null {
    const id = String(row.id);
    const site = String(row.siteId);
    const one = (path: string, action: string, entityId: string | null | undefined): Explanation | null => {
      const a = this.aud(action, entityId, site);
      return a.length > 0 ? { path, audit: a[0]! } : null;
    };
    switch (entity) {
      case 'items':
        return one('item_create', 'inventory_item_created', id);
      case 'units':
        return one('unit', 'inventory_unit_created', id);
      case 'locations':
        return one('location', 'inventory_location_created', id);
      case 'suppliers':
        return one('supplier', 'supplier.create', id);
      case 'purchaseInvoices':
        return one('purchase_invoice_draft', 'purchase_invoice.create', id);
      case 'purchaseInvoiceItems': {
        const inv = String(row.invoiceId);
        const nativeParent = !this.input.baselineIds.purchaseInvoices.has(inv);
        if (nativeParent) return this.explanationOf('purchaseInvoices', inv) ? { path: 'purchase_invoice_draft', audit: this.aud('purchase_invoice.create', inv, site)[0] ?? null } : null;
        const upd = this.aud('purchase_invoice.update', inv, site).find((a) => a.metadata?.itemsReplaced === true);
        return upd ? { path: 'purchase_invoice_draft', audit: upd } : null;
      }
      case 'batches': {
        for (const t of this.nativeTxByBatch.get(id) ?? []) {
          const ex = this.explanationOf('transactions', String(t.id));
          if (ex) return { path: ex.path, audit: ex.audit };
        }
        return null;
      }
      case 'transactions':
        return this.explainTransaction(row);
      case 'countSessions':
        return one('count_session', 'inventory_count_started', id);
      case 'countLines': {
        const sid = String(row.sessionId);
        if (!this.input.baselineIds.countSessions.has(sid)) {
          const ex = this.explanationOf('countSessions', sid);
          return ex ? { path: 'count_session', audit: ex.audit } : null;
        }
        const a = this.aud('inventory_count_submitted', sid, site)[0] ?? this.aud('inventory_count_approved', sid, site)[0];
        return a ? { path: 'count_session', audit: a } : null;
      }
      case 'custodyRecords': {
        for (const e of this.nativeEventsByRecord.get(id) ?? []) {
          const ex = this.explanationOf('custodyEvents', String(e.id));
          if (ex) return { path: ex.path, audit: ex.audit };
        }
        return null;
      }
      case 'custodyEvents':
        return this.explainCustodyEvent(row);
      case 'supplierTransactions': {
        const ref = row.referenceId ? String(row.referenceId) : null;
        if (row.referenceType === 'purchase_invoice' && row.type === 'debit') return one('purchase_invoice_approve', 'purchase_invoice.approve', ref);
        if (row.referenceType === 'purchase_invoice_cancellation' && row.type === 'credit') return one('purchase_invoice_cancel', 'purchase_invoice.cancel', ref);
        return null;
      }
    }
  }

  private explainTransaction(t: Rec): Explanation | null {
    const id = String(t.id);
    const site = String(t.siteId);
    for (const [action, path] of [
      ['inventory_manual_stock_movement', 'manual_stock_movement'], ['inventory_adjustment', 'manual_adjustment'], ['stock.consumed', 'integration_consume'], ['stock.movement.reversed', 'integration_reversal'],
    ] as const) {
      const a = this.aud(action, id, site)[0];
      if (a) return { path, audit: a };
    }
    for (const a of this.auditsOfAction('inventory_manual_stock_movement')) {
      if (a.metadata?.transactionId === id && (a.siteId === null || a.siteId === site)) return { path: 'manual_stock_movement', audit: a };
    }
    const ref = t.referenceId ? String(t.referenceId) : null;
    switch (t.referenceType) {
      case 'RESERVATION': {
        const a = this.aud('stock.reservation.committed', ref, site)[0];
        if (a) return { path: 'reservation_commit', audit: a };
        break;
      }
      case 'COUNT_SESSION': {
        const a = this.aud('inventory_count_approved', ref, site).find((x) => asArray(x.metadata?.lines).some((l) => (l as Rec)?.transactionId === id));
        if (a) return { path: 'count_approval', audit: a };
        break;
      }
      case 'PURCHASE_INVOICE': {
        const a = t.type === 'in' ? this.aud('purchase_invoice.approve', ref, site)[0] : t.type === 'out' ? this.aud('purchase_invoice.cancel', ref, site)[0] : undefined;
        if (a) return { path: t.type === 'in' ? 'purchase_invoice_approve' : 'purchase_invoice_cancel', audit: a };
        break;
      }
      case 'CUSTODY_EVENT': {
        const ev = ref ? this.input.db.custodyEvents.get(ref) : undefined;
        if (ev && !this.input.baselineIds.custodyEvents.has(String(ev.id))) {
          const ex = this.explanationOf('custodyEvents', String(ev.id));
          if (ex) return { path: 'custody_override', audit: ex.audit };
        }
        break;
      }
    }
    // the other movements of one integration consume call share the idempotency-key prefix of the audited first movement
    if (typeof t.idempotencyKey === 'string' && t.referenceType !== 'RESERVATION') {
      const a = this.consumePrefixes.get(keyPrefix(t.idempotencyKey));
      if (a) return { path: 'integration_consume', audit: a };
    }
    // opening stock of an item created natively (the item audit carries metadata.openingStock)
    if (t.type === 'in' && !t.referenceType) {
      const a = this.aud('inventory_item_created', String(t.itemId), site)[0];
      const opening = a ? num(a.metadata?.openingStock) : null;
      if (a && opening !== null && Math.abs(opening - Number(t.quantity)) < 1e-6 && !this.used.has(`opening:${t.itemId}`)) {
        this.used.add(`opening:${t.itemId}`);
        return { path: 'item_create', audit: a };
      }
    }
    return null;
  }

  private explainCustodyEvent(e: Rec): Explanation | null {
    const id = String(e.id);
    const site = String(e.siteId);
    const reason = typeof e.reason === 'string' ? e.reason : '';
    if (e.isOverride === true) {
      const split = this.counterpartEvent.get(id);
      if (split && (split.siteId === null || split.siteId === site)) return { path: 'custody_override', audit: split };
      for (const a of this.aud('inventory_custody_override', String(e.custodyRecordId), site)) {
        const m = a.metadata ?? {};
        if (this.used.has(`ovr:${a.id}`) || m.split === true) continue;
        if (m.eventType === e.type && sameLoc(m.fromLocation, e.fromLocation) && sameLoc(m.toLocation, e.toLocation)) {
          this.used.add(`ovr:${a.id}`);
          return { path: 'custody_override', audit: a };
        }
      }
    }
    // counterpart event of a split override (the audit names BOTH events)
    for (const a of this.auditsOfAction('inventory_custody_override')) {
      if (a.metadata?.counterpartCustodyEventId === id && (a.siteId === null || a.siteId === site)) return { path: 'custody_override', audit: a };
    }
    if (reason.startsWith('MANUAL_STOCK_OUT:')) {
      const txId = reason.split(':')[1] ?? '';
      const a = this.aud('inventory_manual_stock_movement', txId, site)[0];
      if (a && asArray(a.metadata?.custodyEventIds).includes(id)) return { path: 'manual_stock_movement', audit: a };
    }
    if (e.type === 'RECEIVE' && reason.startsWith('purchase_invoice:')) {
      const a = this.aud('purchase_invoice.approve', reason.slice('purchase_invoice:'.length), site)[0];
      if (a) return { path: 'purchase_invoice_approve', audit: a };
    }
    if (e.type === 'ADJUSTMENT' && reason.startsWith('purchase_invoice_cancellation:')) {
      const a = this.aud('purchase_invoice.cancel', reason.slice('purchase_invoice_cancellation:'.length), site)[0];
      if (a) return { path: 'purchase_invoice_cancel', audit: a };
    }
    if (e.type === 'ADJUSTMENT' && reason.startsWith('UNIT_MATERIALIZE_SOURCE:')) {
      const requestId = reason.slice('UNIT_MATERIALIZE_SOURCE:'.length);
      const a = this.aud('inventory_custody_units_materialized', String(e.custodyRecordId), site).find((x) => x.metadata?.requestId === requestId);
      if (a) return { path: 'custody_materialize', audit: a };
    }
    if (e.type === 'ADJUSTMENT' && reason.startsWith('UNIT_MATERIALIZE_UNIT:')) {
      const [, requestId, sourceId] = reason.split(':');
      const a = this.aud('inventory_custody_units_materialized', sourceId, site).find((x) => x.metadata?.requestId === requestId && asArray(x.metadata?.createdCustodyRecordIds).includes(e.custodyRecordId));
      if (a) return { path: 'custody_materialize', audit: a };
    }
    if (e.type === 'RECALL' && e.batchId) {
      const a = this.auditsOfAction('inventory_recall_registered').find((x) => asArray(x.metadata?.batchIds).includes(e.batchId) && (x.siteId === null || x.siteId === site));
      if (a) return { path: 'recall', audit: a };
    }
    return null;
  }

  /**
   * For a native row with NO explanation: the id of the WRITE_PATHS entry (status UNAUDITED) whose signature the row has, else null
   * (the row is then simply REBASELINE_UNEXPLAINED_EXTRA). Never used to explain anything.
   */
  unauditedPathOf(entity: ImportedEntity, row: Rec): string | null {
    switch (entity) {
      case 'transactions': {
        if (row.referenceType === 'CUSTODY_EVENT') return 'custody_consume';
        const reqRef = !row.referenceType || row.referenceType === 'STOCK_MOVEMENT_REQUEST';
        if (row.type === 'in' && reqRef && row.batchId && !this.input.baselineIds.batches.has(String(row.batchId))) return 'lot_receive';
        if (row.type === 'in' && reqRef && !row.batchId) return 'manual_stock_in';
        return null;
      }
      case 'batches':
        return (this.nativeTxByBatch.get(String(row.id)) ?? []).map((t) => this.unauditedPathOf('transactions', t)).find((p) => p !== null) ?? null;
      case 'locations':
        return row.isDefault === true && row.normalizedName === 'main warehouse' ? 'location_default_selfheal' : null;
      case 'custodyEvents':
        return CUSTODY_TRANSITION_TYPES.has(String(row.type)) ? 'custody_transition' : null;
      case 'custodyRecords':
        return (this.nativeEventsByRecord.get(String(row.id)) ?? []).map((e) => this.unauditedPathOf('custodyEvents', e)).find((p) => p !== null) ?? null;
      default:
        return null;
    }
  }

  // ── signed deltas for the ledger closure ───────────────────────────────────────
  /** Item / batch delta of a NATIVE transaction (already explained), or null when it cannot be determined. */
  txDelta(t: Rec): { item: number; batch: number | null } | null {
    const plain = signedDeltaOfPlainMovement(String(t.type), Number(t.quantity), t.quantityInBaseUnit == null ? null : Number(t.quantityInBaseUnit));
    if (plain !== null) return { item: plain, batch: t.batchId ? plain : null };
    if (t.type !== 'adjustment') return null;
    const ex = this.explanationOf('transactions', String(t.id));
    const m = ex?.audit?.metadata ?? {};
    if (ex?.path === 'manual_adjustment' || (ex?.path === 'manual_stock_movement' && m.movementType === 'adjustment')) {
      const prev = num(m.previousStock);
      const res = num(m.resultingStock);
      return prev !== null && res !== null ? { item: res - prev, batch: null } : null;
    }
    if (ex?.path === 'count_approval') {
      const line = asArray(m.lines).find((l) => (l as Rec)?.transactionId === t.id) as Rec | undefined;
      const variance = num(line?.variance);
      return variance !== null ? { item: variance, batch: t.batchId ? variance : null } : null;
    }
    return null;
  }

  // ── explanation of CHANGES to imported (baseline) rows ───────────────────────────
  /**
   * Which write path explains `column` of baseline row `current` having changed? Returns the path id, or null (-> REBASELINE_UNEXPLAINED_CHANGE).
   * `updatedAt` is handled by the caller (it moves with every other explained change).
   */
  changeExplanation(entity: ImportedEntity, current: Rec, column: string): string | null {
    const id = String(current.id);
    const site = String(current.siteId);
    const has = (...actions: string[]): boolean => actions.some((a) => this.aud(a, id, site).length > 0);
    const changed = (action: string, col: string): boolean => this.aud(action, id, site).some((a) => asArray(a.metadata?.changedFields).includes(col));
    switch (entity) {
      case 'items':
        if (column === 'currentStock') return (this.nativeTxByItem.get(id) ?? []).length > 0 ? 'stock_movement' : null;
        if (column === 'unitCost') return changed('inventory_item_updated', 'unitCost') ? 'item_update' : (this.nativeTxByItem.get(id) ?? []).some((t) => t.type === 'in') ? 'stock_movement' : null;
        if (column === 'isActive') return has('inventory_item_deactivated', 'inventory_item_reactivated') || changed('inventory_item_updated', 'isActive') ? 'item_update' : null;
        if (column === 'gtin') return changed('inventory_item_updated', 'gtin') || has('inventory_item_identity_mapped') ? 'item_update' : null;
        if (column === 'productIdScheme' || column === 'productIdValue') return has('inventory_item_identity_mapped') ? 'item_identity_map' : null;
        return changed('inventory_item_updated', column) ? 'item_update' : null;
      case 'batches':
        if (column === 'quantity') return (this.nativeTxByBatch.get(id) ?? []).length > 0 || this.batchTouchedByManualOut(id) ? 'stock_movement' : null;
        return has('inventory_batch_quarantined', 'inventory_batch_released') || this.auditsOfAction('inventory_recall_registered').some((a) => asArray(a.metadata?.batchIds).includes(id) && (a.siteId === null || a.siteId === site)) ? 'batch_status' : null;
      case 'locations':
        if (column === 'isDefault') return this.auditsOfAction('inventory_location_default_changed').some((a) => a.siteId === site || a.siteId === null) ? 'location' : null;
        return has('inventory_location_updated', 'inventory_location_deactivated') ? 'location' : null;
      case 'units':
        return has('inventory_unit_updated', 'inventory_unit_deactivated') ? 'unit' : null;
      case 'suppliers':
        return has('supplier.update') ? 'supplier' : null;
      case 'purchaseInvoices':
        if (column === 'status') return has('purchase_invoice.approve') && current.status === 'approved' ? 'purchase_invoice_approve' : has('purchase_invoice.cancel') && current.status === 'cancelled' ? 'purchase_invoice_cancel' : null;
        if (column === 'approvedAt' || column === 'approvedById') return has('purchase_invoice.approve') ? 'purchase_invoice_approve' : null;
        if (column === 'cancelledAt' || column === 'cancelledById' || column === 'cancellationReason') return has('purchase_invoice.cancel') ? 'purchase_invoice_cancel' : null;
        return has('purchase_invoice.update') ? 'purchase_invoice_draft' : null;
      case 'purchaseInvoiceItems':
        return this.aud('purchase_invoice.approve', String(current.invoiceId), site).length > 0 ? 'purchase_invoice_approve' : null;
      case 'countSessions':
        if (column === 'approvedAt' || column === 'approvedById') return has('inventory_count_approved') ? 'count_approval' : null;
        return has('inventory_count_submitted', 'inventory_count_approved', 'inventory_count_cancelled') ? 'count_session' : null;
      case 'countLines':
        return this.aud('inventory_count_approved', String(current.sessionId), site).some((a) => asArray(a.metadata?.lines).some((l) => (l as Rec)?.lineId === id && (l as Rec)?.transactionId === current.adjustmentTransactionId)) ? 'count_approval' : null;
      case 'custodyRecords':
        return (this.nativeEventsByRecord.get(id) ?? []).length > 0 ? 'custody_events' : null;
      default:
        return null; // transactions / custodyEvents / supplierTransactions have no mutable columns
    }
  }

  /** An updatedAt change with no other explained column is explained only by a referencing audit row of the row itself or a native ledger row. */
  updatedAtExplained(entity: ImportedEntity, current: Rec): boolean {
    const id = String(current.id);
    if (this.anyAuditFor(id, String(current.siteId))) return true;
    if (entity === 'items' && (this.nativeTxByItem.get(id) ?? []).length > 0) return true;
    if (entity === 'batches' && (this.nativeTxByBatch.get(id) ?? []).length > 0) return true;
    if (entity === 'custodyRecords' && (this.nativeEventsByRecord.get(id) ?? []).length > 0) return true;
    if (entity === 'purchaseInvoiceItems') return this.aud('purchase_invoice.approve', String(current.invoiceId), String(current.siteId)).length > 0;
    if (entity === 'countLines') return this.aud('inventory_count_approved', String(current.sessionId), String(current.siteId)).length > 0;
    return false;
  }

  private batchTouchedByManualOut(batchId: string): boolean {
    return this.auditsOfAction('inventory_manual_stock_movement').some((a) => a.metadata?.batchId === batchId || asArray(a.metadata?.custodyEventIds).some((eid) => this.input.db.custodyEvents.get(String(eid))?.batchId === batchId));
  }

  nativeTransactionsOfItem(itemId: string): readonly Rec[] {
    return this.nativeTxByItem.get(itemId) ?? [];
  }
}

function push<K, V>(m: Map<K, V[]>, k: K, v: V): void {
  const a = m.get(k);
  if (a) a.push(v);
  else m.set(k, [v]);
}

/** `<scope>:<key>:<itemId>` -> `<scope>:<key>` */
function keyPrefix(idempotencyKey: string): string {
  const i = idempotencyKey.lastIndexOf(':');
  return i > 0 ? idempotencyKey.slice(0, i) : idempotencyKey;
}
