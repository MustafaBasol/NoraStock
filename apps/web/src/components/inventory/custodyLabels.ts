/**
 * custodyLabels.ts — pure display-label helpers for the custody surfaces
 * (ScanWorkspace, CustodyBoard, MyCustody). No React, no i18n `t()` calls
 * here — these return i18n *keys* (and small classification enums) so they
 * stay pure and unit-testable (see __tests__/custodyLabels.test.ts); the
 * components resolve the key through `t()` and map the tone to CSS classes.
 *
 * Mirrors the vocabulary owned by the backend's
 * server/src/services/inventory/custodyStateMachine.ts (WS-C) — CustodyLocation
 * or CustodyEventType change there also change here.
 */

export const CUSTODY_LOCATIONS = [
  'WAREHOUSE',
  'STAFF',
  'PRACTITIONER',
  'IN_TRANSIT',
  'CONSUMED',
  'RETURN_PENDING',
  'LOST',
  'DAMAGED',
  'EXPIRED',
] as const;
export type CustodyLocation = (typeof CUSTODY_LOCATIONS)[number];

export type CustodyTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

/** i18n key for the location's own label, e.g. "inventory:custody.locations.WAREHOUSE". */
export function custodyLocationLabelKey(location: CustodyLocation): string {
  return `inventory:custody.locations.${location}`;
}

/** Visual severity for a location badge. */
export function custodyLocationTone(location: CustodyLocation): CustodyTone {
  switch (location) {
    case 'WAREHOUSE':
      return 'neutral';
    case 'STAFF':
    case 'PRACTITIONER':
      return 'info';
    case 'IN_TRANSIT':
    case 'RETURN_PENDING':
      return 'warning';
    case 'CONSUMED':
      return 'success';
    case 'LOST':
    case 'DAMAGED':
    case 'EXPIRED':
      return 'danger';
    default:
      return 'neutral';
  }
}

/** A location has no personal custodian by design (mirrors the backend invariant). */
export function isUnassignedLocation(location: CustodyLocation): boolean {
  return location === 'WAREHOUSE' || isTerminalLocation(location);
}

/** Mirrors custodyStateMachine.isTerminalLocation for display purposes only — never used to enforce a transition. */
export function isTerminalLocation(location: CustodyLocation): boolean {
  return location === 'CONSUMED' || location === 'LOST' || location === 'DAMAGED' || location === 'EXPIRED';
}

export type CustodyHolderDisplay = {
  /** i18n key for the "who holds it" line when there's no named custodian (e.g. "in the warehouse"). */
  labelKey: string;
  /** The custodian's display name, when there is one — the component renders this verbatim, not through `t()`. */
  custodianName: string | null;
};

/**
 * Composes what to show for "who holds this parcel right now": a named
 * person when one is assigned, otherwise a plain-language location-based
 * phrase ("in the warehouse", "in transit"...).
 */
export function custodyHolderDisplay(params: {
  location: CustodyLocation;
  custodianName: string | null;
}): CustodyHolderDisplay {
  const { location, custodianName } = params;
  if (custodianName) {
    return { labelKey: 'inventory:custody.holder.person', custodianName };
  }
  return { labelKey: `inventory:custody.holder.location.${location}`, custodianName: null };
}

/**
 * Maps a custody-transfer/consume API error `code` to a plain-language i18n
 * key, per the contract's UX requirement ("errors must say which rule was
 * violated ... not a status code"). Falls back to a generic key for
 * anything unrecognized so a new backend error code never surfaces raw.
 */
