// Ported from NoraMedi server/src/routes/inventoryCustody.ts @35fe2b53 — requireInventoryProPermission (inventory.pro); consume takes opaque subjectRef/external* (shape-validated) instead of clinical references; brand norastock-inventory-labels.pdf.
import express, { Response } from 'express';
import { randomUUID } from 'crypto';
import type { AuthRequest } from '../auth/types.js';
import { requireInventoryProPermission, inventoryContext, checkInventoryAccessForSite } from '../middleware/inventoryAuth.js';
import { getParam } from '../utils/helpers.js';
import { mayViewSubjectLinkage, projectCustodyBatchFields, type InventoryPermission } from '../permissions/inventoryPermissions.js';
import {
  listCustodyRecords,
  listMyCustodyRecords,
  getAssignedCustodyRecordForRecipient,
  listAssignedCustodyRecordsForRecipient,
  locateParcel,
  transferCustody,
  transferPhysicalLocation,
  handoverToPractitioner,
  acceptHandover,
  returnCustody,
  consumeCustody,
  consumeLinkageRefusalResults,
  markLost,
  markDamaged,
  approveLossReport,
  getAssignableWarehouseStock,
  assignWarehouseStockToStaff,
  resolveCustodyRecordsForLabels,
  resolvePurchaseReceiptLabelRecords,
  materializeCustodyUnits,
  ensurePrintablePhysicalUnits,
  listWarehouseLabelGroups,
  printWarehouseLabelGroup,
  listCustodySummary,
  readManualOutSources,
  getCustodyCompositionAnalytics,
  getTopCustodianAnalytics,
  CustodyServiceError,
  type CustodyActorContext,
} from '../services/inventory/custodyService.js';
import { LINKAGE_FIELDS, checkConsumeLinkageVisibility, normalizeLinkageRefs } from '../services/inventory/custodyLinkageVisibility.js';
import { type WarehouseLabelPrintMode } from '../services/inventory/labelReconciliation.js';
import { CUSTODY_LOCATIONS, type CustodyLocation } from '../services/inventory/custodyStateMachine.js';
import { custodyHistoryScopeForRole } from '../services/inventory/custodyHistoryVisibility.js';
import { safeErrorFields } from '../utils/safeError.js';
import { writeAuditLogForRequest } from '../services/inventory/custodyAudit.js';
import { buildCustodyLabelSheet } from '../services/inventory/custodyLabelPdf.js';
import prisma from '../db.js';
import { integrationSource } from '../integration/source.js';
import { roundQuantity } from '../lib/decimalMath.js';

/** Quantises a request quantity to the NUMERIC(20,6) storage scale (non-numbers pass through as NaN for the existing validation). */
function quantizeInput(raw: unknown): number {
  const n = Number(raw);
  return Number.isFinite(n) ? roundQuantity(n) : n;
}

const router = express.Router();

function actorContext(req: AuthRequest): CustodyActorContext {
  const ctx = inventoryContext(req);
  return {
    siteId: ctx.siteId,
    organizationId: ctx.organizationId,
    actorUserId: req.user!.id,
    actorRole: ctx.role,
    actorPermissions: ctx.permissions,
  };
}

/** Accepts either `custodyRecordIds: string[]` or a single `custodyRecordId`. */
function parseIds(body: unknown): string[] {
  const b = (body ?? {}) as Record<string, unknown>;
  const raw = b.custodyRecordIds ?? b.custodyRecordId;
  if (Array.isArray(raw)) return raw.map(String).filter(Boolean);
  if (typeof raw === 'string' && raw) return [raw];
  return [];
}

/** 200 when every parcel in the batch succeeded, 207 (Multi-Status) when the
 * batch is a mix — never fail the whole request because one scanned parcel
 * could not make the transition (US-05.5 sequential-scanning requirement). */
function statusForBatch(results: { ok: boolean }[]): number {
  return results.every((r) => r.ok) ? 200 : 207;
}

// ── GET /api/inventory/custody — warehouse view, filterable ────────────────
router.get('/inventory/custody', requireInventoryProPermission('inventory.location.read'), async (req: AuthRequest, res: Response) => {
  const { siteId } = inventoryContext(req);
  const locationParam = req.query.location as string | undefined;
  if (locationParam && !(CUSTODY_LOCATIONS as readonly string[]).includes(locationParam)) {
    return res.status(400).json({ error: 'Invalid location filter', code: 'INVENTORY_CUSTODY_INVALID_LOCATION' });
  }

  try {
    const records = await listCustodyRecords({
      siteId,
      location: locationParam as CustodyLocation | undefined,
      custodianUserId: req.query.custodianUserId ? String(req.query.custodianUserId) : undefined,
      itemId: req.query.itemId ? String(req.query.itemId) : undefined,
      physicalLocationId: req.query.physicalLocationId ? String(req.query.physicalLocationId) : undefined,
      // EPIC-05-UX-CONV-002: only 'true'/'false' are honoured; anything else
      // (including an absent param) leaves the filter unset, which is the
      // pre-existing behaviour.
      isActive:
        req.query.isActive === 'true' ? true : req.query.isActive === 'false' ? false : undefined,
    });
    res.json(projectCustodyBatchFields(records, inventoryContext(req).permissions));
  } catch (err) {
    console.error('Custody list error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to fetch custody records' });
  }
});

// ── GET /api/inventory/custody/summary — AGGREGATED board ─────────────────
// EPIC-05-TRACE-UNIT-001-R5, PRODUCTION DEFECT 1. The default Zimmet Panosu
// read model: one row per PRODUCT (per batch for LOT/SERIALIZED), not one row
// per physical box. See listCustodySummary's own header for why the
// aggregation is a database groupBy rather than a client-side reduce over the
// capped list above — summing a truncated page produces a confidently wrong
// total, which is worse than the row spam it would replace.
//
// SAME permission as GET /inventory/custody, deliberately: this is a strictly
// NARROWER projection of exactly the rows that endpoint already returns (per-
// group totals plus holder display names, no qrCode, no event history, no
// patient linkage, no cost). R5 widens no authorization anywhere; a role that
// could not read the board cannot read its summary either.
//
// Registered before the literal-path-free `/:id` route below.
router.get('/inventory/custody/summary', requireInventoryProPermission('inventory.location.read'), async (req: AuthRequest, res: Response) => {
  const { siteId } = inventoryContext(req);
  const locationParam = req.query.location as string | undefined;
  if (locationParam && !(CUSTODY_LOCATIONS as readonly string[]).includes(locationParam)) {
    return res.status(400).json({ error: 'Invalid location filter', code: 'INVENTORY_CUSTODY_INVALID_LOCATION' });
  }

  try {
    const summary = await listCustodySummary({
      siteId,
      location: locationParam as CustodyLocation | undefined,
      custodianUserId: req.query.custodianUserId ? String(req.query.custodianUserId) : undefined,
      itemId: req.query.itemId ? String(req.query.itemId) : undefined,
    });
    res.json(projectCustodyBatchFields(summary, inventoryContext(req).permissions));
  } catch (err) {
    console.error('Custody summary error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to fetch custody summary' });
  }
});

