/**
 * unitMaterialization.ts — EPIC-05-TRACE-UNIT-001-R3, reshaped by R4.
 *
 * What a row on the label list is WORTH IN LABELS, plus the command key one
 * print intent carries. Sibling of labelPrinting.ts, which owns the request
 * itself.
 *
 * ── WHAT R4 REMOVED FROM THIS MODULE, AND WHY ────────────────────────────
 * R3 shipped a second client verb here: "split this parcel into N units",
 * posted to its own endpoint, behind its own confirmation dialog with its own
 * quantity box. Production rejected that workflow outright. An operator
 * holding thirty boxes selects the row and presses Etiketleri Yazdır; being
 * asked to first understand that "30 adet" is one accounting parcel but
 * thirty physical objects, and to press a differently-named button about it,
 * is not a workflow — it is the system's internal model leaking onto the
 * shop floor.
 *
 * So the client split call is GONE (as is the api.ts method behind it, and
 * the dialog that drove it). The ensure step now happens inside the ONE
 * print request, server-side, in one transaction — see
 * services/inventory/custodyService.ts#ensurePrintablePhysicalUnits. What
 * survives here is only what the DIALOG needs in order to tell the operator
 * the truth about a row before they press print.
 *
 * ── THIS MODULE IS NOT THE SECURITY BOUNDARY, AND NOT THE DECISION ───────
 * `physicalUnitCount` mirrors the straightforward active/printable-row case
 * so the dialog can say "30 etiket yazdırılacak" instead of leaving the
 * operator to find out from the printer. It is intentionally only a
 * best-effort UI estimate: the server makes the authoritative decision against
 * the FRESHLY LOCKED row, can refuse rows whose current custody state is not
 * materializable, and can recover multiple persisted units for an inactive
 * aggregate from provenance — state the client cannot infer from this row
 * shape alone. Eligibility, tenant scope, the label cap, the permission to
 * create identities, and the final printable count are all server-owned.
 * Nothing here can be trusted by the backend and nothing here tries to be.
 */

/**
 * Custody locations from which a parcel's boxes can be physically reached and
 * therefore labelled one by one.
 *
 * Mirrors the backend's MATERIALIZABLE_LOCATIONS (custodyService.ts), kept in
 * lockstep by a source tripwire in
 * pages/inventory/__tests__/unitTraceabilityUi.test.ts. IN_TRANSIT and
 * RETURN_PENDING are mid-flight legs with a pending counterparty action
 * against ONE named parcel; the terminal locations have no box left to put a
 * sticker on.
 */
export const MATERIALIZABLE_LOCATIONS = ['WAREHOUSE', 'STAFF', 'PRACTITIONER'] as const;

/**
 * The tracking modes whose parcels can be given per-unit physical identities.
 *
 * R4 supersedes R3's SERIALIZED-only rule and admits all three shipped modes.
 * The two identities are separate and both survive: `trackingType` stays the
 * product's ACCOUNTING model and is never written by the print path, while a
 * quantity-1 custody row with its own `NM-` code is the OPERATIONAL identity
 * a scanner resolves and a custody handover names. Mirrors the backend's
 * MATERIALIZABLE_TRACKING_TYPES.
 */
export const MATERIALIZABLE_TRACKING_TYPES = ['QUANTITY', 'LOT', 'SERIALIZED'] as const;

/** The shape of a custody row this module reasons about. */
export type LabelRowLike = {
  quantity: number;
  location: string;
  isActive: boolean;
  item: { trackingType: string };
};

/**
 * Best-effort client estimate of how many labels THIS row represents in the
 * straightforward ACTIVE + printable case.
 *
 * An active parcel holding a WHOLE NUMBER greater than one, in a location an
 * operator can reach, is estimated as N physical objects and therefore N
 * labels. Everything else is conservatively estimated as one here:
 *   - a row that already is one unit;
 *   - a FRACTIONAL parcel (2.5 kg of alginate is one container — there is no
 *     half a physical unit to identify, and claiming three would misstate
 *     what is on the shelf);
 *   - a row in a non-materializable location, which the server may REFUSE
 *     rather than expand;
 *   - an inactive row, for which the server may recover MULTIPLE already-
 *     materialized units from persisted provenance for reprint.
 *
 * This function therefore does NOT mirror every server plan branch and must
 * never be treated as an authorization or eligibility decision. The server
 * owns the authoritative count after locking/recovery. A wrong estimate is
 * not a security boundary failure, but it can still mislead the operator, so
 * the active printable case is kept in lockstep with backend constants by the
 * UI contract tests.
 */
export function physicalUnitCount(record: LabelRowLike): number {
  if (!record.isActive) return 1;
  if (!Number.isInteger(record.quantity) || record.quantity <= 1) return 1;
  if (!(MATERIALIZABLE_LOCATIONS as readonly string[]).includes(record.location)) return 1;
  if (!(MATERIALIZABLE_TRACKING_TYPES as readonly string[]).includes(record.item.trackingType)) return 1;
  return record.quantity;
}

/**
 * True when printing this row will bring NEW physical identities into
 * existence — i.e. it is an aggregate that has not been expanded yet.
 *
 * Used only for the row notice ("this record holds 30 units; the first print
 * will create a separate NoraStock QR identity for each"), never as a gate.
 */
export function willCreateIdentitiesOnPrint(record: LabelRowLike): boolean {
  return physicalUnitCount(record) > 1;
}

/**
 * A fresh idempotency key for ONE print intent. 32 hex characters — inside
 * the backend's `[A-Za-z0-9_-]{8,64}` pattern.
 *
 * ── THIS IS A COMMAND KEY, NOT AN IDENTIFIER ────────────────────────────
 * It never reaches a printed label and never becomes part of a physical
 * unit's identity. Unit codes are minted by the SERVER with its own canonical
 * `NM-<uuid>` generator, inside the transaction that persists them, and the
 * client never sees a code it did not read back from the database. Keeping
 * the two separate is what lets a retry be safe without a retry key ending up
 * photographed on a sticker.
 *
 * Correctness no longer RESTS on this key — R4's ensure step is idempotent by
 * row state, so even a retry carrying a fresh key prints the same codes and
 * creates nothing — but sending a stable key per intent keeps the retry tied
 * to the same audited command.
 *
 * Carries no clinic, patient, user or product data by construction: it is
 * random, and the backend's own pattern admits nothing that could encode any.
 * `crypto.randomUUID` where available (every browser this app supports), a
 * `getRandomValues` fallback for a non-secure context, and — because this is
 * a COMMAND key rather than a physical identifier and is never printed — a
 * non-throwing `Date.now()`/`Math.random()` fallback (same shape as the
 * session-id fallback in BookingWidget.tsx#getOrCreateBookingSessionId) for
 * the rare embedding with no Web Crypto at all. This function must never
 * throw merely because Web Crypto is unavailable: a thrown error here would
 * block printing entirely.
 */
export function newMaterializationRequestId(): string {
  const c: any = typeof globalThis !== 'undefined' ? globalThis.crypto : undefined;
  if (c && typeof c.randomUUID === 'function') {
    return c.randomUUID().replace(/-/g, '');
  }
  if (c && typeof c.getRandomValues === 'function') {
    const bytes = new Uint8Array(16);
    c.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  }
  const seg = () => Math.random().toString(36).slice(2).padEnd(8, '0');
  return `${Date.now().toString(36)}${seg()}${seg()}`;
}
