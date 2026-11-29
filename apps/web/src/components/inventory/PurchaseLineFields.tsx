/**
 * PurchaseLineFields.tsx — EPIC-05-UX-CONV-001 (user-test remediation).
 *
 * THE purchase-invoice line editor. One implementation, rendered inline by the
 * "Yeni Alış Faturası" form and inside PurchaseInvoiceLineDialog for a draft
 * invoice's Add / Edit line. It owns everything that is specific to ONE line:
 * the item picker, unit, quantity, unit price, VAT rate, the derived KDV and
 * line total, the price suggestion, existing-lot reuse, GS1/HIBC scan capture
 * and the per-unit serial slots. It owns NO invoice-level state (supplier,
 * totals, submit) and NO money maths — those stay in purchaseInvoiceLines.ts,
 * so create and draft-edit can never drift into two calculation paths.
 *
 * ── WHY THE OLD LAYOUT CLIPPED (root cause) ──────────────────────────────
 * The line was a 12-column grid inside a `max-w-3xl` dialog, and Quantity,
 * KDV Tutarı and Satır Toplamı each got ONE column (~55 px). A 4-digit
 * quantity did not fit its own input, and a 6-7 digit KDV / total overflowed
 * its column into the neighbour. Column spans cannot fix that — the widest
 * legitimate value is unbounded. The fields below therefore size by CONTENT:
 * the inputs sit in an auto-fit grid with a readable minimum width, and the
 * derived amounts sit in a wrapping flex row whose values are `nowrap`, so a
 * long figure pushes its sibling to the next line instead of over it.
 */