// ── GET /api/inventory/custody/analytics/composition — Chart 1 ─────────────
// EPIC-05-INV-CUSTODY-UX-RBAC-001-R2 (Section F) — "Depoda / Zimmette /
// Karantinada". See services/inventory/custodyAnalytics.ts for the exact
// metric definitions and the reasoning behind them (a dimensionless
// custody-record COUNT, never a quantity summed across mismatched units).
//
// GATED ON `inventory.product.manage`, the SAME permission
// PATCH /inventory/batches/:id/quarantine and POST /inventory/recall/register
// already use — held by OWNER/ORG_ADMIN/SITE_MANAGER/WAREHOUSE_MANAGER and
// nobody else (utils/inventoryPermissions.ts), which is exactly this task's
// named manager audience. No permission is minted or widened.
//
// Registered before the literal-path-free `/:id` route below.
router.get(
  '/inventory/custody/analytics/composition',
  requireInventoryProPermission('inventory.product.manage'),
  async (req: AuthRequest, res: Response) => {
    const { siteId } = inventoryContext(req);
    try {
      const composition = await getCustodyCompositionAnalytics({ siteId });
      res.json(composition);
    } catch (err) {
      console.error('Custody composition analytics error:', safeErrorFields(err));
      res.status(500).json({ error: 'Failed to fetch custody composition analytics' });
    }
  },
);

// ── GET /api/inventory/custody/analytics/custodians — Chart 2 ──────────────
// EPIC-05-INV-CUSTODY-UX-RBAC-001-R2 (Section F) — top current custodians.
// Same permission and site-scoping as the composition chart above. Current,
// ACTIVE custody only (`isActive: true`); a WAREHOUSE row (no custodian) is
// excluded by construction. No patient data, no cost field — only display
// names and a bare count, mirroring listCustodySummary's own custodian
// projection.
router.get(
  '/inventory/custody/analytics/custodians',
  requireInventoryProPermission('inventory.product.manage'),
  async (req: AuthRequest, res: Response) => {
    const { siteId } = inventoryContext(req);
    try {
      const ranking = await getTopCustodianAnalytics({ siteId, topN: 5 });
      res.json(ranking);
    } catch (err) {
      console.error('Custody custodian analytics error:', safeErrorFields(err));
      res.status(500).json({ error: 'Failed to fetch custodian analytics' });
    }
  },
);

// ── GET /api/inventory/custody/label-groups — labeled/unlabeled read model ──
// EPIC-05-TRACE-UNIT-001-R5. "How many stickers does this product still need",
// answered from current physical warehouse state and NOT from how the stock
// arrived — see services/inventory/labelReconciliation.ts for the model.
//
// READS ONLY. Opening the label modal is not a business action, so nothing is
// reconciled into custody here; identities are created only by the print
// below, inside the transaction that prints them.
//
// Gated on `inventory.location.read` — the SAME permission the label modal and
// POST /inventory/custody/labels already require, not the narrower
// transfer.create the identity-CREATING half needs. A PRACTITIONER may read this
// (they may reprint), and the print route re-decides the write half itself.
router.get('/inventory/custody/label-groups', requireInventoryProPermission('inventory.location.read'), async (req: AuthRequest, res: Response) => {
  const { siteId } = inventoryContext(req);
  try {
    const groups = await listWarehouseLabelGroups({
      siteId,
      itemId: req.query.itemId ? String(req.query.itemId) : undefined,
    });
    res.json(projectCustodyBatchFields(groups, inventoryContext(req).permissions));
  } catch (err) {
    if (err instanceof CustodyServiceError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    console.error('Custody label group error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to fetch label groups' });
  }
});

// ── GET /api/inventory/custody/mine — the caller's own custody ─────────────
router.get('/inventory/custody/mine', requireInventoryProPermission('inventory.assigned.read'), async (req: AuthRequest, res: Response) => {
  const { siteId } = inventoryContext(req);
  try {
    const records = await listMyCustodyRecords({ siteId, custodianUserId: req.user!.id });
    res.json(projectCustodyBatchFields(records, inventoryContext(req).permissions));
  } catch (err) {
    console.error('Custody mine error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to fetch your custody records' });
  }
});

// ── GET /api/inventory/custody/assigned-to-me — ownership-scoped self-custody list ──
// EPIC-05-UX-CONV-001 (custody-chain operational-flow correction), GAP 2: a
// WAREHOUSE_STAFF/WAREHOUSE_MANAGER user can legally hold STAFF custody but
// lacks inventory.assigned.read, so /custody/mine (built for the
// practitioner/courier home screen, with unconditional consume/patient
// affordances MyCustody.tsx never permission-projects) is deliberately not
// widened to them — see custodyService.ts#listAssignedCustodyRecordsForRecipient's
// own header. Same ownership-only contract as the existing /:id sibling
// below: proven by custodianUserId===caller in the query, not a permission,
// so this is NOT behind requireInventoryProPermission(). Since the query is not
// scoped to one site (a multi-site member's held custody can span
// several), each distinct siteId present is re-verified for tenant access
// + module entitlement via checkInventoryAccessForSite (zero required
// permissions) before its records are returned — a record from a site the
// caller lost access to, or that disabled the inventory module, is dropped,
// never leaked.
router.get('/inventory/custody/assigned-to-me', async (req: AuthRequest, res: Response) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const records = await listAssignedCustodyRecordsForRecipient({ recipientUserId: req.user!.id });
    // Per site: null = no access; otherwise that site's resolved permission set (drives the expiry/cost projection).
    const siteAccessCache = new Map<string, ReadonlySet<InventoryPermission> | null>();
    const visible: typeof records = [];
    for (const record of records) {
      let perms = siteAccessCache.get(record.siteId);
      if (perms === undefined) {
        const access = await checkInventoryAccessForSite(req, record.siteId, [], 'inventory.pro');
        perms = access.ok ? access.ctx.permissions : null;
        siteAccessCache.set(record.siteId, perms);
      }
      if (perms) visible.push(projectCustodyBatchFields(record, perms));
    }
    res.json(visible);
  } catch (err) {
    console.error('Custody assigned-to-me list error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to fetch assigned custody records' });
  }
});

