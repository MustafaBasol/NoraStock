// Ported from NoraMedi server/src/routes/inventoryImport.ts @35fe2b53 — requireInventoryProPermission (inventory.pro), siteId/organizationId from inventoryContext, excelImport from services/inventory (exceljs).
/**
 * inventoryImport.ts — EPIC-05-IMP-001 site-facing stock Excel import,
 * extended to GS1/UDI traceability by EPIC-05-GS1-UDI-002.
 *
 * GET  /api/inventory/import/template  → .xlsx şablon indir
 * POST /api/inventory/import/preview   → doğrulama önizleme (DB yazma yok)
 * POST /api/inventory/import/confirm   → geçerli satırları içe aktar
 *
 * Every route is gated with requireInventoryProPermission('inventory.product.manage'),
 * which composes tenant resolution + module entitlement + role permission (see
 * middleware/inventoryAuth.ts) and populates req.inventoryContext. The target
 * site ALWAYS comes from inventoryContext(req).siteId — never from the
 * workbook — matching EPIC05_IMPLEMENTATION_CONTRACT.md §1 invariant #3.
 * 'inventory.product.manage' is held by OWNER/ORG_ADMIN/SITE_MANAGER/
 * WAREHOUSE_MANAGER only (permissions/inventoryPermissions.ts) — WAREHOUSE_STAFF and
 * every other reader is excluded, per this task's requirement that import
 * rights not be handed to every inventory reader.
 *
 * EPIC-05-GS1-UDI-002 note on the DB snapshot the validator sees: BOTH queries
 * below are pinned to that one resolved siteId. Product matching is a pure
 * function over the rows those queries return, so there is no query for a
 * caller to widen and no way for a GTIN — a globally-standard product CODE —
 * to reach another site's private stock record. The batch query is
 * additionally narrowed to the item ids this workbook could actually match,
 * so the parcel-duplicate check never loads a site's whole batch history.
 */

import express, { Response, NextFunction } from 'express';
import multer from 'multer';
import prisma from '../db.js';
import type { AuthRequest } from '../auth/types.js';
import { requireInventoryProPermission, inventoryContext } from '../middleware/inventoryAuth.js';
import { MAX_IMPORT_ROWS, MAX_FILE_SIZE_BYTES, parseExcelFile, sendSpreadsheetRejection } from '../services/inventory/excelImport.js';
import { safeErrorFields } from '../utils/safeError.js';
import { logger } from '../logger.js';
import {
  buildInventoryImportTemplate,
  validateInventoryImportRows,
  collectImportMatchCandidateItemIds,
  executeInventoryImportRow,
  importRowErrorMessage,
  logInventoryImportActivity,
  InventoryImportRowResult,
} from '../services/inventory/inventoryImport.js';

const router = express.Router();

// ── Multer: bellek içi (geçici dosya saklanmaz) ───────────────────────────────
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_FILE_SIZE_BYTES },
  fileFilter: (_req, file, cb) => {
    const ok =
      file.mimetype === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
      file.originalname.toLowerCase().endsWith('.xlsx');
    if (ok) {
      cb(null, true);
    } else {
      cb(new Error('INVALID_FILE_TYPE'));
    }
  },
});

function handleExcelUpload(req: AuthRequest, res: Response, next: NextFunction) {
  upload.single('file')(req as any, res as any, (err: any) => {
    if (!err) return next();
    if (err?.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ error: 'Dosya 5 MB sınırını aşıyor' });
    }
    if (err?.message === 'INVALID_FILE_TYPE') {
      return res.status(400).json({ error: 'Yalnızca .xlsx dosyaları kabul edilir' });
    }
    return res.status(400).json({ error: 'Dosya yükleme hatası' });
  });
}

const IMPORT_HEADERS = ['name', 'category', 'unit'];

/**
 * The site snapshot the pure validator runs against.
 *
 * Two site-pinned queries, in order: every product in the site, then the
 * parcels of ONLY the products this workbook could match. The second query's
 * `itemId: { in: [...] }` is derived from the workbook's own identity columns
 * via the same normalizers the validator uses, so it stays bounded by
 * MAX_IMPORT_ROWS rather than by how much stock history the site has.
 */
