/**
 * CustodyLabelPrintModal.tsx — EPIC-05-TRACE-UNIT-001-R1, reshaped by R4
 * (one-click physical identity) and again by R5 (product-level reconciliation).
 *
 * "Etiket Yazdır" on the Stok & Tedarik Pro overview: pick a product, see how
 * many stickers it still needs, press the one that says what you want.
 *
 * ── WHAT R5 CHANGED, AND THE PRODUCTION DEFECT BEHIND IT ─────────────────
 * Through R4 this dialog read raw custody ROWS — GET /inventory/custody — and
 * asked the operator to tick them. That could only ever answer "here are the
 * parcels I know about", and production asks a different question:
 *
 *     I am holding 15 boxes of Bonding Ajanı. Ten already carry a sticker.
 *     How many stickers do I still need?
 *
 * Two things made the row list unable to answer it.
 *
 *   1. Stock that entered through a path writing NO custody record — an
 *      opening stock, an Excel import, a manual `Stok Hareketi Ekle → Giriş`,
 *      a positive adjustment — had no row to tick. The dialog said
 *      "Etiketlenebilir fiziksel kayıt bulunamadı" over a shelf holding five
 *      boxes, while Stok Yönetimi on the next tab said "Depoda Kullanılabilir:
 *      5". Both screens were reading the same clinic.
 *   2. After a successful first print of ten boxes, the ten identities the
 *      print correctly created came back as TEN IDENTICAL ROWS. The operator
 *      who wanted "five more, please" had to read ten indistinguishable lines
 *      to work out that ten of the fifteen were done.
 *
 * So the dialog now renders GROUPS, from GET /inventory/custody/label-groups:
 * one line per product (per batch for LOT/SERIALIZED), carrying the three
 * numbers the decision actually needs.
 *
 *     Bonding Ajanı
 *     Depoda: 15 · Kayıtlı etiketler: 10 · Yeni/etiketsiz: 5
 *     [ Yeni 5 etiketi oluştur ve yazdır ] [ Mevcut 10 etiketi yeniden yazdır ] [ Tümü (15) ]
 *
 * ── THE THREE ACTIONS ARE THE WHOLE UX, AND THEY ARE UNAMBIGUOUS ─────────
 * There is NO quantity input and NO split workflow — R4 deleted both and R5
 * does not bring them back. Each button states its own count in its own label,
 * so what comes out of the printer is written on the thing you pressed:
 *
 *   NEW       creates exactly the missing identities and prints ONLY those.
 *   EXISTING  creates NOTHING and reprints the same persisted codes. This is
 *             the invariant every operator ultimately relies on, and it is now
 *             an explicit mode rather than an emergent property of which rows
 *             happened to be ticked.
 *   ALL       creates the missing identities and prints existing + new.
 *
 * The server re-derives all of it under the item's row lock, so a stale count
 * on screen cannot cause a wrong print — it can only cause a refusal.
 *
 * ── THIS IS AN ENTRY POINT, NOT A SECOND LABEL SUBSYSTEM ─────────────────
 * It prints through labelPrinting.ts exactly as before, which posts to the
 * canonical label routes. It contains no renderer and no identifier generator;
 * the §I3 tripwire forbidding `crypto.`/`randomUUID` in this file is still in
 * force and still passes. Every code on every sheet is the server's, minted
 * inside the transaction that persists it.
 *
 * ── WHY IT ALWAYS RELOADS AFTER A PRINT ──────────────────────────────────
 * R4 reloaded only when the server reported creating something. R5 reloads
 * after every successful print, because the numbers on screen ARE the state
 * that changed: a reprint leaves them identical (so the reload is free and
 * shows the same line), and anything else moves quantity from the unlabeled
 * column to the labeled one. Showing "Yeni/etiketsiz: 5" after successfully
 * printing those five would invite the operator to print them twice.
 *
 * ── THE LIST IS CAPPED, AND SAYS SO ──────────────────────────────────────
 * Unchanged in spirit from R2, and much less likely to bite: the group list is
 * one entry per PRODUCT rather than one per box, so reaching the cap now means
 * a genuinely large catalogue. The product filter remains a SERVER parameter,
 * so narrowing reaches past the cap instead of re-filtering the same page, and
 * the server reports `capped` itself rather than leaving this file to infer it
 * from a full page.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Loader2, Printer, X } from 'lucide-react';
import { inventoryCustodyService, inventoryService } from '../../services/api';
import SearchableSelect, { type SearchableOption } from './SearchableSelect';
import { printWarehouseGroupLabels, labelErrorMessageKey, MAX_LABEL_SELECTION } from './labelPrinting';
import { newMaterializationRequestId } from './unitMaterialization';
import type { WarehouseLabelGroupDto } from './inventoryApiTypes';
import { getLocalizedErrorMessage } from '../../utils/errors';

/**
 * Mirror of WAREHOUSE_LABEL_GROUP_LIMIT in
 * server/src/services/inventory/custodyService.ts. Kept in lockstep by a
 * source tripwire in pages/inventory/__tests__/unitTraceabilityUi.test.ts,
 * because the whole point of the notice is that the number it names is real.
 */
