// Ported from NoraMedi server/src/routes/inventoryScan.ts @35fe2b53 — requireInventoryProPermission (inventory.pro), siteId from inventoryContext, logActivity→writeAuditLog.
import express, { Response } from 'express';
import { Prisma } from '@prisma/client';
import prisma from '../db.js';
import type { AuthRequest } from '../auth/types.js';
import { requireInventoryProPermission, inventoryContext } from '../middleware/inventoryAuth.js';
import { resolveScan, resolveScanBatch, HIBC_PRODUCT_ID_SCHEME, hibcProductIdValue } from '../services/inventory/scanResolver.js';
import { normalizeGtin, currentGs1ReferenceYear } from '../services/inventory/gs1.js';
import { parseHibc } from '../services/inventory/hibc.js';
import { writeAuditLog } from '../audit/auditLog.js';
import { logger } from '../logger.js';
import { safeErrorFields } from '../utils/safeError.js';

const router = express.Router();

// ── POST /api/inventory/scan/resolve ────────────────────────────────────────
// Serves BOTH the phone-camera scanner and a USB/Bluetooth keyboard-wedge
// scanner (which just types the code and sends Enter) — the transport is the
// frontend's concern; this endpoint only ever sees a resolved string.
router.post('/inventory/scan/resolve', requireInventoryProPermission('inventory.scan'), async (req: AuthRequest, res: Response) => {
  const { siteId, organizationId } = inventoryContext(req);
  const code = req.body?.code;
  if (typeof code !== 'string' || !code.trim()) {
    return res.status(400).json({ error: 'code is required' });
  }

  try {
    const match = await resolveScan(siteId, code);
    res.json(match);
  } catch (err) {
    logger.error(safeErrorFields(err), 'Scan resolve error');
    res.status(500).json({ error: 'Failed to resolve scanned code' });
  }
});

// ── POST /api/inventory/scan/batch-resolve ──────────────────────────────────
// For rapid sequential scanning: many codes in one call. A miss on one code
// never fails the whole request — each code gets its own result, `not_found`
// included, so the caller can keep the good scans and re-prompt for the rest.
router.post('/inventory/scan/batch-resolve', requireInventoryProPermission('inventory.scan'), async (req: AuthRequest, res: Response) => {
  const { siteId, organizationId } = inventoryContext(req);
  const codes = req.body?.codes;
  if (!Array.isArray(codes) || codes.length === 0) {
    return res.status(400).json({ error: 'codes (non-empty array) is required' });
  }
  if (codes.some((c) => typeof c !== 'string')) {
    return res.status(400).json({ error: 'codes must be an array of strings' });
  }

  try {
    const results = await resolveScanBatch(siteId, codes as string[]);
    res.json({ results });
  } catch (err) {
    logger.error(safeErrorFields(err), 'Scan batch-resolve error');
    res.status(500).json({ error: 'Failed to resolve scanned codes' });
  }
});

// ── POST /api/inventory/scan/gtin-mappings ──────────────────────────────────
// EPIC-05-GS1-UDI-001 — bind a scanned GTIN to an EXISTING product in the
// caller's own site, so the next scan of that package resolves by itself.
//
// PERMISSION: 'inventory.product.manage', deliberately NOT 'inventory.scan'.
// Scanning is a read; claiming what a package IS is a catalog write that
// every later receipt, consumption and traceability record inherits. The two
// must not be reachable with one permission — WAREHOUSE_STAFF, PRACTITIONER,
// ASSISTANT and FRONT_DESK all hold 'inventory.scan' and none of them holds
// 'inventory.product.manage' (utils/inventoryPermissions.ts). Enforced here,
// on the backend: hiding the button is not a control.
//
// This route MAPS ONLY. It never creates a product — product creation stays on
// the pre-existing POST /inventory contract (which now accepts an optional
// `gtin`), so there is exactly one place where an InventoryItem is born and
// this task adds no second creation path.
//
// NOTHING IS INFERRED. There is no lookup against an external GS1/ÜTS/UDI
// catalog, no fuzzy name match and no AI: the operator names the item, or the
// GTIN stays unmapped. See the evidence document for the deferred
// external-catalog opportunity this deliberately stops short of.
router.post('/inventory/scan/gtin-mappings', requireInventoryProPermission('inventory.product.manage'), async (req: AuthRequest, res: Response) => {
  const { siteId, organizationId } = inventoryContext(req);
  const userId = req.user!.id;

  const gtin = normalizeGtin(req.body?.gtin);
  if (!gtin) {
    return res.status(400).json({
      error: 'gtin must be a valid GTIN-8/12/13/14 with a correct check digit',
      code: 'INVENTORY_GTIN_INVALID',
    });
  }
  const itemId = typeof req.body?.itemId === 'string' ? req.body.itemId.trim() : '';
  if (!itemId) {
    return res.status(400).json({ error: 'itemId is required', code: 'INVENTORY_GTIN_MAPPING_ITEM_REQUIRED' });
  }

  try {
    // Scoped by siteId, so an itemId belonging to another tenant is a 404
    // here and never reveals that the row exists at all.
    const item = await prisma.inventoryItem.findFirst({
      where: { id: itemId, siteId },
      select: { id: true, name: true, gtin: true },
    });
    if (!item) return res.status(404).json({ error: 'Item not found' });

    // Re-mapping the same pair is a no-op, not an error: a retried request (or
    // a double-tapped button) must converge, not 409.
    if (item.gtin === gtin) {
      return res.json({ item: { id: item.id, name: item.name, gtin }, alreadyMapped: true });
    }
    // Silently REPLACING a different GTIN would rewrite a product's identity
    // from a scan screen. Refuse and make the operator do it deliberately
    // through the item form.
    if (item.gtin) {
      return res.status(409).json({
        error: 'This product is already mapped to a different GTIN',
        code: 'INVENTORY_ITEM_GTIN_CONFLICT',
      });
    }

    const updated = await prisma.inventoryItem.update({
      where: { id: item.id },
      data: { gtin },
      select: { id: true, name: true, gtin: true },
    });

    await writeAuditLog({
      organizationId,
      siteId,
      actorUserId: userId,
      action: 'inventory_item_identity_mapped',
      entityType: 'inventory_item',
      entityId: updated.id,
      metadata: { description: `GTIN mapped: ${gtin} -> ${updated.name}` },
    });

    return res.json({ item: updated, alreadyMapped: false });
  } catch (err) {
    // @@unique([siteId, gtin]) — another product in THIS site already owns
    // the GTIN. The DB is the authority, not a pre-read: two concurrent
    // mappings would both pass a check-then-write.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return res.status(409).json({
        error: 'Another product in this site is already mapped to this GTIN',
        code: 'INVENTORY_GTIN_ALREADY_MAPPED',
      });
    }
    logger.error(safeErrorFields(err), 'Scan GTIN mapping error');
    return res.status(500).json({ error: 'Failed to map GTIN' });
  }
});

