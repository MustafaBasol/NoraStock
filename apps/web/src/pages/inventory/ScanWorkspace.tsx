/**
 * ScanWorkspace.tsx — US-05.5 sequential scanning: scan, scan, scan builds a
 * running list; ONE action then applies to the whole list. Never a modal
 * form per scanned item (explicitly called out in the contract). Combines
 * the keyboard-wedge path (ScanInput, always the primary/default surface)
 * and the camera path (CameraScanner, toggled — for phone/tablet use). Big
 * touch targets throughout so it's usable on a tablet.
 *
 * Wired against the real backend (server/src/routes/inventoryScan.ts +
 * inventoryCustody.ts, landed by WS-C in this same checkout while this page
 * was being built): POST /inventory/scan/resolve returns only ids (a
 * ScanMatch), never display fields, so a resolved custodyRecordId is
 * followed up with GET /inventory/custody/:id to show item/location/holder
 * inline. A code that matches only an InventoryItem barcode (kind
 * 'item_barcode') or an unlinked batch has no custody record yet — it is
 * shown as identified but not actionable via the bulk buttons below, which
 * all operate on custodyRecordIds. For that case, GET /inventory/:id (an
 * existing, already tenant-scoped endpoint — no new backend contract) fills
 * in the item's name for display.
 *
 * EPIC-05-UX-CONV-001C-R1 (2026-08-30): production found a phone camera
 * repeatedly adding scans while one physical barcode sat in frame. The
 * camera path (source === 'camera') now defaults to single-scan mode: one
 * accepted read locks CameraScanner (see its own header note) and shows a
 * dedicated result card below instead of silently growing the list; the
 * user must tap "Tekrar Tara" to scan again. An explicit "Çoklu Tarama"
 * toggle restores the old continuous running-list behavior for camera use
 * (custody/warehouse batch workflows). The keyboard-wedge path is
 * unaffected — ScanInput already fires once per Enter, so it never had the
 * repeated-scan failure mode and needs no locking.
 */

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import {
  ScanLine,
  Camera,
  Keyboard,
  CheckCircle2,
  XCircle,
  Loader2,
  Copy,
  Trash2,
  UserCheck,
  Undo2,
  PackageCheck,
  Info,
  Stethoscope,
  Users,
  RotateCcw,
  PlusCircle,
  ScanEye,
  Layers,
  ArrowUpCircle,
  ArrowDownCircle,
  SlidersHorizontal,
  FileText,
  PackagePlus,
  Link2,
  ScanBarcode,
} from 'lucide-react';
import { inventoryScanService, inventoryCustodyService, inventoryService, inventoryUnitService, userService } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { useClinic } from '../../context/ClinicContext';
import {
  canManageInventory,
  canTransferInventoryCustody,
  canRecordInventoryStockIn,
  canRecordInventoryStockOut,
  canAdjustInventoryStock,
  canReturnHeldCustody,
  canReceiveCustodyReturn,
  canInitiateInventoryHandover,
  canManageInventoryProduct,
  canManageInventoryProcurement,
  canReceiveInventoryBatch,
} from '../../utils/permissions';
import ScanInput from '../../components/inventory/ScanInput';
import CameraScanner, { type CameraScanMode } from '../../components/inventory/CameraScanner';
import ModuleNotEntitled, { isModuleNotEntitledError } from '../../components/inventory/ModuleNotEntitled';
import { custodyErrorMessageKey, custodyLocationLabelKey } from '../../components/inventory/custodyLabels';
import Gs1PackageDetails from '../../components/inventory/Gs1PackageDetails';
import Gs1ReceiveModal, { type Gs1ReceiveTarget } from '../../components/inventory/Gs1ReceiveModal';
import Gs1MappingModal, { type Gs1MappingTarget } from '../../components/inventory/Gs1MappingModal';
import HibcMappingModal, { type HibcMappingTarget } from '../../components/inventory/HibcMappingModal';
import { hibcErrorMessageKey } from '../../components/inventory/gs1Scan';
// EPIC-05-GS1-UDI-001-R5 — the unknown-GTIN "Yeni Ürün Oluştur" exit now
// mounts this in place instead of navigating to /inventory?action=new-item,
// so the parsed package context never has to survive a page navigation.
import ItemFormModal from '../../components/inventory/InventoryItemFormModal';
import { wasOpeningStockReceivedOnCreate } from '../../components/inventory/openingStockTraceability';
// EPIC-05-UX-MOBILE-CLINIC-001-R2 — "Personele Zimmetle" now mounts this
// modal IN PLACE (see handleAssignToStaff/custodyTransferRow below) instead
// of navigating to /inventory?action=custody-transfer&itemId=<id>. Production
// found that navigation unmounted this whole scan session, so a "select a
// concrete clinic first" recovery meant closing the modal, losing the scan,
// navigating back here and rescanning. Mounting the SAME component here
// (same props, same service contract as Inventory.tsx's own usage) means its
// existing clinicId-reactive effect just re-fetches in place when the
// operator picks a clinic via the global ClinicSwitcher — no second copy of
// the assignment flow, no rescan.
import CustodyTransferModal from '../../components/inventory/CustodyTransferModal';
import type { InventoryUnitLite } from '../inventoryUnitHelpers';
import HibcPackageDetails from '../../components/inventory/HibcPackageDetails';
import type { ScanMatch, CustodyRecordDto, CustodyMutationResult, Gs1Parsed, HibcParsed } from '../../components/inventory/inventoryApiTypes';

/**
 * EPIC-05-GS1-UDI-001 adds `gs1_unmapped`: the package was DECODED — we hold a
 * valid GTIN and, usually, its lot/expiry — but no product in this clinic
 * claims that GTIN yet. Deliberately its own status rather than folding into
 * `not_found`: "we could not read this code" and "we read it perfectly and you
 * have not told us what it is" lead to completely different operator actions,
 * and only the second one is fixable from this screen.
 */
type ScanRowStatus =
  | 'resolving'
  | 'identified'
  | 'gs1_unmapped'
  | 'hibc_unmapped'
  // EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section H): the scanned serial matches
  // more than one product's batch (serialNo is unique only within an item —
  // see scanResolver.ts). Distinct from `not_found`: the code WAS read and
  // DOES exist, just not uniquely — the fix is picking the right product,
  // never rescanning.
  | 'ambiguous_serial'
  | 'not_found'
  | 'error'
  | 'applied'
  | 'apply_failed';

interface ScanRowItemLite {
  id: string;
  name: string;
  unit: string;
  /**
   * EPIC-05-TRACE-UNIT-001-R6-R2 — the item's OWN clinic, needed to resolve
   * the actor's per-clinic effective role for the verb-specific stock
   * predicates. Absent only in the brief window before this best-effort
   * enrichment (GET /inventory/:id) resolves — every predicate call site
   * fails CLOSED (hides the verb) until it does, matching the "identified,
   * no custody" branch's existing "detail may not have arrived yet" pattern.
   */
  clinicId: string;
}

interface ScanRow {
  key: string;
  code: string;
  status: ScanRowStatus;
  isBurst: boolean | null;
  /** Populated once GET /custody/:id resolves, for kinds that carry a custodyRecordId. */
  custodyRecord: CustodyRecordDto | null;
  /** Set for a match with no custody record (kind 'item_barcode', or a batch with no linked parcel) — identified, but nothing to act on here. */
  itemOnlyId: string | null;
  /** Best-effort display enrichment for itemOnlyId, fetched from the existing GET /inventory/:id. Absence never blocks the "identified, no custody" state from rendering. */
  itemDetail: ScanRowItemLite | null;
  /**
   * EPIC-05-GS1-UDI-001 — the decoded GS1/UDI package data, when the scanned
   * string was a GS1 element string. Null for a NoraStock QR or a plain
   * barcode, which carry no package metadata at all. Held on the ROW (not in
   * a modal's state) so it survives the mapping detour: after an unknown GTIN
   * is bound to a product, the receive step reads the lot/expiry from here
   * rather than asking the operator to rescan the box.
   */
  parsed: Gs1Parsed | null;
  /**
   * EPIC-05-AIDC-001E — the decoded HIBC/HIBCC package data, mirroring
   * `parsed` for HIBC instead of GS1. Held on the row for the exact same
   * reason: a matched item's receive step reads lot/serial from here without
   * asking for a rescan. Mutually exclusive with `parsed` in practice — a
   * scanned code classifies as GS1 or HIBC, never both.
   */
  hibcParsed: HibcParsed | null;
  errorMessageKey: string | null;
}

let rowCounter = 0;
function nextRowKey() {
  rowCounter += 1;
  return `row-${Date.now()}-${rowCounter}`;
}

/**
 * EPIC-05-TRACE-UNIT-001-R6-R2 — fails CLOSED while a scan row's `itemDetail`
 * (and therefore its `clinicId`) has not resolved yet: `canRecordInventoryStockIn/
 * StockOut`/`canAdjustInventoryStock` require a clinicId and have no default
 * to fail open into, by design.
 */
function verbAllowedForRow(
  predicate: (user: Parameters<typeof canRecordInventoryStockIn>[0], clinicId: string) => boolean,
  user: Parameters<typeof canRecordInventoryStockIn>[0],
  clinicId: string | undefined,
): boolean {
  return clinicId != null && predicate(user, clinicId);
}

interface PractitionerLite {
  id: string;
  firstName: string;
  lastName: string;
}

interface ClinicStaffLite {
  id: string;
  firstName: string;
  lastName: string;
}

/**
 * ItemOnlyActions — EPIC-05-CUSTODY-QUANTITY-001.
 *
 * The action set for a scan row that resolved to an InventoryItem but carries
 * NO custody record (kind 'item_barcode', or a batch with no linked parcel).
 * Extracted from SingleScanResultCard's own inline block so the camera
 * single-scan card and the keyboard/batch RUNNING LIST render the EXACT same
 * affordances from one implementation — production found the running-list row
 * was a dead end ("it scanned, and then nothing"): it displayed the item name
 * and offered no action at all, while the camera card offered four.
 *
 * "Personele Zimmetle" is the new one, and it is the reason this component
 * exists rather than the buttons staying inline. A quantity item with real
 * warehouse stock but no custody record could not be assigned from ANY
 * surface; it now deep-links into /inventory's own CustodyTransferModal
 * (?action=custody-transfer&itemId=<id>) exactly the way the stock buttons
 * already deep-link into its TransactionModal. NOTHING custody-related is
 * decided or mutated here: this file adds no second copy of the assignment
 * flow, and the running list's bulk-action bar is still fed only by rows that
 * carry a REAL custodyRecordId — a stock-only row never enters it, and no
 * synthetic id is ever minted for one.
 *
 * Every button is gated by the same predicate its existing equivalent uses:
 * stock in/out -> canRecordInventoryStockIn/StockOut, stock adjust ->
 * canAdjustInventoryStock (EPIC-05-TRACE-UNIT-001-R6-R2 — verb-specific,
 * mirror POST /inventory/:id/transactions's canRecordInventoryTransactionType),
 * item detail -> canManageInventory (mirrors
 * the item-update route), assign-to-staff -> canTransferInventoryCustody
 * (mirrors inventory.transfer.create, the permission the assignment endpoint
 * itself is gated on). Frontend visibility is usability only; every route
 * re-enforces its own permission server-side.
 */