const CUSTODY_ERROR_KEYS: Record<string, string> = {
  CUSTODY_NOT_HOLDER: 'inventory:custody.errors.notHolder',
  CUSTODY_TERMINAL_LOCATION: 'inventory:custody.errors.terminalLocation',
  CUSTODY_OVERRIDE_REASON_REQUIRED: 'inventory:custody.errors.overrideReasonRequired',
  CUSTODY_CONSUME_PERMISSION_DENIED: 'inventory:custody.errors.consumeNotAllowed',
  CUSTODY_CUSTODIAN_REQUIRED: 'inventory:custody.errors.custodianRequired',
  CUSTODY_CUSTODIAN_NOT_ALLOWED: 'inventory:custody.errors.custodianNotAllowed',
  CUSTODY_PARCEL_NOT_FOUND: 'inventory:custody.errors.parcelNotFound',
  SCAN_CODE_NOT_FOUND: 'inventory:scan.errors.codeNotFound',
  MODULE_NOT_ENTITLED: 'inventory:errors.moduleNotEntitled',
  INVENTORY_PERMISSION_DENIED: 'inventory:errors.permissionDenied',
  // EPIC-05-UX-CONV-001 partial-quantity transfer / handover.
  INVALID_TRANSFER_QUANTITY: 'inventory:custody.errors.invalidTransferQuantity',
  SERIALIZED_CUSTODY_NOT_SPLITTABLE: 'inventory:custody.errors.serializedNotSplittable',
  // EPIC-05-CUSTODY-QUANTITY-001 stock -> custody bridge. These come back
  // from POST /inventory/custody/assign-from-stock, which answers a single
  // `{ error, code }` rather than the per-parcel results envelope — so the
  // caller reads `err.response.data.code` and resolves it here, the same way
  // ScanWorkspace already does for a whole-request failure.
  ITEM_NOT_FOUND: 'inventory:custody.errors.itemNotFound',
  INSUFFICIENT_WAREHOUSE_STOCK: 'inventory:custody.errors.insufficientWarehouseStock',
  ASSIGNMENT_REQUEST_ID_CONFLICT: 'inventory:custody.errors.assignmentRequestConflict',
  // EPIC-05-TRACE-UNIT-001 — the bridge now serves LOT/SERIALIZED too, by
  // requiring the caller to NAME the lot instead of refusing outright. These
  // replace the retired STOCK_ASSIGNMENT_REQUIRES_QUANTITY_TRACKING, which
  // the backend can no longer emit.
  STOCK_ASSIGNMENT_REQUIRES_BATCH: 'inventory:custody.errors.stockAssignmentRequiresBatch',
  STOCK_ASSIGNMENT_BATCH_NOT_APPLICABLE: 'inventory:custody.errors.stockAssignmentBatchNotApplicable',
  BATCH_NOT_FOUND: 'inventory:custody.errors.batchNotFound',
  BATCH_NOT_ASSIGNABLE: 'inventory:custody.errors.batchNotAssignable',
  BATCH_STATUS_CHANGING: 'inventory:custody.errors.batchStatusChanging',
  SERIALIZED_BATCH_NOT_A_SINGLE_UNIT: 'inventory:custody.errors.serializedBatchNotSingleUnit',
  INVENTORY_BATCH_EXPIRED: 'inventory:custody.errors.batchExpired',
  // EPIC-05-INV-TRANSFER-001 — physical InventoryLocation -> InventoryLocation
  // transfer. POST /inventory/custody/transfer-location answers a single
  // `{ error, code }`, same shape as assign-from-stock above.
  LOCATION_TRANSFER_NOT_WAREHOUSE_CUSTODY: 'inventory:custody.errors.locationTransferNotWarehouseCustody',
  LOCATION_TRANSFER_SOURCE_LOCATION_UNKNOWN: 'inventory:custody.errors.locationTransferSourceUnknown',
  LOCATION_TRANSFER_SOURCE_MISMATCH: 'inventory:custody.errors.locationTransferSourceMismatch',
  LOCATION_TRANSFER_SAME_LOCATION: 'inventory:custody.errors.locationTransferSameLocation',
  LOCATION_TRANSFER_DESTINATION_NOT_FOUND: 'inventory:custody.errors.locationTransferDestinationNotFound',
  LOCATION_TRANSFER_DESTINATION_INACTIVE: 'inventory:custody.errors.locationTransferDestinationInactive',
  LOCATION_TRANSFER_REQUEST_ID_CONFLICT: 'inventory:custody.errors.locationTransferRequestConflict',
  CUSTODY_RECORD_NOT_FOUND: 'inventory:custody.errors.parcelNotFound',
  // F3-I18N-ERR-MSG-007 — the codes the backend ACTUALLY puts on the wire.
  // The five CUSTODY_-prefixed state-machine keys at the top of this map
  // (CUSTODY_NOT_HOLDER, CUSTODY_TERMINAL_LOCATION, ...) are never emitted by
  // server/src/services/inventory/custodyStateMachine.ts, so a real refusal
  // ("you do not hold this item") used to fall through to the generic
  // message. They are kept (harmless, pinned by older tests); the real wire
  // codes below are what resolve in production.
  NOT_HOLDER: 'inventory:custody.errors.notHolder',
  TERMINAL_LOCATION_LOCKED: 'inventory:custody.errors.terminalLocation',
  OVERRIDE_REASON_REQUIRED: 'inventory:custody.errors.overrideReasonRequired',
  OVERRIDE_REQUIRES_ADJUST_PERMISSION: 'inventory:custody.errors.overrideNotAllowed',
  CONSUME_REQUIRES_PERMISSION: 'inventory:custody.errors.consumeNotAllowed',
  CUSTODIAN_REQUIRED: 'inventory:custody.errors.custodianRequired',
  CUSTODIAN_MUST_BE_NULL: 'inventory:custody.errors.custodianNotAllowed',
  CONSUMED_CANNOT_RETURN_TO_WAREHOUSE: 'inventory:custody.errors.consumedCannotReturn',
  HANDOVER_REQUIRES_CUSTODIED_SOURCE: 'inventory:custody.errors.handoverRequiresCustodied',
  RETURN_REQUIRES_HELD_SOURCE: 'inventory:custody.errors.returnRequiresHeldSource',
  INSUFFICIENT_CUSTODY_QUANTITY: 'inventory:custody.errors.insufficientCustodyQuantity',
  NOT_A_LOSS_REPORT: 'inventory:custody.errors.notALossReport',
  INVENTORY_CUSTODIAN_NOT_IN_CLINIC: 'inventory:custody.errors.custodianNotInClinic',
  INVENTORY_QUANTITY_PRECISION_INVALID: 'inventory:custody.errors.quantityPrecisionInvalid',
  CUSTODY_ALREADY_WRITTEN_OFF: 'inventory:custody.errors.alreadyWrittenOff',
  INVENTORY_CANNOT_TRANSFER_TO_SELF: 'inventory:custody.errors.cannotTransferToSelf',
  INVENTORY_TRANSFER_TARGET_NOT_ELIGIBLE: 'inventory:custody.errors.transferTargetNotEligible',
  INVENTORY_HANDOVER_TARGET_NOT_ELIGIBLE: 'inventory:custody.errors.handoverTargetNotEligible',
  // DHBS-UIG-002 / EPIC-05-TREATMENT-MATERIALS-001 — POST /custody/consume refusals
  // when the patient / case / procedure / appointment link is not valid for the clinic.
  CUSTODY_LINKAGE_INVALID: 'inventory:custody.errors.linkageInvalid',
  TREATMENT_CASE_NOT_FOUND: 'inventory:custody.errors.treatmentCaseNotFound',
  CUSTODY_RECORD_IDS_REQUIRED: 'inventory:custody.errors.recordIdsRequired',
  CUSTODY_RECIPIENT_REQUIRED: 'inventory:custody.errors.recipientRequired',
  CUSTODY_REASON_REQUIRED: 'inventory:custody.errors.reasonRequired',
  CUSTODY_REQUEST_FIELD_REQUIRED: 'inventory:custody.errors.requestFieldRequired',
  INVENTORY_CUSTODY_INVALID_LOCATION: 'inventory:custody.errors.invalidLocationFilter',
  INVENTORY_ITEM_NOT_FOUND: 'inventory:errors.itemNotFound',
  LOCATION_NOT_FOUND: 'inventory:warehouseLocations.errors.locationNotFound',
  LOCATION_INACTIVE: 'inventory:warehouseLocations.errors.locationInactive',
};

