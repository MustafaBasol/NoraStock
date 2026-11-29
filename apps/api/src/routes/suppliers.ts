// Ported from NoraMedi server/src/routes/suppliers.ts @35fe2b53 — clinicId→siteId, requireProcurementPermission, logActivity→writeAuditLogInTx (same tx as the write).
/**
 * routes/suppliers.ts — US-05.4 supplier CRUD + payable ledger.
 *
 * Minimum EPIC-05 needs only: the site's list of suppliers it buys from,
 * and the running payable balance a purchase invoice chain creates against
 * one. This is deliberately NOT the wider expense-management/accounting
 * surface (categories, restricted-account visibility, manual entries) —
 * that stays EPIC-04's US-04.6. See schema.prisma's SupplierTransaction
 * doc-comment for the same boundary.
 *
 * Writes: 'inventory.supplier.manage'. Reads (including the ledger):
 * 'inventory.read' for the list/detail, 'inventory.cost.read' for the
 * ledger (it exposes amounts). Site is always taken from
 * req.inventoryContext, never a client-supplied siteId, per
 * requireProcurementPermission's tenant-resolution step.
 */

import express, { Response } from 'express';
import { Prisma } from '@prisma/client';
import prisma from '../db.js';
import { SCALE, sumExact } from '../lib/decimalMath.js';
import type { AuthRequest } from '../auth/types.js';
import { requireProcurementPermission, inventoryContext } from '../middleware/inventoryAuth.js';
import { getParam } from '../utils/helpers.js';
import { auditFromRequest, writeAuditLogInTx } from '../audit/auditLog.js';
import { safeErrorFields } from '../utils/safeError.js';
import {
  resolveSort,
  resolvePage,
  normalizeSearchTerm,
  type SortSpec,
} from '../services/inventory/listQuery.js';

const router = express.Router();

function isUniqueConstraintError(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002';
}

/**
 * EPIC-05-UX-CONV-002 — sortable columns for the supplier directory. Same
 * contract as the other inventory lists (services/inventory/listQuery.ts):
 * an unknown key falls back to name-ascending rather than erroring.
 */
const SUPPLIER_SORTS: ReadonlyArray<SortSpec<Prisma.SupplierOrderByWithRelationInput>> = [
  { key: 'name', build: (o) => [{ name: o }] },
  { key: 'contactName', build: (o) => [{ contactName: o }, { name: 'asc' }] },
  { key: 'paymentTermDays', build: (o) => [{ paymentTermDays: o }, { name: 'asc' }] },
  { key: 'createdAt', build: (o) => [{ createdAt: o }] },
];

const SUPPLIER_LIST_DEFAULT_LIMIT = 200;
const SUPPLIER_LIST_MAX_LIMIT = 500;

// ── GET /api/suppliers ───────────────────────────────────────────────────────
// The `search` param already existed and is what makes the supplier
// SEARCHABLE SELECT server-side rather than a client-side scan of every
// supplier the site has ever had. EPIC-05-UX-CONV-002 adds an `isActive`
// pass-through (unchanged semantics), sorting and bounded pagination, plus
// `X-Total-Count` — the response body is still a raw ARRAY, so every
// pre-existing consumer is untouched.
router.get('/suppliers', requireProcurementPermission('inventory.read'), async (req: AuthRequest, res: Response) => {
  const { siteId } = inventoryContext(req);
  const { search, isActive } = req.query;

  const where: any = { siteId };
  where.isActive = isActive !== undefined ? isActive === 'true' : true;
  const searchTerm = normalizeSearchTerm(search);
  if (searchTerm) {
    where.OR = [
      { name: { contains: searchTerm, mode: 'insensitive' } },
      { contactName: { contains: searchTerm, mode: 'insensitive' } },
      { taxNumber: { contains: searchTerm, mode: 'insensitive' } },
    ];
  }

  const { orderBy, appliedSort, appliedOrder } = resolveSort<Prisma.SupplierOrderByWithRelationInput>({
    sort: req.query.sort,
    order: req.query.order,
    specs: SUPPLIER_SORTS,
    defaultOrderBy: [{ name: 'asc' }],
    tiebreaker: { id: 'asc' },
  });

  const { limit, offset } = resolvePage({
    limit: req.query.limit,
    offset: req.query.offset,
    defaultLimit: SUPPLIER_LIST_DEFAULT_LIMIT,
    maxLimit: SUPPLIER_LIST_MAX_LIMIT,
  });

  try {
    const [total, suppliers] = await Promise.all([
      prisma.supplier.count({ where }),
      prisma.supplier.findMany({ where, orderBy, skip: offset, take: limit }),
    ]);
    res.setHeader('X-Total-Count', String(total));
    if (appliedSort) {
      res.setHeader('X-Applied-Sort', appliedSort);
      res.setHeader('X-Applied-Order', appliedOrder);
    }
    res.json(suppliers);
  } catch (err) {
    console.error('Suppliers list error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to fetch suppliers' });
  }
});

// ── GET /api/suppliers/:id ───────────────────────────────────────────────────
router.get('/suppliers/:id', requireProcurementPermission('inventory.read'), async (req: AuthRequest, res: Response) => {
  const { siteId } = inventoryContext(req);
  const id = getParam(req, 'id');

  try {
    const supplier = await prisma.supplier.findFirst({ where: { id, siteId } });
    if (!supplier) return res.status(404).json({ error: 'Supplier not found', code: 'SUPPLIER_NOT_FOUND' });
    res.json(supplier);
  } catch (err) {
    console.error('Supplier get error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to fetch supplier' });
  }
});

