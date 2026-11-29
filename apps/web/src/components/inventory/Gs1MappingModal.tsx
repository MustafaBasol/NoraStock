/**
 * Gs1MappingModal.tsx — EPIC-05-GS1-UDI-001, the unknown-GTIN workflow.
 *
 * ── THE RULE THIS SCREEN ENFORCES ────────────────────────────────────────
 * A GTIN we have never seen is NOT guessed. Not by name similarity, not by an
 * external GS1/ÜTS/UDI catalog lookup, not by AI. The package told us its
 * identity number and nothing else; a human states what product that number
 * is, once, and every later scan of that package resolves by itself.
 *
 * That is a deliberate refusal, not a missing feature. A wrong product
 * identity on a medical/dental consumable propagates into lot traceability,
 * expiry alerts, consumption records and recall handling — every one of which
 * is only as trustworthy as this one decision.
 *
 * ── TWO EXITS, TWO DIFFERENT PERMISSIONS ─────────────────────────────────
 * "Map to an existing product" calls POST /inventory/scan/gtin-mappings and
 * needs backend `inventory.product.manage`.
 * "Create a new product" hands off to the PRE-EXISTING product-creation
 * contract (POST /inventory), which is gated by its own, narrower role list.
 * The two are gated separately here BECAUSE they are gated separately on the
 * server — a WAREHOUSE_MANAGER may map but may not create, and showing them as
 * one button would produce a 403 the operator cannot act on.
 *
 * Every gate here is usability. The backend re-checks both, so a hand-typed
 * request from a role that only holds `inventory.scan` is refused regardless
 * of what this component renders.
 *
 * ── THE PARSED DATA SURVIVES ─────────────────────────────────────────────
 * Mapping does not consume the scan. `onMapped` hands the caller back the item
 * it just bound, and the caller continues into the receive step with the SAME
 * decoded lot/expiry/serial it already had. The operator never rescans the box.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link2, Loader2, PlusCircle, X } from 'lucide-react';
import { inventoryScanService, inventoryService } from '../../services/api';
import Gs1PackageDetails from './Gs1PackageDetails';
import SearchableSelect, { type SearchableOption } from './SearchableSelect';
import { gs1ErrorMessageKey } from './gs1Scan';
import type { Gs1Parsed } from './inventoryApiTypes';

const ITEM_PAGE_SIZE = 20;

export interface Gs1MappingTarget {
  /** Canonical GTIN-14 decoded from the package — never the raw carrier string. */
  gtin: string;
  rawCode: string;
  parsed: Gs1Parsed;
}

export default function Gs1MappingModal({
  target,
  canMapExisting,
  canCreateProduct,
  onClose,
  onMapped,
  onCreateProduct,
}: {
  target: Gs1MappingTarget;
  /** Mirrors backend `inventory.product.manage` for THIS item's clinic. */
  canMapExisting: boolean;
  /** Mirrors the pre-existing POST /inventory role list. */
  canCreateProduct: boolean;
  onClose: () => void;
  onMapped: (item: { id: string; name: string }) => void;
  onCreateProduct: () => void;
}) {
  const { t } = useTranslation(['inventory', 'common']);

  const [itemId, setItemId] = useState('');
  const [itemName, setItemName] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [errorKey, setErrorKey] = useState<string | null>(null);

  const alive = useRef(true);
  useEffect(() => () => {
    alive.current = false;
  }, []);

  const fetchItems = useCallback(async (query: string): Promise<SearchableOption[]> => {
    const res = await inventoryService.getAll({ search: query || undefined, limit: ITEM_PAGE_SIZE });
    const rows = res.data ?? [];
    return (Array.isArray(rows) ? rows : []).map((item: { id: string; name: string; barcode?: string | null }) => ({
      id: item.id,
      label: item.name,
      sublabel: item.barcode ?? undefined,
    }));
  }, []);

  const submit = async () => {
    if (!itemId) {
      setErrorKey('inventory:scan.gs1.errors.selectProduct');
      return;
    }
    setErrorKey(null);
    setSubmitting(true);
    try {
      const res = await inventoryScanService.mapGtin(target.gtin, itemId);
      const mapped = res.data?.item ?? { id: itemId, name: itemName };
      onMapped({ id: mapped.id, name: mapped.name });
    } catch (err: unknown) {
      const response = (err as { response?: { data?: { code?: string } } })?.response;
      if (alive.current) setErrorKey(gs1ErrorMessageKey(response?.data?.code));
    } finally {
      if (alive.current) setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-end sm:items-center justify-center bg-black/50 p-0 sm:p-4">
      <div data-testid="gs1-mapping-modal" className="w-full sm:max-w-lg bg-white dark:bg-gray-900 rounded-t-2xl sm:rounded-2xl max-h-[92vh] overflow-y-auto">
        <div className="flex items-start justify-between p-4 border-b border-gray-200 dark:border-gray-700">
          <div className="min-w-0">
            <h2 className="text-base font-bold text-gray-900 dark:text-white">
              {t('inventory:scan.gs1.unmappedTitle')}
            </h2>
            <p className="text-sm text-gray-600 dark:text-gray-300">
              {t('inventory:scan.gs1.unmappedDescription')}
            </p>
          </div>
          <button
            onClick={onClose}
            aria-label={t('common:close')}
            className="p-2 rounded-lg text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-800"
          >
            <X size={18} />
          </button>
        </div>

        <div className="p-4 space-y-4">
          <Gs1PackageDetails parsed={target.parsed} />

          {canMapExisting ? (
            <div>
              <label className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-1">
                {t('inventory:scan.gs1.mapToExisting')}
              </label>
              <SearchableSelect
                value={itemId}
                selectedLabel={itemName}
                ariaLabel={t('inventory:scan.gs1.mapToExisting')}
                placeholder={t('inventory:purchaseInvoices.selectItem')}
                fetchOptions={fetchItems}
                onChange={(id, option) => {
                  setItemId(id);
                  setItemName(option?.label ?? '');
                }}
              />
              <button
                data-testid="gs1-map-confirm"
                onClick={submit}
                disabled={submitting}
                className="mt-3 w-full flex items-center justify-center gap-2 px-4 py-3 rounded-xl text-sm font-semibold bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-60"
              >
                {submitting ? <Loader2 size={16} className="animate-spin" /> : <Link2 size={16} />}
                {t('inventory:scan.gs1.confirmMapping')}
              </button>
            </div>
          ) : (
            <p data-testid="gs1-map-denied" className="text-sm text-gray-500 dark:text-gray-400">
              {t('inventory:scan.gs1.mappingNotPermitted')}
            </p>
          )}

          {canCreateProduct && (
            <button
              data-testid="gs1-create-product"
              onClick={onCreateProduct}
              className="w-full flex items-center justify-center gap-2 px-4 py-3 rounded-xl text-sm font-semibold bg-gray-100 dark:bg-gray-800 text-gray-700 dark:text-gray-200"
            >
              <PlusCircle size={16} /> {t('inventory:scan.gs1.createProduct')}
            </button>
          )}

          {errorKey && (
            <p data-testid="gs1-map-error" className="text-sm text-red-600 dark:text-red-400">
              {t(errorKey)}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