// ── POST /api/inventory/scan/hibc-mappings ──────────────────────────────────
// EPIC-05-AIDC-001F — the HIBC sibling of /scan/gtin-mappings: bind a decoded
// HIBC product identity (LIC+PCN+unit-of-measure) to an EXISTING product in
// the caller's own site, so the next scan of that package resolves by
// itself. Same permission split, same "map-only, never create" boundary, same
// "nothing inferred" rule as the GTIN route above — see its header, unchanged
// here.
//
// The identity is RE-DECODED SERVER-SIDE from `rawCode` (never trusted as a
// client-assembled lic/pcn/unitOfMeasure triple) — mirrors `normalizeGtin`
// re-validating `req.body.gtin` above, and is what keeps `productIdValue`
// always exactly what hibc.ts itself would derive from a real scan, never an
// operator- or attacker-fabricated LIC/PCN shape.
router.post('/inventory/scan/hibc-mappings', requireInventoryProPermission('inventory.product.manage'), async (req: AuthRequest, res: Response) => {
  const { siteId, organizationId } = inventoryContext(req);
  const userId = req.user!.id;

  const rawCode = typeof req.body?.rawCode === 'string' ? req.body.rawCode : '';
  const decoded = parseHibc(rawCode, { referenceYear: currentGs1ReferenceYear() });
  if (decoded.status !== 'decoded') {
    return res.status(400).json({
      error: 'rawCode must be a fully decodable HIBC message',
      code: 'INVENTORY_HIBC_INVALID',
    });
  }
  const productIdValue = hibcProductIdValue(decoded.fields);

  const itemId = typeof req.body?.itemId === 'string' ? req.body.itemId.trim() : '';
  if (!itemId) {
    return res.status(400).json({ error: 'itemId is required', code: 'INVENTORY_HIBC_MAPPING_ITEM_REQUIRED' });
  }

  try {
    // Scoped by siteId, so an itemId belonging to another tenant is a 404
    // here and never reveals that the row exists at all.
    const item = await prisma.inventoryItem.findFirst({
      where: { id: itemId, siteId },
      select: { id: true, name: true, productIdScheme: true, productIdValue: true },
    });
    if (!item) return res.status(404).json({ error: 'Item not found' });

    // Re-mapping the same identity is a no-op, not an error — mirrors the
    // GTIN route's own idempotency for a retried/double-tapped request.
    if (item.productIdScheme === HIBC_PRODUCT_ID_SCHEME && item.productIdValue === productIdValue) {
      return res.json({
        item: { id: item.id, name: item.name, productIdScheme: item.productIdScheme, productIdValue: item.productIdValue },
        alreadyMapped: true,
      });
    }
    // Silently REPLACING a different existing identity would rewrite a
    // product's identity from a scan screen — refuse, same as the GTIN route.
    if (item.productIdScheme || item.productIdValue) {
      return res.status(409).json({
        error: 'This product is already mapped to a different product identity',
        code: 'INVENTORY_ITEM_PRODUCT_ID_CONFLICT',
      });
    }

    const updated = await prisma.inventoryItem.update({
      where: { id: item.id },
      data: { productIdScheme: HIBC_PRODUCT_ID_SCHEME, productIdValue },
      select: { id: true, name: true, productIdScheme: true, productIdValue: true },
    });

    await writeAuditLog({
      organizationId,
      siteId,
      actorUserId: userId,
      action: 'inventory_item_identity_mapped',
      entityType: 'inventory_item',
      entityId: updated.id,
      metadata: { description: `HIBC identity mapped: ${productIdValue} -> ${updated.name}` },
    });

    return res.json({ item: updated, alreadyMapped: false });
  } catch (err) {
    // @@unique([siteId, productIdScheme, productIdValue]) — another product
    // in THIS site already owns this identity. The DB is the authority, not
    // a pre-read: two concurrent mappings would both pass a check-then-write.
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return res.status(409).json({
        error: 'Another product in this site is already mapped to this HIBC identity',
        code: 'INVENTORY_HIBC_ALREADY_MAPPED',
      });
    }
    logger.error(safeErrorFields(err), 'Scan HIBC mapping error');
    return res.status(500).json({ error: 'Failed to map HIBC identity' });
  }
});

export default router;
