/**
 * CustodyTransferModal.tsx — EPIC-05-UX-CONV-001 (finding #3): the product
 * list needed a discoverable entry point into custody transfer, not just the
 * QR/barcode scanner. Opened from a row action in Inventory.tsx for one
 * InventoryItem.
 *
 * CRITICAL DATA MODEL RULE this component exists to enforce: an InventoryItem
 * is an aggregate — it is never itself a transfer target. A concrete,
 * currently-in-warehouse (or currently held) CustodyRecord (a parcel/lot/
 * serial unit) is. So this modal:
 *   1. fetches the item's eligible custody records — see "two source modes"
 *      below — the same GET /inventory/custody read CustodyBoard already
 *      uses, not a new endpoint,
 *   2. requires the operator to select one or more of THOSE records,
 *   3. only then calls the existing POST /inventory/custody/transfer with
 *      their ids — identical to ScanWorkspace's bulk transfer call.
 *
 * No custody state is decided here — evaluateTransition() in
 * custodyStateMachine.ts (server-side) remains the only authority on whether
 * a given transfer is legal; a record this modal shows can still be refused
 * (e.g. concurrently claimed by someone else) and the per-record result below
 * reflects that.
 *
 * ── EPIC-05-UX-CONV-001 (custody-chain operational-flow correction) ────────
 * Two source modes, fetched together and shown in one list (the existing
 * per-row location badge already distinguishes them — WAREHOUSE vs STAFF):
 *   MODE 1 (warehouse assignment): item's WAREHOUSE-located records.
 *   MODE 2 (holder transfer): records the ACTING USER currently holds in
 *     STAFF location (`custodianUserId: currentUser.id` — never anyone
 *     else's, so a user can never even be OFFERED another holder's custody
 *     here; the backend's holder check remains the actual security boundary
 *     regardless).
 * A QUANTITY/LOT-tracked record shows an editable quantity input (default:
 * full available, min 1, max the record's own quantity) so a warehouse
 * assignment or a holder transfer can move PART of a record — the source
 * remains in the list at its reduced quantity rather than disappearing, and
 * a NEW destination record (not shown here — it moved to the target's own
 * custody) is what the recipient receives. A SERIALIZED record never shows
 * this input; its whole unit always moves as one parcel.
 *
 * ── Result state is explicit ────────────────────────────────────────────
 * A prior version derived "nothing to show" from `records.length === 0`. That
 * conflated two unrelated situations: a fresh load that genuinely found no
 * eligible WAREHOUSE record (`initial_empty`), and a FULL SUCCESS, which also
 * empties `records` because every transferred parcel is removed from the
 * pickable list. The result was a completed transfer rendering the same
 * "no transferable records" empty-state as a clinic with nothing to transfer.
 * `phase` below is set explicitly by each transition and never inferred from
 * array length, so a full success, a partial success and a full failure each
 * render their own screen regardless of how many records remain afterward.
 *
 * ── EPIC-05-CUSTODY-QUANTITY-001: A THIRD SOURCE — WAREHOUSE STOCK ────────
 * The "InventoryItem is never itself a transfer target" rule above is still
 * true, and this modal still never invents a custody record client-side. But
 * it was hiding a whole class of real, assignable stock: an item whose
 * warehouse quantity arrived through manual stock-in, Excel import, or an
 * opening balance has NO InventoryCustodyRecord at all (only a purchase-
 * invoice approval writes one), so both MODE 1 and MODE 2 came back empty
 * and a clinic holding `currentStock = 120` was told "no transferable
 * records" — the exact production report this task exists for.
 *
 *   MODE 3 (warehouse stock assignment): the quantity reported by GET
 *     /inventory/custody/assignable-stock/:itemId — `currentStock` minus
 *     everything already carried by an active custody record. Rendered as
 *     its own section, NOT as a synthetic row in `records`: it has no
 *     custodyRecordId, and fabricating one would be exactly the "frontend-
 *     only synthetic custody record" this task forbids. Selecting it calls
 *     POST /inventory/custody/assign-from-stock, whose backend materializes
 *     the assigned quantity into a real custody record and moves it to the
 *     recipient inside ONE transaction, under the item's FOR UPDATE lock.
 *
 * The two sources partition the stock — a unit is either backed by a custody
 * record (MODE 1/2) or not (MODE 3), never both — so selecting from both in
 * one submission cannot double-assign. Submission issues the record-based
 * POST /custody/transfer and the stock-based POST /assign-from-stock as two
 * independent calls and merges their outcomes; neither can roll the other
 * back, which is the same "never fail the whole batch for one parcel"
 * contract the transfer route itself uses.
 *
 * The offered maximum is advisory. `unmaterializedWarehouseStock` is read
 * without a lock and is stale on arrival; the backend re-derives it under
 * the item lock and answers INSUFFICIENT_WAREHOUSE_STOCK if it no longer
 * holds. `requestId` below is generated ONCE per assignment intent and
 * reused across retries so a timed-out-but-committed request cannot assign
 * twice.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useClinicPreferences } from '../../context/ClinicPreferencesContext';
import { Link } from 'react-router-dom';
import { X, Loader2, PackageX, Users, CheckCircle2, Warehouse } from 'lucide-react';
import { inventoryCustodyService, userService } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { canInitiateInventoryHandover } from '../../utils/permissions';
import { custodyLocationLabelKey, custodyErrorMessageKey, parseCustodyQuantityInput } from './custodyLabels';
import type {
  CustodyRecordDto,
  CustodyMutationResult,
  AssignableWarehouseStockDto,
  AssignableLotDto,
} from './inventoryApiTypes';

interface ClinicStaffLite {
  id: string;
  firstName: string;
  lastName: string;
}

interface Props {
  item: { id: string; name: string };
  clinicId: string | undefined;
  onClose: () => void;
}

type RecordOutcome = { ok: true } | { ok: false; messageKey: string };

/**
 * Explicit result-state model (per EPIC-05-UX-CONV-001 post-deployment fix).
 * `idle` is "records are loaded, nothing submitted yet, or a retry is
 * pending after a filtered success"; `full_success`/`partial_success`/`failed`
 * are set ONLY from the transfer response, never derived from `records.length`.
 */