function ItemOnlyActions({
  itemId,
  rowKey,
  compact,
  canStockIn,
  canStockOut,
  canAdjust,
  canViewItemDetail,
  canAssignToStaff,
  onOpenTransaction,
  onOpenItemDetail,
  onAssignToStaff,
  hideStockIn,
}: {
  itemId: string;
  /**
   * EPIC-05-UX-MOBILE-CLINIC-001-R2 — the row this button belongs to, passed
   * to onAssignToStaff INSTEAD of itemId. Two rows in the running list can
   * legitimately share the same itemOnlyId (e.g. two different unlinked
   * batches of the same item, each its own scan), so looking the row back up
   * by itemId alone would risk opening the transfer modal for the wrong row.
   */
  rowKey: string;
  /** Running-list row styling (small, wrapping) vs. the single-scan card's big touch targets. */
  compact?: boolean;
  /** EPIC-05-TRACE-UNIT-001-R6-R2: verb-specific — mirrors the caller's canRecordInventoryStockIn/StockOut/canAdjustInventoryStock. */
  canStockIn: boolean;
  canStockOut: boolean;
  canAdjust: boolean;
  canViewItemDetail: boolean;
  canAssignToStaff: boolean;
  onOpenTransaction: (itemId: string, type: 'in' | 'out' | 'adjustment') => void;
  onOpenItemDetail: (itemId: string) => void;
  onAssignToStaff: (rowKey: string) => void;
  /**
   * EPIC-05-INV-PROC-CONSISTENCY-001 (A1) — the row already offers the
   * GS1/HIBC-aware "Stok Girişi Yap" action (Gs1ReceiveModal), which carries
   * the decoded lot/manufacture/expiry forward. Showing this generic
   * "Stok Girişi" button alongside it is an ambiguous duplicate entry point
   * that silently drops that data (see A3) — suppress it in that case.
   */
  hideStockIn?: boolean;
}) {
  const { t } = useTranslation(['inventory', 'common']);
  const showStockIn = canStockIn && !hideStockIn;
  if (!showStockIn && !canStockOut && !canAdjust && !canViewItemDetail && !canAssignToStaff) return null;

  const base = compact
    ? 'flex items-center justify-center gap-1 px-2.5 py-1.5 text-xs font-semibold rounded-lg'
    : 'flex items-center justify-center gap-2 px-4 py-3 text-sm font-semibold rounded-xl';
  const size = compact ? 12 : 16;

  return (
    <div
      data-testid="scan-item-only-actions"
      className={compact ? 'flex flex-wrap gap-1.5 pt-1.5' : 'grid grid-cols-2 gap-2'}
    >
      {showStockIn && (
        <button
          onClick={() => onOpenTransaction(itemId, 'in')}
          className={`${base} bg-blue-600 text-white hover:bg-blue-700`}
        >
          <ArrowUpCircle size={size} /> {t('inventory:scan.actions.stockIn')}
        </button>
      )}
      {canStockOut && (
        <button
          onClick={() => onOpenTransaction(itemId, 'out')}
          className={`${base} bg-amber-600 text-white hover:bg-amber-700`}
        >
          <ArrowDownCircle size={size} /> {t('inventory:scan.actions.stockOut')}
        </button>
      )}
      {canAdjust && (
        <button
          onClick={() => onOpenTransaction(itemId, 'adjustment')}
          className={`${base} bg-gray-600 text-white hover:bg-gray-700`}
        >
          <SlidersHorizontal size={size} /> {t('inventory:scan.actions.stockAdjust')}
        </button>
      )}
      {canAssignToStaff && (
        <button
          onClick={() => onAssignToStaff(rowKey)}
          className={`${base} bg-indigo-600 text-white hover:bg-indigo-700`}
        >
          <Users size={size} /> {t('inventory:scan.actions.assignToStaff')}
        </button>
      )}
      {canViewItemDetail && (
        <button
          onClick={() => onOpenItemDetail(itemId)}
          className={`${base} bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600`}
        >
          <FileText size={size} /> {t('inventory:scan.actions.itemDetail')}
        </button>
      )}
    </div>
  );
}

/**
 * EPIC-05-UX-CONV-001C-R1 — the single-scan result screen. Renders exactly
 * one of the four cases the delivery report's brief names (registered
 * custody item / item-only quantity stock / not found / resolve error) for
 * the most recent camera scan, always with a "Tekrar Tara" action. Never
 * fetches anything itself — it only displays what `handleScan` already
 * resolved onto the row, so it exposes no permission or data the rest of
 * the page did not already have.
 *
 * EPIC-05-UX-CONV-001C-R2 — production found the recognized-item result was
 * a dead end ("tanıdı; ne yapacak şimdi?"). The two "identified" branches now
 * hand off to the existing inventory action contracts instead of stopping at
 * display: a quantity-based item's card gets Stok Girişi/Çıkışı/Düzeltme
 * (deep-links into Inventory.tsx's own TransactionModal — see its
 * ?action=stock-in|out|adjust handling) and Ürün Detayı (same deep-link into
 * its edit form), each gated by the exact permission its row-button
 * equivalent already uses; a custody-tracked item gets the same
 * transfer/return/handover controls the batch bulk-action bar already calls,
 * scoped to just this one record via `renderCustodyActions`. No new mutation
 * logic is added here — every action is either a navigation into the
 * existing page or the existing custody service call.
 */
