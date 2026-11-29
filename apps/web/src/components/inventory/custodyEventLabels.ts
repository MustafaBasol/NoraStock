/**
 * custodyEventLabels.ts — EPIC-05-UX-CONV-001D presentation helpers for the
 * custody history timeline. Pure functions returning i18n KEYS and tone
 * tokens, never JSX — same rationale as custodyLabels.ts: the mapping is
 * exhaustively unit-testable without rendering React, and a new event type
 * appearing server-side surfaces as a failing test rather than a blank row.
 *
 * The event-type list mirrors CUSTODY_EVENT_TYPES in
 * server/src/services/inventory/custodyStateMachine.ts.
 */

export const CUSTODY_EVENT_TYPES = [
  'RECEIVE',
  'TRANSFER',
  'HANDOVER',
  'RETURN',
  'CONSUME',
  'ADJUSTMENT',
  'EXPIRED',
  'DAMAGED',
  'LOST',
  'RECALL',
  'COUNT',
  // EPIC-05-INV-TRANSFER-001 — physical InventoryLocation -> InventoryLocation
  // move within WAREHOUSE custody. Distinct from TRANSFER (which moves stock
  // OUT of the warehouse to a person).
  'LOCATION_TRANSFER',
] as const;

export type CustodyEventType = (typeof CUSTODY_EVENT_TYPES)[number];

export type CustodyEventTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

/** i18n key for an event type's label. Unknown types fall back to a generic key. */
export function custodyEventLabelKey(type: string): string {
  return (CUSTODY_EVENT_TYPES as readonly string[]).includes(type)
    ? `inventory:custodyHistory.eventTypes.${type}`
    : 'inventory:custodyHistory.eventTypes.UNKNOWN';
}

/** Badge tone for an event type. Unknown types read as neutral, never as success. */
export function custodyEventTone(type: string): CustodyEventTone {
  switch (type) {
    case 'RECEIVE':
    case 'COUNT':
      return 'info';
    case 'TRANSFER':
    case 'HANDOVER':
    case 'LOCATION_TRANSFER':
      return 'neutral';
    case 'RETURN':
      return 'success';
    case 'CONSUME':
      return 'success';
    case 'ADJUSTMENT':
    case 'EXPIRED':
    case 'RECALL':
      return 'warning';
    case 'LOST':
    case 'DAMAGED':
      return 'danger';
    default:
      return 'neutral';
  }
}

export type CustodyEventParticipant = { id: string; firstName: string; lastName: string } | null | undefined;

/**
 * "Who -> whom" for one timeline row. Returns display strings already
 * resolved, or null where that leg has no holder (a WAREHOUSE leg carries no
 * custodian by design — see custodyStateMachine.ts's CUSTODIED_LOCATIONS).
 *
 * Falls back to a null name rather than printing a raw user id: a UUID in the
 * UI is noise to the user and needless identifier exposure. The caller renders
 * the location label instead when the name is null.
 */
export function custodyParticipantName(participant: CustodyEventParticipant): string | null {
  if (!participant) return null;
  const name = `${participant.firstName ?? ''} ${participant.lastName ?? ''}`.trim();
  return name.length > 0 ? name : null;
}

/**
 * Does this timeline row carry a privileged override the reader should see
 * called out? Overrides are always accompanied by an AuditLog row server-side;
 * surfacing them is what makes the timeline an accountability record rather
 * than a movement log.
 */
export function isOverrideEvent(event: { isOverride?: boolean }): boolean {
  return event.isOverride === true;
}

/**
 * The i18n key explaining an EMPTY history to the caller.
 *
 * An empty chain is a legitimate, expected result, not an error: a DENTIST or
 * ASSISTANT is served only the legs they took part in
 * (server/src/services/inventory/custodyHistoryVisibility.ts), so a parcel
 * they never handled correctly yields nothing. Saying so explicitly stops the
 * screen reading as a bug or, worse, as "this parcel has no history".
 */
export function custodyHistoryEmptyKey(): string {
  return 'inventory:custodyHistory.emptyScoped';
}
