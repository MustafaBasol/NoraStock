// Ported from NoraMedi server/src/services/inventory/gs1HealthcareProfile.ts @35fe2b53 — pure module; clinic wording → site, no logic changes.
/**
 * gs1HealthcareProfile.ts — EPIC-05-AIDC-001B, the Türkiye GS1 Sağlık / İlaç
 * traceability PROFILE layer.
 *
 * NOT AN İTS / ÜTS INTEGRATION. Nothing in this file talks to the Turkish
 * Medicines Track & Trace System (İTS) or the Medical Device Tracking System
 * (ÜTS), reads their notification formats, or claims conformance to them. It
 * applies the GS1 Healthcare profile's CROSS-FIELD semantics to an element
 * string this repo already decoded, offline and locally. Naming it a "profile"
 * rather than an "integration" is deliberate and load-bearing.
 *
 * ── WHY A SEPARATE FILE FROM gs1.ts ──────────────────────────────────────
 * gs1.ts is a SYNTAX parser. Every rule it enforces is answerable from one
 * field in isolation: is this 14 digits, does the mod-10 check digit hold, is
 * `1332` a month, is this AI repeated, is this variable field empty. It is
 * deliberately bounded that way, and growing it into "and also, does this
 * package make sense as a whole" would blur the one boundary that keeps it
 * exhaustively testable.
 *
 * The rules HERE are different in kind: they read TWO OR MORE already-valid
 * fields and ask whether the combination is coherent. `(11)300324(17)250323`
 * is two perfectly valid GS1 dates — 2030-03-24 and 2025-03-23 — that together
 * describe a package manufactured five years after it expired. No single-field
 * validator can see that, and before this module NoraMedi's scan surface
 * happily prefilled it into a stock receipt.
 *
 * ── PURITY (wave decision D2) ────────────────────────────────────────────
 * Pure. Type-only imports. No database client, no tenant predicate, no
 * network, no filesystem, no clock read, and NEVER throws — every outcome is a
 * returned value. Tenancy stays entirely in scanResolver.ts, exactly as it
 * does for gs1.ts and trackingType.ts. A source-level tripwire in
 * inventoryGs1HealthcareProfile.test.ts pins this.
 *
 * ── WHAT A REFUSAL COSTS (wave decision D4) ──────────────────────────────
 * A refusal here withholds the GS1 PREFILL — the decoded GTIN/lot/dates the
 * scan surface would otherwise hand the operator, and the "map this GTIN to a
 * product" offer. It does NOT change resolution: scanResolver.ts still runs
 * every literal-match candidate in exactly the same order, against exactly the
 * same site-scoped queries, so a refused package is still findable by its
 * stored serial, manufacturer barcode, GTIN or legacy barcode. Withholding a
 * prefill is recoverable by the operator in seconds; a manufacture-after-expiry
 * pair silently persisted into a traceability record is not recoverable at
 * recall time.
 */

import type { Gs1DatePolicy, Gs1Fields } from './gs1.js';
import type { InventoryTrackingType } from './trackingType.js';