export function custodyErrorMessageKey(code: string | undefined | null): string {
  if (code && CUSTODY_ERROR_KEYS[code]) return CUSTODY_ERROR_KEYS[code];
  return 'inventory:custody.errors.generic';
}

export type CustodyQuantityInputResult =
  | { kind: 'blank' }
  | { kind: 'valid'; value: number }
  | { kind: 'invalid' };

/**
 * Shared validation for a partial-quantity transfer input, used by both
 * CustodyTransferModal.tsx and WarehouseCustodyMine.tsx (EPIC-05-UX-CONV-001
 * controller-review fix).
 *
 * A BLANK input (after trimming) is the only thing that means "full
 * transfer" — it is the caller's job to omit the `quantities[id]` entry in
 * that case. Any NON-BLANK input must parse to a finite number in
 * `(0, max]`; anything else (`0`, negative, non-numeric, `Infinity`, or
 * greater than `max`) is `invalid` and the caller MUST refuse to submit
 * rather than silently treating it as absent — an explicit invalid value
 * silently degrading into "no quantity supplied" (and therefore a FULL
 * transfer) was exactly the bug this fixes. The backend re-validates the
 * same rule against the freshly locked row regardless (see
 * custodyService.ts#applyMovementOrSplit) — this is a UX guard, not the
 * security boundary.
 */
export function parseCustodyQuantityInput(raw: string, max: number): CustodyQuantityInputResult {
  const trimmed = raw.trim();
  if (trimmed === '') return { kind: 'blank' };
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > max) return { kind: 'invalid' };
  return { kind: 'valid', value: parsed };
}
