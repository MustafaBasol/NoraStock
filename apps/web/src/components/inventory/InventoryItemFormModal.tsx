/**
 * InventoryItemFormModal.tsx — EPIC-05-UX-CONV-002.
 *
 * The create/edit form for one InventoryItem. It is UNCHANGED from the copy
 * that lived inside pages/Inventory.tsx (same fields, same validation, same
 * payload, same tracking-mode rules); only its address changed.
 *
 * ── WHY IT MOVED ─────────────────────────────────────────────────────────
 * The Pro dashboard's "Yeni Stok Kalemi" quick action used to be a LINK to
 * `/inventory?action=new-item`, which meant one click both navigated away
 * from the Overview AND opened a modal on the page it landed on — and closing
 * that modal left the user somewhere they never asked to be. A modal action
 * must open a modal; that requires the modal to be mountable from more than
 * one page, which requires it to live outside any one of them.
 *
 * The `?action=new-item` deep link still works and is still consumed and
 * stripped by pages/Inventory.tsx: it remains the handoff the scan
 * workspace's "unknown barcode" result uses (with `?barcode=`), which really
 * IS a navigation. Only the dashboard stopped using it.
 *
 * ── EPIC-05-GS1-UDI-001-R5 ────────────────────────────────────────────────
 * The unknown-GTIN "Yeni Ürün Oluştur" exit now mounts this modal IN PLACE on
 * ScanWorkspace (no `?action=new-item` navigation — see that page's own
 * `gs1CreateRowKey`), so it can pass the two things a navigation would drop:
 *
 *   - `gs1PackageContext`: the SAME parsed GS1 package the scan already
 *     decoded, shown read-only via Gs1PackageDetails so the operator can
 *     compare it against the physical box. Lot, dates and serial are never
 *     read into `form` or sent as top-level create fields — the architecture
 *     boundary (product identity vs. stock-instance identity) stays intact.
 *   - the product-name default: when creating (not editing) from this flow,
 *     "Malzeme Adı" starts equal to `prefillGtin`, exactly like the GTIN
 *     field. This is a deterministic UI default, never inferred — the
 *     operator is free to keep it, extend it, or replace it outright.
 *
 * ── EPIC-05-GS1-UDI-002-R2 ────────────────────────────────────────────────
 * Production found that R5's read-only panel above was the ONLY thing this
 * modal did with `gs1PackageContext`: the tracking type still started at
 * QUANTITY and the opening-stock section (added by the base
 * EPIC-05-GS1-UDI-002 task, see `openingStockTraceability.ts`) still started
 * empty, so a scanned lot/manufacture/expiry/serial had to be RETYPED by hand
 * from the panel right above it — the exact manual-re-entry this whole
 * feature exists to avoid. `form.trackingType` and `openingStock` (below) now
 * seed their initial values from the same `gs1PackageContext` via
 * `inferGs1TrackingType`/`seedOpeningStockFromGs1`
 * (openingStockTraceability.ts). Both remain DEFAULTS, computed once at
 * mount from the initial `useState` value (never an effect re-applying them
 * on every render) — the operator may still change the tracking type or edit
 * any seeded field, and doing so is never reverted. Opening QUANTITY is
 * deliberately never seeded: the package identifies the parcel, not how many
 * physical units arrived.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { X } from 'lucide-react';
import { supplierService, inventoryBatchService } from '../../services/api';
import ItemBatchesModal from './ItemBatchesModal';
import ProductStatusSection from './ProductStatusSection';
import { isCoherentUnitConfiguration, type InventoryUnitLite } from '../../pages/inventoryUnitHelpers';
import { isQuantityPrecisionValid, quantityInputStep, resolveQuantityPrecision } from './quantityPrecision';
import {
  CATEGORY_KEYS,
  UNIT_KEYS,
  TRACKING_TYPE_KEYS,
  translateApiError,
  type InventoryItem,
} from './inventoryItemShared';
import {
  EMPTY_OPENING_STOCK,
  buildOpeningStockPayload,
  openingStockFields,
  inferGs1TrackingType,
  seedOpeningStockFromGs1,
  inferHibcTrackingType,
  seedOpeningStockFromHibc,
  type OpeningStockFormValues,
  type OpeningTrackingType,
} from './openingStockTraceability';
import Gs1PackageDetails from './Gs1PackageDetails';
import HibcPackageDetails from './HibcPackageDetails';
import SearchableSelect, { type SearchableOption } from './SearchableSelect';
import SupplierFormModal, { type SupplierForm } from './SupplierFormModal';
import type { Gs1Parsed, HibcParsed, SupplierDto } from './inventoryApiTypes';

/** Options page size for the supplier typeahead — matches PurchaseInvoiceFormModal's OPTION_PAGE_SIZE. */
const SUPPLIER_OPTION_PAGE_SIZE = 20;