// ── GET /api/inventory/custody/assigned-to-me/:id — ownership-scoped fallback ──
// EPIC-05-UX-CONV-001 (PR #555 controller review): a custody TRANSFER/HANDOVER
// recipient is not role-restricted, so FRONT_DESK/FINANCE can legally hold
// custody while lacking BOTH inventory.assigned.read and inventory.location.read
// — every other custody read 403s for them. Deliberately NOT behind
// requireInventoryProPermission(): access is proven by the query itself
// (id + custodianUserId, in getAssignedCustodyRecordForRecipient), never by a
// role/permission. checkInventoryAccessForSite() is called with ZERO required
// permissions below, so it only re-verifies tenant + module entitlement for the
// record's OWN site. Registered before the literal-path-free /:id route so
// Express does not treat "assigned-to-me" as a candidate :id match — though the
// extra path segment already prevents that collision on its own.
router.get('/inventory/custody/assigned-to-me/:id', async (req: AuthRequest, res: Response) => {
  if (!req.user) return res.status(401).json({ error: 'Unauthorized' });
  const id = getParam(req, 'id');

  try {
    const record = await getAssignedCustodyRecordForRecipient({
      custodyRecordId: id,
      recipientUserId: req.user!.id,
    });
    if (!record) return res.status(404).json({ error: 'Custody record not found', code: 'CUSTODY_RECORD_NOT_FOUND' });

    const access = await checkInventoryAccessForSite(req, record.siteId, [], 'inventory.pro');
    if (!access.ok) return res.status(access.status).json(access.body);

    res.json(projectCustodyBatchFields(record, access.ctx.permissions));
  } catch (err) {
    console.error('Custody assigned-to-me error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to fetch custody record' });
  }
});

// ── GET /api/inventory/custody/out-sources/:itemId ─────────────────────────
// EPIC-05-TRACE-UNIT-001-R6 — the read behind the stock-movement modal's
// "Çıkacak ürünleri seçin" list: the labeled WAREHOUSE identities a manual
// OUT / negative adjustment may name, plus the anonymous (unbacked) quantity
// it may draw without naming one, per lot for a tracked item. Same permission
// as the custody board and the label modal (inventory.location.read) — a role
// without it (FRONT_DESK) is refused here and keeps exactly its pre-R6
// plain unlabeled OUT. Advisory only: POST /inventory/:id/transactions
// re-resolves every id under the item lock and never trusts this list.
router.get('/inventory/custody/out-sources/:itemId', requireInventoryProPermission('inventory.location.read'), async (req: AuthRequest, res: Response) => {
  const { siteId } = inventoryContext(req);
  const itemId = getParam(req, 'itemId');
  try {
    const sources = await readManualOutSources({ siteId, itemId });
    res.json(projectCustodyBatchFields(sources, inventoryContext(req).permissions));
  } catch (err) {
    if (err instanceof CustodyServiceError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    console.error('Custody out-sources error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to read physical stock sources' });
  }
});

// ── GET /api/inventory/custody/assignable-stock/:itemId ───────────────────
// EPIC-05-CUSTODY-QUANTITY-001. Read-only eligibility probe for the
// stock->custody bridge: how much of this item's warehouse stock has NO
// custody record backing it, and may therefore be assigned directly.
//
// Gated on `inventory.transfer.create` — the SAME permission the write it
// feeds is gated on — deliberately, not on the broader
// `inventory.location.read`: this endpoint exists only to decide what the
// assignment UI may offer, so a role that cannot assign has no reason to
// read it. Every role that holds transfer.create (OWNER, ORG_ADMIN,
// SITE_MANAGER, WAREHOUSE_MANAGER, WAREHOUSE_STAFF) also holds
// location.read, so this is strictly narrower, never wider.
//
// Registered before the literal-path-free `/:id` route below; the extra path
// segment already prevents that collision on its own.
router.get('/inventory/custody/assignable-stock/:itemId', requireInventoryProPermission('inventory.transfer.create'), async (req: AuthRequest, res: Response) => {
  const { siteId } = inventoryContext(req);
  const itemId = getParam(req, 'itemId');
  try {
    const availability = await getAssignableWarehouseStock({ siteId, itemId });
    res.json(projectCustodyBatchFields(availability, inventoryContext(req).permissions));
  } catch (err) {
    if (err instanceof CustodyServiceError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    console.error('Custody assignable-stock error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to fetch assignable warehouse stock' });
  }
});

// ── GET /api/inventory/custody/by-purchase-invoice/:invoiceId ─────────────
// EPIC-05-TRACE-UNIT-001-R1, PRODUCTION FINDING D. "Print the labels for THIS
// delivery", without the operator having to go and hunt the new parcels out
// of the whole Zimmet ve Depo board.
//
// ── WHY IT LIVES HERE AND NOT ON THE PURCHASE ROUTER ─────────────────────
// Custody parcels are the Inventory domain's rows, so the query that finds
// them stays behind an Inventory service function on the Inventory router.
// The purchase-invoice SCREEN calls this public endpoint and then the
// existing POST /inventory/custody/labels — it never reads an inventory table
// itself and no PDF logic is duplicated into purchasing. The modular boundary
// is therefore composition through a public contract, which is exactly what
// the label route already is.
//
// Gated on `inventory.location.read` — the SAME permission this router's own
// parcel list and the label route already use, and the narrowest existing one
// meaning "may see this site's physical tracked parcels". Nothing is
// widened: the response is a strict subset of what GET /inventory/custody
// already returns for the same rows.
//
// IT MINTS NOTHING. The response carries each parcel's already-persisted
// qrCode. There is no path from here to a create — a delivery whose units
// were never materialized answers an empty list, and the operator's remedy is
// to look at the invoice, never to have the print button invent parcels.
router.get('/inventory/custody/by-purchase-invoice/:invoiceId', requireInventoryProPermission('inventory.location.read'), async (req: AuthRequest, res: Response) => {
  const { siteId } = inventoryContext(req);
  const purchaseInvoiceId = getParam(req, 'invoiceId');
  try {
    const records = await resolvePurchaseReceiptLabelRecords({ siteId, purchaseInvoiceId });
    res.json(projectCustodyBatchFields({ purchaseInvoiceId, records }, inventoryContext(req).permissions));
  } catch (err) {
    if (err instanceof CustodyServiceError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    console.error('Custody purchase-receipt label lookup error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to resolve purchase receipt labels' });
  }
});