type Phase =
  | 'initial_loading'
  | 'initial_empty'
  | 'load_error'
  | 'idle'
  | 'submitting'
  | 'full_success'
  | 'partial_success'
  | 'failed';

type SuccessInfo = { count: number; recipientName: string | null };

export default function CustodyTransferModal({ item, clinicId, onClose }: Props) {
  const { t } = useTranslation(['inventory', 'common']);
  const { formatCalendarDate } = useClinicPreferences();
  const { user } = useAuth();
  const [phase, setPhase] = useState<Phase>('initial_loading');
  const [loadErrorKey, setLoadErrorKey] = useState<string | null>(null);
  const [submitErrorKey, setSubmitErrorKey] = useState<string | null>(null);
  const [successInfo, setSuccessInfo] = useState<SuccessInfo | null>(null);
  const [records, setRecords] = useState<CustodyRecordDto[]>([]);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [staffTargets, setStaffTargets] = useState<ClinicStaffLite[]>([]);
  const [selectedStaffId, setSelectedStaffId] = useState('');
  /**
   * EPIC-05-PROD-REMEDIATION-BATCH-001 (Finding 4) — OWNER/manager/
   * WAREHOUSE_MANAGER assigning stock from Stock Management previously saw
   * only ONE generic "Personel seçin" list, with no practitioner-handoff
   * path at all: this modal never called `.handover(...)`. Mirrors
   * WarehouseCustodyMine.tsx's own transfer/handover split — a SEPARATE
   * target list (`GET /users/handover-targets`, already filtered to
   * `inventory.handover.receive`-eligible roles) and a SEPARATE backend call
   * (`.handover()` instead of `.transfer()`) for the record-based leg. MODE 3
   * (assigning raw, not-yet-custodied warehouse STOCK) stays staff-only: the
   * backend's assignWarehouseStockToStaff always issues a TRANSFER-shaped
   * transition and rejects a handover-eligible target
   * (rejectHandoverReceiverRole), so it is hidden entirely for the
   * practitioner target kind rather than silently failing every submit.
   */
  const canHandover = canInitiateInventoryHandover(user);
  const [targetKind, setTargetKind] = useState<'staff' | 'practitioner'>('staff');
  const [handoverTargets, setHandoverTargets] = useState<ClinicStaffLite[]>([]);
  const [selectedHandoverId, setSelectedHandoverId] = useState('');
  const [outcomes, setOutcomes] = useState<Map<string, RecordOutcome> | null>(null);
  /** Per-record partial-quantity input, keyed by custodyRecordId. Only
   * meaningful for a QUANTITY/LOT-tracked record (SERIALIZED never shows the
   * input) — a BLANK entry submits as a full transfer, byte-identical to
   * before this field existed. A NON-BLANK entry must be a valid quantity
   * (see parseCustodyQuantityInput); an invalid one blocks submission
   * entirely (see quantityInvalidIds) rather than being silently dropped
   * into a full transfer — EPIC-05-UX-CONV-001 controller-review fix. */
  const [quantityInputs, setQuantityInputs] = useState<Map<string, string>>(new Map());
  /** MODE 3 — EPIC-05-CUSTODY-QUANTITY-001. Null until the probe answers (or
   * fails; a failure just leaves the section hidden and never blocks the
   * record-based list, which is the pre-existing behaviour). */
  const [assignable, setAssignable] = useState<AssignableWarehouseStockDto | null>(null);
  const [stockSelected, setStockSelected] = useState(false);
  const [stockQuantityInput, setStockQuantityInput] = useState('');
  /**
   * EPIC-05-TRACE-UNIT-001 — the lot/serial parcel a LOT/SERIALIZED
   * assignment draws from. Empty for a QUANTITY item, whose stock has no
   * per-parcel identity. The backend never INFERS a lot: naming it here is
   * the whole reason lot stock can be assigned at all without inventing an
   * identity, and the named lot is carried onto the materialized parcel.
   */
  const [selectedLotId, setSelectedLotId] = useState('');
  const [stockOutcome, setStockOutcome] = useState<RecordOutcome | null>(null);
  /**
   * Idempotency key for the warehouse-stock assignment, generated ONCE per
   * assignment intent (lazily, at first submit) and deliberately NOT
   * regenerated when a submit fails: a retry must carry the SAME key, or a
   * request that actually committed before timing out would be assigned a
   * second time. Cleared only after a successful assignment, so the next
   * distinct assignment gets its own key.
   */
  const stockRequestIdRef = useRef<string | null>(null);

  const submitting = phase === 'submitting';

  const hasConcreteClinic = Boolean(clinicId && clinicId !== 'all');

  // EPIC-05-UX-MOBILE-CLINIC-001-R2: this effect now also runs when the
  // operator switches clinic through the global ClinicSwitcher WHILE this
  // modal stays mounted (see ScanWorkspace.tsx's in-place custody handoff) —
  // previously the modal was always a fresh mount per open, so this reset
  // was never exercised. Every selection made under the PREVIOUS clinic
  // (a staff id, a set of custodyRecordIds, a stock quantity/lot) is invalid
  // under the new one and must never remain submittable: a stale
  // custodyRecordId from clinic A sent alongside a freshly-loaded clinic-B
  // staff list would transfer A's record to a B recipient.
  useEffect(() => {
    setSelectedIds(new Set());
    setSelectedStaffId('');
    setTargetKind('staff');
    setHandoverTargets([]);
    setSelectedHandoverId('');
    setQuantityInputs(new Map());
    setOutcomes(null);
    setSubmitErrorKey(null);
    setSuccessInfo(null);
    setStockSelected(false);
    setStockQuantityInput('');
    setSelectedLotId('');
    setStockOutcome(null);
    stockRequestIdRef.current = null;

    if (!hasConcreteClinic) {
      setPhase('load_error');
      setLoadErrorKey('inventory:custody.transferModal.errors.noClinic');
      setRecords([]);
      setStaffTargets([]);
      setHandoverTargets([]);
      setAssignable(null);
      return;
    }
    let cancelled = false;
    setPhase('initial_loading');
    Promise.all([
      // MODE 1: warehouse assignment — eligible WAREHOUSE-located records.
      inventoryCustodyService.getAll({ itemId: item.id, location: 'WAREHOUSE' }),
      // MODE 2: holder transfer — records the ACTING USER currently holds in
      // STAFF location. Scoped to the caller via custodianUserId so this
      // modal can never even offer another holder's custody.
      user
        ? inventoryCustodyService.getAll({ itemId: item.id, location: 'STAFF', custodianUserId: user.id }).catch(() => ({ data: [] }))
        : Promise.resolve({ data: [] }),
      userService.getClinicStaff(clinicId as string).catch(() => ({ data: [] })),
      // MODE 3: warehouse stock with no custody record behind it. Failure is
      // NON-BLOCKING by design — the section simply stays hidden and the
      // record-based list renders exactly as it did before this mode existed.
      inventoryCustodyService.getAssignableStock(item.id).catch(() => ({ data: null })),
      // Finding 4 — only fetched when the caller actually holds
      // inventory.handover.create; otherwise there is no practitioner picker
      // to populate and this would just be a wasted (or 403'd) request.
      canHandover
        ? userService.getHandoverTargets(clinicId as string).catch(() => ({ data: [] }))
        : Promise.resolve({ data: [] }),
    ])
      .then(([warehouseRes, heldRes, staffRes, assignableRes, handoverRes]) => {
        if (cancelled) return;
        const warehouseRecords: CustodyRecordDto[] = warehouseRes.data ?? [];
        const heldRecords: CustodyRecordDto[] = heldRes.data ?? [];
        const fetched = [...warehouseRecords, ...heldRecords];
        const assignableDto = (assignableRes.data ?? null) as AssignableWarehouseStockDto | null;
        setRecords(fetched);
        setStaffTargets(staffRes.data ?? []);
        setHandoverTargets(handoverRes.data ?? []);
        setAssignable(assignableDto);
        // "Nothing to transfer" must account for BOTH sources: an item with
        // no custody records but 120 units of unbacked warehouse stock is
        // assignable, and reporting it as empty is the production bug.
        const stockOffer =
          assignableDto?.assignableFromStock ? assignableDto.unmaterializedWarehouseStock : 0;
        setPhase(fetched.length === 0 && stockOffer <= 0 ? 'initial_empty' : 'idle');
      })
      .catch(() => {
        if (cancelled) return;
        setLoadErrorKey('inventory:custody.transferModal.errors.loadFailed');
        setPhase('load_error');
      });
    return () => { cancelled = true; };
  }, [item.id, clinicId, hasConcreteClinic, user, canHandover]);

  const toggleRecord = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const toggleAll = () => {
    setSelectedIds((prev) => (prev.size === records.length ? new Set() : new Set(records.map((r) => r.id))));
  };

  const setQuantityFor = (id: string, value: string) => {
    setQuantityInputs((prev) => {
      const next = new Map(prev);
      next.set(id, value);
      return next;
    });
  };

  /**
   * A record whose quantity input is explicitly present but does not parse
   * to a valid (0, record.quantity] value. Submission is blocked while this
   * set is non-empty — an invalid explicit value must never be silently
   * treated as "no quantity supplied" (which would fall back to a FULL
   * transfer of that record).
   */
  const quantityInvalidIds = useMemo(() => {
    const invalid = new Set<string>();
    for (const id of selectedIds) {
      const record = records.find((r) => r.id === id);
      if (!record || record.item?.trackingType === 'SERIALIZED') continue;
      const raw = quantityInputs.get(id) ?? '';
      if (parseCustodyQuantityInput(raw, record.quantity).kind === 'invalid') invalid.add(id);
    }
    return invalid;
  }, [selectedIds, quantityInputs, records]);

  /**
   * The maximum this modal may OFFER from MODE 3. Zero for a LOT/SERIALIZED
   * item (the backend refuses those outright — a lot/serial parcel's
   * identity is its batch) and zero once every unit is already backed by a
   * custody record. Advisory only: the backend re-derives it under the
   * item's FOR UPDATE lock and is the authority.
   */
  /** Lot-tracked items must pick from these; always empty for QUANTITY. */
  const assignableLots = useMemo<AssignableLotDto[]>(
    () => (assignable?.lots ?? []).filter((lot) => lot.assignable),
    [assignable],
  );
  const isLotTracked = assignable != null && assignable.trackingType !== 'QUANTITY';
  const selectedLot = useMemo(
    () => assignableLots.find((lot) => lot.batchId === selectedLotId) ?? null,
    [assignableLots, selectedLotId],
  );

  const stockAssignableMax = useMemo(() => {
    if (!assignable?.assignableFromStock) return 0;
    // A lot-tracked item can only offer what the CHOSEN lot still has
    // unbacked (already clamped server-side by the item's own remainder).
    // With no lot chosen yet there is nothing to offer — which is exactly
    // what keeps a lot from being drawn anonymously.
    if (isLotTracked) return selectedLot?.unmaterializedQuantity ?? 0;
    return assignable.unmaterializedWarehouseStock;
  }, [assignable, isLotTracked, selectedLot]);

  /**
   * A SERIALIZED unit is indivisible AND singular: it is assigned whole, as
   * exactly one unit, so no quantity input is offered for it (the backend
   * refuses anything else).
   */
  const isSerialized = assignable?.trackingType === 'SERIALIZED';

  // Whether MODE 3 has anything to offer, independent of target kind — a lot
  // case must show BEFORE a lot is chosen, or the operator could never choose.
  const hasAssignableRawStock = isLotTracked ? assignableLots.length > 0 : stockAssignableMax > 0;

  // The section is shown when there is EITHER an anonymous remainder to offer
  // (QUANTITY) or at least one assignable lot (LOT/SERIALIZED). Finding 4:
  // never shown for the practitioner target kind — MODE 3 always assigns raw
  // warehouse stock via a TRANSFER-shaped transition (assignWarehouseStockToStaff),
  // which the backend refuses for any handover-eligible recipient. Offering
  // it here would just be a submit that always fails.
  const showStockSection = targetKind === 'staff' && hasAssignableRawStock;

  /**
   * EPIC-05-PROD-REMEDIATION-BATCH-002 (Defect C) — production found this
   * modal rendering a mostly blank body for a raw-stock-only item under the
   * practitioner target kind: no MODE 1/2 custody record exists yet
   * (`records.length === 0`), and MODE 3 is intentionally hidden for
   * practitioner (see showStockSection's own comment). `showPicker` then also
   * evaluates false, so nothing at all rendered — no message, no action.
   *
   * The canonical custody chain (custodyStateMachine.ts's own header:
   * "WAREHOUSE -[TRANSFER]-> STAFF -[HANDOVER]-> PRACTITIONER") makes this a
   * REQUIRED intermediate step, not a UI oversight: a HANDOVER can never
   * originate directly from WAREHOUSE (HANDOVER_REQUIRES_CUSTODIED_SOURCE) —
   * assigning raw stock straight to a practitioner would violate the state
   * machine, not just this modal's own wiring. Per this task's own
   * instruction ("do NOT paper over with an empty state only UNLESS the
   * canonical workflow truly requires an intermediate step" — it does here),
   * the fix is an EXPLICIT guided message instead of nothing, with a
   * one-click way to do the required first step (assign to staff) without
   * leaving this modal.
   */
  const rawStockOnlyForPractitioner = targetKind === 'practitioner' && records.length === 0 && hasAssignableRawStock;

  /**
   * Same contract as quantityInvalidIds above, for the stock section: BLANK
   * means "assign the whole offered quantity", any non-blank value must
   * parse into (0, stockAssignableMax], and an invalid one BLOCKS submission
   * rather than silently degrading into a full assignment.
   */
  const stockQuantityInvalid = useMemo(() => {
    if (!stockSelected || !showStockSection) return false;
    return parseCustodyQuantityInput(stockQuantityInput, stockAssignableMax).kind === 'invalid';
  }, [stockSelected, showStockSection, stockQuantityInput, stockAssignableMax]);

  /**
   * A lot-tracked stock assignment with no lot chosen is not submittable: the
   * backend would refuse it with STOCK_ASSIGNMENT_REQUIRES_BATCH, and a lot
   * must never be guessed on the operator's behalf.
   */
  const stockLotMissing = stockSelected && showStockSection && isLotTracked && !selectedLot;

  const canSubmit =
    (selectedIds.size > 0 || (stockSelected && showStockSection)) &&
    Boolean(targetKind === 'practitioner' ? selectedHandoverId : selectedStaffId) &&
    !submitting &&
    quantityInvalidIds.size === 0 &&
    !stockQuantityInvalid &&
    !stockLotMissing;

  /**
   * MODE 3 leg — EPIC-05-CUSTODY-QUANTITY-001. Returns whether the warehouse
   * stock assignment succeeded, and records its own outcome for display. Its
   * failure is INDEPENDENT of the record-based leg: neither call can roll the
   * other back, mirroring the transfer route's own per-parcel contract.
   */
  const submitStockAssignment = async (quantity: number): Promise<boolean> => {
    // Generated once and reused across retries — see stockRequestIdRef.
    if (!stockRequestIdRef.current) stockRequestIdRef.current = crypto.randomUUID();
    try {
      await inventoryCustodyService.assignFromStock({
        itemId: item.id,
        quantity,
        toCustodianUserId: selectedStaffId,
        requestId: stockRequestIdRef.current,
        // Sent ONLY for a lot-tracked item: a QUANTITY item has no lots, and
        // the backend refuses a batchId it cannot mean anything for.
        ...(isLotTracked ? { batchId: selectedLotId } : {}),
      });
      // Consumed: a fresh assignment from this same modal session must get a
      // NEW key, or it would replay this one instead of assigning again.
      stockRequestIdRef.current = null;
      setStockOutcome({ ok: true });
      setStockSelected(false);
      setStockQuantityInput('');
      setSelectedLotId('');
      // Reflect the new remaining offer locally so a follow-up assignment in
      // this same session is capped correctly, without a refetch.
      const assignedLotId = isLotTracked ? selectedLotId : null;
      setAssignable((prev) =>
        prev
          ? {
              ...prev,
              unmaterializedWarehouseStock: Math.max(0, prev.unmaterializedWarehouseStock - quantity),
              heldOutsideWarehouse: prev.heldOutsideWarehouse + quantity,
              // The lot the units actually came from shrinks too — without
              // this, a follow-up assignment in the same session would still
              // be offered the pre-assignment maximum for that lot.
              lots: (prev.lots ?? []).map((lot) =>
                lot.batchId === assignedLotId
                  ? {
                      ...lot,
                      custodyQuantity: lot.custodyQuantity + quantity,
                      unmaterializedQuantity: Math.max(0, lot.unmaterializedQuantity - quantity),
                      assignable: Math.max(0, lot.unmaterializedQuantity - quantity) > 0 && !lot.isExpired,
                    }
                  : lot,
              ),
            }
          : prev,
      );
      return true;
    } catch (err: any) {
      setStockOutcome({ ok: false, messageKey: custodyErrorMessageKey(err?.response?.data?.code) });
      return false;
    }
  };

  const handleSubmit = async () => {
    if (!canSubmit) return;
    setPhase('submitting');
    setSubmitErrorKey(null);
    // Finding 4 — the success/failure summary must name the actual
    // recipient regardless of which target kind was used.
    const targetStaff =
      targetKind === 'practitioner'
        ? handoverTargets.find((s) => s.id === selectedHandoverId) ?? null
        : staffTargets.find((s) => s.id === selectedStaffId) ?? null;

    // Resolved BEFORE either network call so an invalid value can still abort
    // cleanly without having assigned anything.
    let stockQuantity: number | null = null;
    if (stockSelected && showStockSection) {
      const parsedStock = parseCustodyQuantityInput(stockQuantityInput, stockAssignableMax);
      if (parsedStock.kind === 'invalid') {
        setPhase('idle');
        return;
      }
      // A serialized unit is indivisible AND singular — never a parsed input.
      stockQuantity = isSerialized ? 1 : parsedStock.kind === 'valid' ? parsedStock.value : stockAssignableMax;
    }

    try {
      const ids = Array.from(selectedIds);
      const quantities: Record<string, number> = {};
      for (const id of ids) {
        const record = records.find((r) => r.id === id);
        if (!record || record.item?.trackingType === 'SERIALIZED') continue;
        const raw = quantityInputs.get(id) ?? '';
        const parsedInput = parseCustodyQuantityInput(raw, record.quantity);
        // canSubmit already guards this (quantityInvalidIds), but never
        // silently proceed if an invalid value somehow reaches here.
        if (parsedInput.kind === 'invalid') {
          setPhase('idle');
          return;
        }
        if (parsedInput.kind === 'valid' && parsedInput.value < record.quantity) {
          quantities[id] = parsedInput.value;
        }
      }

      // The record-based leg is skipped entirely when only warehouse stock is
      // selected — POST /custody/transfer rejects an empty id list, and there
      // is nothing to ask it for. Finding 4: the practitioner target kind
      // calls .handover() instead of .transfer() — same ids/quantities
      // contract, different backend verb and target field name.
      const results: CustodyMutationResult[] = ids.length === 0
        ? []
        : targetKind === 'practitioner'
        ? (await inventoryCustodyService.handover({
            custodyRecordIds: ids,
            toPractitionerUserId: selectedHandoverId,
            quantities: Object.keys(quantities).length > 0 ? quantities : undefined,
          })).data.results
        : (await inventoryCustodyService.transfer({
            custodyRecordIds: ids,
            toCustodianUserId: selectedStaffId,
            quantities: Object.keys(quantities).length > 0 ? quantities : undefined,
          })).data.results;
      const next = new Map<string, RecordOutcome>();
      for (const r of results) {
        next.set(r.custodyRecordId, r.ok ? { ok: true } : { ok: false, messageKey: custodyErrorMessageKey(r.code) });
      }
      setOutcomes(next);
      // A FULLY succeeded record left this list's source location entirely —
      // drop it. A record that SPLIT (partial quantity) is still partially
      // here: keep the row, but reflect its own reduced remaining quantity
      // (sourceRecord) rather than the stale pre-transfer value, so it stays
      // pickable in this same session at the correct max.
      setRecords((prev) =>
        prev
          .filter((r) => {
            const result = results.find((x) => x.custodyRecordId === r.id);
            return !(result?.ok && !result.sourceRecord);
          })
          .map((r) => {
            const result = results.find((x) => x.custodyRecordId === r.id);
            return result?.ok && result.sourceRecord ? { ...r, quantity: result.sourceRecord.quantity } : r;
          }),
      );
      setSelectedIds((prev) => {
        const next2 = new Set(prev);
        for (const [id, outcome] of next) if (outcome.ok) next2.delete(id);
        return next2;
      });
      setQuantityInputs((prev) => {
        const next2 = new Map(prev);
        for (const [id, outcome] of next) if (outcome.ok) next2.delete(id);
        return next2;
      });

      // MODE 3 runs after the record leg and is counted alongside it, so a
      // mixed submission reports one honest partial/full result rather than
      // two competing ones.
      const stockOk = stockQuantity !== null ? await submitStockAssignment(stockQuantity) : null;

      const succeededCount = results.filter((r) => r.ok).length + (stockOk === true ? 1 : 0);
      const failedCount = (results.length - results.filter((r) => r.ok).length) + (stockOk === false ? 1 : 0);
      if (failedCount === 0) {
        setSuccessInfo({
          count: succeededCount,
          recipientName: targetStaff ? `${targetStaff.firstName} ${targetStaff.lastName}` : null,
        });
        setPhase('full_success');
      } else if (succeededCount === 0) {
        setPhase('failed');
      } else {
        setPhase('partial_success');
      }
    } catch {
      setSubmitErrorKey('inventory:custody.transferModal.errors.transferFailed');
      setPhase('failed');
    }
  };

  const allSelected = records.length > 0 && selectedIds.size === records.length;
  const showPicker =
    (phase === 'idle' || phase === 'submitting' || phase === 'partial_success' || phase === 'failed') &&
    (records.length > 0 || showStockSection);

  const content = useMemo(() => {
    if (phase === 'initial_loading') {
      return (
        <div className="py-10 flex items-center justify-center text-gray-400">
          <Loader2 size={24} className="animate-spin" />
        </div>
      );
    }
    if (phase === 'load_error') {
      return (
        <div className="py-8 text-center text-sm text-red-600 dark:text-red-400">
          <p>{t(loadErrorKey!)}</p>
          {loadErrorKey === 'inventory:custody.transferModal.errors.noClinic' && (
            <p className="mt-2 text-xs text-gray-500 dark:text-gray-400">
              {t('inventory:custody.transferModal.errors.noClinicHint')}
            </p>
          )}
        </div>
      );
    }
    if (phase === 'initial_empty') {
      return (
        <div className="py-10 text-center text-gray-400 dark:text-gray-500">
          <PackageX size={32} className="mx-auto mb-2 opacity-50" />
          <p className="text-sm">{t('inventory:custody.transferModal.empty')}</p>
        </div>
      );
    }
    if (phase === 'full_success') {
      return (
        <div className="py-8 text-center space-y-4">
          <div className="mx-auto w-12 h-12 rounded-full bg-green-100 dark:bg-green-900/30 flex items-center justify-center">
            <CheckCircle2 size={24} className="text-green-600 dark:text-green-400" />
          </div>
          <div>
            <p className="text-sm font-semibold text-gray-900 dark:text-white">
              {t('inventory:custody.transferModal.success.title')}
            </p>
            <p className="text-xs text-gray-500 dark:text-gray-400 mt-1">
              {successInfo?.recipientName
                ? t('inventory:custody.transferModal.success.summary', {
                    count: successInfo.count,
                    name: successInfo.recipientName,
                  })
                : t('inventory:custody.transferModal.success.summaryNoRecipient', {
                    count: successInfo?.count ?? 0,
                  })}
            </p>
          </div>
          <div className="flex items-center justify-center gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 text-sm rounded-lg border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700"
            >
              {t('common:close')}
            </button>
            <Link
              to="/inventory/custody"
              onClick={onClose}
              className="px-4 py-2 text-sm rounded-lg bg-indigo-600 text-white hover:bg-indigo-700"
            >
              {t('inventory:custody.transferModal.success.goToBoard')}
            </Link>
          </div>
        </div>
      );
    }
    // idle | submitting | partial_success | failed — the selectable list.
    return (
      <div className="space-y-3">
        {phase === 'partial_success' && (
          <p className="text-xs text-amber-700 dark:text-amber-400 bg-amber-50 dark:bg-amber-900/20 rounded-lg px-3 py-2">
            {t('inventory:custody.transferModal.partialSuccessBanner')}
          </p>
        )}
        {phase === 'failed' && (
          <p className="text-xs text-red-600 dark:text-red-400 bg-red-50 dark:bg-red-900/20 rounded-lg px-3 py-2">
            {t(submitErrorKey ?? 'inventory:custody.transferModal.failedBanner')}
          </p>
        )}
        {rawStockOnlyForPractitioner && (
          <div
            data-testid="custody-transfer-raw-stock-practitioner-guidance"
            className="rounded-lg border border-amber-200 dark:border-amber-800 bg-amber-50/60 dark:bg-amber-900/20 px-3 py-2.5 space-y-2"
          >
            <p className="text-sm font-medium text-gray-900 dark:text-white">
              {t('inventory:custody.transferModal.rawStockPractitionerGuidance.title')}
            </p>
            <p className="text-xs text-gray-600 dark:text-gray-300">
              {t('inventory:custody.transferModal.rawStockPractitionerGuidance.body')}
            </p>
            <button
              type="button"
              data-testid="custody-transfer-raw-stock-practitioner-switch-to-staff"
              onClick={() => setTargetKind('staff')}
              className="text-xs font-semibold text-indigo-600 dark:text-indigo-400 hover:underline"
            >
              {t('inventory:custody.transferModal.rawStockPractitionerGuidance.switchToStaff')}
            </button>
          </div>
        )}
        {/* MODE 3 — EPIC-05-CUSTODY-QUANTITY-001. A DISTINCT section, never a
            row in the parcel list below: this source has no custodyRecordId,
            and giving it a synthetic one is exactly what this task forbids. */}
        {showStockSection && (
          <div
            data-testid="custody-transfer-stock-source"
            className="rounded-lg border border-indigo-200 dark:border-indigo-800 bg-indigo-50/60 dark:bg-indigo-900/20 px-3 py-2.5 space-y-2"
          >
            <label className="flex items-center gap-3 cursor-pointer">
              <input
                type="checkbox"
                checked={stockSelected}
                onChange={() => setStockSelected((prev) => !prev)}
                disabled={submitting || stockOutcome?.ok === true}
                className="shrink-0"
              />
              <span className="flex-1 min-w-0 text-sm">
                <span className="flex items-center gap-1.5 text-gray-900 dark:text-white font-medium">
                  <Warehouse size={14} className="shrink-0 text-indigo-600 dark:text-indigo-400" />
                  {t('inventory:custody.transferModal.stockSource.title')}
                </span>
                <span className="block text-xs text-gray-500 dark:text-gray-400">
                  {isLotTracked && !selectedLot
                    ? t('inventory:custody.transferModal.lot.required')
                    : t('inventory:custody.transferModal.stockSource.available', { count: stockAssignableMax })}
                </span>
              </span>
            </label>
            <p className="text-[11px] text-gray-500 dark:text-gray-400 pl-7">
              {t('inventory:custody.transferModal.stockSource.hint')}
            </p>
            {stockOutcome && !stockOutcome.ok && (
              <p className="text-xs text-red-600 dark:text-red-400 pl-7">{t(stockOutcome.messageKey)}</p>
            )}
            {stockOutcome?.ok && (
              <p className="text-xs text-green-600 dark:text-green-400 pl-7">{t('inventory:scan.transferred')}</p>
            )}
            {/* EPIC-05-TRACE-UNIT-001 — the lot picker. The SMALLEST clear UX
                for "which lot are you assigning": one select of the lots the
                backend says are actually assignable, in the FEFO order it
                returned them (earliest expiry first), each showing how much
                of it is still unassigned. Expired and quarantined lots are
                filtered out server-side and never appear here — the write
                path refuses them anyway, through the same canonical guard
                CONSUME uses. */}
            {stockSelected && !stockOutcome?.ok && isLotTracked && (
              <div className="pl-7 mb-2">
                <label className="block text-xs text-gray-500 dark:text-gray-400 mb-1" htmlFor="custody-stock-lot">
                  {t('inventory:custody.transferModal.lot.label')}
                </label>
                <select
                  id="custody-stock-lot"
                  value={selectedLotId}
                  onChange={(e) => {
                    setSelectedLotId(e.target.value);
                    // A different lot has a different maximum, so a quantity
                    // typed against the previous one must not silently carry
                    // over and be clamped into something the operator never
                    // asked for.
                    setStockQuantityInput('');
                  }}
                  disabled={submitting}
                  className="w-full text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                >
                  <option value="">{t('inventory:custody.transferModal.lot.placeholder')}</option>
                  {assignableLots.map((lot) => {
                    const identity = lot.lotNo || lot.serialNo || lot.batchId.slice(0, 8);
                    const expiry = lot.expiryDate
                      ? t('inventory:custody.transferModal.lot.expiry', { date: formatCalendarDate(lot.expiryDate) })
                      : t('inventory:custody.transferModal.lot.noExpiry');
                    return (
                      <option key={lot.batchId} value={lot.batchId}>
                        {t('inventory:custody.transferModal.lot.option', {
                          identity: `${identity} (${expiry})`,
                          quantity: lot.unmaterializedQuantity,
                        })}
                      </option>
                    );
                  })}
                </select>
                {isSerialized && (
                  <p className="text-[11px] text-gray-500 dark:text-gray-400 mt-1">
                    {t('inventory:custody.transferModal.lot.serializedNote')}
                  </p>
                )}
              </div>
            )}
            {/* A serialized unit is assigned whole, as exactly one unit, so it
                gets no quantity input at all. */}
            {stockSelected && !stockOutcome?.ok && !isSerialized && (!isLotTracked || selectedLot) && (
              <div className="pl-7">
                <label className="block text-xs text-gray-500 dark:text-gray-400 mb-1" htmlFor="custody-stock-quantity">
                  {t('inventory:custody.transferModal.quantityInputLabel', { max: stockAssignableMax })}
                </label>
                <input
                  id="custody-stock-quantity"
                  type="number"
                  min={1}
                  max={stockAssignableMax}
                  step="any"
                  placeholder={String(stockAssignableMax)}
                  value={stockQuantityInput}
                  onChange={(e) => setStockQuantityInput(e.target.value)}
                  disabled={submitting}
                  aria-invalid={stockQuantityInvalid}
                  className="w-32 text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                />
                {stockQuantityInvalid && (
                  <p className="text-xs text-red-600 dark:text-red-400 mt-1">
                    {t('inventory:custody.transferModal.quantityInvalid', { max: stockAssignableMax })}
                  </p>
                )}
              </div>
            )}
          </div>
        )}
        {records.length > 0 && (
        <button
          type="button"
          onClick={toggleAll}
          className="text-xs font-medium text-primary-600 dark:text-primary-400 hover:underline"
        >
          {allSelected ? t('inventory:custody.transferModal.deselectAll') : t('inventory:custody.transferModal.selectAll')}
        </button>
        )}
        {records.length > 0 && (
        <ul className="divide-y divide-gray-100 dark:divide-gray-700 max-h-64 overflow-y-auto border border-gray-100 dark:border-gray-700 rounded-lg">
          {records.map((record) => {
            const outcome = outcomes?.get(record.id);
            const isSelected = selectedIds.has(record.id);
            // Serialized items are always indivisible — never show a
            // quantity input for them, per Part A's tracking-type rules.
            const isSplittable = record.item?.trackingType !== 'SERIALIZED' && record.quantity > 1;
            return (
              <li key={record.id} className="flex flex-col gap-2 px-3 py-2.5">
                <div className="flex items-center gap-3">
                  <input
                    type="checkbox"
                    checked={isSelected}
                    onChange={() => toggleRecord(record.id)}
                    disabled={submitting || outcome?.ok === true}
                    className="shrink-0"
                  />
                  <div className="flex-1 min-w-0 text-sm">
                    <p className="text-gray-900 dark:text-white truncate">
                      {record.batch?.lotNo ? `${t('inventory:batches.fields.lotNo')}: ${record.batch.lotNo}` : ''}
                      {record.batch?.serialNo ? `${record.batch.lotNo ? ' · ' : ''}${t('inventory:batches.fields.serialNo')}: ${record.batch.serialNo}` : ''}
                      {!record.batch?.lotNo && !record.batch?.serialNo ? record.qrCode : ''}
                    </p>
                    <p className="text-xs text-gray-400">
                      {t(custodyLocationLabelKey(record.location))} · {t('inventory:custody.transferModal.quantity', { count: record.quantity })}
                    </p>
                    {outcome && !outcome.ok && (
                      <p className="text-xs text-red-600 dark:text-red-400">{t(outcome.messageKey)}</p>
                    )}
                    {outcome?.ok && (
                      <p className="text-xs text-green-600 dark:text-green-400">{t('inventory:scan.transferred')}</p>
                    )}
                  </div>
                </div>
                {isSelected && isSplittable && !outcome && (
                  <div className="pl-7">
                    <label className="block text-xs text-gray-500 dark:text-gray-400 mb-1">
                      {t('inventory:custody.transferModal.quantityInputLabel', { max: record.quantity })}
                    </label>
                    <input
                      type="number"
                      min={1}
                      max={record.quantity}
                      step="any"
                      placeholder={String(record.quantity)}
                      value={quantityInputs.get(record.id) ?? ''}
                      onChange={(e) => setQuantityFor(record.id, e.target.value)}
                      disabled={submitting}
                      aria-invalid={quantityInvalidIds.has(record.id)}
                      className="w-32 text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-2 py-1.5 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                    />
                    {quantityInvalidIds.has(record.id) && (
                      <p className="text-xs text-red-600 dark:text-red-400 mt-1">
                        {t('inventory:custody.transferModal.quantityInvalid', { max: record.quantity })}
                      </p>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
        )}
      </div>
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase, loadErrorKey, submitErrorKey, successInfo, records, selectedIds, outcomes, submitting, allSelected, quantityInputs, quantityInvalidIds, showStockSection, rawStockOnlyForPractitioner, stockSelected, stockQuantityInput, stockQuantityInvalid, stockAssignableMax, stockOutcome, t, onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4">
      <div className="bg-white dark:bg-gray-800 rounded-xl shadow-xl w-full max-w-lg max-h-[90vh] overflow-y-auto">
        <div className="flex items-center justify-between px-5 py-4 border-b border-gray-100 dark:border-gray-700">
          <div>
            <h2 className="text-base font-semibold text-gray-900 dark:text-white">
              {t('inventory:custody.transferModal.title')}
            </h2>
            <p className="text-xs text-gray-500 dark:text-gray-400 truncate">{item.name}</p>
          </div>
          <button
            onClick={onClose}
            className="p-1.5 rounded-lg text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700"
            aria-label={t('common:close')}
          >
            <X size={18} />
          </button>
        </div>

        <div className="p-5 space-y-4">
          {content}

          {showPicker && (
            <div className="space-y-2 pt-2 border-t border-gray-100 dark:border-gray-700">
              {/* Finding 4 — two clearly separated target kinds, only when
                  the caller actually holds inventory.handover.create; a role
                  without it never sees a picker that would only ever 403. */}
              {canHandover && (
                <div className="grid grid-cols-2 gap-2 pb-1" role="radiogroup" aria-label={t('inventory:custody.transferModal.targetKindLabel')}>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={targetKind === 'staff'}
                    disabled={submitting}
                    onClick={() => setTargetKind('staff')}
                    className={`px-3 py-2 text-xs font-semibold rounded-lg border ${
                      targetKind === 'staff'
                        ? 'bg-indigo-600 border-indigo-600 text-white'
                        : 'border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200'
                    }`}
                  >
                    {t('inventory:scan.actions.transferToStaff')}
                  </button>
                  <button
                    type="button"
                    role="radio"
                    aria-checked={targetKind === 'practitioner'}
                    disabled={submitting}
                    onClick={() => setTargetKind('practitioner')}
                    className={`px-3 py-2 text-xs font-semibold rounded-lg border ${
                      targetKind === 'practitioner'
                        ? 'bg-purple-600 border-purple-600 text-white'
                        : 'border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200'
                    }`}
                  >
                    {t('inventory:custody.warehouseMine.actions.handoverToPractitioner')}
                  </button>
                </div>
              )}

              <label className="block text-xs font-medium text-gray-500 dark:text-gray-400">
                {targetKind === 'practitioner'
                  ? t('inventory:scan.actions.selectPractitioner')
                  : t('inventory:scan.actions.selectStaffTarget')}
              </label>
              {targetKind === 'practitioner' ? (
                <select
                  value={selectedHandoverId}
                  onChange={(e) => setSelectedHandoverId(e.target.value)}
                  disabled={submitting}
                  className="w-full text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2.5 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                >
                  <option value="">{t('inventory:scan.actions.selectPractitioner')}</option>
                  {handoverTargets.map((s) => (
                    <option key={s.id} value={s.id}>{s.firstName} {s.lastName}</option>
                  ))}
                </select>
              ) : (
                <select
                  value={selectedStaffId}
                  onChange={(e) => setSelectedStaffId(e.target.value)}
                  disabled={submitting}
                  className="w-full text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2.5 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                >
                  <option value="">{t('inventory:scan.actions.selectStaffTarget')}</option>
                  {staffTargets.map((s) => (
                    <option key={s.id} value={s.id}>{s.firstName} {s.lastName}</option>
                  ))}
                </select>
              )}
              <button
                onClick={handleSubmit}
                disabled={!canSubmit}
                className={`w-full flex items-center justify-center gap-2 px-4 py-3 text-sm font-semibold rounded-xl text-white disabled:opacity-50 ${
                  targetKind === 'practitioner' ? 'bg-purple-600 hover:bg-purple-700' : 'bg-indigo-600 hover:bg-indigo-700'
                }`}
              >
                <Users size={18} />
                {submitting
                  ? t('common:loading')
                  : targetKind === 'practitioner'
                  ? t('inventory:custody.warehouseMine.actions.handoverToPractitioner')
                  : t('inventory:scan.actions.transferToStaff')}
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