function SingleScanResultCard({
  row,
  onScanAgain,
  onCreateItem,
  canCreateItem,
  onOpenTransaction,
  onOpenItemDetail,
  onAssignToStaff,
  onGs1Receive,
  onGs1Resolve,
  onHibcResolve,
  canGs1Receive,
  canGs1Resolve,
  canHibcResolve,
  canStockIn,
  canStockOut,
  canAdjust,
  canViewItemDetail,
  canAssignToStaff,
  renderCustodyActions,
}: {
  row: ScanRow;
  onScanAgain: () => void;
  onCreateItem: (code: string) => void;
  canCreateItem: boolean;
  /** EPIC-05-GS1-UDI-001 — open the review-and-confirm receipt for a decoded package. */
  onGs1Receive: () => void;
  /** EPIC-05-GS1-UDI-001 — open the map-or-create workflow for an unknown GTIN. */
  onGs1Resolve: () => void;
  /** EPIC-05-AIDC-001F — open the map-or-create workflow for an unknown HIBC identity. */
  onHibcResolve: () => void;
  /** Mirrors backend `inventory.receive` for THIS item's clinic. */
  canGs1Receive: boolean;
  /** True when the actor may either map an existing product or create one. */
  canGs1Resolve: boolean;
  /** Same permission as `canGs1Resolve` (`inventory.product.manage` / product creation) — HIBC mapping is gated identically to GTIN mapping. */
  canHibcResolve: boolean;
  onOpenTransaction: (itemId: string, type: 'in' | 'out' | 'adjustment') => void;
  onOpenItemDetail: (itemId: string) => void;
  /** EPIC-05-UX-MOBILE-CLINIC-001-R2 — takes the row's key, not its itemId; see ItemOnlyActions. */
  onAssignToStaff: (rowKey: string) => void;
  /** EPIC-05-TRACE-UNIT-001-R6-R2: verb-specific — mirrors the caller's canRecordInventoryStockIn/StockOut/canAdjustInventoryStock. */
  canStockIn: boolean;
  canStockOut: boolean;
  canAdjust: boolean;
  canViewItemDetail: boolean;
  canAssignToStaff: boolean;
  renderCustodyActions: (custodyRecordId: string) => React.ReactNode;
}) {
  const { t } = useTranslation(['inventory', 'common']);
  const scanAgainButton = (
    <button
      onClick={onScanAgain}
      className="flex items-center justify-center gap-2 px-5 py-3 text-sm font-semibold rounded-xl bg-gray-100 dark:bg-gray-700 text-gray-700 dark:text-gray-200 hover:bg-gray-200 dark:hover:bg-gray-600"
    >
      <RotateCcw size={16} /> {t('inventory:scan.scanAgain')}
    </button>
  );

  if (row.status === 'resolving') {
    return (
      <div className="card p-4 flex items-center gap-3">
        <Loader2 size={20} className="animate-spin text-blue-500" />
        <div className="min-w-0">
          <p className="text-sm font-mono text-gray-900 dark:text-white truncate">{row.code}</p>
          <p className="text-xs text-gray-400">{t('inventory:scan.resolving')}</p>
        </div>
      </div>
    );
  }

  if (row.status === 'identified' && row.custodyRecord) {
    const record = row.custodyRecord;
    return (
      <div className="card p-4 space-y-3 border-2 border-green-200 dark:border-green-800">
        <div className="flex items-start gap-2">
          <CheckCircle2 size={20} className="text-green-500 shrink-0 mt-0.5" />
          <div className="min-w-0">
            <p className="text-sm font-semibold text-gray-900 dark:text-white">{record.item.name}</p>
            <p className="text-xs font-mono text-gray-500 dark:text-gray-400">{row.code}</p>
            {(record.batch?.lotNo || record.batch?.serialNo) && (
              <p className="text-xs text-gray-500 dark:text-gray-400">
                {record.batch?.lotNo ? `${t('inventory:batches.fields.lotNo')}: ${record.batch.lotNo}` : ''}
                {record.batch?.lotNo && record.batch?.serialNo ? ' · ' : ''}
                {record.batch?.serialNo ? `${t('inventory:batches.fields.serialNo')}: ${record.batch.serialNo}` : ''}
              </p>
            )}
            <p className="text-xs text-gray-500 dark:text-gray-400">
              {t(custodyLocationLabelKey(record.location))}
              {record.custodian ? ` · ${record.custodian.firstName} ${record.custodian.lastName}` : ''}
            </p>
          </div>
        </div>
        <Gs1PackageDetails parsed={row.parsed} />
        <HibcPackageDetails parsed={row.hibcParsed} />
        {renderCustodyActions(record.id)}
        {scanAgainButton}
      </div>
    );
  }

  if (row.status === 'identified' && !row.custodyRecord) {
    const itemId = row.itemOnlyId;
    return (
      <div className="card p-4 space-y-3">
        <div className="flex items-start gap-2">
          <Info size={20} className="text-gray-400 shrink-0 mt-0.5" />
          <div className="min-w-0">
            {row.itemDetail && (
              <p className="text-sm font-semibold text-gray-900 dark:text-white">{row.itemDetail.name}</p>
            )}
            <p className="text-xs font-mono text-gray-500 dark:text-gray-400">{row.code}</p>
            <p className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:scan.identifiedNoCustody')}</p>
          </div>
        </div>
        <Gs1PackageDetails parsed={row.parsed} />
        <HibcPackageDetails parsed={row.hibcParsed} />
        {/*
          EPIC-05-GS1-UDI-001 — the GS1 path's primary action. Offered only
          when the package actually decoded (a plain barcode has no lot or
          expiry to carry into a batch) AND the actor holds `inventory.receive`
          for this item's clinic. It opens a review step; it never receives
          stock on click.
          EPIC-05-AIDC-001E widened the gate to `row.parsed || row.hibcParsed`
          — a decoded HIBC package has the same lot/serial to carry into a
          batch as a decoded GS1 one; only the source standard differs.
        */}
        {itemId && (row.parsed || row.hibcParsed) && canGs1Receive && (
          <button
            data-testid="gs1-open-receive"
            onClick={onGs1Receive}
            className="w-full flex items-center justify-center gap-2 px-5 py-3 text-sm font-semibold rounded-xl bg-blue-600 text-white hover:bg-blue-700"
          >
            <PackagePlus size={16} /> {t('inventory:scan.gs1.receiveAction')}
          </button>
        )}
        {itemId && (
          <ItemOnlyActions
            itemId={itemId}
            rowKey={row.key}
            canStockIn={canStockIn}
            canStockOut={canStockOut}
            canAdjust={canAdjust}
            canViewItemDetail={canViewItemDetail}
            canAssignToStaff={canAssignToStaff}
            onOpenTransaction={onOpenTransaction}
            onOpenItemDetail={onOpenItemDetail}
            onAssignToStaff={onAssignToStaff}
            hideStockIn={Boolean((row.parsed || row.hibcParsed) && canGs1Receive)}
          />
        )}
        {scanAgainButton}
      </div>
    );
  }

  // EPIC-05-GS1-UDI-001 — "GTIN tanımlı değil". Distinct from not_found: the
  // package IS understood, so its decoded data is shown and the operator is
  // offered the controlled map/create workflow rather than a dead end.
  if (row.status === 'gs1_unmapped') {
    return (
      <div data-testid="gs1-unmapped-card" className="card p-4 space-y-3 border-2 border-amber-200 dark:border-amber-800">
        <div className="flex items-start gap-2">
          <ScanBarcode size={20} className="text-amber-500 shrink-0 mt-0.5" />
          <div className="min-w-0">
            <p className="text-sm font-semibold text-gray-900 dark:text-white">{t('inventory:scan.gs1.unmappedTitle')}</p>
            <p className="text-xs font-mono text-gray-500 dark:text-gray-400">{row.code}</p>
            <p className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:scan.gs1.unmappedDescription')}</p>
          </div>
        </div>
        <Gs1PackageDetails parsed={row.parsed} />
        <div className="flex flex-col sm:flex-row gap-2">
          {canGs1Resolve ? (
            <button
              data-testid="gs1-open-mapping"
              onClick={onGs1Resolve}
              className="flex-1 flex items-center justify-center gap-2 px-5 py-3 text-sm font-semibold rounded-xl bg-blue-600 text-white hover:bg-blue-700"
            >
              <Link2 size={16} /> {t('inventory:scan.gs1.resolveAction')}
            </button>
          ) : (
            <p data-testid="gs1-resolve-denied" className="flex-1 text-xs text-gray-500 dark:text-gray-400 self-center">
              {t('inventory:scan.gs1.mappingNotPermitted')}
            </p>
          )}
          {scanAgainButton}
        </div>
      </div>
    );
  }

  // EPIC-05-AIDC-001F — the HIBC sibling of the gs1_unmapped branch above:
  // the message decoded cleanly (LIC+PCN+unit-of-measure) but no product in
  // this clinic claims that identity yet.
  if (row.status === 'hibc_unmapped') {
    return (
      <div data-testid="hibc-unmapped-card" className="card p-4 space-y-3 border-2 border-amber-200 dark:border-amber-800">
        <div className="flex items-start gap-2">
          <ScanBarcode size={20} className="text-amber-500 shrink-0 mt-0.5" />
          <div className="min-w-0">
            <p className="text-sm font-semibold text-gray-900 dark:text-white">{t('inventory:scan.hibc.unmappedTitle')}</p>
            <p className="text-xs font-mono text-gray-500 dark:text-gray-400">{row.code}</p>
            <p className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:scan.hibc.unmappedDescription')}</p>
          </div>
        </div>
        {/* EPIC-05-AIDC-001F, controller review round 1 — see the running-list
            row's identical block for why this is shown instead of a silent
            fallback: the product was created but its identity mapping failed. */}
        {row.errorMessageKey && (
          <p data-testid="hibc-create-map-error" className="text-xs text-red-600 dark:text-red-400">
            {t(row.errorMessageKey)}
          </p>
        )}
        <HibcPackageDetails parsed={row.hibcParsed} />
        <div className="flex flex-col sm:flex-row gap-2">
          {canHibcResolve ? (
            <button
              data-testid="hibc-open-mapping"
              onClick={onHibcResolve}
              className="flex-1 flex items-center justify-center gap-2 px-5 py-3 text-sm font-semibold rounded-xl bg-blue-600 text-white hover:bg-blue-700"
            >
              <Link2 size={16} /> {t('inventory:scan.hibc.resolveAction')}
            </button>
          ) : (
            <p data-testid="hibc-resolve-denied" className="flex-1 text-xs text-gray-500 dark:text-gray-400 self-center">
              {t('inventory:scan.hibc.mappingNotPermitted')}
            </p>
          )}
          {scanAgainButton}
        </div>
      </div>
    );
  }

  // EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section H) — the scanned serial matches
  // more than one product's batch. Not a "code not read" failure (not_found)
  // nor an unmapped-but-real package (gs1_unmapped/hibc_unmapped) — the
  // operator must disambiguate by product, which this screen does not do, so
  // the only offered action is scanning again (e.g. with the item's own
  // GTIN/barcode also present, or after locating the product manually).
  if (row.status === 'ambiguous_serial') {
    return (
      <div data-testid="ambiguous-serial-card" className="card p-4 space-y-3 border-2 border-amber-200 dark:border-amber-800">
        <div className="flex items-start gap-2">
          <ScanBarcode size={20} className="text-amber-500 shrink-0 mt-0.5" />
          <div className="min-w-0">
            <p className="text-sm font-semibold text-gray-900 dark:text-white">{t('inventory:scan.result.ambiguousSerialTitle')}</p>
            <p className="text-xs font-mono text-gray-500 dark:text-gray-400">{row.code}</p>
            <p className="text-xs text-gray-500 dark:text-gray-400">{t('inventory:scan.result.ambiguousSerialDescription')}</p>
          </div>
        </div>
        <div className="flex flex-col sm:flex-row gap-2">
          {scanAgainButton}
        </div>
      </div>
    );
  }

  if (row.status === 'not_found') {
    return (
      <div className="card p-4 space-y-3 border-2 border-amber-200 dark:border-amber-800">
        <div className="flex items-start gap-2">
          <XCircle size={20} className="text-amber-500 shrink-0 mt-0.5" />
          <div className="min-w-0">
            <p className="text-sm font-semibold text-gray-900 dark:text-white">{t('inventory:scan.result.notFoundTitle')}</p>
            <p className="text-xs font-mono text-gray-500 dark:text-gray-400">{row.code}</p>
          </div>
        </div>
        {/*
          EPIC-05-AIDC-001E — the package decoded structurally as HIBC, but no
          product in this clinic claims the raw string yet (THE BLOCKER: HIBC
          never produces a GTIN, so unlike GS1 there is no map/create-with-
          identity offer to make — see hibc.ts). Shown so the operator sees
          the LIC/PCN/lot/serial the scan actually read instead of a bare
          "not found"; "Yeni Ürün Oluştur" below still only prefills the
          legacy barcode field with the raw code, exactly as for any other
          unrecognised literal.
        */}
        <HibcPackageDetails parsed={row.hibcParsed} />
        <div className="flex flex-col sm:flex-row gap-2">
          {canCreateItem && (
            <button
              onClick={() => onCreateItem(row.code)}
              className="flex-1 flex items-center justify-center gap-2 px-5 py-3 text-sm font-semibold rounded-xl bg-blue-600 text-white hover:bg-blue-700"
            >
              <PlusCircle size={16} /> {t('inventory:scan.result.createItem')}
            </button>
          )}
          {scanAgainButton}
        </div>
      </div>
    );
  }

  // 'error' | 'apply_failed' — a bounded, already-translated backend error.
  return (
    <div className="card p-4 space-y-3 border-2 border-red-200 dark:border-red-800">
      <div className="flex items-start gap-2">
        <XCircle size={20} className="text-red-500 shrink-0 mt-0.5" />
        <div className="min-w-0">
          <p className="text-sm font-semibold text-gray-900 dark:text-white">{t('inventory:scan.result.errorTitle')}</p>
          <p className="text-xs font-mono text-gray-500 dark:text-gray-400">{row.code}</p>
          <p className="text-xs text-red-600 dark:text-red-400">{t(row.errorMessageKey ?? 'inventory:custody.errors.generic')}</p>
        </div>
      </div>
      {scanAgainButton}
    </div>
  );
}