export const CUSTODY_LIST_LIMIT = 200;

/** The three operator choices, in the order they are offered. */
type PrintMode = 'NEW' | 'EXISTING' | 'ALL';

export default function CustodyLabelPrintModal({
  onClose,
  /**
   * Whether this operator may bring NEW physical identities into existence — a
   * strictly narrower authority than being here at all: the dialog is gated on
   * `inventory.location.read` (canPrintInventoryLabels), the identity-creating
   * half on `inventory.transfer.create` (canTransferInventoryCustody). DENTIST
   * and ASSISTANT hold the first and not the second.
   *
   * R5 keeps R4's rule and applies it per ACTION rather than per row, which it
   * could not do before: "yeniden yazdır" writes nothing and is offered to
   * everyone, while the two actions that would create identities are disabled
   * with the reason stated, so nobody meets a 403 they could have been warned
   * about. The server re-decides regardless. Defaults to false: a caller that
   * forgets it gets the cautious wording, never a promise the server refuses.
   */
  canMaterializeUnits = false,
}: {
  onClose: () => void;
  canMaterializeUnits?: boolean;
}) {
  const { t } = useTranslation(['inventory', 'common']);

  const [groups, setGroups] = useState<WarehouseLabelGroupDto[]>([]);
  const [capped, setCapped] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [itemId, setItemId] = useState('');
  const [itemName, setItemName] = useState('');
  const [printingKey, setPrintingKey] = useState<string | null>(null);
  const [printNotice, setPrintNotice] = useState<string | null>(null);

  /**
   * The command key for the CURRENT print intent. Minted once and reused for
   * every attempt at it — including retries after a failure — and rotated only
   * after a print that actually succeeded. A key regenerated on every click
   * would be no key at all.
   *
   * Correctness does not depend on it: the server's decision is idempotent by
   * STATE (an already-labeled group reports `unlabeledQuantity: 0`), so even a
   * retry carrying a fresh key prints the same codes and creates nothing. What
   * the stable key buys is that the retry is audited as the same command.
   */
  const printRequestId = useRef<string>(newMaterializationRequestId());

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    // A "5 identities created" banner must not outlive the list it described —
    // narrowing to a different product would otherwise leave it hanging over a
    // line it has nothing to do with. Safe for the print's own reload, which
    // sets the notice AFTER awaiting this.
    setPrintNotice(null);
    try {
      const res = await inventoryCustodyService.getLabelGroups(itemId ? { itemId } : undefined);
      setGroups(Array.isArray(res.data?.groups) ? res.data.groups : []);
      setCapped(Boolean(res.data?.capped));
    } catch (err: any) {
      setError(getLocalizedErrorMessage(err, t('inventory:custody.errors.generic')));
    } finally {
      setLoading(false);
    }
  }, [itemId, t]);

  useEffect(() => { load(); }, [load]);

  const fetchItems = useCallback(async (query: string): Promise<SearchableOption[]> => {
    // EPIC-05-UX-CONV-001 — labels are for parcels that already exist, so a Pasif (inactive)
    // product's stock must stay printable.
    const res = await inventoryService.getAll({ search: query || undefined, limit: 20, isActive: 'all' });
    return (res.data ?? []).map((item: { id: string; name: string }) => ({ id: item.id, label: item.name }));
  }, []);

  /**
   * The ONE print path. Names the group and the mode and lets the SERVER
   * decide which rows that means — which is the only way the NEW action can
   * work at all, since the identities it prints do not exist when it is
   * pressed.
   */
  const runPrint = async (group: WarehouseLabelGroupDto, mode: PrintMode) => {
    setPrintingKey(`${group.groupKey}:${mode}`);
    setError(null);
    try {
      const outcome = await printWarehouseGroupLabels(
        { itemId: group.itemId, batchId: group.batchId },
        mode,
        printRequestId.current,
      );
      // Rotated only on SUCCESS: a retry after a failure must carry the same
      // key, so the server sees one command rather than two.
      printRequestId.current = newMaterializationRequestId();
      // Always reloaded — the counts on screen ARE the state this print
      // changed. See the header for why R4's conditional reload is not enough.
      await load();
      // Stated only when the server SAID how many, never inferred from the
      // counts on screen, so the dialog cannot claim a first print that did
      // not happen.
      if (outcome.materializedCount) {
        setPrintNotice(t('inventory:labels.materialize.done', { count: outcome.materializedCount }));
      }
    } catch (err: any) {
      setError(t(await labelErrorMessageKey(err)));
    } finally {
      setPrintingKey(null);
    }
  };

  const printing = printingKey !== null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 px-4">
      <div
        data-testid="custody-label-print-modal"
        className="bg-white dark:bg-gray-800 rounded-xl shadow-xl w-full max-w-3xl p-6 max-h-[92vh] flex flex-col"
      >
        <div className="flex justify-between items-start mb-3">
          <div>
            <h2 className="text-base font-semibold text-gray-900 dark:text-white">
              {t('inventory:labels.modal.title')}
            </h2>
            {/* The GROUP hint, deliberately its own key rather than the row
                surfaces' `reprintHint`: this dialog describes three numbers
                per product, and the board — which still prints by row — needs
                the row sentence. One shared string could only be wrong on one
                of the two screens. */}
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
              {t('inventory:labels.groupHint')}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={t('common:close')}
            className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200"
          >
            <X size={18} />
          </button>
        </div>

        {error && <p role="alert" className="text-red-600 text-sm mb-3">{error}</p>}

        {printNotice && (
          <p
            data-testid="custody-unit-split-notice"
            className="mb-3 rounded-lg border border-emerald-200 dark:border-emerald-900/50 bg-emerald-50 dark:bg-emerald-900/20 px-3 py-2 text-xs text-emerald-800 dark:text-emerald-200"
          >
            {printNotice}
          </p>
        )}

        {capped && (
          <p
            data-testid="custody-label-list-capped"
            className="mb-3 rounded-lg border border-amber-200 dark:border-amber-900/50 bg-amber-50 dark:bg-amber-900/20 px-3 py-2 text-xs text-amber-800 dark:text-amber-200"
          >
            {t('inventory:labels.modal.capped', { count: CUSTODY_LIST_LIMIT })}
          </p>
        )}

        <div className="mb-3">
          <label className="block text-xs font-medium text-gray-700 dark:text-gray-300 mb-1">
            {t('inventory:custody.filters.itemSearch')}
          </label>
          <SearchableSelect
            value={itemId}
            selectedLabel={itemName}
            ariaLabel={t('inventory:custody.filters.itemSearch')}
            placeholder={t('inventory:labels.modal.allProducts')}
            fetchOptions={fetchItems}
            onChange={(id, option) => { setItemId(id); setItemName(option?.label ?? ''); }}
          />
        </div>

        <div className="flex-1 overflow-y-auto border border-gray-200 dark:border-gray-700 rounded-lg">
          {loading ? (
            <div className="flex items-center justify-center py-12 text-gray-400">
              <Loader2 className="animate-spin" size={22} />
            </div>
          ) : groups.length === 0 ? (
            <p className="py-12 text-center text-sm text-gray-400">{t('inventory:labels.modal.empty')}</p>
          ) : (
            <ul className="divide-y divide-gray-100 dark:divide-gray-700">
              {groups.map((group) => (
                <LabelGroupRow
                  key={group.groupKey}
                  group={group}
                  canMaterializeUnits={canMaterializeUnits}
                  printing={printing}
                  printingKey={printingKey}
                  // `void` makes the fire-and-forget deliberate rather than
                  // incidental — the same idiom CustodyBoard.tsx uses for its
                  // own async print handler. `runPrint` resolves after its own
                  // try/catch/finally has already rendered any failure into
                  // the error surface, so there is nothing left for a caller
                  // to await or to handle.
                  onPrint={(group, mode) => void runPrint(group, mode)}
                />
              ))}
            </ul>
          )}
        </div>

        <div className="flex items-center justify-end gap-3 pt-4">
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 text-sm rounded-lg border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700"
          >
            {t('common:close')}
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * ONE product group and its three actions.
 *
 * Extracted so the count/permission/cap reasoning for a row lives in one small
 * scope rather than inline in a map callback — there are three buttons, each
 * with its own count, its own cap check and its own permission rule, and the
 * combination is exactly where an off-by-one becomes a mislabeled shelf.
 */