async function loadImportSnapshot(siteId: string, rows: Record<string, string>[]) {
  const items = await prisma.inventoryItem.findMany({
    where: { siteId },
    select: { id: true, name: true, barcode: true, gtin: true, trackingType: true },
  });

  const candidateItemIds = collectImportMatchCandidateItemIds(rows, items);
  const batches =
    candidateItemIds.length === 0
      ? []
      : await prisma.inventoryBatch.findMany({
          where: { siteId, itemId: { in: candidateItemIds } },
          select: { itemId: true, lotNo: true, serialNo: true, manufactureDate: true, expiryDate: true },
        });

  return { items, batches };
}

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/inventory/import/template
// ─────────────────────────────────────────────────────────────────────────────
router.get(
  '/inventory/import/template',
  requireInventoryProPermission('inventory.product.manage'),
  async (_req: AuthRequest, res: Response) => {
    try {
      const buf = await buildInventoryImportTemplate();
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', 'attachment; filename="stok-import-sablonu.xlsx"');
      res.send(buf);
    } catch (err: any) {
      logger.error(safeErrorFields(err), '[inventory/import/template]');
      res.status(500).json({ error: 'Şablon oluşturulamadı' });
    }
  },
);

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/inventory/import/preview — zero database writes
// ─────────────────────────────────────────────────────────────────────────────
router.post(
  '/inventory/import/preview',
  requireInventoryProPermission('inventory.product.manage'),
  handleExcelUpload,
  async (req: AuthRequest, res: Response) => {
    const file = (req as any).file as Express.Multer.File | undefined;
    if (!file) return res.status(400).json({ error: 'Dosya yüklenmedi' });

    const { siteId } = inventoryContext(req);

    try {
      const { rows } = await parseExcelFile(file.buffer, IMPORT_HEADERS);
      if (rows.length === 0) return res.status(400).json({ error: 'Dosyada satır bulunamadı' });
      if (rows.length > MAX_IMPORT_ROWS) {
        return res.status(400).json({ error: `En fazla ${MAX_IMPORT_ROWS} satır içe aktarılabilir` });
      }

      const snapshot = await loadImportSnapshot(siteId, rows);
      const results = validateInventoryImportRows(rows, snapshot.items, snapshot.batches);

      const validCount = results.filter((r) => r.status === 'valid').length;
      const invalidCount = results.filter((r) => r.status === 'invalid').length;

      res.json({
        totalRows: rows.length,
        validRows: validCount,
        invalidRows: invalidCount,
        rows: results,
      });
    } catch (err: any) {
      if (sendSpreadsheetRejection(res, err)) return;
      logger.error(safeErrorFields(err), '[inventory/import/preview]');
      res.status(500).json({ error: 'Dosya işlenemedi' });
    }
  },
);

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/inventory/import/confirm
// ─────────────────────────────────────────────────────────────────────────────
router.post(
  '/inventory/import/confirm',
  requireInventoryProPermission('inventory.product.manage'),
  handleExcelUpload,
  async (req: AuthRequest, res: Response) => {
    const file = (req as any).file as Express.Multer.File | undefined;
    if (!file) return res.status(400).json({ error: 'Dosya yüklenmedi' });

    const user = req.user!;
    const { siteId, organizationId } = inventoryContext(req);

    try {
      const { rows } = await parseExcelFile(file.buffer, IMPORT_HEADERS);
      if (rows.length === 0) return res.status(400).json({ error: 'Dosyada satır bulunamadı' });
      if (rows.length > MAX_IMPORT_ROWS) {
        return res.status(400).json({ error: `En fazla ${MAX_IMPORT_ROWS} satır içe aktarılabilir` });
      }

      // Re-validate server-side against the current DB state — never trust the
      // client's earlier preview response (matches patients/import-confirm).
      const snapshot = await loadImportSnapshot(siteId, rows);
      const results = validateInventoryImportRows(rows, snapshot.items, snapshot.batches);

      const validRows = results.filter(
        (r): r is Extract<InventoryImportRowResult, { status: 'valid' }> => r.status === 'valid',
      );
      const skippedRows: { rowNumber: number; status: 'invalid'; errors: string[] }[] = results.filter(
        (r): r is Extract<InventoryImportRowResult, { status: 'invalid' }> => r.status === 'invalid',
      );

      const created: { rowNumber: number; id: string; name: string; action: string }[] = [];
      /**
       * Row number -> the product that row actually created. This is what lets
       * a second lot row of a NEW product attach to the product the first row
       * made instead of creating a duplicate master.
       */
      const createdItemIdByRow = new Map<number, string>();

      // Per-row execution — one bad row (e.g. a race against a concurrent
      // create of the same GTIN) is skipped and reported, not a rollback of
      // the whole batch. Each row's own writes are still atomic
      // (executeInventoryImportRow wraps them in one prisma.$transaction).
      // Rows are applied IN ORDER, which the pendingRow references require.
      for (const row of validRows) {
        try {
          const outcome = await executeInventoryImportRow({
            siteId,
            organizationId,
            actorUserId: user.id,
            data: row.data,
            resolveCreatedItemId: (rowNumber) => createdItemIdByRow.get(rowNumber),
          });

          if (outcome.skipped) {
            skippedRows.push({
              rowNumber: row.rowNumber,
              status: 'invalid',
              errors: ['Bu parti zaten kayıtlı — satır atlandı (SKIP_DUPLICATE)'],
            });
            continue;
          }

          if (outcome.createdProduct && outcome.itemId) {
            createdItemIdByRow.set(row.rowNumber, outcome.itemId);
          }
          created.push({
            rowNumber: row.rowNumber,
            id: outcome.itemId ?? '',
            name: outcome.itemName,
            action: row.data.action,
          });
        } catch (rowErr: any) {
          logger.error({ ...safeErrorFields(rowErr), siteId, rowNumber: row.rowNumber }, '[inventory/import/confirm] row failed');
          skippedRows.push({
            rowNumber: row.rowNumber,
            status: 'invalid',
            errors: [importRowErrorMessage(rowErr)],
          });
        }
      }

      await logInventoryImportActivity({
        siteId,
        organizationId,
        userId: user.id,
        imported: created.length,
        skipped: skippedRows.length,
      });

      res.json({
        imported: created.length,
        skipped: skippedRows.length,
        createdItems: created,
        skippedRows,
      });
    } catch (err: any) {
      if (sendSpreadsheetRejection(res, err)) return;
      logger.error(safeErrorFields(err), '[inventory/import/confirm]');
      res.status(500).json({ error: 'İçe aktarma başarısız' });
    }
  },
);

export default router;