// ── GET /api/inventory/custody/:id — where is it, who holds it, history ───
// Registered after the literal /mine path so Express never matches "mine" as :id.
router.get('/inventory/custody/:id', requireInventoryProPermission('inventory.location.read'), async (req: AuthRequest, res: Response) => {
  const { siteId, role } = inventoryContext(req);
  const id = getParam(req, 'id');
  try {
    // EPIC-05-UX-CONV-001D — the event chain is minimum-necessary: a PRACTITIONER
    // or ASSISTANT reads only the legs they took part in, never what happened
    // to the parcel after they handed it on. Warehouse roles keep the whole
    // operational chain (with patient identity never selected for them);
    // OWNER/ORG_ADMIN/SITE_MANAGER keep the accepted broad site view.
    // See services/inventory/custodyHistoryVisibility.ts.
    const result = await locateParcel({
      siteId,
      organizationId: inventoryContext(req).organizationId,
      custodyRecordId: id,
      includeSubjectLinkage: mayViewSubjectLinkage(role),
      historyScope: custodyHistoryScopeForRole(role),
      viewerUserId: req.user!.id,
    });
    if (!result) return res.status(404).json({ error: 'Custody record not found', code: 'CUSTODY_RECORD_NOT_FOUND' });
    res.json(projectCustodyBatchFields(result, inventoryContext(req).permissions));
  } catch (err) {
    console.error('Custody locate error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to fetch custody record' });
  }
});

/**
 * Parses an optional per-record partial-quantity map from a transfer or
 * handover request body. `{ custodyRecordId: number }` — a missing
 * `quantities` object, or a completely absent key for a given id, is the
 * ONLY thing that falls back to a full move.
 *
 * EPIC-05-UX-CONV-001 controller-review fix: an explicitly present key must
 * NEVER be silently dropped, no matter how malformed its value is (`0`,
 * negative, non-numeric, `Infinity`) — doing so used to make an explicit
 * invalid request indistinguishable from "no quantity supplied", which
 * silently degraded a rejected partial-move request into a FULL move. So
 * every present key survives into the returned map verbatim (coerced to
 * `Number`, which yields `NaN` for anything non-numeric) and is judged
 * authoritatively by custodyService.ts#applyMovementOrSplit against the
 * freshly locked row — `NaN`/`<=0`/`>row.quantity`/non-finite all throw
 * INVALID_TRANSFER_QUANTITY there, rolling back the whole per-record
 * transaction (no destination record, no event, no stock change). This
 * function only reshapes the body; it is not itself the security boundary.
 * Shared verbatim by both the `/transfer` and `/handover` routes below —
 * the parsing contract does not depend on which transition it feeds.
 */