import { useCallback, useEffect, useRef, useState, type MutableRefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { Trash2, ScanLine } from 'lucide-react';
import { inventoryService, inventoryScanService, inventoryBatchService, purchaseInvoiceService } from '../../services/api';
import { useClinicPreferences } from '../../context/ClinicPreferencesContext';
import SearchableSelect, { type SearchableOption } from './SearchableSelect';
import ScanInput from './ScanInput';
import Gs1PackageDetails from './Gs1PackageDetails';
import HibcPackageDetails from './HibcPackageDetails';
import { formatGs1Date } from './gs1Scan';
import {
  lineVatAmount,
  lineGrossTotal,
  serialSlotCount,
  quantityInputAttrs,
  violationFocusKey,
  vatRateOptionsFor,
  type PurchaseLineViolation,
} from './purchaseInvoiceLines';
import { unitChoicesForMeta, type PurchaseLineDraft, type PurchaseLineItemMeta } from './purchaseLineDraft';
import type { ScanMatch, Gs1Parsed, HibcParsed } from './inventoryApiTypes';
import { eligibleExistingLots, existingLotSublabel, type ExistingLotBatch } from './existingLotEligibility';

/**
 * The most recent APPROVED purchase price for an item, or null. Adopted only
 * when the price's own unit matches `unitId` — a price per koli is never
 * divided into a price per adet, because a derived number must not be
 * presented as an observed one. A failed lookup is not an error: the field
 * simply stays empty and the operator types the number off the invoice in hand.
 */
export async function fetchSuggestedPrice(
  inventoryItemId: string,
  unitId: string,
): Promise<{ unitPrice: number; invoiceNo: string } | null> {
  try {
    const res = await purchaseInvoiceService.getLastPrices([inventoryItemId]);
    const price = (res.data?.prices ?? []).find((p: any) => p.inventoryItemId === inventoryItemId);
    if (!price || (price.unitId ?? '') !== unitId) return null;
    return { unitPrice: price.unitPrice, invoiceNo: price.invoiceNo };
  } catch {
    return null;
  }
}

/** How many option rows one searchable-select page requests. */
const OPTION_PAGE_SIZE = 20;

/**
 * One existing BATCH of an item, offered so an operator can REUSE its identity
 * instead of retyping it blind. Keyed by the BATCH id, not the lot number — see
 * PurchaseInvoiceFormModal's history for why (several active rows may share one
 * lotNo). Never merges into that batch; approval still creates a fresh one.
 */
interface ExistingLotOption extends SearchableOption {
  batchLotNo: string;
  expiryDate: string;
  manufactureDate: string;
}

export interface PurchaseLineFieldsProps {
  line: PurchaseLineDraft;
  /** Position in the invoice — the violation focus keys are index-addressed. */
  index: number;
  onPatch: (patch: Partial<PurchaseLineDraft>) => void;
  /** Item metadata by id, shared by every line so units resolve for prefilled items too. */
  itemMeta: MutableRefObject<Map<string, PurchaseLineItemMeta>>;
  registerField?: (key: string) => (node: HTMLElement | null) => void;
  violation?: PurchaseLineViolation | null;
  /** The banner id an invalid control's aria-describedby points at. */
  errorId?: string;
  /** Renders a remove button in the line header. Omitted inside the dialog. */
  onRemove?: () => void;
}

const inputBase =
  'w-full border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-2 text-sm bg-white dark:bg-gray-700 text-gray-900 dark:text-white';

export default function PurchaseLineFields({
  line,
  index,
  onPatch,
  itemMeta,
  registerField,
  violation = null,
  errorId,
  onRemove,
}: PurchaseLineFieldsProps) {
  const { t } = useTranslation(['inventory', 'common']);
  const { formatCurrency } = useClinicPreferences();

  // Async callbacks (price lookup, scan) must judge the line AS IT IS when
  // they resolve, not as it was when they started.
  const latest = useRef(line);
  latest.current = line;
  const onPatchRef = useRef(onPatch);
  onPatchRef.current = onPatch;

  const reg = (key: string) => registerField?.(key);
  const isInvalid = (key: string) => violation !== null && violationFocusKey(violation) === key;
  const invalidProps = (key: string) =>
    isInvalid(key) ? ({ 'aria-invalid': true, 'aria-describedby': errorId } as const) : {};
  const invalidRing = (key: string) => (isInvalid(key) ? ' border-red-500 ring-1 ring-red-500' : '');

  // ── Item search (server-side, bounded, ACTIVE products only) ────────────
  // A new purchase is new business activity: an inactive (Pasif) product must
  // not be offerable. The server default is also active-only; the explicit
  // param keeps this from depending on that default.
  const fetchItems = useCallback(
    async (query: string): Promise<SearchableOption[]> => {
      const res = await inventoryService.getAll({ search: query || undefined, limit: OPTION_PAGE_SIZE, isActive: 'true' });
      const rows: PurchaseLineItemMeta[] = res.data ?? [];
      rows.forEach((item) => itemMeta.current.set(item.id, item));
      return rows.map((item) => ({ id: item.id, label: item.name, sublabel: item.barcode ?? undefined }));
    },
    [itemMeta],
  );

  /** Adopt the last approved price for this item/unit into the line, if the operator has not typed one. */
  const suggestPrice = useCallback(async (inventoryItemId: string, unitId: string) => {
    const price = await fetchSuggestedPrice(inventoryItemId, unitId);
    if (!price) return;
    const current = latest.current;
    // Only fill a line the user has not typed into, and only while it is
    // still the same item: a price typed (or an item changed) while the
    // lookup was in flight always wins.
    if (current.inventoryItemId !== inventoryItemId || current.unitPrice) return;
    onPatchRef.current({ unitPrice: String(price.unitPrice), priceIsSuggested: true, priceSourceLabel: price.invoiceNo });
  }, []);

  const chooseItem = (itemId: string) => {
    if (!itemId) {
      onPatch({
        inventoryItemId: '', itemName: '', trackingType: 'QUANTITY', unitId: '',
        unitPrice: '', priceIsSuggested: false, priceSourceLabel: null,
        batchLotNo: '', expiryDate: '', manufactureDate: '', serialNumbers: [],
      });
      return;
    }
    const meta = itemMeta.current.get(itemId);
    // The purchase unit is the default because that is the unit a supplier
    // invoice is written in; consumption unit stays selectable for the
    // clinic that buys in the same unit it consumes.
    const defaultUnitId = meta?.purchaseUnitId ?? meta?.consumptionUnitId ?? '';
    onPatch({
      inventoryItemId: itemId,
      itemName: meta?.name ?? '',
      trackingType: meta?.trackingType ?? 'QUANTITY',
      unitId: defaultUnitId,
      unitPrice: '',
      priceIsSuggested: false,
      priceSourceLabel: null,
      batchLotNo: '',
      expiryDate: '',
      manufactureDate: '',
      serialNumbers: [],
    });
    void suggestPrice(itemId, defaultUnitId);
  };

  // A SERIALIZED line materializes one physical unit per whole unit, so its
  // slot array follows its quantity, keeping what was already typed into the
  // slots that still exist.
  useEffect(() => {
    const slots = serialSlotCount(line);
    if (line.serialNumbers.length === slots) return;
    onPatchRef.current({
      serialNumbers: Array.from({ length: slots }, (_, i) => line.serialNumbers[i] ?? ''),
    });
  }, [line.trackingType, line.quantity, line.serialNumbers]);

  // ── Existing-lot search + GS1/HIBC scan capture ─────────────────────────
  // Reuses the canonical contracts: GET /inventory/items/:id/batches and
  // POST /inventory/scan/resolve. Neither writes; approvePurchaseInvoice()
  // remains the only place a batch is created from an invoice.
  const existingLotsByItem = useRef(new Map<string, ExistingLotOption[]>());
  const fetchExistingLots = useCallback(
    async (itemId: string, query: string): Promise<SearchableOption[]> => {
      if (!itemId) return [];
      let options = existingLotsByItem.current.get(itemId);
      if (!options) {
        try {
          const res = await inventoryBatchService.getForItem(itemId);
          const rows: ExistingLotBatch[] = res.data ?? [];
          options = eligibleExistingLots(rows).map((choice) => {
            const expiry = formatGs1Date(choice.expiryDate) ?? '';
            const manufacture = formatGs1Date(choice.manufactureDate) ?? '';
            const sublabel = existingLotSublabel({ expiryDate: expiry || null, manufactureDate: manufacture || null });
            return {
              id: choice.id,
              label: choice.lotNo,
              sublabel: sublabel ? t(sublabel.key, sublabel.values) : undefined,
              batchLotNo: choice.lotNo,
              expiryDate: expiry,
              manufactureDate: manufacture,
            };
          });
          existingLotsByItem.current.set(itemId, options);
        } catch {
          return [];
        }
      }
      const q = query.trim().toLowerCase();
      return q ? options.filter((o) => o.label.toLowerCase().includes(q)) : options;
    },
    [t],
  );

  const applyExistingLot = (option: SearchableOption | null) => {
    if (!option) return;
    const full = option as ExistingLotOption;
    onPatch({
      batchLotNo: full.batchLotNo,
      ...(full.expiryDate ? { expiryDate: full.expiryDate } : {}),
      ...(full.manufactureDate ? { manufactureDate: full.manufactureDate } : {}),
    });
  };

  const [scanOpen, setScanOpen] = useState(false);
  const [scanBusy, setScanBusy] = useState(false);
  const [scanPreview, setScanPreview] = useState<{ parsed: Gs1Parsed | null; hibcParsed: HibcParsed | null } | null>(null);
  const [scanMessage, setScanMessage] = useState<{ tone: 'success' | 'error'; key: string } | null>(null);

  const applyGs1Match = (match: ScanMatch) => {
    const parsed: Gs1Parsed | null = 'parsed' in match ? match.parsed ?? null : null;
    const hibcParsed: HibcParsed | null = 'hibcParsed' in match ? match.hibcParsed ?? null : null;
    setScanPreview({ parsed, hibcParsed });

    // DO NOT GUESS: a code that resolved to a DIFFERENT product than the one
    // already chosen on this line is refused outright.
    if ('itemId' in match && match.itemId && match.itemId !== latest.current.inventoryItemId) {
      setScanMessage({ tone: 'error', key: 'inventory:purchaseInvoices.lotSourcing.errors.itemMismatch' });
      return;
    }
    if (match.kind === 'not_found' || match.kind === 'ambiguous_serial') {
      setScanMessage({ tone: 'error', key: 'inventory:purchaseInvoices.lotSourcing.errors.decodeFailed' });
      return;
    }
    const lot = parsed?.lot ?? hibcParsed?.lot ?? null;
    const manufacture = formatGs1Date(parsed?.manufactureDate ?? hibcParsed?.manufactureDate ?? null);
    const expiry = formatGs1Date(parsed?.expiryDate ?? hibcParsed?.expiryDate ?? null);
    if (!lot && !manufacture && !expiry) {
      setScanMessage({ tone: 'error', key: 'inventory:purchaseInvoices.lotSourcing.errors.noLotData' });
      return;
    }
    // Present fields OVERWRITE; an AI the carrier omitted leaves what was there.
    onPatch({
      ...(lot ? { batchLotNo: lot } : {}),
      ...(manufacture ? { manufactureDate: manufacture } : {}),
      ...(expiry ? { expiryDate: expiry } : {}),
    });
    setScanMessage({ tone: 'success', key: 'inventory:purchaseInvoices.lotSourcing.applied' });
  };

  const handleScan = async (code: string) => {
    setScanBusy(true);
    setScanMessage(null);
    try {
      const res = await inventoryScanService.resolve(code);
      applyGs1Match(res.data as ScanMatch);
    } catch {
      setScanMessage({ tone: 'error', key: 'inventory:purchaseInvoices.lotSourcing.errors.decodeFailed' });
    } finally {
      setScanBusy(false);
    }
  };

  const units = unitChoicesForMeta(itemMeta.current.get(line.inventoryItemId));
  const vatAmount = lineVatAmount(line);
  const gross = lineGrossTotal(line);
  const qtyAttrs = quantityInputAttrs(line.trackingType);
  const uid = `pl-${line.key}`;

  return (
    <div className="space-y-3 min-w-0" data-testid="purchase-line-fields">
      {/* Item: always the full row, so the picker (and the name it shows) is never squeezed by numeric columns. */}
      <div className="flex items-start gap-2">
        <div ref={reg(`lineItem:${index}`)} className="flex-1 min-w-0">
          <label className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
            {t('inventory:purchaseInvoices.fields.item')} *
          </label>
          <SearchableSelect
            value={line.inventoryItemId}
            selectedLabel={line.itemName}
            ariaLabel={t('inventory:purchaseInvoices.lineItemLabel', { index: index + 1 })}
            placeholder={t('inventory:purchaseInvoices.selectItem')}
            fetchOptions={fetchItems}
            onChange={(id) => chooseItem(id)}
          />
        </div>
        {onRemove && (
          <button
            type="button"
            // Any row, including the last one, is removable here: submitting
            // with zero started lines is caught by the pre-submit validator,
            // which points at the missing line with a proper i18n message.
            onClick={onRemove}
            aria-label={t('inventory:purchaseInvoices.removeLine', { index: index + 1 })}
            className="mt-5 shrink-0 p-2 rounded-lg text-gray-400 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-900/30"
          >
            <Trash2 size={16} />
          </button>
        )}
      </div>

      {/* Inputs: auto-fit with a readable minimum, so quantity/price never collapse below usable width at any container size. */}
      <div className="grid grid-cols-[repeat(auto-fit,minmax(8.5rem,1fr))] gap-3">
        {units.length > 0 && (
          <div>
            <label htmlFor={`${uid}-unit`} className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
              {t('inventory:transaction.fields.unit')}
            </label>
            <select
              id={`${uid}-unit`}
              value={line.unitId}
              onChange={(e) => {
                const unitId = e.target.value;
                // The suggested price belongs to a unit. Change the unit and
                // the suggestion is void — clear it and re-ask rather than
                // silently keeping a number that now means something else.
                onPatch({
                  unitId,
                  ...(line.priceIsSuggested ? { unitPrice: '', priceIsSuggested: false, priceSourceLabel: null } : {}),
                });
                if (line.priceIsSuggested || !line.unitPrice) void suggestPrice(line.inventoryItemId, unitId);
              }}
              aria-label={t('inventory:transaction.fields.unit')}
              className={inputBase}
            >
              {units.map((u) => (
                <option key={u.id} value={u.id}>{u.abbreviation}</option>
              ))}
            </select>
          </div>
        )}

        <div>
          <label htmlFor={`${uid}-qty`} className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
            {t('inventory:transaction.fields.quantity')} *
          </label>
          {/* min/step come from the LINE's tracking type: a SERIALIZED line
              materializes one physical unit per whole unit, so its spinner
              goes 1 -> 2 -> 3; QUANTITY and LOT keep their fractional step. */}
          <input
            id={`${uid}-qty`}
            ref={reg(`lineQuantity:${index}`)}
            type="number"
            min={qtyAttrs.min}
            step={qtyAttrs.step}
            value={line.quantity}
            aria-label={t('inventory:purchaseInvoices.lineQuantityLabel', { index: index + 1 })}
            onChange={(e) => onPatch({ quantity: e.target.value })}
            {...invalidProps(`lineQuantity:${index}`)}
            className={`${inputBase} tabular-nums${invalidRing(`lineQuantity:${index}`)}`}
          />
        </div>

        <div>
          <label htmlFor={`${uid}-price`} className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
            {t('inventory:purchaseInvoices.fields.unitPrice')} *
          </label>
          <input
            id={`${uid}-price`}
            ref={reg(`lineUnitPrice:${index}`)}
            type="number"
            min={0}
            step="0.01"
            value={line.unitPrice}
            aria-label={t('inventory:purchaseInvoices.lineUnitPriceLabel', { index: index + 1 })}
            onChange={(e) =>
              // Typing ends the suggestion: from here the value is the
              // operator's, and nothing overwrites it.
              onPatch({ unitPrice: e.target.value, priceIsSuggested: false, priceSourceLabel: null })
            }
            {...invalidProps(`lineUnitPrice:${index}`)}
            className={`${inputBase} tabular-nums${invalidRing(`lineUnitPrice:${index}`)}`}
          />
        </div>

        <div>
          <label htmlFor={`${uid}-vat`} className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
            {t('inventory:purchaseInvoices.fields.vatRate')}
          </label>
          <select
            id={`${uid}-vat`}
            value={line.vatRate}
            onChange={(e) => onPatch({ vatRate: Number(e.target.value) })}
            aria-label={t('inventory:purchaseInvoices.lineVatRateLabel', { index: index + 1 })}
            className={inputBase}
          >
            {/* A historical rate outside the canonical set stays selectable and displayed. */}
            {vatRateOptionsFor(line.vatRate).map((rate) => (
              <option key={rate} value={rate}>{`%${Math.round(rate * 100)}`}</option>
            ))}
          </select>
        </div>
      </div>

      {/* Derived amounts: a wrapping row of nowrap values — a long figure moves its sibling to the next line, never over it. */}
      <div className="flex flex-wrap items-baseline justify-between gap-x-6 gap-y-2 rounded-lg bg-gray-50 dark:bg-gray-900/40 px-3 py-2">
        <div>
          <span className="block text-xs font-medium text-gray-500 dark:text-gray-400">
            {t('inventory:purchaseInvoices.fields.vatAmount')}
          </span>
          <span className="block text-sm text-gray-700 dark:text-gray-300 tabular-nums whitespace-nowrap">
            {vatAmount === null ? '—' : formatCurrency(vatAmount)}
          </span>
        </div>
        <div className="text-right ml-auto">
          <span className="block text-xs font-medium text-gray-500 dark:text-gray-400">
            {t('inventory:purchaseInvoices.fields.lineTotal')}
          </span>
          <span className="block text-sm font-semibold text-gray-900 dark:text-white tabular-nums whitespace-nowrap">
            {gross === null ? '—' : formatCurrency(gross)}
          </span>
        </div>
      </div>

      {line.priceIsSuggested && line.priceSourceLabel && (
        <p className="text-[11px] text-gray-500 dark:text-gray-400">
          {t('inventory:purchaseInvoices.priceSuggestedFrom', { invoiceNo: line.priceSourceLabel })}
        </p>
      )}

      {/* Per-unit receipt data, exactly what this item's tracking type requires. A QUANTITY line renders nothing here. */}
      {line.trackingType === 'LOT' && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-end gap-2">
            <div className="flex-1 min-w-[160px]">
              <label className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
                {t('inventory:purchaseInvoices.lotSourcing.existingLotLabel')}
              </label>
              <SearchableSelect
                value=""
                selectedLabel=""
                disabled={!line.inventoryItemId}
                ariaLabel={t('inventory:purchaseInvoices.lotSourcing.existingLotLabel')}
                placeholder={t('inventory:purchaseInvoices.lotSourcing.existingLotPlaceholder')}
                emptyHint={t('inventory:purchaseInvoices.lotSourcing.existingLotEmpty')}
                fetchOptions={(q) => fetchExistingLots(line.inventoryItemId, q)}
                onChange={(_id, option) => applyExistingLot(option)}
              />
            </div>
            <button
              type="button"
              disabled={!line.inventoryItemId}
              onClick={() => { setScanOpen((v) => !v); setScanPreview(null); setScanMessage(null); }}
              aria-pressed={scanOpen}
              className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-medium rounded-lg border border-gray-300 dark:border-gray-600 text-gray-600 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50"
            >
              <ScanLine size={14} /> {t('inventory:purchaseInvoices.lotSourcing.scanButton')}
            </button>
          </div>

          {scanOpen && (
            <div className="rounded-lg border border-dashed border-gray-300 dark:border-gray-600 p-2 space-y-2">
              <ScanInput onScan={(code) => void handleScan(code)} disabled={scanBusy} autoFocus reclaimFocusOnBlur={false} />
              {scanPreview && (
                <>
                  <Gs1PackageDetails parsed={scanPreview.parsed} />
                  <HibcPackageDetails parsed={scanPreview.hibcParsed} />
                </>
              )}
              {scanMessage && (
                <p
                  role={scanMessage.tone === 'error' ? 'alert' : undefined}
                  className={`text-xs ${scanMessage.tone === 'error' ? 'text-red-600 dark:text-red-400' : 'text-green-600 dark:text-green-400'}`}
                >
                  {t(scanMessage.key)}
                </p>
              )}
            </div>
          )}

          <div className="grid grid-cols-[repeat(auto-fit,minmax(9.5rem,1fr))] gap-2">
            <div>
              <label className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
                {t('inventory:batches.fields.lotNo')} *
              </label>
              <input
                ref={reg(`lineLotNo:${index}`)}
                type="text"
                value={line.batchLotNo}
                aria-label={t('inventory:batches.fields.lotNo')}
                onChange={(e) => onPatch({ batchLotNo: e.target.value })}
                {...invalidProps(`lineLotNo:${index}`)}
                className={`${inputBase}${invalidRing(`lineLotNo:${index}`)}`}
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
                {t('inventory:batches.fields.manufactureDate')}
              </label>
              <input
                type="date"
                value={line.manufactureDate}
                aria-label={t('inventory:batches.fields.manufactureDate')}
                onChange={(e) => onPatch({ manufactureDate: e.target.value })}
                className={inputBase}
              />
            </div>
            <div ref={reg(`lineExpiryDate:${index}`)}>
              <label className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
                {t('inventory:batches.fields.expiryDate')}
              </label>
              <input
                type="date"
                value={line.expiryDate}
                aria-label={t('inventory:batches.fields.expiryDate')}
                onChange={(e) => onPatch({ expiryDate: e.target.value })}
                {...invalidProps(`lineExpiryDate:${index}`)}
                className={`${inputBase}${invalidRing(`lineExpiryDate:${index}`)}`}
              />
            </div>
          </div>
        </div>
      )}

      {line.trackingType === 'SERIALIZED' && (
        <div>
          <p className="text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
            {t('inventory:purchaseInvoices.serials.title', { count: serialSlotCount(line) })}
          </p>
          <p className="text-[11px] text-gray-500 dark:text-gray-400 mb-2">
            {t('inventory:purchaseInvoices.serials.hint')}
          </p>
          <div className="space-y-1.5 max-h-40 overflow-y-auto pr-1">
            {line.serialNumbers.map((value, slot) => (
              <input
                key={slot}
                ref={reg(`lineSerial:${index}:${slot}`)}
                type="text"
                value={value}
                aria-label={t('inventory:purchaseInvoices.serials.slotLabel', { index: slot + 1 })}
                placeholder={t('inventory:purchaseInvoices.serials.slotPlaceholder', { index: slot + 1 })}
                onChange={(e) =>
                  onPatch({ serialNumbers: line.serialNumbers.map((v, i) => (i === slot ? e.target.value : v)) })
                }
                {...invalidProps(`lineSerial:${index}:${slot}`)}
                className={`${inputBase}${invalidRing(`lineSerial:${index}:${slot}`)}`}
              />
            ))}
          </div>
          {serialSlotCount(line) === 0 && (
            <p className="text-[11px] text-amber-600 dark:text-amber-400">
              {t('inventory:purchaseInvoices.errors.serializedWholeUnits')}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