/**
 * Every cross-field refusal this profile can produce.
 *
 * ONE MEMBER, ON PURPOSE. The temptation in a "profile" module is to pad it
 * with plausible-sounding rules; each one that is not actually in the standard
 * becomes a refusal a real package trips over, on a path whose entire safety
 * argument is that refusals are rare and cheap. The rules considered and
 * DELIBERATELY NOT IMPLEMENTED are recorded below so the next reader knows
 * they were weighed rather than missed:
 *
 *   ATTRIBUTE_WITHOUT_GTIN — GS1's field-association rules say AI (10)/(21)/
 *     (11)/(17) are ATTRIBUTES of a trade item identified by AI (01), so a
 *     lot-only or serial-only element string arguably identifies nothing.
 *     NOT implemented: real keyboard-wedge and camera decoders do emit partial
 *     element strings, NoraMedi already resolves a serial-only scan against
 *     InventoryBatch.serialNo, and refusing the prefill there would take away
 *     working behaviour to enforce a rule about how a package should have been
 *     PRINTED. scanResolver.ts already declines to offer a `gs1_unmapped`
 *     mapping without a GTIN, which is the part that actually mattered.
 *
 *   EXPIRY_IN_THE_PAST — cannot live here. It needs a clock, and this module
 *     is pure by contract (D2); expiry-vs-today is also a STOCK question
 *     (FEFO, expiry reporting), not a decode question, and answering it at
 *     decode time would refuse the scan of a package an operator is trying to
 *     write off precisely BECAUSE it expired.
 *
 *   LOT_AND_SERIAL_TOGETHER — not a violation at all. GS1 explicitly permits
 *     AI (10) and AI (21) in the same element string; a serialized unit still
 *     belongs to a manufacturing lot.
 */
export type Gs1HealthcareProfileRefusal =
  /**
   * AI (11) production date is STRICTLY AFTER AI (17) expiration date.
   *
   * A trade item cannot be produced after it expires. Both dates individually
   * passed gs1.ts's calendar validation, so nothing upstream can catch this —
   * `(11)300324(17)250323` is two valid dates and one impossible package.
   *
   * EQUAL DATES ARE NOT A REFUSAL. A package may legitimately print the same
   * day for both (a same-day-use preparation, or a manufacturer that encodes
   * a nominal date on both AIs), and refusing that would refuse real stock.
   * This matches the typed/Excel entry path, which allows equality for the
   * same reason (traceabilityInput.ts's EXPIRY_BEFORE_MANUFACTURE check uses
   * a strict `<`). Only STRICTLY-after is impossible.
   */
  'MANUFACTURE_AFTER_EXPIRY';

/**
 * Per-evaluation inputs, kept explicit rather than ambient.
 *
 * `datePolicy` records WHICH RULEBOOK THE SCANNING SURFACE DECLARED, so a call
 * site reads as "evaluate this under the regulated-healthcare surface" rather
 * than leaving the reader to infer it. Stated plainly so nobody hunts for a
 * hidden switch: NO RULE BELOW BRANCHES ON IT TODAY. The one rule implemented
 * here (production after expiry) is an arithmetic impossibility, not a
 * rulebook opinion — no GS1 profile permits it — so gating it on the policy
 * would create a mode in which an impossible package is accepted. The field
 * exists because a genuinely healthcare-only rule added later must not have to
 * change every call site to become policy-aware.
 */
export interface Gs1HealthcareProfileOptions {
  datePolicy?: Gs1DatePolicy;
}

/**
 * Discriminated, never thrown. `ais` names the Application Identifiers whose
 * COMBINATION was refused, so a UI can say which two values disagree without
 * this module having to format a message or echo a payload (wave decision D7:
 * raw payloads never enter logs or diagnostics).
 */
export type Gs1HealthcareProfileResult =
  | { status: 'ok' }
  | { status: 'refused'; reason: Gs1HealthcareProfileRefusal; ais: readonly string[] };

/**
 * Apply the healthcare profile's cross-field rules to an already-decoded,
 * already-syntactically-valid `Gs1Fields`.
 *
 * INPUT CONTRACT: `fields` is whatever gs1.ts established — either a `parsed`
 * result's `fields` or the narrowly-scoped `partialFields` recovery
 * scanResolver.ts performs. Every value in it has already passed
 * length/charset/check-digit/calendar validation independently; this function
 * never re-validates a single field and never repairs one. A field that is
 * `null` is simply absent, and a rule whose inputs are not both present does
 * not fire — absence is not a refusal here.
 */