function parseQuantities(body: unknown): Record<string, number> | undefined {
  const raw = (body as Record<string, unknown> | null | undefined)?.quantities;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: Record<string, number> = {};
  for (const [id, value] of Object.entries(raw as Record<string, unknown>)) {
    out[id] = typeof value === 'number' ? value : Number(value);
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

// ── POST /api/inventory/custody/transfer — warehouse assigns to staff ──────
router.post('/inventory/custody/transfer', requireInventoryProPermission('inventory.transfer.create'), async (req: AuthRequest, res: Response) => {
  const custodyRecordIds = parseIds(req.body);
  const toCustodianUserId = req.body?.toCustodianUserId ? String(req.body.toCustodianUserId) : '';
  if (custodyRecordIds.length === 0) return res.status(400).json({ error: 'custodyRecordIds (array) is required', code: 'CUSTODY_RECORD_IDS_REQUIRED' });
  if (!toCustodianUserId) return res.status(400).json({ error: 'toCustodianUserId is required', code: 'CUSTODY_RECIPIENT_REQUIRED' });

  try {
    const results = await transferCustody({
      ...actorContext(req),
      custodyRecordIds,
      toCustodianUserId,
      isOverride: req.body?.isOverride === true,
      overrideReason: req.body?.overrideReason ? String(req.body.overrideReason) : null,
      quantities: parseQuantities(req.body),
    });
    res.status(statusForBatch(results)).json({ results });
  } catch (err) {
    console.error('Custody transfer error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to transfer custody' });
  }
});

// ── POST /api/inventory/custody/transfer-location — warehouse-to-warehouse ─
// EPIC-05-INV-TRANSFER-001. Physical InventoryLocation -> InventoryLocation
// move within WAREHOUSE custody — NEVER changes InventoryItem.currentStock,
// InventoryBatch.quantity, or writes an InventoryTransaction. See
// custodyService.ts#transferPhysicalLocation for the full contract.
//
// Gated on `inventory.transfer.create` — the SAME permission
// `POST /inventory/custody/transfer` already uses (WAREHOUSE_STAFF +
// WAREHOUSE_MANAGER + the three full-access roles; PRACTITIONER/ASSISTANT/
// FRONT_DESK/FINANCE do not hold it). No new permission is minted: moving
// stock between two site shelves is the same "warehouse transfer" verb as
// assigning it to a person, reached from a different starting point — same
// precedent as assign-from-stock below.
//
// Deliberately NOT a batch route, same reasoning as assign-from-stock: one
// parcel, one destination, one quantity. Answers 200 with the single result,
// or a typed error code the client already knows how to translate.
router.post('/inventory/custody/transfer-location', requireInventoryProPermission('inventory.transfer.create'), async (req: AuthRequest, res: Response) => {
  const custodyRecordId = req.body?.custodyRecordId ? String(req.body.custodyRecordId) : '';
  const fromLocationId = req.body?.fromLocationId ? String(req.body.fromLocationId) : '';
  const toLocationId = req.body?.toLocationId ? String(req.body.toLocationId) : '';
  // Coerced, never defaulted: an absent/malformed quantity must be judged
  // by the service (INVALID_TRANSFER_QUANTITY), never silently turned into
  // a full or zero move.
  const quantity = req.body?.quantity !== undefined ? quantizeInput(req.body.quantity) : undefined;
  const requestId = req.body?.requestId ? String(req.body.requestId) : null;
  const reason = req.body?.reason ? String(req.body.reason) : null;

  if (!custodyRecordId) return res.status(400).json({ error: 'custodyRecordId is required', code: 'CUSTODY_REQUEST_FIELD_REQUIRED' });
  if (!fromLocationId) return res.status(400).json({ error: 'fromLocationId is required', code: 'CUSTODY_REQUEST_FIELD_REQUIRED' });
  if (!toLocationId) return res.status(400).json({ error: 'toLocationId is required', code: 'CUSTODY_REQUEST_FIELD_REQUIRED' });

  try {
    const result = await transferPhysicalLocation({
      ...actorContext(req),
      custodyRecordId,
      fromLocationId,
      toLocationId,
      quantity,
      requestId,
      reason,
    });
    res.json(result);
  } catch (err) {
    if (err instanceof CustodyServiceError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    console.error('Custody transfer-location error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to transfer physical location' });
  }
});

// ── POST /api/inventory/custody/assign-from-stock ─────────────────────────
// EPIC-05-CUSTODY-QUANTITY-001 — the stock->custody bridge's write half.
// Assigns QUANTITY-tracked warehouse stock that carries NO custody record to
// one staff member, materializing exactly the assigned quantity into custody
// inside the same transaction. See
// custodyService.ts#assignWarehouseStockToStaff for the full contract
// (lazy materialization, no double-spend, FOR UPDATE concurrency, and the
// requestId idempotency mechanism).
//
// Gated on `inventory.transfer.create` — the SAME permission POST
// /inventory/custody/transfer already uses. This route deliberately mints no
// new permission: it is the same business verb ("assign warehouse stock to a
// staff member"), reached from a different starting point.
//
// Deliberately NOT a batch route. Every other custody mutation takes
// `custodyRecordIds[]` because a scan session produces many parcels; this one
// names ONE item and ONE quantity, so a per-parcel `{ results: [...] }`
// envelope would be a fiction. It answers 200 with the single result, or a
// typed error code the client already knows how to translate
// (components/inventory/custodyLabels.ts).
router.post('/inventory/custody/assign-from-stock', requireInventoryProPermission('inventory.transfer.create'), async (req: AuthRequest, res: Response) => {
  const itemId = req.body?.itemId ? String(req.body.itemId) : '';
  const toCustodianUserId = req.body?.toCustodianUserId ? String(req.body.toCustodianUserId) : '';
  // Coerced, never defaulted: an absent/malformed quantity must be judged by
  // the service (INVALID_TRANSFER_QUANTITY), never silently turned into a full
  // or zero assignment — the same rule parseQuantities() applies.
  const quantity = quantizeInput(req.body?.quantity);
  const requestId = req.body?.requestId ? String(req.body.requestId) : null;
  // EPIC-05-TRACE-UNIT-001 — the lot/serial parcel a LOT/SERIALIZED
  // assignment draws from. Absent for QUANTITY stock; the service decides
  // which of the two is required for this item's tracking type, because
  // that answer needs the item row it reads under its own lock.
  const batchId = req.body?.batchId ? String(req.body.batchId) : null;
  const overrideReason = req.body?.overrideReason ? String(req.body.overrideReason) : null;

  if (!itemId) return res.status(400).json({ error: 'itemId is required', code: 'CUSTODY_REQUEST_FIELD_REQUIRED' });
  if (!toCustodianUserId) return res.status(400).json({ error: 'toCustodianUserId is required', code: 'CUSTODY_RECIPIENT_REQUIRED' });

  try {
    const result = await assignWarehouseStockToStaff({
      ...actorContext(req),
      itemId,
      quantity,
      toCustodianUserId,
      requestId,
      batchId,
      overrideReason,
    });
    res.json(result);
  } catch (err) {
    if (err instanceof CustodyServiceError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    console.error('Custody assign-from-stock error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to assign warehouse stock' });
  }
});

// ── POST /api/inventory/custody/:id/materialize-units ─────────────────────
// EPIC-05-TRACE-UNIT-001-R3. Splits an AGGREGATE SERIALIZED custody parcel
// into N individually identified physical units, at any time after receipt.
// See custodyService.ts#materializeCustodyUnits for the full contract
// (representation split, no stock movement, the (siteId, requestId)
// advisory lock + persisted-provenance idempotency mechanism, and canonical
// NM- unit identities).
//
// ── TRACKING TYPE IS RESOLVED SERVER-SIDE ────────────────────────────────
// The body carries `quantity` and `requestId` and NOTHING ELSE. In particular
// it never names a tracking type: the service reads the item's own
// trackingType behind the locked source row and refuses anything but
// SERIALIZED with CUSTODY_TRACKING_TYPE_NOT_MATERIALIZABLE (409). A QUANTITY
// or LOT product is an aggregate BY DESIGN, and this route is a repair path
// for the historical serialized-conflation defect, not a tracking-mode
// migration.
//
// ── THIS IS THE MUTATION HALF, AND IT IS NOT THE PRINT ROUTE ─────────────
// R1/R2 established that printing creates nothing — POST
// /inventory/custody/labels reads rows and renders their already-persisted
// codes, and that is what makes a reprint a reprint. R3 does NOT weaken that:
// it adds a SEPARATE, explicitly invoked verb that creates the identities,
// behind a WRITE permission, so "print thirty labels" still means "there are
// thirty parcels" rather than "the printer invented thirty codes".
//
// PERMISSION. `inventory.transfer.create` — the SAME permission POST
// /inventory/custody/transfer and POST /inventory/custody/assign-from-stock
// already use. assign-from-stock is the closest existing verb by shape: it,
// too, brings NEW InventoryCustodyRecord rows into existence out of stock the
// site already owns. No permission is minted and none is widened; note in
// particular that this is STRICTLY NARROWER than the `inventory.location.read`
// the label routes carry, so a PRACTITIONER/ASSISTANT who may print may NOT split.
//
// The site comes from inventoryContext(req); the body and params never name
// one, and the service resolves the parcel by { id, siteId } together, so a
// foreign record is indistinguishable from one that never existed (404, no id
// echoed).
router.post('/inventory/custody/:id/materialize-units', requireInventoryProPermission('inventory.transfer.create'), async (req: AuthRequest, res: Response) => {
  const custodyRecordId = getParam(req, 'id');
  // Coerced, never defaulted — an absent/malformed quantity is judged by the
  // service (INVALID_MATERIALIZATION_QUANTITY), never turned into a silent
  // full or zero split. Same rule parseQuantities() applies.
  const quantity = quantizeInput(req.body?.quantity);
  const requestId = req.body?.requestId ? String(req.body.requestId) : '';

  try {
    const result = await materializeCustodyUnits({
      ...actorContext(req),
      custodyRecordId,
      quantity,
      requestId,
    });
    res.json(result);
  } catch (err) {
    if (err instanceof CustodyServiceError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    console.error('Custody unit materialization error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to materialize physical units' });
  }
});

// ── POST /api/inventory/custody/labels — printable A4 label sheet ─────────
//
// PERMISSION. `inventory.location.read` — the SAME permission GET
// /inventory/custody (the warehouse parcel list) already uses, and the
// narrowest existing one that semantically means "may see this site's
// physical tracked parcels". A label discloses strictly LESS than that list
// already does (product name, lot, serial, expiry, quantity and the parcel's
// own code — no custodian, no location, no history, no cost). No new
// permission is minted: printing a sticker for a parcel you may already see
// listed is not a distinct authority.
//
// R4 adds the identity-ensuring half INSIDE this route, and that half is
// gated SEPARATELY and MORE NARROWLY — `inventory.transfer.create`, checked
// by the service against the authenticated actor's own permission set, and
// refused with 403 CUSTODY_UNIT_MATERIALIZATION_FORBIDDEN before any write.
// Neither permission is widened: a PRACTITIONER/ASSISTANT may still print every
// label they could print before (including reprints of already-materialized
// units, which write nothing), and still may not bring new identities into
// existence. See custodyService.ts#ensurePrintablePhysicalUnits.
//
// POST, not GET, because the selection is a list of ids that can run to
// hundreds — and, since R4, because the first print of an aggregate is a
// state change.
//
// ── THE INVARIANT R4 KEEPS, AND THE ONE IT REPLACES ──────────────────────
// R1..R3's rule was "printing creates nothing, ever". Production overturned
// it: a QUANTITY row of 30 boxes printed ONE sticker, and the separate
// "Tekil Birimlere Ayır" verb R3 added was both a second click the operator
// did not know to make and, for QUANTITY/LOT, not offered at all.
//
// What replaces it is the invariant that actually protects the operator:
//
//   A LABEL ALWAYS CARRIES AN ALREADY-PERSISTED qrCode, AND REPRINTING A
//   SELECTION ALWAYS RENDERS THE SAME CODES AS THE FIRST PRINT.
//
// Still true, structurally: the renderer
// (services/inventory/custodyLabelPdf.ts) is given no Prisma client at all
// and cannot write; no identifier is minted anywhere in this handler; the
// codes are read back from the rows the service persisted. What changed is
// only that the FIRST print of an aggregate may bring the units it describes
// into existence — atomically, audited, idempotent, and with stock untouched
// — instead of handing the operator one sticker for thirty boxes.
//
// ── PRINT AUDIT: ONE AuditLog ROW, NO PER-RECORD PRINT METADATA ──────────
// printCount/lastPrintedAt on InventoryCustodyRecord were considered and
// REJECTED. They would (a) need a migration for a fact that changes nothing
// about the parcel, (b) turn a read-permission route into a writer of the
// custody projection — the exact "broad read permission performing unrelated
// writes" this task's brief forbids — and (c) invite the reading that
// printing is a custody event, which it is not: nothing physical moves.
//
// What operational traceability genuinely needs is "who printed identifiers
// for which parcels, when", and the repository already has the right home for
// that: AuditLog, which routes/clinicBulkExport.ts uses for exactly this
// shape of event (a read that emits data out of the system). One row per
// REQUEST, not per label. writeAuditLog swallows its own insert failures, so
// the audit can never turn a successful print into a failed one — the same
// non-fail-closed convention every other caller of it relies on.
router.post('/inventory/custody/labels', requireInventoryProPermission('inventory.location.read'), async (req: AuthRequest, res: Response) => {
  const { siteId } = inventoryContext(req);
  const custodyRecordIds = parseIds(req.body);
  // The client mints one key per print intent and resends it on every retry
  // of that intent. A key is NOT required for correctness — the ensure step's
  // idempotency is anchored in row state (an already-materialized aggregate
  // is inactive, and a unit is quantity 1), so a retry that arrives with a
  // fresh key still prints the same codes and creates nothing. It is minted
  // here when absent purely so a browser tab still running the pre-R4 bundle
  // keeps printing instead of 400ing on a field it does not know to send.
  const requestId = req.body?.requestId
    ? String(req.body.requestId)
    : randomUUID().replace(/-/g, '');

  try {
    // ONE click, two halves, one transaction: every selected row is expanded
    // to the physical units it represents, materializing them on first print.
    const ensured = await ensurePrintablePhysicalUnits({
      ...actorContext(req),
      custodyRecordIds,
      requestId,
    });
    const records = await resolveCustodyRecordsForLabels({
      siteId,
      custodyRecordIds: ensured.printableCustodyRecordIds,
    });
    const pdf = await buildCustodyLabelSheet(
      records.map((record) => ({
        qrCode: record.qrCode,
        itemName: record.itemName,
        unitLabel: record.unitLabel,
        quantity: record.quantity,
        lotNo: record.lotNo,
        serialNo: record.serialNo,
        expiryDate: inventoryContext(req).permissions.has('inventory.expiry.read') ? record.expiryDate : null,
      })),
    );

    await writeAuditLogForRequest(req, {
      organizationId: inventoryContext(req).organizationId,
      siteId,
      actorUserId: req.user!.id,
      actorRole: inventoryContext(req).role,
      action: 'inventory_custody_labels_generated',
      entityType: 'inventory_custody_record',
      entityId: null,
      description: `${records.length} adet zimmet etiketi yazdırıldı`,
      metadata: {
        requestId,
        selectedCustodyRecordIds: custodyRecordIds,
        custodyRecordIds: records.map((r) => r.id),
        // 0 on every reprint. The identities themselves are additionally
        // audited one row per materialized source by the ensure step, which
        // records the actor, the source and every created id.
        materializedUnitCount: ensured.createdCount,
      },
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="norastock-inventory-labels.pdf"');
    res.setHeader('Content-Length', String(pdf.length));
    // How many labels the sheet carries, and how many identities this print
    // created (0 on a reprint). The body is a PDF, so a header is the only
    // channel — and the client needs the distinction to refresh the parcel
    // list exactly when something changed, and to say "30 new identities"
    // rather than guessing which kind of print just happened.
    res.setHeader('X-Norastock-Label-Count', String(records.length));
    res.setHeader('X-Norastock-Materialized-Units', String(ensured.createdCount));
    res.send(pdf);
  } catch (err) {
    if (err instanceof CustodyServiceError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    console.error('Custody label generation error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to generate custody labels' });
  }
});

// ── POST /api/inventory/custody/labels/group — group-level label print ────
// EPIC-05-TRACE-UNIT-001-R5. The product-level sibling of the row-level route
// above: "print the 5 new stickers for Bonding Ajanı" instead of "print these
// custody record ids".
//
// The three modes are the operator's three plain choices, and each maps to one
// unambiguous behaviour (see printWarehouseLabelGroup's own header):
//   NEW       create exactly the missing identities, print only those
//   EXISTING  create nothing, reprint the persisted codes
//   ALL       create the missing identities, print existing + new
//
// SAME permission as the row-level print (`inventory.location.read`), and the
// identity-creating half is re-gated on `inventory.transfer.create` INSIDE the
// service, against the authenticated actor's resolved permission set — never
// against anything in this body. R5 widens no authorization.
//
// The PDF and the audit row are produced by the exact same three collaborators
// the row-level route uses (resolveCustodyRecordsForLabels ->
// buildCustodyLabelSheet -> writeAuditLog), so this is a second ENTRY POINT,
// not a second label subsystem: no renderer, no identifier generator and no
// second notion of what a label is.
router.post('/inventory/custody/labels/group', requireInventoryProPermission('inventory.location.read'), async (req: AuthRequest, res: Response) => {
  const { siteId } = inventoryContext(req);
  const itemId = req.body?.itemId ? String(req.body.itemId) : '';
  const batchId = req.body?.batchId ? String(req.body.batchId) : null;
  const mode = String(req.body?.mode ?? '') as WarehouseLabelPrintMode;

  if (!itemId) {
    return res.status(400).json({ error: 'itemId is required', code: 'CUSTODY_LABEL_SELECTION_INVALID' });
  }
  if (mode !== 'NEW' && mode !== 'EXISTING' && mode !== 'ALL') {
    return res.status(400).json({
      error: 'mode must be one of NEW, EXISTING, ALL',
      code: 'CUSTODY_LABEL_SELECTION_INVALID',
    });
  }

  // Same convenience the row-level route applies: a client that does not send
  // a command key still prints, rather than 400ing on a field it may not know.
  const requestId = req.body?.requestId ? String(req.body.requestId) : randomUUID().replace(/-/g, '');

  try {
    const printed = await printWarehouseLabelGroup({
      ...actorContext(req),
      itemId,
      batchId,
      mode,
      requestId,
    });
    const records = await resolveCustodyRecordsForLabels({
      siteId,
      custodyRecordIds: printed.printableCustodyRecordIds,
    });
    const pdf = await buildCustodyLabelSheet(
      records.map((record) => ({
        qrCode: record.qrCode,
        itemName: record.itemName,
        unitLabel: record.unitLabel,
        quantity: record.quantity,
        lotNo: record.lotNo,
        serialNo: record.serialNo,
        expiryDate: inventoryContext(req).permissions.has('inventory.expiry.read') ? record.expiryDate : null,
      })),
    );

    await writeAuditLogForRequest(req, {
      organizationId: inventoryContext(req).organizationId,
      siteId,
      actorUserId: req.user!.id,
      actorRole: inventoryContext(req).role,
      action: 'inventory_custody_labels_generated',
      entityType: 'inventory_custody_record',
      entityId: null,
      description: `${records.length} adet zimmet etiketi yazdırıldı`,
      metadata: {
        requestId,
        mode,
        itemId,
        batchId,
        custodyRecordIds: records.map((r) => r.id),
        // The labeled/unlabeled split the decision was made against, recorded
        // so an auditor can reconstruct WHY this print produced this many
        // labels without replaying the shelf.
        warehousePhysicalQuantity: printed.state.warehousePhysicalQuantity,
        labeledQuantityBefore: printed.state.labeledQuantity,
        unlabeledQuantityBefore: printed.state.unlabeledQuantity,
        reprintedCount: printed.reprintCount,
        materializedUnitCount: printed.createdCount,
      },
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'attachment; filename="norastock-inventory-labels.pdf"');
    res.setHeader('Content-Length', String(pdf.length));
    res.setHeader('X-Norastock-Label-Count', String(records.length));
    res.setHeader('X-Norastock-Materialized-Units', String(printed.createdCount));
    res.send(pdf);
  } catch (err) {
    if (err instanceof CustodyServiceError) {
      return res.status(err.statusCode).json({ error: err.message, code: err.code });
    }
    console.error('Custody group label generation error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to generate custody labels' });
  }
});

// ── POST /api/inventory/custody/handover — staff/warehouse -> practitioner (initiate) ──
router.post('/inventory/custody/handover', requireInventoryProPermission('inventory.handover.create'), async (req: AuthRequest, res: Response) => {
  const custodyRecordIds = parseIds(req.body);
  const toPractitionerUserId = req.body?.toPractitionerUserId ? String(req.body.toPractitionerUserId) : '';
  if (custodyRecordIds.length === 0) return res.status(400).json({ error: 'custodyRecordIds (array) is required', code: 'CUSTODY_RECORD_IDS_REQUIRED' });
  if (!toPractitionerUserId) return res.status(400).json({ error: 'toPractitionerUserId is required', code: 'CUSTODY_RECIPIENT_REQUIRED' });

  try {
    const results = await handoverToPractitioner({
      ...actorContext(req),
      custodyRecordIds,
      toPractitionerUserId,
      isOverride: req.body?.isOverride === true,
      overrideReason: req.body?.overrideReason ? String(req.body.overrideReason) : null,
      quantities: parseQuantities(req.body),
    });
    res.status(statusForBatch(results)).json({ results });
  } catch (err) {
    console.error('Custody handover error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to initiate handover' });
  }
});

// ── POST /api/inventory/custody/accept — practitioner confirms a handover ──
router.post('/inventory/custody/accept', requireInventoryProPermission('inventory.handover.receive'), async (req: AuthRequest, res: Response) => {
  const custodyRecordIds = parseIds(req.body);
  if (custodyRecordIds.length === 0) return res.status(400).json({ error: 'custodyRecordIds (array) is required', code: 'CUSTODY_RECORD_IDS_REQUIRED' });

  try {
    const results = await acceptHandover({ ...actorContext(req), custodyRecordIds });
    res.status(statusForBatch(results)).json({ results });
  } catch (err) {
    console.error('Custody accept error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to accept handover' });
  }
});

// ── POST /api/inventory/custody/return — holder initiates a return ─────────
router.post('/inventory/custody/return', requireInventoryProPermission('inventory.return.create'), async (req: AuthRequest, res: Response) => {
  const custodyRecordIds = parseIds(req.body);
  if (custodyRecordIds.length === 0) return res.status(400).json({ error: 'custodyRecordIds (array) is required', code: 'CUSTODY_RECORD_IDS_REQUIRED' });

  try {
    const results = await returnCustody({
      ...actorContext(req),
      custodyRecordIds,
      reason: req.body?.reason ? String(req.body.reason) : null,
      isOverride: req.body?.isOverride === true,
      overrideReason: req.body?.overrideReason ? String(req.body.overrideReason) : null,
    });
    res.status(statusForBatch(results)).json({ results });
  } catch (err) {
    console.error('Custody return error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to initiate return' });
  }
});