// ── POST /api/suppliers ──────────────────────────────────────────────────────
router.post('/suppliers', requireProcurementPermission('inventory.supplier.manage'), async (req: AuthRequest, res: Response) => {
  const { siteId, organizationId } = inventoryContext(req);
  const { name, taxNumber, taxOffice, contactName, phone, email, address, paymentTermDays, notes } = req.body;

  if (!name || !String(name).trim()) {
    return res.status(400).json({ error: 'name is required', code: 'SUPPLIER_NAME_REQUIRED' });
  }
  if (paymentTermDays != null && (!Number.isFinite(Number(paymentTermDays)) || Number(paymentTermDays) < 0)) {
    return res.status(400).json({ error: 'paymentTermDays must be a non-negative number', code: 'SUPPLIER_PAYMENT_TERM_INVALID' });
  }

  try {
    const supplier = await prisma.$transaction(async (tx) => {
      const created = await tx.supplier.create({
        data: {
          siteId,
          name: String(name).trim(),
          taxNumber: taxNumber ? String(taxNumber) : null,
          taxOffice: taxOffice ? String(taxOffice) : null,
          contactName: contactName ? String(contactName) : null,
          phone: phone ? String(phone) : null,
          email: email ? String(email) : null,
          address: address ? String(address) : null,
          paymentTermDays: paymentTermDays != null ? Number(paymentTermDays) : null,
          notes: notes ? String(notes) : null,
        },
      });
      await writeAuditLogInTx(tx, { ...auditFromRequest(req), organizationId, siteId, action: 'supplier.create', entityType: 'supplier', entityId: created.id, metadata: { name: created.name } });
      return created;
    });

    res.status(201).json(supplier);
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      return res.status(409).json({ error: 'A supplier with this name already exists for this site', code: 'SUPPLIER_NAME_DUPLICATE' });
    }
    console.error('Supplier create error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to create supplier' });
  }
});

// ── PUT /api/suppliers/:id ───────────────────────────────────────────────────
router.put('/suppliers/:id', requireProcurementPermission('inventory.supplier.manage'), async (req: AuthRequest, res: Response) => {
  const { siteId, organizationId } = inventoryContext(req);
  const id = getParam(req, 'id');
  const { name, taxNumber, taxOffice, contactName, phone, email, address, paymentTermDays, notes, isActive } = req.body;

  if (paymentTermDays != null && (!Number.isFinite(Number(paymentTermDays)) || Number(paymentTermDays) < 0)) {
    return res.status(400).json({ error: 'paymentTermDays must be a non-negative number', code: 'SUPPLIER_PAYMENT_TERM_INVALID' });
  }

  try {
    const existing = await prisma.supplier.findFirst({ where: { id, siteId } });
    if (!existing) return res.status(404).json({ error: 'Supplier not found', code: 'SUPPLIER_NOT_FOUND' });

    const updated = await prisma.$transaction(async (tx) => {
      const row = await tx.supplier.update({
        where: { id },
        data: {
          ...(name != null && { name: String(name).trim() }),
          ...(taxNumber !== undefined && { taxNumber: taxNumber ? String(taxNumber) : null }),
          ...(taxOffice !== undefined && { taxOffice: taxOffice ? String(taxOffice) : null }),
          ...(contactName !== undefined && { contactName: contactName ? String(contactName) : null }),
          ...(phone !== undefined && { phone: phone ? String(phone) : null }),
          ...(email !== undefined && { email: email ? String(email) : null }),
          ...(address !== undefined && { address: address ? String(address) : null }),
          ...(paymentTermDays !== undefined && { paymentTermDays: paymentTermDays != null ? Number(paymentTermDays) : null }),
          ...(notes !== undefined && { notes: notes ? String(notes) : null }),
          // Deactivate rather than delete — a supplier referenced by an
          // invoice must never vanish. There is deliberately no DELETE route.
          ...(isActive != null && { isActive: Boolean(isActive) }),
        },
      });
      await writeAuditLogInTx(tx, { ...auditFromRequest(req), organizationId, siteId, action: 'supplier.update', entityType: 'supplier', entityId: id, metadata: { name: row.name } });
      return row;
    });

    res.json(updated);
  } catch (err) {
    if (isUniqueConstraintError(err)) {
      return res.status(409).json({ error: 'A supplier with this name already exists for this site', code: 'SUPPLIER_NAME_DUPLICATE' });
    }
    console.error('Supplier update error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to update supplier' });
  }
});

// ── GET /api/suppliers/:id/ledger ────────────────────────────────────────────
// Running payable balance: sum(debit) - sum(credit), plus the transaction list.
router.get('/suppliers/:id/ledger', requireProcurementPermission('inventory.cost.read'), async (req: AuthRequest, res: Response) => {
  const { siteId } = inventoryContext(req);
  const id = getParam(req, 'id');
  const limit = Math.min(Number(req.query.limit) || 100, 500);

  try {
    const supplier = await prisma.supplier.findFirst({ where: { id, siteId } });
    if (!supplier) return res.status(404).json({ error: 'Supplier not found', code: 'SUPPLIER_NOT_FOUND' });

    const transactions = await prisma.supplierTransaction.findMany({
      where: { siteId, supplierId: id },
      orderBy: { createdAt: 'asc' },
    });

    // Exact cent arithmetic (NUMERIC(18,2) ledger): no float accumulation.
    const balance = sumExact(
      transactions.map((t) => (t.type === 'debit' ? t.amount : -t.amount)),
      SCALE.money,
    );

    res.json({
      supplier,
      balance,
      transactions: transactions.slice(-limit).reverse(),
    });
  } catch (err) {
    console.error('Supplier ledger error:', safeErrorFields(err));
    res.status(500).json({ error: 'Failed to fetch supplier ledger' });
  }
});

export default router;