export function evaluateGs1HealthcareProfile(
  fields: Gs1Fields,
  options: Gs1HealthcareProfileOptions = {},
): Gs1HealthcareProfileResult {
  void options.datePolicy;

  const { manufactureDate, expiryDate } = fields;
  if (manufactureDate !== null && expiryDate !== null) {
    // Strictly after. Equality is legal — see the refusal's doc comment.
    if (manufactureDate.getTime() > expiryDate.getTime()) {
      return { status: 'refused', reason: 'MANUFACTURE_AFTER_EXPIRY', ais: ['11', '17'] };
    }
  }

  return { status: 'ok' };
}

/**
 * WHICH TRACKING MODE THIS PAYLOAD IMPLIES — A SUGGESTION ONLY.
 *
 * ┌───────────────────────────────────────────────────────────────────────┐
 * │ THIS MUST NEVER BE WRITTEN AUTOMATICALLY. NOTHING MAY CALL THIS AND   │
 * │ THEN PERSIST InventoryItem.trackingType. (Wave decision D5.)          │
 * └───────────────────────────────────────────────────────────────────────┘
 *
 * `trackingType` is a PHYSICAL-RECORD CONTRACT, not a label: it decides
 * whether a receipt materializes one anonymous quantity, one batch per lot, or
 * one batch AND one custody record per serialized unit, with quantity pinned
 * to 1 (see trackingType.ts). Changing it is guarded by
 * `evaluateTrackingTypeTransition()`, which REFUSES the change outright once
 * an item has any batch, any custody record of any age, any movement, or any
 * stock — because those rows were created under the old contract and cannot be
 * reinterpreted. A scan is not evidence about that contract. It is evidence
 * about ONE PACKAGE: a manufacturer who prints AI (21) on a box does not
 * thereby decide that a clinic tracks that product per unit, and one box
 * printed without a serial says nothing about the other thousand.
 *
 * So the ONLY legitimate consumer of this function is a UI that pre-selects a
 * radio button an operator then confirms, or an explanation of why a receipt
 * form is asking for a serial. It exists so that suggestion is derived ONCE,
 * as a pure function with its own tests, rather than being re-invented as an
 * `if (fields.serial)` inside a component.
 *
 * SERIAL PRESENCE DOES NOT DISCARD LOT OR DATE METADATA. The implication is
 * about the tracking MODE, not about which fields survive: a payload carrying
 * a serial AND a lot AND both dates returns 'SERIALIZED' while every one of
 * those fields stays exactly as decoded. Callers must keep passing the whole
 * `Gs1Fields` through — this function reads it and returns a label; it neither
 * mutates nor filters it.
 *
 * THE LADDER, and why in this order:
 *   serial present                              -> 'SERIALIZED'
 *   else lot / manufactureDate / expiryDate      -> 'LOT'
 *   else GTIN only                               -> 'QUANTITY'
 *   else (nothing decoded)                       -> null
 *
 * Serial outranks lot because a serial identifies ONE physical unit, which is
 * the strictest contract the payload can evidence, and SERIALIZED receipts can
 * still record a lot. A manufacture or expiry date without a lot still implies
 * LOT rather than QUANTITY: those dates are parcel-level facts, and QUANTITY
 * items have no row that can carry them — accepting them under QUANTITY would
 * drop them. A bare GTIN implies QUANTITY only in the weak sense of "this
 * package evidences no parcel-level identity at all"; it is the least
 * confident rung on the ladder and the one an operator is most likely to
 * override.
 *
 * `null` means the payload implies NOTHING — it is not a fourth tracking type
 * and must never be coerced to the schema default. The union itself is reused
 * verbatim from trackingType.ts (wave decision D1): there is exactly one
 * declaration of the three legal values in this repo and this file does not
 * add a second.
 */
export function impliedTrackingType(fields: Gs1Fields): InventoryTrackingType | null {
  if (fields.serial !== null) return 'SERIALIZED';
  if (fields.lot !== null || fields.manufactureDate !== null || fields.expiryDate !== null) return 'LOT';
  if (fields.gtin !== null) return 'QUANTITY';
  return null;
}