const EMPTY_ITEM = {
  name: '',
  category: 'consumable',
  unit: 'piece',
  currentStock: 0,
  minimumStock: 0,
  unitCost: '',
  supplier: '',
  barcode: '',
  gtin: '',
  notes: '',
  purchaseUnitId: '',
  consumptionUnitId: '',
  conversionFactor: '',
  trackingType: 'QUANTITY',
};

function ItemFormModal({
  initial,
  units,
  onSave,
  onClose,
  prefillBarcode,
  prefillGtin,
  prefillName,
  gs1PackageContext,
  hibcPackageContext,
  canCreateSupplier = false,
  onChangeStatus,
}: {
  initial?: InventoryItem | null;
  units: InventoryUnitLite[];
  onSave: (data: any) => Promise<void>;
  onClose: () => void;
  /**
   * EPIC-05-UX-CONV-001 — Aktif <-> Pasif for the product being EDITED. Passed only by a
   * caller whose role may manage products in this item's own clinic; when absent the
   * "Ürün Durumu" section is a read-only status line. Ignored when creating.
   */
  onChangeStatus?: (nextActive: boolean) => Promise<void>;
  /** EPIC-05-UX-CONV-001C-R1: the code from an "unknown barcode" scan result, carried into a brand-new item's barcode field. Ignored when editing an existing item. */
  prefillBarcode?: string;
  /**
   * EPIC-05-GS1-UDI-001: the canonical GTIN-14 from an "GTIN tanımlı değil"
   * scan result, carried into a brand-new item so the product is mapped from
   * birth and the operator never retypes a 14-digit number. Kept SEPARATE from
   * prefillBarcode — a GTIN and the legacy free-text barcode are different
   * fields with different meanings, and conflating them is exactly what the
   * dedicated column exists to avoid. Ignored when editing an existing item.
   *
   * NOT scan-exclusive: `pages/Inventory.tsx` also sets this from its own
   * `?action=new-item&gtin=` deep link (a plain, non-continuation entry
   * point). It ONLY ever prefills the `gtin` field itself — it does NOT, on
   * its own, default the product name. See `prefillName` below for that.
   */
  prefillGtin?: string;
  /**
   * EPIC-05-GS1-UDI-001-R5 — an EXPLICIT, separate default for "Malzeme Adı"
   * when creating a new item. Deliberately its own prop rather than being
   * inferred from `prefillGtin`: `prefillGtin` alone is not scan-exclusive
   * (see its own doc comment), so folding the name-default policy into it
   * would have silently widened "default the name to the GTIN" onto every
   * `prefillGtin` caller, including `pages/Inventory.tsx`'s plain
   * `?action=new-item&gtin=` deep link, which this task never asked to
   * change. Only `ScanWorkspace.tsx`'s in-place unknown-GTIN continuation
   * flow passes this (as the same canonical GTIN it passes to
   * `prefillGtin`). Ignored when editing an existing item; fully editable
   * from the first keystroke, never re-applied or reverted.
   */
  prefillName?: string;
  /**
   * EPIC-05-GS1-UDI-001-R5 — the parsed GS1 package (GTIN/lot/manufacture/
   * expiry/serial) the unknown-GTIN scan already decoded, shown read-only so
   * the operator can create the product without losing sight of the physical
   * package they are holding. Never merged into `form`, never sent as a
   * top-level create field — lot/date/serial belong to the batch the caller
   * receives, not to the item itself. `undefined`/`null` renders nothing
   * (every other entry into this modal — edit, the plain-barcode flow, the
   * dashboard quick action).
   *
   * EPIC-05-GS1-UDI-002-R2 — ALSO seeds the tracking-type default and the
   * opening-stock section's initial values (see `inferGs1TrackingType` /
   * `seedOpeningStockFromGs1`, both below): those go into the OPENING BATCH
   * the operator is about to receive, under `openingBatch` on submit — never
   * onto `form`/the item, so the ownership boundary this prop's original
   * contract describes is unchanged, only widened from "read-only display"
   * to "read-only display + parcel defaults".
   */
  gs1PackageContext?: Gs1Parsed | null;
  /**
   * EPIC-05-AIDC-001F-R2 — the HIBC sibling of `gs1PackageContext`, for the
   * exact same reason and the exact same contract: read-only display via
   * HibcPackageDetails, PLUS the tracking-type/opening-stock defaults below
   * (`inferHibcTrackingType`/`seedOpeningStockFromHibc`,
   * openingStockTraceability.ts). Never merged into `form` — `lic`/`pcn`/
   * `unitOfMeasure` are the product IDENTITY and are written separately, by
   * ScanWorkspace.tsx's own follow-up `mapHibc()` call after this form's
   * `onSave` resolves, never through this component. Mutually exclusive with
   * `gs1PackageContext` in every current caller (a scan row carries `parsed`
   * XOR `hibcParsed` — see scanResolver.ts), but this component does not
   * itself assume that: `gs1PackageContext` is tried first everywhere below,
   * matching its pre-existing precedence.
   */
  hibcPackageContext?: HibcParsed | null;
  /**
   * EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section G) — may the caller offer
   * "+ Add New Supplier" from the typeahead? A prop, not an internal
   * `useAuth()`/`canManageInventoryProcurement()` call: this modal is
   * rendered from several pages/tests in isolation, and each caller already
   * resolves `user` itself (mirrors `canCreateItem`/`canViewItemDetail` on
   * the scan result card). Defaults to false (fail closed) when omitted —
   * the SEARCH half of the typeahead needs no permission of its own, only
   * creating a new supplier does, and the backend
   * (`inventory.supplier.manage`) is the actual enforcement regardless.
   */
  canCreateSupplier?: boolean;
}) {
  const { t } = useTranslation(['inventory', 'common']);
  const [form, setForm] = useState<any>(
    initial
      ? {
          name: initial.name,
          category: initial.category,
          unit: initial.unit,
          currentStock: initial.currentStock,
          minimumStock: initial.minimumStock,
          unitCost: initial.unitCost ?? '',
          supplier: initial.supplier ?? '',
          barcode: initial.barcode ?? '',
          gtin: initial.gtin ?? '',
          notes: initial.notes ?? '',
          purchaseUnitId: initial.purchaseUnitId ?? '',
          consumptionUnitId: initial.consumptionUnitId ?? '',
          conversionFactor: initial.conversionFactor ?? '',
          trackingType: initial.trackingType ?? 'QUANTITY',
        }
      : {
          ...EMPTY_ITEM,
          name: prefillName || '',
          barcode: prefillBarcode || '',
          gtin: prefillGtin || '',
          // EPIC-05-GS1-UDI-002-R2 — a physical scan that already decoded a
          // lot/serial identity defaults this create form to the tracking
          // type that data actually supports, instead of leaving every GS1
          // continuation at QUANTITY and silently discarding what the
          // package said. A DEFAULT only: `trackingType` below is a normal
          // controlled <select>, and the operator remains free to change it
          // before submitting — see `inferGs1TrackingType`'s own doc comment
          // for exactly which decoded fields drive this and which never do.
          // EPIC-05-AIDC-001F-R2 — gs1PackageContext tried first, matching
          // its pre-existing precedence; a row only ever carries one of the
          // two (see hibcPackageContext's own doc comment above).
          trackingType: gs1PackageContext
            ? inferGs1TrackingType(gs1PackageContext)
            : inferHibcTrackingType(hibcPackageContext),
        }
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  /**
   * EPIC-05-GS1-UDI-002 — the opening PARCEL, kept in its own state object
   * rather than merged into `form`.
   *
   * Deliberate: every value here belongs to an InventoryBatch, not to the
   * InventoryItem, and `form` is the item. Keeping them in one bag is exactly
   * how a lot number ends up spread onto the product payload — the
   * denormalization this task exists to avoid. `buildOpeningStockPayload`
   * (openingStockTraceability.ts) is the only thing that merges the two, and
   * it puts them under `openingBatch`.
   *
   * Only meaningful when CREATING: editing an existing item never touches its
   * batches (they are received through the batch/purchase-invoice flows), which
   * is why the whole section is gated on `!initial` below.
   */
  const [openingStock, setOpeningStock] = useState<OpeningStockFormValues>(
    // EPIC-05-GS1-UDI-002-R2 — same continuation, same source: the opening
    // parcel starts with the lot/manufacture/expiry/serial the scan already
    // decoded (never the opening QUANTITY — that stays operator-entered), so
    // the operator's first save can carry the physical package's own
    // traceability rather than an empty parcel next to a now-correct
    // trackingType. `undefined`/`null` (every other entry into this modal)
    // yields the pre-existing EMPTY_OPENING_STOCK unchanged.
    initial
      ? { ...EMPTY_OPENING_STOCK }
      : gs1PackageContext
        ? seedOpeningStockFromGs1(gs1PackageContext)
        : seedOpeningStockFromHibc(hibcPackageContext),
  );
  /**
   * EPIC-05-LOT-MOVEMENT-UX-001-R2 (Finding 1) — the ORIGINAL seed, captured
   * once at mount, so submit can tell "the operator left the scan-seeded
   * defaults exactly as they arrived" apart from "the operator typed this".
   * Necessary because the GS1/HIBC continuation (EPIC-05-GS1-UDI-002-R2 /
   * EPIC-05-AIDC-001F-R2) deliberately pre-fills lotNumber/manufactureDate/
   * expiryDate/serialNumber from a scan while leaving quantity blank — an
   * UNCONFIRMED convenience default the operator may simply not act on
   * (test 7's own contract: saving immediately after that scan must create a
   * plain, empty catalog entry, not a refusal). The NEW production-Finding-1
   * refusal below must fire only for traceability the operator actually
   * confirmed by touching the section — never for an untouched scan default.
   */
  const seededOpeningStockRef = useRef<OpeningStockFormValues>(
    initial
      ? { ...EMPTY_OPENING_STOCK }
      : gs1PackageContext
        ? seedOpeningStockFromGs1(gs1PackageContext)
        : seedOpeningStockFromHibc(hibcPackageContext),
  );
  const trackingType: OpeningTrackingType = form.trackingType ?? 'QUANTITY';
  const openingFields = openingStockFields(trackingType);

  // EPIC-05-LOT-MOVEMENT-UX-001-R2 (Finding 3) — the same rule the backend
  // enforces on this exact opening quantity (routes/inventory.ts): a
  // consumptionUnit, when configured, is authoritative over the legacy
  // free-text `unit` enum — see quantityPrecision.ts's own comment.
  const consumptionUnitForPrecision = units.find((u) => u.id === form.consumptionUnitId) ?? null;
  const quantityPrecisionSubject = {
    unit: form.unit,
    consumptionUnit: consumptionUnitForPrecision
      ? { allowsFractionalQuantity: consumptionUnitForPrecision.allowsFractionalQuantity }
      : null,
  };

  /**
   * EPIC-05-LOT-MOVEMENT-UX-001 (Problem B) — lot/serial data entered at
   * create time (or received later) is genuinely LOT-level data, correctly
   * modeled on InventoryBatch rather than on the product — but this edit
   * form had no way to reach it at all, so it read as silently lost. This
   * reuses the SAME read (GET /inventory/items/:itemId/batches) and the SAME
   * read-only view (ItemBatchesModal, also reachable from the inventory
   * row's "Lot / Seri Numaralarını Görüntüle" action) rather than adding a
   * second lot-reading surface or duplicating lotNumber/manufactureDate/
   * expiryDate as product-level fields.
   */
  const [batchCount, setBatchCount] = useState<number | null>(null);
  const [showBatchesModal, setShowBatchesModal] = useState(false);
  useEffect(() => {
    if (!initial || trackingType === 'QUANTITY') {
      setBatchCount(null);
      return;
    }
    let cancelled = false;
    inventoryBatchService
      .getForItem(initial.id, { clinicId: initial.clinicId })
      .then((res) => {
        if (!cancelled) setBatchCount((res.data?.batches ?? res.data ?? []).length);
      })
      .catch(() => {
        if (!cancelled) setBatchCount(null);
      });
    return () => {
      cancelled = true;
    };
  }, [initial?.id, trackingType]);

  // EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section G) — supplier typeahead + inline
  // create. `InventoryItem.supplier` stays free text (no schema change — see
  // routes/inventory.ts's own note on GET /inventory/supplier-names); this
  // widget only sources SUGGESTIONS from the real Supplier directory and
  // writes the selected supplier's NAME into that same field, identical
  // contract to typing it by hand. `supplierId` exists purely to drive the
  // widget's own value/highlight — it is never submitted. Seeded from the
  // item's existing free-text value on edit (an opaque, non-matching id is
  // fine: SearchableSelect's own contract only needs `value` truthy for
  // `selectedLabel` to render, matching nothing in the fetched options is
  // harmless — see that component's header).
  const [supplierId, setSupplierId] = useState(initial?.supplier ? initial.supplier : '');
  const [showSupplierModal, setShowSupplierModal] = useState(false);

  // Edit: the item's own clinic (the aggregate view lists items of several clinics); create: the working clinic (the ambient scope).
  const targetClinicId: string | undefined = initial?.clinicId || undefined;
  const fetchSuppliers = useCallback(async (query: string): Promise<SearchableOption[]> => {
    const res = await supplierService.getAll({ search: query || undefined, limit: SUPPLIER_OPTION_PAGE_SIZE, ...(targetClinicId ? { clinicId: targetClinicId } : {}) });
    const rows: SupplierDto[] = Array.isArray(res.data) ? res.data : res.data?.suppliers ?? [];
    return rows.map((s) => ({ id: s.id, label: s.name, sublabel: s.contactName ?? undefined }));
  }, [targetClinicId]);

  const saveSupplier = useCallback(async (data: SupplierForm) => {
    const res = await supplierService.create({
      ...(targetClinicId ? { clinicId: targetClinicId } : {}),
      name: data.name,
      contactName: data.contactName || null,
      phone: data.phone || null,
      email: data.email || null,
      address: data.address || null,
      taxNumber: data.taxNumber || null,
      taxOffice: data.taxOffice || null,
      paymentTermDays: data.paymentTermDays !== '' ? Number(data.paymentTermDays) : null,
      notes: data.notes || null,
    });
    const created: SupplierDto = res.data;
    // Auto-select the newly created supplier and return exactly where the
    // operator stopped — every other field in `form` is untouched.
    setSupplierId(created.id);
    setForm((f: any) => ({ ...f, supplier: created.name }));
  }, [targetClinicId]);

  // Keep the currently-assigned unit selectable even if it has since been
  // deactivated (historical records may keep referencing inactive units).
  const unitOptions = (role: 'purchase' | 'consumption') => {
    const currentId = role === 'purchase' ? initial?.purchaseUnitId : initial?.consumptionUnitId;
    const currentUnit = role === 'purchase' ? initial?.purchaseUnit : initial?.consumptionUnit;
    const active = units.filter((u) => u.isActive);
    if (currentUnit && !currentUnit.isActive && !active.some((u) => u.id === currentId)) {
      return [...active, currentUnit];
    }
    return active;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.name.trim()) return setError(t('inventory:errors.nameRequired'));

    const conversionFactor = form.conversionFactor !== '' ? Number(form.conversionFactor) : null;
    if (!isCoherentUnitConfiguration({ purchaseUnitId: form.purchaseUnitId || null, consumptionUnitId: form.consumptionUnitId || null, conversionFactor })) {
      return setError(t('inventory:errors.unitConfigIncomplete'));
    }
    if (conversionFactor != null && conversionFactor <= 0) {
      return setError(t('inventory:errors.conversionFactorInvalid'));
    }

    // EPIC-05-LOT-MOVEMENT-UX-001-R2 (Finding 1) — an UNTOUCHED scan-seeded
    // default (see seededOpeningStockRef's own comment) is not the operator
    // confirming they want that traceability saved; treat it exactly like an
    // empty parcel rather than tripping the new traceabilityWithoutQuantity
    // refusal below for data the operator never engaged with.
    const openingStockUntouchedSinceSeed =
      JSON.stringify(openingStock) === JSON.stringify(seededOpeningStockRef.current);
    const effectiveOpeningStock =
      !initial && openingStock.quantity.trim() === '' && openingStockUntouchedSinceSeed
        ? EMPTY_OPENING_STOCK
        : openingStock;

    // EPIC-05-GS1-UDI-002 — resolve the opening parcel BEFORE any network
    // call, so a missing lot/expiry is reported next to the field rather than
    // as a round-trip and a banner. The backend re-decides every one of these
    // rules; this is a courtesy, never the authority.
    const opening = initial
      ? { currentStock: Number(form.currentStock) || 0 }
      : buildOpeningStockPayload(trackingType, effectiveOpeningStock);
    if ('error' in opening) return setError(t(opening.error));

    // EPIC-05-LOT-MOVEMENT-UX-001-R2 (Finding 3) — a courtesy check only; the
    // backend independently refuses the same fractional quantity for an
    // integer-only unit. Checked against whichever field the opening
    // quantity actually landed in (currentStock for QUANTITY, the batch's own
    // quantity for LOT/SERIALIZED — buildOpeningStockPayload's own contract).
    const openingQuantityEntered =
      'openingBatch' in opening && opening.openingBatch ? opening.openingBatch.quantity : opening.currentStock;
    if (!initial && openingQuantityEntered > 0 && !isQuantityPrecisionValid(openingQuantityEntered, quantityPrecisionSubject)) {
      return setError(t('inventory:itemForm.openingStock.errors.fractionalQuantityNotAllowed'));
    }

    setSaving(true);
    setError('');
    try {
      await onSave({
        ...form,
        currentStock: opening.currentStock,
        ...('openingBatch' in opening && opening.openingBatch ? { openingBatch: opening.openingBatch } : {}),
        minimumStock: Number(form.minimumStock) || 0,
        unitCost: form.unitCost !== '' ? Number(form.unitCost) : null,
        supplier: form.supplier || null,
        barcode: form.barcode || null,
        gtin: form.gtin || null,
        notes: form.notes || null,
        purchaseUnitId: form.purchaseUnitId || null,
        consumptionUnitId: form.consumptionUnitId || null,
        conversionFactor,
        trackingType: form.trackingType,
      });
      onClose();
    } catch (err: any) {
      setError(translateApiError(err, t, 'inventory:errors.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <>
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50">
      <div data-testid="inventory-item-form-modal" className="bg-white dark:bg-gray-800 rounded-xl shadow-xl w-full max-w-lg mx-4 p-6 max-h-[90vh] overflow-y-auto">
        <div className="flex justify-between items-center mb-4">
          <h2 className="text-lg font-semibold text-gray-900 dark:text-white">
            {initial ? t('inventory:itemForm.editTitle') : t('inventory:itemForm.createTitle')}
          </h2>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"><X size={20} /></button>
        </div>

        {error && <p className="text-red-600 text-sm mb-3">{error}</p>}

        {/* EPIC-05-UX-CONV-001 — product status (Aktif/Pasif), edit only. */}
        {initial && <ProductStatusSection item={initial} onChangeStatus={onChangeStatus} />}

        {/*
          EPIC-05-GS1-UDI-001-R5 — "Taranan Paket Bilgisi (GS1/UDI)". Display
          only, per Gs1PackageDetails's own contract: it holds no state and
          binds nothing back into `form`. Shown only while creating from the
          unknown-GTIN scan flow — never on edit, and never for the plain
          unknown-barcode/dashboard entries, which pass no context.
        */}
        {!initial && gs1PackageContext && (
          <div className="mb-4">
            <Gs1PackageDetails parsed={gs1PackageContext} />
          </div>
        )}
        {/*
          EPIC-05-AIDC-001F-R2 — the HIBC sibling of the GS1 panel above, same
          display-only contract. Only reachable when gs1PackageContext is
          absent (a row never carries both).
        */}
        {!initial && !gs1PackageContext && hibcPackageContext && (
          <div className="mb-4">
            <HibcPackageDetails parsed={hibcPackageContext} />
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div className="sm:col-span-2">
              <label htmlFor="item-form-name" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('inventory:itemForm.fields.name')} *</label>
              <input
                id="item-form-name"
                type="text"
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                placeholder={t('inventory:itemForm.placeholders.name')}
              />
            </div>

            <div>
              <label htmlFor="item-form-category" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('inventory:itemForm.fields.category')}</label>
              <select
                id="item-form-category"
                value={form.category}
                onChange={(e) => setForm({ ...form, category: e.target.value })}
                className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
              >
                {CATEGORY_KEYS.map((v) => <option key={v} value={v}>{t(`inventory:categories.${v}`)}</option>)}
              </select>
            </div>

            <div>
              <label htmlFor="item-form-unit" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('inventory:itemForm.fields.unit')}</label>
              <select
                id="item-form-unit"
                value={form.unit}
                onChange={(e) => setForm({ ...form, unit: e.target.value })}
                className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
              >
                {UNIT_KEYS.map((v) => <option key={v} value={v}>{t(`inventory:units.${v}`)}</option>)}
              </select>
            </div>

            {/* EPIC-05-TRACE-UNIT-001 — "Takip Yöntemi". Spans both columns:
                it changes what every later receipt of this item requires, so
                it reads as a decision rather than one more small field. The
                helper line under it states the consequence in the operator's
                own terms; the backend re-validates the value and refuses an
                unsafe change on an item that already has physical records. */}
            <div className="sm:col-span-2">
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                {t('inventory:itemForm.fields.trackingType')}
              </label>
              <select
                value={form.trackingType}
                onChange={(e) => setForm({ ...form, trackingType: e.target.value })}
                className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
              >
                {TRACKING_TYPE_KEYS.map((v) => (
                  <option key={v} value={v}>{t(`inventory:trackingTypes.${v}.label`)}</option>
                ))}
              </select>
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                {t(`inventory:trackingTypes.${form.trackingType}.help`)}
              </p>
              {initial && (
                <p className="mt-1 text-xs text-amber-600 dark:text-amber-400">
                  {t('inventory:itemForm.hints.trackingTypeChangeLimited')}
                </p>
              )}
            </div>

            {initial && trackingType !== 'QUANTITY' && (
              <div className="sm:col-span-2 rounded-lg border border-gray-200 dark:border-gray-700 p-3 flex items-center justify-between gap-3">
                <div>
                  <p className="text-sm font-medium text-gray-700 dark:text-gray-300">{t('inventory:itemForm.lotSummary.title')}</p>
                  <p className="text-sm text-gray-500 dark:text-gray-400">
                    {batchCount === null
                      ? t('common:loading')
                      : batchCount === 0
                      ? t('inventory:itemForm.lotSummary.empty')
                      : t('inventory:itemForm.lotSummary.count', { count: batchCount })}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowBatchesModal(true)}
                  className="shrink-0 text-sm font-medium text-blue-600 dark:text-blue-400 hover:underline"
                >
                  {t('inventory:batches.viewBatches')}
                </button>
              </div>
            )}


            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('inventory:itemForm.fields.minimumStock')}</label>
              <input
                type="number"
                min={0}
                step="0.01"
                value={form.minimumStock}
                onChange={(e) => setForm({ ...form, minimumStock: e.target.value })}
                className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
              />
            </div>

            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('inventory:itemForm.fields.unitCost')}</label>
              <input
                type="number"
                min={0}
                step="0.01"
                value={form.unitCost}
                onChange={(e) => setForm({ ...form, unitCost: e.target.value })}
                className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                placeholder={t('inventory:optional')}
              />
            </div>

            <div>
              <label htmlFor="item-form-supplier" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('inventory:itemForm.fields.supplier')}</label>
              <SearchableSelect
                id="item-form-supplier"
                value={supplierId}
                onChange={(id, option) => {
                  setSupplierId(id);
                  setForm({ ...form, supplier: option?.label ?? '' });
                }}
                selectedLabel={form.supplier}
                fetchOptions={fetchSuppliers}
                placeholder={t('inventory:itemForm.fields.supplier')}
                createOption={canCreateSupplier ? { label: t('inventory:itemForm.addNewSupplier'), onSelect: () => setShowSupplierModal(true) } : undefined}
              />
            </div>

            <div>
              <label htmlFor="item-form-barcode" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('inventory:itemForm.fields.barcode')}</label>
              <input
                id="item-form-barcode"
                type="text"
                value={form.barcode}
                onChange={(e) => setForm({ ...form, barcode: e.target.value })}
                className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
              />
            </div>

            {/*
              EPIC-05-GS1-UDI-001 — the product's GS1/UDI identity, separate
              from the legacy free-text barcode above. The value is normalized
              and check-digit-verified server-side, so a mistyped digit is a
              400 here rather than a mapping that silently never matches a
              scan. Left empty, the product simply has no GTIN mapping yet.
            */}
            <div>
              <label htmlFor="item-form-gtin" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                {t('inventory:itemForm.fields.gtin')}
              </label>
              <input
                id="item-form-gtin"
                type="text"
                inputMode="numeric"
                value={form.gtin}
                onChange={(e) => setForm({ ...form, gtin: e.target.value })}
                placeholder={t('inventory:itemForm.gtinPlaceholder')}
                className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
              />
              <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">{t('inventory:itemForm.gtinHint')}</p>
            </div>

            <div className="sm:col-span-2">
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('inventory:itemForm.fields.notes')}</label>
              <textarea
                value={form.notes}
                onChange={(e) => setForm({ ...form, notes: e.target.value })}
                rows={2}
                className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
              />
            </div>
          </div>

          {/*
            EPIC-05-GS1-UDI-002 — "Açılış Stoğu ve İzlenebilirlik".

            CONDITIONAL BY DESIGN, and the condition is the tracking mode, not
            a disclosure toggle: a consumable's form must stay as short as it
            was (one quantity box), while an implant's must ask for the lot and
            expiry the package carries. Which fields belong to which mode is
            decided once, in openingStockTraceability.ts#openingStockFields, so
            this JSX cannot drift from the payload builder that reads the same
            answer.

            Only on CREATE: an existing item's parcels are received through the
            batch / purchase-invoice flows, and offering a second way to add
            stock from the edit form would be the parallel workflow this task
            explicitly must not invent.
          */}
          {!initial && (
            <div
              className="border-t border-gray-200 dark:border-gray-700 pt-4"
              data-testid="opening-stock-section"
            >
              <p className="text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                {t('inventory:itemForm.openingStock.sectionTitle')}
              </p>
              <p className="text-xs text-gray-400 mb-3">
                {t(`inventory:itemForm.openingStock.hints.${trackingType}`)}
              </p>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label htmlFor="opening-stock-quantity" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                    {openingFields.quantityFixedToOne
                      ? t('inventory:itemForm.openingStock.fields.unitCount')
                      : t('inventory:itemForm.fields.openingStock')}
                  </label>
                  <input
                    id="opening-stock-quantity"
                    type="number"
                    min={0}
                    max={openingFields.quantityFixedToOne ? 1 : undefined}
                    step={openingFields.quantityFixedToOne ? 1 : quantityInputStep(quantityPrecisionSubject)}
                    value={openingStock.quantity}
                    onChange={(e) => setOpeningStock({ ...openingStock, quantity: e.target.value })}
                    className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                  />
                  {openingFields.quantityFixedToOne && (
                    <p className="mt-1 text-xs text-amber-600 dark:text-amber-400">
                      {t('inventory:itemForm.openingStock.hints.oneUnitPerItem')}
                    </p>
                  )}
                  {!openingFields.quantityFixedToOne && !resolveQuantityPrecision(quantityPrecisionSubject).allowsFractional && (
                    <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
                      {t('inventory:itemForm.openingStock.hints.integerOnlyUnit')}
                    </p>
                  )}
                </div>

                {openingFields.serialNumber && (
                  <div>
                    <label htmlFor="opening-stock-serial" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                      {t('inventory:itemForm.openingStock.fields.serialNumber')}
                      {openingFields.serialRequired ? ' *' : ''}
                    </label>
                    <input
                      id="opening-stock-serial"
                      type="text"
                      value={openingStock.serialNumber}
                      onChange={(e) => setOpeningStock({ ...openingStock, serialNumber: e.target.value })}
                      placeholder={t('inventory:itemForm.openingStock.placeholders.serialNumber')}
                      className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                    />
                  </div>
                )}

                {openingFields.lotNumber && (
                  <div>
                    <label htmlFor="opening-stock-lot" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                      {t('inventory:itemForm.openingStock.fields.lotNumber')}
                      {openingFields.lotRequired ? ' *' : ''}
                    </label>
                    <input
                      id="opening-stock-lot"
                      type="text"
                      value={openingStock.lotNumber}
                      onChange={(e) => setOpeningStock({ ...openingStock, lotNumber: e.target.value })}
                      placeholder={t('inventory:itemForm.openingStock.placeholders.lotNumber')}
                      className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                    />
                  </div>
                )}

                {openingFields.manufactureDate && (
                  <div>
                    <label htmlFor="opening-stock-manufacture-date" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                      {t('inventory:itemForm.openingStock.fields.manufactureDate')}
                    </label>
                    <input
                      id="opening-stock-manufacture-date"
                      type="date"
                      value={openingStock.manufactureDate}
                      onChange={(e) => setOpeningStock({ ...openingStock, manufactureDate: e.target.value })}
                      className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                    />
                  </div>
                )}

                {openingFields.expiryDate && (
                  <div>
                    <label htmlFor="opening-stock-expiry-date" className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                      {t('inventory:itemForm.openingStock.fields.expiryDate')}
                      {openingFields.expiryRequired ? ' *' : ''}
                    </label>
                    <input
                      id="opening-stock-expiry-date"
                      type="date"
                      value={openingStock.expiryDate}
                      onChange={(e) => setOpeningStock({ ...openingStock, expiryDate: e.target.value })}
                      className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                    />
                  </div>
                )}
              </div>
            </div>
          )}

          <div className="border-t border-gray-200 dark:border-gray-700 pt-4">
            <p className="text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">{t('inventory:unitConversion.sectionTitle')}</p>
            <p className="text-xs text-gray-400 mb-3">{t('inventory:unitConversion.sectionHint')}</p>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div>
                <label className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">{t('inventory:unitConversion.purchaseUnit')}</label>
                <select
                  value={form.purchaseUnitId}
                  onChange={(e) => setForm({ ...form, purchaseUnitId: e.target.value })}
                  className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                >
                  <option value="">{t('inventory:unitConversion.none')}</option>
                  {unitOptions('purchase').map((u) => (
                    <option key={u.id} value={u.id}>{u.name} ({u.abbreviation}){!u.isActive ? t('inventory:unitConversion.inactiveSuffix') : ''}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">{t('inventory:unitConversion.consumptionUnit')}</label>
                <select
                  value={form.consumptionUnitId}
                  onChange={(e) => setForm({ ...form, consumptionUnitId: e.target.value })}
                  className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                >
                  <option value="">{t('inventory:unitConversion.none')}</option>
                  {unitOptions('consumption').map((u) => (
                    <option key={u.id} value={u.id}>{u.name} ({u.abbreviation}){!u.isActive ? t('inventory:unitConversion.inactiveSuffix') : ''}</option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">{t('inventory:unitConversion.conversionFactor')}</label>
                <input
                  type="number"
                  min={0.000001}
                  step="0.000001"
                  value={form.conversionFactor}
                  onChange={(e) => setForm({ ...form, conversionFactor: e.target.value })}
                  className="w-full border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                  placeholder="100"
                />
              </div>
            </div>
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={onClose} className="px-4 py-2 text-sm rounded-lg border border-gray-300 dark:border-gray-600 hover:bg-gray-50 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-300">
              {t('common:cancel')}
            </button>
            <button type="submit" disabled={saving} className="px-4 py-2 text-sm rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50">
              {saving ? t('common:saving') : t('common:save')}
            </button>
          </div>
        </form>
      </div>
    </div>
    {/* EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section G) — nested creation: this
        item form stays MOUNTED underneath (its own `form`/`openingStock`
        state untouched — see fetchSuppliers/saveSupplier above), so
        cancelling or a failed create here leaves every already-entered field
        exactly as the operator left it. Only a successful save auto-selects
        the new supplier and closes this nested modal. */}
    {showSupplierModal && (
      <SupplierFormModal onSave={saveSupplier} onClose={() => setShowSupplierModal(false)} />
    )}
    {showBatchesModal && initial && (
      <ItemBatchesModal item={initial} onClose={() => setShowBatchesModal(false)} />
    )}
    </>
  );
}


export default ItemFormModal;
