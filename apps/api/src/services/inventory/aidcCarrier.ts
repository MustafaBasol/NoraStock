// Ported from NoraMedi server/src/services/inventory/aidcCarrier.ts @35fe2b53 — pure module; clinic wording → site, no logic changes.
/**
 * aidcCarrier.ts — EPIC-05-AIDC-001C. The CARRIER half of the carrier/payload
 * split, kept in its own module so the separation is structural rather than a
 * convention somebody has to remember.
 *
 * WHAT A "CARRIER" IS HERE
 * -----------------------
 * The physical symbology a scanner decoded FROM: a GS1-128 bar, a plain
 * Code128 bar, an EAN-13, a UPC-A, a Data Matrix, a QR. It is a fact about the
 * printed mark and the reader that read it. It is NOT a fact about the string
 * that came out.
 *
 * WHAT A "PAYLOAD" IS
 * -------------------
 * The decoded characters. `aidcClassifier.ts` answers "what KIND of thing is
 * this string?" from those characters alone.
 *
 * WHY THE TWO MUST NOT BE MIXED — the concrete failure this prevents.
 * The same payload is routinely printed in more than one carrier and, worse,
 * different carriers produce identical payloads:
 *
 *   - `07630031707048` is a GTIN. It can arrive from an EAN-13 (as 13 digits),
 *     from a UPC-A (12), from a GTIN-14 in a Data Matrix AI (01) element
 *     string, or typed on a keyboard. The string cannot tell you which.
 *   - A GS1-128 and a plain Code128 are the SAME bar pattern to a reader. The
 *     only thing that distinguishes them is the FNC1-in-first-position flag,
 *     which many readers consume and never transmit (see gs1.ts's
 *     `normalizeGs1ElementStringInput` doc comment for the production evidence
 *     that this loss is real, not theoretical).
 *   - A Data Matrix can carry an ordinary URL, and a QR can carry a GS1
 *     element string.
 *
 * So a classifier that "detects the carrier" from payload text is not
 * detecting anything — it is inventing a provenance claim and attaching it to
 * a traceability record. `aidcClassifier.ts` therefore NEVER derives a carrier
 * name from payload shape; it echoes a caller-supplied hint verbatim, or
 * reports {@link AIDC_CARRIER_UNSPECIFIED}. That rule is enforced by a source
 * tripwire in inventoryLinearBarcodeCarrier.test.ts, which asserts that no
 * symbology name from {@link RECOGNISED_AIDC_CARRIERS} appears anywhere in the
 * classifier's executable code.
 *
 * THE VOCABULARY IS OPEN, DELIBERATELY
 * ------------------------------------
 * {@link RECOGNISED_AIDC_CARRIERS} is a documented shortlist of the names
 * NoraMedi recognises today — NOT a validation enum, NOT a closed set, and NOT
 * something a caller's hint is checked against. An unrecognised hint is still
 * echoed verbatim and is never dropped, downgraded to 'UNSPECIFIED', or
 * rejected. That is existing, tested behaviour (inventoryAidcClassifier.test.ts
 * C2) and this module does not change it. A reader whose SDK reports
 * 'ITF-14', 'GS1_DATABAR_EXPANDED' or a vendor-specific name must be able to
 * say so and have that survive into the classification, because the alternative
 * — silently replacing a real reported carrier with 'UNSPECIFIED' — destroys
 * exactly the provenance this field exists to carry.
 *
 * {@link isRecognisedAidcCarrier} is therefore INFORMATIONAL only. It answers
 * "is this one of the names we have written down?" and must never be used to
 * gate, filter, or normalize a hint.
 *
 * NOTHING IN NORAMEDI SUPPLIES A CARRIER TODAY.
 * `routes/inventoryScan.ts` receives a decoded string and nothing else; no
 * request body, no DTO and no frontend scan surface carries a symbology field.
 * This module names the vocabulary so that the concept has one documented
 * home; it does not add an API field to collect one. Adding a `symbology`
 * request field with no decoder able to populate it would be a speculative
 * contract change that could only ever be filled by a guess — which is the
 * precise thing the carrier/payload split exists to forbid.
 *
 * PURITY: constants and one predicate. No Prisma, no siteId, no I/O, no
 * throw. Same contract as gs1.ts, aidcClassifier.ts and gs1HealthcareProfile.ts.
 */

/**
 * The value reported when a caller supplied no carrier hint. It is an explicit
 * "not stated", never a guess and never a default symbology — an absent hint
 * and a hint of 'DATA_MATRIX' must stay distinguishable forever.
 */
export const AIDC_CARRIER_UNSPECIFIED = 'UNSPECIFIED';

/**
 * The carrier names NoraMedi recognises, as documentation and as the tripwire's
 * blacklist for classifier source. OPEN — see the module header: an
 * unrecognised hint is still echoed verbatim.
 *
 *   GS1_128      GS1-128 (Code128 subset carrying an FNC1-flagged GS1 element
 *                string). Linear. Its payload reaches gs1.ts through the ]C1
 *                AIM prefix path.
 *   CODE_128     Plain Code128 with NO GS1 semantics — a generic literal
 *                carrier. Same bar pattern as GS1-128 to the naked eye.
 *   EAN_13       13-digit GTIN, the retail linear symbol.
 *   EAN_8        8-digit GTIN, the short-form linear symbol.
 *   UPC_A        12-digit GTIN, North American retail linear symbol.
 *   UPC_E        Zero-suppressed 6-digit form of a UPC-A. See the LIMITATION
 *                note below — NoraMedi does NOT expand it.
 *   DATA_MATRIX  2D. The GS1 healthcare UDI default carrier.
 *   QR           2D. Carries GS1 Digital Link URLs and arbitrary text alike.
 *   UNSPECIFIED  No carrier was reported.
 *
 * LIMITATION — UPC_E IS NAMED, NOT SUPPORTED. A UPC-E symbol carries a
 * zero-suppressed 6-digit body that must be EXPANDED back to its 12-digit
 * UPC-A form before the mod-10 check digit means anything; the expansion is a
 * positional rule defined by the GS1 General Specifications. NoraMedi has no
 * implementation of it and this task deliberately did not invent one: guessing
 * the expansion would mint a GTIN — a per-site-unique product identity — from
 * a rule nobody in this repo has verified against the standard. A UPC-E payload
 * presented as bare digits is 6 or 8 characters; 6 is not a GTIN length at all
 * and normalizeGtin() returns null, so such a scan classifies as
 * GENERIC_LITERAL and degrades to the resolver's literal-match candidates. It
 * is never mis-identified as a different product. Adding real UPC-E support is
 * a separate, standards-checked task.
 */
export const RECOGNISED_AIDC_CARRIERS = [
  'GS1_128',
  'CODE_128',
  'EAN_13',
  'EAN_8',
  'UPC_A',
  'UPC_E',
  'DATA_MATRIX',
  'QR',
  AIDC_CARRIER_UNSPECIFIED,
] as const;

/** One of the names written down above. A carrier hint is NOT restricted to this type — see the module header. */
export type RecognisedAidcCarrier = (typeof RECOGNISED_AIDC_CARRIERS)[number];

/**
 * INFORMATIONAL ONLY. True when `name` is one of the names this module
 * documents. Never use this to validate, filter, normalize or reject a
 * caller's carrier hint — the vocabulary is open and an unrecognised hint is
 * still a real, reported fact about a physical symbol.
 */
export function isRecognisedAidcCarrier(name: string): name is RecognisedAidcCarrier {
  return (RECOGNISED_AIDC_CARRIERS as readonly string[]).includes(name);
}