// ── POST /api/inventory/custody/return/receive — warehouse accepts the physical return ──
// Same service call as /return: returnCustody() derives which leg (initiate
// vs. receive) applies from the parcel's OWN current location, not from the
// route that was hit. The two routes exist only to gate different permissions.
router.post('/inventory/custody/return/receive', requireInventoryProPermission('inventory.return.receive'), async (req: AuthRequest, res: Response) => {
  const custodyRecordIds = parseIds(req.body);
  if (custodyRecordIds.length === 0) return res.status(400).json({ error: 'custodyRecordIds (array) is required', code: 'CUSTODY_RECORD_IDS_REQUIRED' });

  try {
    const results = await returnCustody({
      ...actorContext(req),
      custodyRecordIds,
      reason: req.body?.reason ? String(req.body.reason) : null,
      isOverride: req.body?.isOverride === true,
      overrideReason: req.body?.overrideReason ? String(req.body.overrideReason) : null,
    });
    res.status(statusForBatch(results)).json({ results });
  } catch (err) {
    console.error('Custody return receive error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to receive returned custody' });
  }
});

// ── POST /api/inventory/custody/consume — records OPAQUE external linkage ──
// NoraMedi validated patient/appointment/case/procedure references here against its own clinical registry. NoraStock never holds
// patient identity: the integrated product validates its references before calling and passes them through as opaque strings
// (subjectRef, externalSource, externalRefType, externalRefId, externalGroupRef, externalVisitRef — shape-checked, <= 200 chars).
router.post('/inventory/custody/consume', requireInventoryProPermission('inventory.consume'), async (req: AuthRequest, res: Response) => {
  const custodyRecordIds = parseIds(req.body);
  if (custodyRecordIds.length === 0) return res.status(400).json({ error: 'custodyRecordIds (array) is required', code: 'CUSTODY_RECORD_IDS_REQUIRED' });

  try {
    const ctx = actorContext(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const linkageIn: Record<string, unknown> = {};
    for (const field of LINKAGE_FIELDS) linkageIn[field] = body[field];
    // Shape only (string, <= 200 chars). A malformed reference is refused per parcel with CUSTODY_LINKAGE_INVALID before anything moves.
    const visibility = await checkConsumeLinkageVisibility(req.user!, ctx, linkageIn);
    if (!visibility.ok) {
      return res.status(207).json({ results: consumeLinkageRefusalResults(custodyRecordIds) });
    }
    const linkage = normalizeLinkageRefs(linkageIn);
    // Accounting review 2026-11 (M7): the LEDGER row's `externalSource` marks it as written by an integration and later authorizes
    // that integration to REVERSE it, so it is recorded only for an integration session and only for that integration's own
    // source. For every other caller the (opaque, informational) linkage is still stored on the custody EVENT for recall lookup,
    // but the ledger row carries no externalSource and cannot be reversed through the integration API.
    let actorIntegrationId: string | null = null;
    if (linkage.externalSource && req.user!.federated && req.user!.integrationId) {
      const client = await prisma.integrationClient.findUnique({ where: { id: req.user!.integrationId }, select: { id: true, kind: true } });
      if (client && linkage.externalSource === integrationSource(client)) actorIntegrationId = client.id;
    }
    const results = await consumeCustody({
      ...ctx,
      actorIntegrationId,
      custodyRecordIds,
      reason: req.body?.reason ? String(req.body.reason) : null,
      ...linkage,
      overrideReason: req.body?.overrideReason ? String(req.body.overrideReason) : null,
      // EPIC-05-PROD-REMEDIATION-BATCH-001 (Finding 2) — same optional
      // per-record partial-quantity map, same parsing contract, as
      // /transfer and /handover above; a missing/omitted entry stays a full
      // consume, byte-identical to before this field existed.
      quantities: parseQuantities(req.body),
    });
    res.status(statusForBatch(results)).json({ results });
  } catch (err) {
    console.error('Custody consume error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to consume custody' });
  }
});