export default function ScanWorkspace() {
  const { t } = useTranslation(['inventory', 'common']);
  const navigate = useNavigate();
  const { user } = useAuth();
  const { selectedClinicId } = useClinic();
  const [rows, setRows] = useState<ScanRow[]>([]);
  const [source, setSource] = useState<'keyboard' | 'camera'>('keyboard');
  // EPIC-05-UX-CONV-001C-R1: camera-only. 'single' is the default — one
  // accepted read locks the camera and shows a dedicated result card;
  // 'batch' restores the prior continuous running-list behavior. The
  // keyboard-wedge path has no mode of its own — it always behaves like the
  // old running list, since it never had the repeated-scan failure mode.
  const [cameraMode, setCameraMode] = useState<CameraScanMode>('single');
  // True from the instant a single-mode camera scan is accepted through
  // resolving/result/error, until the user taps "Tekrar Tara".
  const [cameraLocked, setCameraLocked] = useState(false);
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState<string | null>(null);
  const [moduleDisabled, setModuleDisabled] = useState(false);
  const [practitioners, setPractitioners] = useState<PractitionerLite[]>([]);
  const [selectedPractitionerId, setSelectedPractitionerId] = useState('');
  const [staffTargets, setStaffTargets] = useState<ClinicStaffLite[]>([]);
  const [selectedStaffTargetId, setSelectedStaffTargetId] = useState('');
  /**
   * EPIC-05-GS1-UDI-001 — the two GS1 workflows, each anchored to the scan ROW
   * that opened it rather than to a copy of its data. Keeping the row key means
   * a mapping that succeeds can write the resolved item straight back onto that
   * row, and the receive step that follows reads the SAME parsed package data
   * the scan produced — no rescan, and no second copy to drift.
   */
  const [gs1ReceiveRowKey, setGs1ReceiveRowKey] = useState<string | null>(null);
  const [gs1MappingRowKey, setGs1MappingRowKey] = useState<string | null>(null);
  /**
   * EPIC-05-AIDC-001F — the HIBC sibling of `gs1MappingRowKey`, same
   * anchor-to-row pattern, same reason: a successful mapping writes the
   * resolved item straight back onto this row and the receive step that
   * follows reads the SAME decoded lot/serial, no rescan.
   */
  const [hibcMappingRowKey, setHibcMappingRowKey] = useState<string | null>(null);
  /**
   * EPIC-05-GS1-UDI-001-R5 — the "Yeni Ürün Oluştur" exit's target row. Same
   * anchor-to-row pattern as the two states above, for the same reason: the
   * create form reads `row.parsed` directly (via gs1CreateRow below), so
   * there is nothing to hand off and nothing that can drift out of sync with
   * what the scan actually decoded.
   */
  const [gs1CreateRowKey, setGs1CreateRowKey] = useState<string | null>(null);
  /**
   * EPIC-05-UX-MOBILE-CLINIC-001-R2 — same anchor-to-row pattern as the GS1
   * keys above, for "Personele Zimmetle". Declared here (not next to
   * handleAssignToStaff) so it is defined before custodyTransferRow's memo.
   */
  const [custodyTransferRowKey, setCustodyTransferRowKey] = useState<string | null>(null);
  /** Only fetched once the create form can actually open — see the effect below. */
  const [gs1CreateUnits, setGs1CreateUnits] = useState<InventoryUnitLite[]>([]);
  const [gs1Notice, setGs1Notice] = useState<'received' | 'replayed' | null>(null);

  /**
   * EPIC-05-GS1-UDI-001 — which clinic the GTIN-mapping permission is resolved
   * against. An UNMAPPED GTIN has no item, so there is no record clinic to read
   * it from; the mapping will land in whichever clinic the backend resolves for
   * this request, which is the page's currently selected one.
   *
   * '' when the user is on "Tüm Klinikler". That is not a placeholder — it is
   * the fail-CLOSED answer: getEffectiveRoleForClinic returns null for a clinic
   * the user has no membership in, so the action hides. A user with
   * `canAccessAllClinics` is unaffected (that flag short-circuits the lookup
   * before clinicId is consulted), which is exactly the population for whom
   * "all clinics" is a normal working state.
   */
  const gs1PermissionClinicId = selectedClinicId && selectedClinicId !== 'all' ? selectedClinicId : '';
  /** Backend `inventory.product.manage` — binding a GTIN to an existing product. */
  const gs1CanMapExisting = canManageInventoryProduct(user, gs1PermissionClinicId);
  /**
   * Whether the unknown-GTIN workflow is worth opening at all: it is, if the
   * actor can do EITHER of the two things it offers. The modal then gates each
   * exit separately, because they are separately permissioned server-side
   * (a WAREHOUSE_MANAGER may map but may not create a product).
   */
  const gs1ResolveAllowed = gs1CanMapExisting || canManageInventory(user);
  /**
   * EPIC-05-AIDC-001F — the SAME permission as the GS1 unknown-product
   * workflow: `inventory.product.manage` (mapping) or product-create.
   * HIBC mapping is gated identically to GTIN mapping — there is no
   * separate permission for it — so this deliberately reuses
   * `gs1CanMapExisting`/`gs1ResolveAllowed` rather than a second computation.
   */
  const hibcCanMapExisting = gs1CanMapExisting;
  const hibcResolveAllowed = gs1ResolveAllowed;

  // A source or camera-mode switch starts the camera fresh, never carrying
  // a stale lock over from the prior context.
  useEffect(() => {
    setCameraLocked(false);
  }, [source, cameraMode]);

  // For the "hand off to a practitioner/assistant" bulk action — loaded
  // lazily/quietly; if it fails (e.g. no permission to initiate a handover
  // for this clinic) the control just stays hidden rather than blocking the
  // rest of the workspace.
  //
  // EPIC-05-UX-CONV-001 (custody-chain operational-flow correction):
  // previously used userService.getDoctors() (role==='doctor' only), which
  // silently excluded ASSISTANT even though it holds
  // inventory.handover.receive today — a stale, hardcoded role name doing a
  // job the permission matrix should. GET /users/handover-targets derives
  // eligibility from that matrix instead, and — like getClinicStaff — needs
  // one concrete clinic.
  useEffect(() => {
    if (!selectedClinicId || selectedClinicId === 'all') {
      setPractitioners([]);
      return;
    }
    userService
      .getHandoverTargets(selectedClinicId)
      .then((res) => setPractitioners(res.data ?? []))
      .catch(() => setPractitioners([]));
  }, [selectedClinicId]);

  // EPIC-05-UX-CONV-001: "Personele Transfer Et" target picker. Needs an
  // actual single current clinic — GET /users/clinic-staff requires clinicId
  // (custody records themselves are always one-clinic, so "Tüm Klinikler"
  // has no single staff list to offer). Backend re-validates the target is
  // active and in-clinic on the transfer call regardless; this list is only
  // a UX affordance, never the access control.
  useEffect(() => {
    if (!canTransferInventoryCustody(user) || !selectedClinicId || selectedClinicId === 'all') {
      setStaffTargets([]);
      return;
    }
    userService
      .getClinicStaff(selectedClinicId)
      .then((res) => setStaffTargets(res.data ?? []))
      .catch(() => setStaffTargets([]));
  }, [selectedClinicId, user]);

  // EPIC-05-GS1-UDI-001-R5 — the create-item form needs the same unit
  // picklist pages/Inventory.tsx feeds it. Fetched lazily (only once the
  // create form has actually been opened) rather than unconditionally on
  // every visit to this page, since most scan sessions never reach it.
  //
  // Controller review: units are CLINIC-SCOPED UI data, and `selectedClinicId`
  // can change while this modal is open (or between separate openings) —
  // depending on `gs1CreateRowKey` alone left a prior clinic's units visible
  // after a clinic switch. This now also depends on `selectedClinicId`;
  // closing the modal (`gs1CreateRowKey` -> null) synchronously clears the
  // list rather than leaving stale options behind for the next open; and a
  // `cancelled` flag (React's standard effect-cleanup guard) ensures a late
  // response from a PRIOR clinic/open — one already superseded by a dep
  // change or unmount — can never overwrite what the CURRENT clinic/open
  // should show, matching the pattern immediately above this one.
  useEffect(() => {
    if (!gs1CreateRowKey) {
      setGs1CreateUnits([]);
      return;
    }
    let cancelled = false;
    setGs1CreateUnits([]);
    inventoryUnitService
      .getAll({ includeInactive: 'true' })
      .then((res) => {
        if (cancelled) return;
        setGs1CreateUnits(res.data ?? []);
      })
      .catch(() => {
        if (cancelled) return;
        setGs1CreateUnits([]);
      });
    return () => {
      cancelled = true;
    };
  }, [gs1CreateRowKey, selectedClinicId]);

  const actionableRows = useMemo(
    () => rows.filter((r) => r.status === 'identified' && r.custodyRecord),
    [rows],
  );
  const actionableIds = useMemo(
    () => actionableRows.map((r) => r.custodyRecord!.id),
    [actionableRows],
  );

  const handleScan = useCallback((code: string, meta: { isBurst: boolean; skipDuplicateCheck?: boolean }) => {
    const trimmed = code.trim();
    if (!trimmed) return;

    const key = nextRowKey();
    // Single-camera mode has no "running list" semantics to protect: the
    // camera locks the instant a candidate is accepted and only unlocks on
    // the user's explicit "Tekrar Tara", so a same-barcode rescan can never
    // happen except as a deliberate fresh session — see handleCameraScan.
    const isDuplicate =
      !meta.skipDuplicateCheck &&
      rows.some((r) => r.code === trimmed && r.status !== 'error' && r.status !== 'not_found');
    if (isDuplicate) {
      setRows((prev) => [
        { key, code: trimmed, status: 'error', isBurst: meta.isBurst, custodyRecord: null, itemOnlyId: null, itemDetail: null, parsed: null, hibcParsed: null, errorMessageKey: 'inventory:scan.duplicateWarning' },
        ...prev,
      ]);
      return;
    }

    setRows((prev) => [
      { key, code: trimmed, status: 'resolving', isBurst: meta.isBurst, custodyRecord: null, itemOnlyId: null, itemDetail: null, parsed: null, hibcParsed: null, errorMessageKey: null },
      ...prev,
    ]);

    inventoryScanService
      // EPIC-05-AIDC-001E-R5: the RAW `code` param (not `trimmed`) — the
      // server's resolveScan(clinicId, rawCode) deliberately wants the exact,
      // untrimmed value so its HIBC classifier can see a real Modulo-43 SPACE
      // check character; it computes its own `rawCode.trim()` for every
      // DB/GS1/literal lookup (see scanResolver.ts's EPIC-05-AIDC-001E-R4
      // note). `trimmed` keeps its existing job everywhere else in this
      // function (duplicate detection, row display, downstream
      // barcode/manufacturerBarcode prefill via gs1Scan.ts) — unchanged
      // persistence semantics, per this round's scope.
      .resolve(code)
      .then(async (res) => {
        const match: ScanMatch = res.data;
        if (match.kind === 'not_found') {
          // EPIC-05-AIDC-001E — a HIBC message can decode structurally and
          // still match no product in this clinic (THE BLOCKER: HIBC never
          // produces a GTIN, so there is no mapping offer to make — see
          // hibc.ts). Keep the decode on the row so the operator sees LIC/
          // PCN/lot/serial rather than a bare "not found", even though the
          // create-item exit still only ever prefills the legacy barcode
          // field with the raw code (no product identity is invented here).
          const notFoundHibc: HibcParsed | null = match.hibcParsed ?? null;
          setRows((prev) =>
            prev.map((r) =>
              r.key === key
                ? { ...r, status: 'not_found', hibcParsed: notFoundHibc, errorMessageKey: 'inventory:scan.errors.codeNotFound' }
                : r,
            ),
          );
          return;
        }
        // EPIC-05-GS1-UDI-001 — decoded, but this clinic has not said what the
        // GTIN is yet. Handled BEFORE the item/custody branches because it
        // carries no itemId at all; the parsed package data is kept on the row
        // so the mapping step below never needs a rescan.
        if (match.kind === 'gs1_unmapped') {
          setRows((prev) => prev.map((r) => (r.key === key ? { ...r, status: 'gs1_unmapped', parsed: match.parsed } : r)));
          return;
        }
        // EPIC-05-AIDC-001F — the HIBC sibling of the block above: a decoded
        // HIBC identity (LIC+PCN+unit-of-measure) no product in this clinic
        // claims yet. Same "carries no itemId, handled before the item/
        // custody branches" reasoning.
        if (match.kind === 'hibc_unmapped') {
          setRows((prev) => prev.map((r) => (r.key === key ? { ...r, status: 'hibc_unmapped', hibcParsed: match.hibcParsed } : r)));
          return;
        }
        // EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section H) — the serial matched
        // more than one product; refused rather than guessed. Carries no
        // itemId (by construction — see inventoryApiTypes.ts), so it must be
        // handled here, before the "every remaining variant carries itemId"
        // branch below.
        if (match.kind === 'ambiguous_serial') {
          setRows((prev) =>
            prev.map((r) =>
              r.key === key ? { ...r, status: 'ambiguous_serial', errorMessageKey: 'inventory:scan.errors.ambiguousSerial' } : r,
            ),
          );
          return;
        }
        // Every remaining variant may carry decoded package data alongside its
        // ids — attach it before branching so both branches can display it.
        const parsedFields: Gs1Parsed | null = match.parsed ?? null;
        if (parsedFields) {
          setRows((prev) => prev.map((r) => (r.key === key ? { ...r, parsed: parsedFields } : r)));
        }
        // EPIC-05-AIDC-001E — the HIBC sibling of the block above. Mutually
        // exclusive with parsedFields in practice, attached the same way.
        const hibcParsedFields: HibcParsed | null = match.hibcParsed ?? null;
        if (hibcParsedFields) {
          setRows((prev) => prev.map((r) => (r.key === key ? { ...r, hibcParsed: hibcParsedFields } : r)));
        }
        if (match.kind === 'item_barcode' || !match.custodyRecordId) {
          // `match` is narrowed past the `not_found` early return above, and
          // every remaining ScanMatch variant carries `itemId`.
          const itemId = match.itemId;
          setRows((prev) => prev.map((r) => (r.key === key ? { ...r, status: 'identified', itemOnlyId: itemId } : r)));
          if (itemId) {
            // Best-effort display enrichment only — reuses the existing,
            // already tenant-scoped GET /inventory/:id rather than adding a
            // new backend contract. Its failure never blocks the
            // "identified, no custody" state above, which already renders
            // correctly without it.
            inventoryService
              .getById(itemId)
              .then((itemRes) => {
                const item = itemRes.data;
                setRows((prev) =>
                  prev.map((r) => (r.key === key ? { ...r, itemDetail: { id: item.id, name: item.name, unit: item.unit, clinicId: item.clinicId } } : r)),
                );
              })
              .catch(() => {});
          }
          return;
        }
        // A custody record exists — fetch its display detail (item/location/holder).
        const detailRes = await inventoryCustodyService.getOne(match.custodyRecordId);
        const record: CustodyRecordDto = detailRes.data?.record ?? detailRes.data;
        setRows((prev) => prev.map((r) => (r.key === key ? { ...r, status: 'identified', custodyRecord: record } : r)));
      })
      .catch((err) => {
        if (isModuleNotEntitledError(err)) {
          setModuleDisabled(true);
          return;
        }
        const code2 = err?.response?.data?.code as string | undefined;
        setRows((prev) =>
          prev.map((r) => (r.key === key ? { ...r, status: 'error', errorMessageKey: custodyErrorMessageKey(code2) } : r)),
        );
      });
  }, [rows]);

  // Camera-specific wrapper: in single mode, locks the moment a candidate is
  // ACCEPTED — before resolve/display even starts — matching the delivery
  // report's contract ("candidate accepted -> camera locked -> resolve ->
  // result"). Stays locked through resolving/result/error alike; only the
  // user's explicit "Tekrar Tara" (handleScanAgain below) clears it.
  const handleCameraScan = useCallback((code: string) => {
    if (cameraMode === 'single') setCameraLocked(true);
    // Single mode: the session-wide duplicate guard exists to protect the
    // running-list/batch workflow (don't add the same item twice while
    // building a list). It must not apply here — each single-mode scan is
    // its own fresh, deliberate session bounded by lock/"Tekrar Tara", so
    // rescanning the same barcode must resolve again, not warn.
    handleScan(code, { isBurst: false, skipDuplicateCheck: cameraMode === 'single' });
  }, [cameraMode, handleScan]);

  const handleScanAgain = useCallback(() => setCameraLocked(false), []);

  const handleCreateItemFromCode = useCallback((code: string) => {
    navigate(`/inventory?action=new-item&barcode=${encodeURIComponent(code)}`);
  }, [navigate]);

  const gs1ReceiveRow = useMemo(
    () => rows.find((r) => r.key === gs1ReceiveRowKey) ?? null,
    [rows, gs1ReceiveRowKey],
  );
  const gs1MappingRow = useMemo(
    () => rows.find((r) => r.key === gs1MappingRowKey) ?? null,
    [rows, gs1MappingRowKey],
  );
  /** EPIC-05-AIDC-001F — the HIBC sibling of `gs1MappingRow`. */
  const hibcMappingRow = useMemo(
    () => rows.find((r) => r.key === hibcMappingRowKey) ?? null,
    [rows, hibcMappingRowKey],
  );
  /** EPIC-05-GS1-UDI-001-R5 — the row the create-product form is open for. */
  const gs1CreateRow = useMemo(
    () => rows.find((r) => r.key === gs1CreateRowKey) ?? null,
    [rows, gs1CreateRowKey],
  );
  /** EPIC-05-UX-MOBILE-CLINIC-001-R2 — the row "Personele Zimmetle" is open for. */
  const custodyTransferRow = useMemo(
    () => rows.find((r) => r.key === custodyTransferRowKey) ?? null,
    [rows, custodyTransferRowKey],
  );

  /**
   * Shared by both unknown-GTIN exits (map to existing, create new): a
   * successful resolution does NOT close the workflow — it advances it. The
   * row becomes an ordinary identified item (so it renders and behaves
   * exactly like a GTIN that had been mapped all along) and the receive step
   * opens on the SAME row, still holding the lot/manufacture/expiry the
   * original scan decoded. That is the "do not require rescanning"
   * requirement, implemented as continuity of one row rather than as a data
   * hand-off.
   *
   * `openReceive` defaults to true (the "map to existing" exit always needs
   * the receive step). The create exit passes `false` when the create
   * payload already carried opening stock — see `handleGs1ItemCreated` —
   * so a create that already received its parcel never gets a follow-up
   * receive step defaulting to quantity 1 against the same lot.
   */
  const resolveGs1RowToItem = useCallback((
    row: ScanRow,
    item: { id: string; name: string },
    options?: { openReceive?: boolean },
  ) => {
    const openReceive = options?.openReceive ?? true;
    setRows((prev) =>
      prev.map((r) => (r.key === row.key ? { ...r, status: 'identified', itemOnlyId: item.id } : r)),
    );
    if (openReceive) {
      setGs1ReceiveRowKey(row.key);
    }
    // Same best-effort enrichment the ordinary item-only branch does, and for
    // the same reason: `itemDetail.clinicId` is what the verb predicates below
    // resolve the actor's per-clinic effective role against. Until it arrives
    // they fail CLOSED, so a failed fetch hides actions rather than granting
    // them — never the other way round.
    inventoryService
      .getById(item.id)
      .then((itemRes) => {
        const detail = itemRes.data;
        setRows((prev) =>
          prev.map((r) =>
            r.key === row.key
              ? { ...r, itemDetail: { id: detail.id, name: detail.name, unit: detail.unit, clinicId: detail.clinicId } }
              : r,
          ),
        );
      })
      .catch(() => {});
  }, []);

  const handleGs1Mapped = useCallback((row: ScanRow, item: { id: string; name: string }) => {
    setGs1MappingRowKey(null);
    resolveGs1RowToItem(row, item);
  }, [resolveGs1RowToItem]);

  /** EPIC-05-AIDC-001F — the HIBC sibling of `handleGs1Mapped`. */
  const handleHibcMapped = useCallback((row: ScanRow, item: { id: string; name: string }) => {
    setHibcMappingRowKey(null);
    resolveGs1RowToItem(row, item);
  }, [resolveGs1RowToItem]);

  /**
   * EPIC-05-GS1-UDI-001-R5 — the unknown-GTIN "create a new product" exit.
   *
   * Opens InventoryItemFormModal IN PLACE (no `/inventory?action=new-item`
   * navigation, unlike the plain unknown-barcode path below): a navigation
   * would drop the parsed GS1 package — lot, manufacture date, expiry,
   * serial — that only lives in THIS row's in-memory state. Staying on this
   * page is what lets the receive step resume without a second scan.
   */
  const handleGs1OpenCreate = useCallback((row: ScanRow) => {
    setGs1MappingRowKey(null);
    setGs1CreateRowKey(row.key);
  }, []);

  /**
   * EPIC-05-AIDC-001F — the HIBC sibling of `handleGs1OpenCreate`. Reuses the
   * SAME `gs1CreateRowKey`/`ItemFormModal` mount below (widened to also open
   * for a `hibcParsed` row) rather than a second create-modal mount — there is
   * exactly one product-creation surface in this file, GS1 or HIBC.
   */
  const handleHibcOpenCreate = useCallback((row: ScanRow) => {
    setHibcMappingRowKey(null);
    setGs1CreateRowKey(row.key);
  }, []);

  const handleGs1CreateCancel = useCallback(() => setGs1CreateRowKey(null), []);

  /**
   * Mirrors handleGs1Mapped: creation advances straight into the receive
   * step. Unlike `Gs1MappingModal` (which never closes itself on success —
   * `handleGs1Mapped` above owns clearing `gs1MappingRowKey`),
   * `InventoryItemFormModal` already calls its own `onClose` prop right
   * after `onSave` resolves (see its `handleSubmit`). This handler runs
   * INSIDE that same `onSave`, so it stays focused on advancing the row into
   * the receive step and deliberately does NOT also clear `gs1CreateRowKey`
   * — the modal's own `onClose` (`handleGs1CreateCancel`) is what does that,
   * exactly once, immediately afterward. Clearing it here too would be a
   * redundant second state transition for the same close.
   *
   * `openingStockAlreadyReceived` (EPIC-05-GS1-UDI-002-R2, controller review
   * on PR #693) is decided by the caller from the ACTUAL submitted create
   * payload (`wasOpeningStockReceivedOnCreate`), never inferred from
   * `trackingType` alone: when true, `POST /inventory` already created the
   * batch/transaction and incremented stock, so the receive step (which
   * would default to quantity 1 against a NEW requestId, and the batch
   * endpoint intentionally allows a same-lot repeat delivery) must not open,
   * or the operator could receive the same physical parcel twice.
   */
  const handleGs1ItemCreated = useCallback((
    row: ScanRow,
    item: { id: string; name: string },
    openingStockAlreadyReceived: boolean,
  ) => {
    resolveGs1RowToItem(row, item, { openReceive: !openingStockAlreadyReceived });
  }, [resolveGs1RowToItem]);

  // EPIC-05-UX-CONV-001C-R2 — the single-scan result card's action handoff
  // for a registered quantity-based item. Deep-links into the existing
  // /inventory page instead of reimplementing TransactionModal/ItemFormModal
  // here; see that page's own ?action= handling for the other half of this
  // contract. Only the item id travels — Inventory.tsx re-fetches the full
  // record itself (GET /inventory/:id) rather than trusting anything carried
  // from the scan.
  const handleOpenTransaction = useCallback((itemId: string, type: 'in' | 'out' | 'adjustment') => {
    const action = type === 'in' ? 'stock-in' : type === 'out' ? 'stock-out' : 'stock-adjust';
    navigate(`/inventory?action=${action}&itemId=${encodeURIComponent(itemId)}`);
  }, [navigate]);

  const handleOpenItemDetail = useCallback((itemId: string) => {
    navigate(`/inventory?action=item-detail&itemId=${encodeURIComponent(itemId)}`);
  }, [navigate]);

  // EPIC-05-UX-MOBILE-CLINIC-001-R2 — the item-only row's custody handoff.
  // Previously navigated to /inventory?action=custody-transfer&itemId=<id>,
  // which unmounted this whole scan session: a concrete-clinic-required
  // recovery meant closing the modal, losing the scan, and rescanning after
  // navigating back. Mounting CustodyTransferModal HERE (same component,
  // same props, same service contract as Inventory.tsx's own row-action
  // entry point — see custodyTransferRow below) keeps the scan session alive
  // underneath and lets the modal's own clinicId-reactive effect recover in
  // place when the operator picks a clinic via the global ClinicSwitcher.
  const handleAssignToStaff = useCallback((rowKey: string) => {
    setCustodyTransferRowKey(rowKey);
  }, []);

  const removeRow = (key: string) => setRows((prev) => prev.filter((r) => r.key !== key));
  const clearAll = () => setRows([]);

  // EPIC-05-UX-CONV-001C-R2: takes an explicit id list rather than reading
  // `actionableIds` from closure, so the single-scan card can apply a custody
  // action to just its own record — `actionableIds` covers every identified
  // custody row still in `rows`, which in single mode can include earlier
  // "Tekrar Tara" scans from the same session.
  const applyBulkAction = async (
    ids: string[],
    run: (ids: string[]) => Promise<{ data: { results: CustodyMutationResult[] } }>,
  ) => {
    if (ids.length === 0) return;
    setApplying(true);
    setApplyError(null);
    try {
      const res = await run(ids);
      const byId = new Map(res.data.results.map((r) => [r.custodyRecordId, r]));
      setRows((prev) =>
        prev.map((r) => {
          if (!r.custodyRecord || !ids.includes(r.custodyRecord.id)) return r;
          const result = byId.get(r.custodyRecord.id);
          if (!result) return r;
          if (result.ok) return { ...r, status: 'applied', custodyRecord: result.record };
          return { ...r, status: 'apply_failed', errorMessageKey: custodyErrorMessageKey(result.code) };
        }),
      );
    } catch (err: any) {
      if (isModuleNotEntitledError(err)) {
        setModuleDisabled(true);
        return;
      }
      setApplyError(custodyErrorMessageKey(err?.response?.data?.code));
    } finally {
      setApplying(false);
    }
  };

  // EPIC-05-UX-CONV-001C-R2 — the custody action controls, factored out so
  // the batch bulk-action bar (fed `actionableIds`, every identified custody
  // row) and the single-scan result card (fed just its own record's id) call
  // the exact same buttons/service calls instead of two implementations.
  //
  // Controller review fix: this renderer previously showed every verb to
  // ANY role that can reach the scan screen at all (canScanInventory),
  // relying on the backend to reject the ones a role doesn't hold — the
  // same asymmetry flagged for the quantity-transaction buttons, and
  // present in BOTH the pre-existing batch bar and the new single-result
  // card since they share this function. Fixing it here (rather than only
  // wrapping the new single-result card) closes the gap on both surfaces in
  // one place instead of leaving a known-bad batch bar in production and
  // duplicating the gating logic. Each button is now gated by the dedicated
  // predicate that mirrors its own backend verb exactly:
  //   - assignToMe / transferToStaff -> inventory.transfer.create (canTransferInventoryCustody)
  //   - initiateReturn               -> inventory.return.create   (canReturnHeldCustody)
  //   - receiveReturn                -> inventory.return.receive  (canReceiveCustodyReturn)
  //   - handoverToPractitioner       -> inventory.handover.create (canInitiateInventoryHandover)
  const renderCustodyActionControls = (ids: string[]) => (
    <div className="space-y-3">
      {applyError && <p className="text-sm text-red-600 dark:text-red-400">{t(applyError)}</p>}
      {(canTransferInventoryCustody(user) || canReturnHeldCustody(user) || canReceiveCustodyReturn(user)) && (
        <div className="flex flex-col sm:flex-row gap-3">
          {canTransferInventoryCustody(user) && (
            <button
              disabled={applying || !user}
              onClick={() => applyBulkAction(ids, (ids) => inventoryCustodyService.transfer({ custodyRecordIds: ids, toCustodianUserId: user!.id }))}
              className="flex-1 flex items-center justify-center gap-2 px-5 py-4 text-base font-semibold rounded-xl bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
            >
              <UserCheck size={20} /> {t('inventory:scan.actions.assignToMe')}
            </button>
          )}
          {canReturnHeldCustody(user) && (
            <button
              disabled={applying}
              onClick={() => applyBulkAction(ids, (ids) => inventoryCustodyService.initiateReturn({ custodyRecordIds: ids }))}
              className="flex-1 flex items-center justify-center gap-2 px-5 py-4 text-base font-semibold rounded-xl bg-amber-600 text-white hover:bg-amber-700 disabled:opacity-50"
            >
              <Undo2 size={20} /> {t('inventory:scan.actions.initiateReturn')}
            </button>
          )}
          {canReceiveCustodyReturn(user) && (
            <button
              disabled={applying}
              onClick={() => applyBulkAction(ids, (ids) => inventoryCustodyService.receiveReturn(ids))}
              className="flex-1 flex items-center justify-center gap-2 px-5 py-4 text-base font-semibold rounded-xl bg-green-600 text-white hover:bg-green-700 disabled:opacity-50"
            >
              <PackageCheck size={20} /> {t('inventory:scan.actions.receiveReturn')}
            </button>
          )}
        </div>
      )}

      {canInitiateInventoryHandover(user) && practitioners.length > 0 && (
        <div className="flex flex-col sm:flex-row gap-2 pt-1 border-t border-gray-100 dark:border-gray-700 mt-1">
          <select
            value={selectedPractitionerId}
            onChange={(e) => setSelectedPractitionerId(e.target.value)}
            className="flex-1 text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-3 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
          >
            <option value="">{t('inventory:scan.actions.selectPractitioner')}</option>
            {practitioners.map((p) => (
              <option key={p.id} value={p.id}>{p.firstName} {p.lastName}</option>
            ))}
          </select>
          <button
            disabled={applying || !selectedPractitionerId}
            onClick={() => applyBulkAction(ids, (ids) => inventoryCustodyService.handover({ custodyRecordIds: ids, toPractitionerUserId: selectedPractitionerId }))}
            className="flex items-center justify-center gap-2 px-5 py-3 text-sm font-semibold rounded-xl bg-purple-600 text-white hover:bg-purple-700 disabled:opacity-50"
          >
            <Stethoscope size={18} /> {t('inventory:scan.actions.handoverToPractitioner')}
          </button>
        </div>
      )}

      {canTransferInventoryCustody(user) && staffTargets.length > 0 && (
        <div className="flex flex-col sm:flex-row gap-2 pt-1 border-t border-gray-100 dark:border-gray-700 mt-1">
          <select
            value={selectedStaffTargetId}
            onChange={(e) => setSelectedStaffTargetId(e.target.value)}
            className="flex-1 text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-3 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
          >
            <option value="">{t('inventory:scan.actions.selectStaffTarget')}</option>
            {staffTargets.map((s) => (
              <option key={s.id} value={s.id}>{s.firstName} {s.lastName}</option>
            ))}
          </select>
          <button
            disabled={applying || !selectedStaffTargetId}
            onClick={() => applyBulkAction(ids, (ids) => inventoryCustodyService.transfer({ custodyRecordIds: ids, toCustodianUserId: selectedStaffTargetId }))}
            className="flex items-center justify-center gap-2 px-5 py-3 text-sm font-semibold rounded-xl bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50"
          >
            <Users size={18} /> {t('inventory:scan.actions.transferToStaff')}
          </button>
        </div>
      )}
    </div>
  );

  if (moduleDisabled) return <ModuleNotEntitled />;

  const statusIcon = (row: ScanRow) => {
    switch (row.status) {
      case 'resolving':
        return <Loader2 size={18} className="animate-spin text-blue-500" />;
      case 'identified':
        return <CheckCircle2 size={18} className="text-green-500" />;
      case 'applied':
        return <CheckCircle2 size={18} className="text-green-600" />;
      case 'not_found':
        return <XCircle size={18} className="text-gray-400" />;
      case 'error':
        return row.errorMessageKey === 'inventory:scan.duplicateWarning'
          ? <Copy size={18} className="text-amber-500" />
          : <XCircle size={18} className="text-red-500" />;
      case 'apply_failed':
        return <XCircle size={18} className="text-red-500" />;
      default:
        return null;
    }
  };

  // EPIC-05-UX-CONV-001C-R2 — single camera mode is a one-shot result screen,
  // not a running list: it must not show batch semantics like the
  // accumulated "N ürün tarandı" count or the multi-row bulk-action bar. The
  // underlying `rows` array is untouched (still one row per scan, batch mode
  // still owns it unchanged) — this only decides what renders below.
  const isSingleCameraMode = source === 'camera' && cameraMode === 'single';

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 bg-blue-100 dark:bg-blue-900 rounded-xl flex items-center justify-center">
          <ScanLine size={20} className="text-blue-600 dark:text-blue-400" />
        </div>
        <div>
          <h1 className="text-xl font-bold text-gray-900 dark:text-white">{t('inventory:scan.title')}</h1>
          <p className="text-sm text-gray-500 dark:text-gray-400">{t('inventory:scan.subtitle')}</p>
        </div>
      </div>

      {/* Source toggle */}
      <div className="flex gap-2">
        <button
          onClick={() => setSource('keyboard')}
          className={`flex-1 sm:flex-none flex items-center justify-center gap-2 px-5 py-3 rounded-xl text-sm font-medium border-2 transition-colors ${
            source === 'keyboard'
              ? 'border-blue-500 bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
              : 'border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300'
          }`}
        >
          <Keyboard size={18} /> {t('inventory:scan.sourceKeyboard')}
        </button>
        <button
          onClick={() => setSource('camera')}
          className={`flex-1 sm:flex-none flex items-center justify-center gap-2 px-5 py-3 rounded-xl text-sm font-medium border-2 transition-colors ${
            source === 'camera'
              ? 'border-blue-500 bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
              : 'border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300'
          }`}
        >
          <Camera size={18} /> {t('inventory:scan.sourceCamera')}
        </button>
      </div>

      {source === 'keyboard' ? (
        <ScanInput onScan={handleScan} />
      ) : (
        <>
          {/* EPIC-05-UX-CONV-001C-R1: camera-only single/batch toggle. */}
          <div className="flex gap-2" role="group" aria-label={t('inventory:scan.mode.groupLabel')}>
            <button
              onClick={() => setCameraMode('single')}
              className={`flex-1 flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm font-medium border-2 transition-colors ${
                cameraMode === 'single'
                  ? 'border-blue-500 bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
                  : 'border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300'
              }`}
            >
              <ScanEye size={16} /> {t('inventory:scan.mode.single')}
            </button>
            <button
              onClick={() => setCameraMode('batch')}
              className={`flex-1 flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl text-sm font-medium border-2 transition-colors ${
                cameraMode === 'batch'
                  ? 'border-blue-500 bg-blue-50 text-blue-700 dark:bg-blue-900/30 dark:text-blue-300'
                  : 'border-gray-200 dark:border-gray-700 text-gray-600 dark:text-gray-300'
              }`}
            >
              <Layers size={16} /> {t('inventory:scan.mode.batch')}
            </button>
          </div>

          <CameraScanner
            active={source === 'camera'}
            mode={cameraMode}
            locked={cameraLocked}
            onScan={handleCameraScan}
          />

          {cameraMode === 'single' && cameraLocked && rows[0] && (
            <SingleScanResultCard
              row={rows[0]}
              onScanAgain={handleScanAgain}
              onCreateItem={handleCreateItemFromCode}
              canCreateItem={canManageInventory(user)}
              onOpenTransaction={handleOpenTransaction}
              onOpenItemDetail={handleOpenItemDetail}
              onAssignToStaff={handleAssignToStaff}
              onGs1Receive={() => setGs1ReceiveRowKey(rows[0].key)}
              onGs1Resolve={() => setGs1MappingRowKey(rows[0].key)}
              onHibcResolve={() => setHibcMappingRowKey(rows[0].key)}
              canGs1Receive={verbAllowedForRow(canReceiveInventoryBatch, user, rows[0].itemDetail?.clinicId)}
              canGs1Resolve={gs1ResolveAllowed}
              canHibcResolve={hibcResolveAllowed}
              canStockIn={verbAllowedForRow(canRecordInventoryStockIn, user, rows[0].itemDetail?.clinicId)}
              canStockOut={verbAllowedForRow(canRecordInventoryStockOut, user, rows[0].itemDetail?.clinicId)}
              canAdjust={verbAllowedForRow(canAdjustInventoryStock, user, rows[0].itemDetail?.clinicId)}
              canViewItemDetail={canManageInventory(user)}
              canAssignToStaff={canTransferInventoryCustody(user)}
              renderCustodyActions={(custodyRecordId) => renderCustodyActionControls([custodyRecordId])}
            />
          )}
        </>
      )}

      {/* Running list — batch mode and the keyboard-wedge path only; single
          camera mode renders its own SingleScanResultCard above instead. */}
      {!isSingleCameraMode && (
      <div className="card overflow-hidden">
        <div className="flex items-center justify-between px-4 py-3 border-b border-gray-100 dark:border-gray-700">
          <p className="text-sm font-semibold text-gray-700 dark:text-gray-200">
            {t('inventory:scan.sessionCount', { count: rows.length })}
          </p>
          {rows.length > 0 && (
            <button
              onClick={clearAll}
              className="text-xs font-medium text-gray-400 hover:text-red-600 dark:hover:text-red-400"
            >
              {t('inventory:scan.clearAll')}
            </button>
          )}
        </div>

        {rows.length === 0 ? (
          <div className="text-center py-12 text-gray-400 dark:text-gray-500">
            <ScanLine size={36} className="mx-auto mb-2 opacity-40" />
            <p className="text-sm">{t('inventory:scan.empty')}</p>
          </div>
        ) : (
          <ul className="divide-y divide-gray-100 dark:divide-gray-700 max-h-[28rem] overflow-y-auto">
            {rows.map((row) => (
              <li key={row.key} className="flex items-center gap-3 px-4 py-3">
                <span className="shrink-0">{statusIcon(row)}</span>
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-mono text-gray-900 dark:text-white truncate">{row.code}</p>
                  {row.status === 'resolving' && (
                    <p className="text-xs text-gray-400">{t('inventory:scan.resolving')}</p>
                  )}
                  {row.status === 'identified' && row.custodyRecord && (
                    <p className="text-xs text-gray-500 dark:text-gray-400 truncate">
                      {row.custodyRecord.item.name}
                      {row.custodyRecord.batch?.lotNo ? ` · ${t('inventory:batches.fields.lotNo')}: ${row.custodyRecord.batch.lotNo}` : ''}
                      {row.custodyRecord.batch?.serialNo ? ` · ${t('inventory:batches.fields.serialNo')}: ${row.custodyRecord.batch.serialNo}` : ''}
                      {' · '}
                      {t(custodyLocationLabelKey(row.custodyRecord.location))}
                      {row.custodyRecord.custodian ? ` (${row.custodyRecord.custodian.firstName} ${row.custodyRecord.custodian.lastName})` : ''}
                    </p>
                  )}
                  {row.status === 'identified' && !row.custodyRecord && (
                    <>
                      <p className="text-xs text-gray-400 flex items-center gap-1">
                        <Info size={12} />
                        {row.itemDetail
                          ? t('inventory:scan.result.itemOnlyDetail', { name: row.itemDetail.name })
                          : t('inventory:scan.identifiedNoCustody')}
                      </p>
                      {/* EPIC-05-CUSTODY-QUANTITY-001: production found this
                          row was a DEAD END — the keyboard/barcode-reader path
                          identified a quantity item and then offered nothing,
                          because the bulk-action bar below only ever operates
                          on rows carrying a real custodyRecordId. It still
                          does: this is a PER-ROW handoff into the existing
                          /inventory action contracts, never a synthetic id
                          smuggled into the custody bulk actions. */}
                      {row.itemOnlyId && (
                        <ItemOnlyActions
                          itemId={row.itemOnlyId}
                          rowKey={row.key}
                          compact
                          canStockIn={verbAllowedForRow(canRecordInventoryStockIn, user, row.itemDetail?.clinicId)}
                          canStockOut={verbAllowedForRow(canRecordInventoryStockOut, user, row.itemDetail?.clinicId)}
                          canAdjust={verbAllowedForRow(canAdjustInventoryStock, user, row.itemDetail?.clinicId)}
                          canViewItemDetail={canManageInventory(user)}
                          canAssignToStaff={canTransferInventoryCustody(user)}
                          onOpenTransaction={handleOpenTransaction}
                          onOpenItemDetail={handleOpenItemDetail}
                          onAssignToStaff={handleAssignToStaff}
                          // EPIC-05-INV-PROC-CONSISTENCY-001 (A1) — this row
                          // also renders the GS1-aware "Stok Girişi Yap"
                          // action below (line ~1567) whenever the package
                          // decoded; browser-verified during acceptance
                          // testing that both buttons rendered together here
                          // (the running-list row, separate from
                          // SingleScanResultCard above, which already had
                          // this guard) — same duplicate-entry-point/lost-
                          // GS1-data defect, just a second call site.
                          hideStockIn={Boolean(
                            (row.parsed || row.hibcParsed) &&
                              verbAllowedForRow(canReceiveInventoryBatch, user, row.itemDetail?.clinicId),
                          )}
                        />
                      )}
                    </>
                  )}
                  {/* EPIC-05-GS1-UDI-001 — the running list gets the SAME
                      decoded-package view and the SAME map/create affordance
                      as the single-scan card. A keyboard-wedge operator
                      receiving a delivery must not be a second-class path. */}
                  {row.status === 'gs1_unmapped' && (
                    <div data-testid="gs1-unmapped-row" className="space-y-2 mt-1">
                      <p className="text-xs text-amber-600 dark:text-amber-400">{t('inventory:scan.gs1.unmappedTitle')}</p>
                      <Gs1PackageDetails parsed={row.parsed} />
                      {gs1ResolveAllowed && (
                        <button
                          onClick={() => setGs1MappingRowKey(row.key)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-600 text-white hover:bg-blue-700"
                        >
                          <Link2 size={12} /> {t('inventory:scan.gs1.resolveAction')}
                        </button>
                      )}
                    </div>
                  )}
                  {/* EPIC-05-AIDC-001F — the HIBC sibling of the gs1_unmapped row above. */}
                  {row.status === 'hibc_unmapped' && (
                    <div data-testid="hibc-unmapped-row" className="space-y-2 mt-1">
                      <p className="text-xs text-amber-600 dark:text-amber-400">{t('inventory:scan.hibc.unmappedTitle')}</p>
                      {/* EPIC-05-AIDC-001F, controller review round 1 — the
                          product was created but the identity mapping that
                          should have followed it failed; this is the same
                          row's explicit, localized report of that, not a
                          silent fallback to a fresh-scan "unmapped" look. */}
                      {row.errorMessageKey && (
                        <p data-testid="hibc-create-map-error" className="text-xs text-red-600 dark:text-red-400">
                          {t(row.errorMessageKey)}
                        </p>
                      )}
                      <HibcPackageDetails parsed={row.hibcParsed} />
                      {hibcResolveAllowed && (
                        <button
                          onClick={() => setHibcMappingRowKey(row.key)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-600 text-white hover:bg-blue-700"
                        >
                          <Link2 size={12} /> {t('inventory:scan.hibc.resolveAction')}
                        </button>
                      )}
                    </div>
                  )}
                  {row.status === 'identified' && (row.parsed || row.hibcParsed) && (
                    <div className="space-y-2 mt-1">
                      <Gs1PackageDetails parsed={row.parsed} />
                      <HibcPackageDetails parsed={row.hibcParsed} />
                      {row.itemOnlyId && verbAllowedForRow(canReceiveInventoryBatch, user, row.itemDetail?.clinicId) && (
                        <button
                          onClick={() => setGs1ReceiveRowKey(row.key)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-blue-600 text-white hover:bg-blue-700"
                        >
                          <PackagePlus size={12} /> {t('inventory:scan.gs1.receiveAction')}
                        </button>
                      )}
                    </div>
                  )}
                  {row.status === 'not_found' && (
                    <div className="space-y-1 mt-1">
                      <p className="text-xs text-red-600 dark:text-red-400">{t('inventory:scan.errors.codeNotFound')}</p>
                      {/* EPIC-05-AIDC-001E — same rationale as the single-scan card's not_found block. */}
                      <HibcPackageDetails parsed={row.hibcParsed} />
                    </div>
                  )}
                  {/* EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section H) — same
                      rationale as the single-scan card's ambiguous_serial
                      block: this row has NO itemId to attach an action to. */}
                  {row.status === 'ambiguous_serial' && (
                    <p className="text-xs text-amber-600 dark:text-amber-400 mt-1">{t('inventory:scan.errors.ambiguousSerial')}</p>
                  )}
                  {(row.status === 'error' || row.status === 'apply_failed') && (
                    <p className={`text-xs ${row.errorMessageKey === 'inventory:scan.duplicateWarning' ? 'text-amber-600 dark:text-amber-400' : 'text-red-600 dark:text-red-400'}`}>
                      {t(row.errorMessageKey ?? 'inventory:custody.errors.generic')}
                    </p>
                  )}
                  {row.status === 'applied' && (
                    <p className="text-xs text-green-600 dark:text-green-400">{t('inventory:scan.transferred')}</p>
                  )}
                </div>
                <button
                  onClick={() => removeRow(row.key)}
                  title={t('common:remove')}
                  className="p-2 rounded-lg text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700 shrink-0"
                >
                  <Trash2 size={16} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
      )}

      {/* Bulk action bar — ONE action applies to the whole identified list. Batch/keyboard only; see isSingleCameraMode above. */}
      {!isSingleCameraMode && actionableRows.length > 0 && (
        <div className="card p-4 space-y-3">
          <p className="text-sm font-medium text-gray-700 dark:text-gray-200">
            {t('inventory:scan.bulkActionPrompt', { count: actionableRows.length })}
          </p>
          {renderCustodyActionControls(actionableIds)}
        </div>
      )}

      {/*
        EPIC-05-GS1-UDI-001 — both GS1 workflows live INSIDE this existing scan
        surface, not on a second scanning page. The unknown-GTIN modal can hand
        straight over to the receive modal (see handleGs1Mapped), which is why
        they are mounted side by side against the same row list.
      */}
      {gs1MappingRow && gs1MappingRow.parsed?.gtin && (
        <Gs1MappingModal
          target={{ gtin: gs1MappingRow.parsed.gtin, rawCode: gs1MappingRow.code, parsed: gs1MappingRow.parsed } as Gs1MappingTarget}
          canMapExisting={gs1CanMapExisting}
          canCreateProduct={canManageInventory(user)}
          onClose={() => setGs1MappingRowKey(null)}
          onMapped={(item) => handleGs1Mapped(gs1MappingRow, item)}
          onCreateProduct={() => handleGs1OpenCreate(gs1MappingRow)}
        />
      )}

      {/* EPIC-05-AIDC-001F — the HIBC sibling of the GS1 unknown-product modal above. */}
      {hibcMappingRow && hibcMappingRow.hibcParsed && (
        <HibcMappingModal
          target={{ rawCode: hibcMappingRow.code, parsed: hibcMappingRow.hibcParsed } as HibcMappingTarget}
          canMapExisting={hibcCanMapExisting}
          canCreateProduct={canManageInventory(user)}
          onClose={() => setHibcMappingRowKey(null)}
          onMapped={(item) => handleHibcMapped(hibcMappingRow, item)}
          onCreateProduct={() => handleHibcOpenCreate(hibcMappingRow)}
        />
      )}

      {/*
        EPIC-05-GS1-UDI-001-R5 — the "Yeni Ürün Oluştur" exit, mounted here
        instead of navigated to. `gs1PackageContext` carries the SAME parsed
        package the mapping modal above was just showing. `prefillGtin` seeds
        the GTIN field; `prefillName` is this flow's OWN explicit request for
        the product-name default (see InventoryItemFormModal's own doc
        comment — `prefillGtin` alone is not scan-exclusive, since
        Inventory.tsx's `?action=new-item&gtin=` deep link also sets it and
        must NOT gain a name default as a side effect of this task).
        Cancelling just clears gs1CreateRowKey — the row itself was never
        touched, so it is still rendering as `gs1_unmapped` underneath and the
        operator can pick either exit again without rescanning.
      */}
      {gs1CreateRow && (gs1CreateRow.parsed?.gtin || gs1CreateRow.hibcParsed) && (
        <ItemFormModal
          initial={null}
          units={gs1CreateUnits}
          canCreateSupplier={canManageInventoryProcurement(user)}
          prefillGtin={gs1CreateRow.parsed?.gtin ?? undefined}
          // EPIC-05-AIDC-001F — HIBC has no GTIN to seed a name default with
          // and this task's brief is explicit that no product name may be
          // invented (no name-from-LIC, no name-from-catalog-number guess),
          // so unlike the GS1 branch above `prefillName` falls back to
          // undefined (the operator types the name themselves) rather than
          // to any HIBC-derived string.
          prefillName={gs1CreateRow.parsed?.gtin ?? undefined}
          gs1PackageContext={gs1CreateRow.parsed}
          // EPIC-05-AIDC-001F-R2 — production found the HIBC create-continuation
          // showed no read-only confirmation of the decoded LIC/PCN/lot/serial/
          // dates and started the opening-stock section empty (the same gap
          // EPIC-05-GS1-UDI-001-R5/002-R2 already closed for GS1, but AIDC-001F
          // never extended to HIBC). `gs1CreateRow.hibcParsed` is the exact same
          // row-anchored decode `HibcPackageDetails` already rendered on the
          // `hibc_unmapped` card and `HibcMappingModal` — no rescan, no second
          // decode.
          hibcPackageContext={gs1CreateRow.hibcParsed}
          onSave={async (data) => {
            // EPIC-05-GS1-UDI-002-R1 — same fix as Inventory.tsx's
            // handleSaveItem: a brand-new item's clinic is the one currently
            // selected, and `gs1PermissionClinicId` (defined above) is
            // already the exact "'' on Tüm Klinikler" guarded value this
            // create needs.
            const res = await inventoryService.create(
              gs1PermissionClinicId ? { ...data, clinicId: gs1PermissionClinicId } : data,
            );
            // EPIC-05-AIDC-001F — a product created from an unmapped HIBC scan
            // has no way to carry its productIdScheme/productIdValue through
            // the pre-existing POST /inventory create contract (it has no
            // HIBC-identity field, unlike its optional `gtin`), so the SAME
            // mapping endpoint the "map to existing" exit uses is called here
            // immediately after creation — the one place the identity write
            // happens is still the mapping route, never a second write path.
            //
            // Controller review fix (round 1): the mapping call used to be
            // best-effort (`.catch(() => {})`) and the row always advanced to
            // `identified` + opened the receive step regardless of whether the
            // identity actually got written. A 403/409/400/500 from the
            // mapping route left a product silently missing its HIBC identity
            // while the operator was told it had been resolved. The item
            // itself DID get created — that write already succeeded and is
            // never rolled back or deleted here — but advancing the row is now
            // conditioned on the mapping write, not just the create write.
            if (gs1CreateRow.hibcParsed) {
              try {
                await inventoryScanService.mapHibc(gs1CreateRow.code, res.data.id);
              } catch (err: unknown) {
                const response = (err as { response?: { data?: { code?: string } } })?.response;
                setRows((prev) =>
                  prev.map((r) =>
                    r.key === gs1CreateRow.key
                      ? {
                          ...r,
                          status: 'hibc_unmapped',
                          itemOnlyId: res.data.id,
                          errorMessageKey: hibcErrorMessageKey(response?.data?.code),
                        }
                      : r,
                  ),
                );
                // Do NOT rethrow: the create itself succeeded, so this must
                // not surface as InventoryItemFormModal's own "save failed"
                // banner (which would invite a retry of `onSave` and create a
                // SECOND item). The failure instead renders on the row itself,
                // in the same place a `hibc_unmapped` row from a fresh scan
                // would show it — and the newly created item stays selectable
                // from the "map to an existing product" exit on that same row.
                return;
              }
            }
            handleGs1ItemCreated(gs1CreateRow, res.data, wasOpeningStockReceivedOnCreate(data));
          }}
          onClose={handleGs1CreateCancel}
        />
      )}

      {gs1ReceiveRow && gs1ReceiveRow.itemOnlyId && (
        <Gs1ReceiveModal
          target={{
            itemId: gs1ReceiveRow.itemOnlyId,
            itemName: gs1ReceiveRow.itemDetail?.name ?? gs1ReceiveRow.code,
            rawCode: gs1ReceiveRow.code,
            parsed: gs1ReceiveRow.parsed,
            // EPIC-05-AIDC-001E — the same modal now also serves a decoded
            // HIBC package; see Gs1ReceiveTarget's own doc comment.
            hibcParsed: gs1ReceiveRow.hibcParsed,
          } as Gs1ReceiveTarget}
          onClose={() => setGs1ReceiveRowKey(null)}
          onReceived={(result) => {
            setGs1ReceiveRowKey(null);
            setGs1Notice(result.replayed ? 'replayed' : 'received');
          }}
          // INV-E2E-177-RECEIVE-001 — the physical box disagrees with what
          // this scan decoded (an expiry it missed, or a lot mismatch): this
          // scan must never be committed. Hand off to the SAME manual
          // stock-in entry point ItemOnlyActions' "Stok Girişi" button uses
          // (?action=stock-in&itemId=<id>), where the operator types the
          // real lot/expiry themselves — no new form, no rescan loop.
          onRouteToManualEntry={() => {
            const itemId = gs1ReceiveRow.itemOnlyId;
            setGs1ReceiveRowKey(null);
            if (itemId) handleOpenTransaction(itemId, 'in');
          }}
        />
      )}

      {/*
        EPIC-05-UX-MOBILE-CLINIC-001-R2 — "Personele Zimmetle" mounted IN
        PLACE, exactly like the GS1 modals above. `clinicId={selectedClinicId}`
        is the same live ClinicContext value Inventory.tsx passes its own
        instance of this modal, so a clinic pick via the global ClinicSwitcher
        (reachable everywhere since R1) reaches this modal through the SAME
        prop change that already drives its internal noClinic-recovery effect
        — no new plumbing. Closing it (or a scan that empties the row list)
        just clears the row key; the scan session itself is never touched.
      */}
      {custodyTransferRow && custodyTransferRow.itemOnlyId && (
        <CustodyTransferModal
          item={{
            id: custodyTransferRow.itemOnlyId,
            name: custodyTransferRow.itemDetail?.name ?? custodyTransferRow.code,
          }}
          clinicId={selectedClinicId}
          onClose={() => setCustodyTransferRowKey(null)}
        />
      )}

      {gs1Notice && (
        <div
          data-testid="gs1-receive-notice"
          role="status"
          className="fixed bottom-4 left-1/2 -translate-x-1/2 z-50 px-4 py-3 rounded-xl bg-gray-900 text-white text-sm shadow-lg"
        >
          {t(gs1Notice === 'replayed' ? 'inventory:scan.gs1.receiveReplayed' : 'inventory:scan.gs1.receiveSucceeded')}
          <button onClick={() => setGs1Notice(null)} className="ml-3 underline">
            {t('common:close')}
          </button>
        </div>
      )}
    </div>
  );
}