function LabelGroupRow({
  group,
  canMaterializeUnits,
  printing,
  printingKey,
  onPrint,
}: {
  group: WarehouseLabelGroupDto;
  canMaterializeUnits: boolean;
  printing: boolean;
  printingKey: string | null;
  onPrint: (group: WarehouseLabelGroupDto, mode: PrintMode) => void;
}) {
  const { t } = useTranslation(['inventory', 'common']);

  // What each button will actually print. The server computes the same three
  // numbers from the same state; these are the ones it already sent us, not a
  // client-side re-derivation that could drift from it.
  const newCount = group.newLabelCount;
  const existingCount = group.existingLabelCount;
  const allCount = newCount + existingCount;

  // Creating identities is the narrower authority — see the modal's own prop
  // docs. Both actions that would create are gated identically, because they
  // create identically many.
  const createsIdentities = newCount > 0;
  const mayCreate = canMaterializeUnits || !createsIdentities;

  const actions: Array<{ mode: PrintMode; count: number; labelKey: string; testId: string }> = useMemo(
    () => [
      { mode: 'NEW', count: newCount, labelKey: 'inventory:labels.group.printNew', testId: 'new' },
      { mode: 'EXISTING', count: existingCount, labelKey: 'inventory:labels.group.reprintExisting', testId: 'existing' },
      { mode: 'ALL', count: allCount, labelKey: 'inventory:labels.group.printAll', testId: 'all' },
    ],
    [newCount, existingCount, allCount],
  );

  return (
    <li className="px-3 py-3" data-testid={`custody-label-group-${group.groupKey}`}>
      <p className="text-sm font-medium text-gray-900 dark:text-white truncate">{group.itemName}</p>
      <p className="text-xs text-gray-500 dark:text-gray-400">
        {t(`inventory:trackingTypes.${group.trackingType}.label`)}
        {group.lotNo ? ` · LOT ${group.lotNo}` : ''}
        {group.serialNo ? ` · SN ${group.serialNo}` : ''}
      </p>

      {/* THE THREE NUMBERS. This is the line R5 exists to put on screen, and
          its wording is the frozen product contract's own: Depoda / Kayıtlı
          etiket / Yeni-etiketsiz. */}
      <p
        data-testid={`custody-label-group-counts-${group.groupKey}`}
        className="mt-1 text-xs text-gray-600 dark:text-gray-300"
      >
        {t('inventory:labels.group.inWarehouse', { count: group.warehousePhysicalQuantity })}
        {' · '}
        {t('inventory:labels.group.labeled', { count: group.labeledQuantity })}
        {' · '}
        {t('inventory:labels.group.unlabeled', { count: group.unlabeledQuantity })}
      </p>

      {/* Drift is DISCLOSED, never silently absorbed: when the three numbers
          do not add up the operator is told, because the cause is pre-existing
          stock/custody divergence they may need to correct in Stok Yönetimi,
          not something this dialog can or should fix by printing. */}
      {!group.reconciled && (
        <p
          data-testid={`custody-label-group-drift-${group.groupKey}`}
          className="mt-1 text-xs text-amber-700 dark:text-amber-300"
        >
          {t('inventory:labels.group.driftNotice')}
        </p>
      )}

      {group.isExpired && (
        <p className="mt-1 text-xs text-red-600 dark:text-red-400">
          {t('inventory:labels.group.expiredLot')}
        </p>
      )}

      {createsIdentities && (
        <p
          data-testid={`custody-label-aggregate-notice-${group.groupKey}`}
          className="mt-1 text-xs text-amber-700 dark:text-amber-300"
        >
          {t(
            canMaterializeUnits
              ? 'inventory:labels.materialize.aggregateNotice'
              : 'inventory:labels.materialize.aggregateNoticeNoPermission',
            { quantity: newCount },
          )}
        </p>
      )}

      <div className="mt-2 flex flex-wrap gap-2">
        {actions.map((action) => {
          // A zero-count action has nothing to print. A NEW/ALL action this
          // role may not perform is refused here with the reason already
          // stated above, rather than as a 403 after the click. And the cap is
          // checked per action, because the server checks it per request.
          const overCap = action.count > MAX_LABEL_SELECTION;
          const needsCreate = action.mode !== 'EXISTING' && createsIdentities;
          const disabled =
            printing || action.count === 0 || overCap || (needsCreate && !mayCreate);
          return (
            <button
              key={action.mode}
              type="button"
              data-testid={`custody-label-group-print-${action.testId}-${group.groupKey}`}
              disabled={disabled}
              onClick={() => onPrint(group, action.mode)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold rounded-md border border-gray-200 dark:border-gray-600 text-gray-700 dark:text-gray-300 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50"
            >
              {printingKey === `${group.groupKey}:${action.mode}` ? (
                <Loader2 size={12} className="animate-spin" />
              ) : (
                <Printer size={12} />
              )}
              {t(action.labelKey, { count: action.count })}
            </button>
          );
        })}
      </div>

      {allCount > MAX_LABEL_SELECTION && (
        <p
          data-testid={`custody-label-cap-exceeded-${group.groupKey}`}
          role="alert"
          className="mt-2 text-xs text-red-700 dark:text-red-300"
        >
          {t('inventory:labels.errors.selectionOverCap', { max: MAX_LABEL_SELECTION })}
        </p>
      )}
    </li>
  );
}