// ── POST /api/inventory/custody/loss — staff flags lost/damaged (into the approval queue) ──
router.post('/inventory/custody/loss', requireInventoryProPermission('inventory.loss.write'), async (req: AuthRequest, res: Response) => {
  const custodyRecordIds = parseIds(req.body);
  const reason = req.body?.reason ? String(req.body.reason) : '';
  const type = req.body?.type === 'DAMAGED' ? 'DAMAGED' : 'LOST';
  if (custodyRecordIds.length === 0) return res.status(400).json({ error: 'custodyRecordIds (array) is required', code: 'CUSTODY_RECORD_IDS_REQUIRED' });
  if (!reason) return res.status(400).json({ error: 'reason is required', code: 'CUSTODY_REASON_REQUIRED' });

  try {
    const results = type === 'DAMAGED'
      ? await markDamaged({ ...actorContext(req), custodyRecordIds, reason })
      : await markLost({ ...actorContext(req), custodyRecordIds, reason });
    res.status(statusForBatch(results)).json({ results });
  } catch (err) {
    console.error('Custody loss report error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to report loss/damage' });
  }
});

// ── POST /api/inventory/custody/loss/approve — manager finalizes the write-off ──
router.post('/inventory/custody/loss/approve', requireInventoryProPermission('inventory.loss.approve'), async (req: AuthRequest, res: Response) => {
  const custodyRecordIds = parseIds(req.body);
  const reason = req.body?.reason ? String(req.body.reason) : '';
  if (custodyRecordIds.length === 0) return res.status(400).json({ error: 'custodyRecordIds (array) is required', code: 'CUSTODY_RECORD_IDS_REQUIRED' });
  if (!reason) return res.status(400).json({ error: 'reason is required', code: 'CUSTODY_REASON_REQUIRED' });

  try {
    const results = await approveLossReport({ ...actorContext(req), custodyRecordIds, reason });
    res.status(statusForBatch(results)).json({ results });
  } catch (err) {
    console.error('Custody loss approval error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to approve loss/damage report' });
  }
});

export default router;
