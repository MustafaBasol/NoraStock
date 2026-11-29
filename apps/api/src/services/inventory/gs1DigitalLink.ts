// Ported from NoraMedi server/src/services/inventory/gs1DigitalLink.ts @35fe2b53 — pure module; clinic wording → site, no logic changes.
/**
 * gs1DigitalLink.ts — EPIC-05-AIDC-001D GS1 Digital Link semantic decoder.
 *
 * WHAT THIS REPLACES
 * ------------------
 * Before this task, aidcClassifier.ts recognised a Digital Link by ONE regex on
 * the URL path — `^/01/(\d{8}|\d{12,14})(?:/|$)` — and exposed ONE field,
 * `candidateGtin`. Everything else in the URI was silently discarded. Falsified
 * empirically before any change (referenceYear 2026, regulated_healthcare):
 *
 *   /01/<gtin> detected .................. ALREADY_CORRECT (candidate + check digit)
 *   /10/, /17/, /21/ path qualifiers ..... MISSING — silently dropped
 *   ?17=&10= query attributes ............ MISSING — silently dropped
 *   percent-decoding (%2F inside a lot) .. MISSING
 *   duplicate qualifier /10/L1/10/L2 ..... MISSING — not detected at all
 *   invalid GTIN check digit ............. PARTIAL — candidateGtin null, still a candidate
 *   misleading "gs1" domain -> GENERIC_URL ALREADY_CORRECT
 *   domain-agnostic (example.com works) .. ALREADY_CORRECT
 *   no network / SSRF .................... ALREADY_CORRECT (pure URL parse)
 *
 * "Silently dropped" is the part that mattered. A real healthcare Digital Link
 * carries the lot and the expiry date that a traceability record needs; reading
 * only the GTIN out of it and reporting success is the same class of error as
 * the pre-GS1-UDI-001 inline parser returning a 3-character "GTIN".
 *
 * PURITY (wave decision D2, identical contract to gs1.ts / gs1HealthcareProfile.ts
 * / aidcCarrier.ts): no Prisma import, no siteId, NO NETWORK OF ANY KIND, no
 * filesystem, no clock read, no ambient state. Given the same input and options
 * this always returns the same output, and it never throws — `new URL(...)` and
 * `decodeURIComponent(...)` are the only two operations here that CAN throw and
 * both are contained. A Digital Link is a URL, so "resolve it" is a tempting and
 * catastrophic next step: this module RESOLVES NOTHING. It reads the URI as a
 * string and hands back a decode. Enforced, not merely stated, by the no-network
 * source tripwire in inventoryGs1DigitalLink.test.ts.
 *
 * REUSE, NOT FORK (wave decision D1). This module owns NO GTIN logic, NO check
 * digit, NO century window and NO date parser:
 *   - the AI (01) value goes through gs1.ts#normalizeGtin, the one canonical
 *     GTIN validator/canonicalizer in this repo;
 *   - AI (17) / AI (11) values go through gs1.ts#parseGs1Date with the caller's
 *     explicit `referenceYear` and `datePolicy`, and the refusal reason returned
 *     is gs1.ts's OWN `Gs1MalformedReason` verbatim. A Digital Link date is the
 *     SAME six YYMMDD digits as the element-string form, so a second date parser
 *     or a second century window here would be two implementations of one rule;
 *   - AI (10) / AI (21) length limits come from gs1.ts's own
 *     `GS1_VARIABLE_LENGTH_AI_MAX_LENGTHS`, not from a 20 typed in again;
 *   - the output is the SAME canonical `Gs1Fields` shape every other decode path
 *     in this module family produces. There is no parallel Digital Link identity
 *     model, and no separate inventory flow.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * WHAT SYNTAX IS SUPPORTED, AND THE EVIDENCE FOR EACH DECISION
 * ═══════════════════════════════════════════════════════════════════════════
 * The rule applied throughout: support only what is justified by BOTH GS1
 * Digital Link URI syntax AND NoraMedi's owned AI set (gs1.ts's
 * GS1_SUPPORTED_AIS = 01, 10, 11, 17, 21). Where the standard and this repo's
 * ownership disagree, ownership wins and the gap is written down. Where the
 * standard itself is something this task could not verify to the level a
 * clinical identifier deserves, NOTHING IS GUESSED — see "DELIBERATELY NOT
 * SUPPORTED" below. A guessed standard is worse than a documented gap, because
 * a gap degrades to a literal-match scan (D4) while a wrong guess mints an
 * identity nobody printed.
 *
 * 1. SCHEME — http and https only. Everything else is `not_digital_link`.
 *    EVIDENCE: a Digital Link URI is by definition a resolvable web URI; the
 *    standard's own canonical examples are all https. Independently, this is
 *    also the pre-existing, already-tested behaviour of aidcClassifier.ts
 *    (`tel:`/`mailto:` are neither a Digital Link nor a GENERIC_URL) and this
 *    module does not widen it.
 *
 * 2. DOMAIN — irrelevant. `id.gs1.org` is NOT required, `example.com` decodes
 *    identically. EVIDENCE: the whole point of Digital Link is that any brand
 *    owner may host a resolver on their own domain; the syntax is defined on the
 *    path and query, never on the authority. Pinned by a test that decodes the
 *    same payload byte-identically on three different hosts.
 *
 * 3. PRIMARY KEY — the path MUST begin `/01/<value>`. That is both the DL
 *    signature and the required first key/value pair.
 *    EVIDENCE: AI (01) GTIN is the primary key for a trade item in GS1 Digital
 *    Link, and NoraMedi's inventory identity IS the GTIN (InventoryItem.gtin,
 *    canonical GTIN-14, @@unique([siteId, gtin])). There is no other primary
 *    key this repo could map anywhere.
 *    ANCHORED AT THE START OF THE PATH, on purpose — see "path prefix" under
 *    DELIBERATELY NOT SUPPORTED.
 *
 * 4. KEY QUALIFIERS IN THE PATH — AI (10) batch/lot and AI (21) serial, as
 *    `/01/<gtin>/10/<lot>` and `/01/<gtin>/21/<serial>`, in any order and in
 *    either combination.
 *    EVIDENCE: 10 and 21 are the GTIN's key qualifiers in Digital Link syntax —
 *    they are part of the KEY, which is precisely why they live in the path and
 *    not in the query. This is the single most widely published DL form for a
 *    healthcare trade item.
 *    Order is NOT enforced (see DELIBERATELY NOT SUPPORTED).
 *
 * 5. DATA ATTRIBUTES IN THE QUERY — AI (17) expiration date and AI (11)
 *    production date, as `?17=YYMMDD` / `?11=YYMMDD`, percent-decoded, with the
 *    value handed to gs1.ts#parseGs1Date under the caller's declared policy.
 *    EVIDENCE: 17 is a data ATTRIBUTE, not a key qualifier — it does not
 *    participate in identifying the item, and the standard's canonical worked
 *    example of a query string is exactly `?17=` (with a batch in the path).
 *    AI (11) is the same kind of thing: a date attribute of the same trade item,
 *    already owned by gs1.ts and already persisted by this repo's receipt path.
 *
 * 6. NON-AI QUERY PARAMETERS ARE IGNORED, not refused. `?linkType=...`,
 *    `?context=...`, `?utm_source=...` and friends are dropped without comment.
 *    EVIDENCE: Digital Link explicitly reserves the query string for BOTH AI
 *    data attributes and ordinary web parameters, and requires a decoder to take
 *    only the keys that are valid AIs. Refusing a link because it carried a
 *    marketing parameter would refuse most real-world Digital Links. "Is it an
 *    AI?" is decided structurally here: `/^\d{2,4}$/`.
 *
 * 7. PERCENT-DECODING — path segments are split on `/` FIRST and decoded
 *    SECOND; query values are decoded with decodeURIComponent and `+` is NOT
 *    treated as a space.
 *    EVIDENCE for the order: a lot number may legitimately contain `/`, which
 *    must be encoded as `%2F`. Decoding before splitting would turn one lot
 *    ("AB/CD") into two path segments and silently change the URI's structure —
 *    the exact mis-slicing gs1.ts's header forbids. EVIDENCE for `+`:
 *    `+` is a member of the GS1 AI encodable character set 82 and, under
 *    RFC 3986, means a literal plus sign in a URI query. `+` = space is an HTML
 *    FORM convention (application/x-www-form-urlencoded), which a scanned
 *    package is not. This is why the query is tokenized by hand below rather
 *    than through URLSearchParams, whose form semantics would rewrite a lot.
 *
 * 8. DUPLICATES FAIL CLOSED, ACROSS PATH **AND** QUERY TOGETHER. Any AI that
 *    appears more than once anywhere in the URI is `DUPLICATE_AI`, and — the
 *    question this task was asked to decide explicitly — A VALUE IN BOTH THE
 *    PATH AND THE QUERY COUNTS AS A DUPLICATE, refused even when the two values
 *    are IDENTICAL.
 *    EVIDENCE / REASONING: this is EPIC-05-AIDC-001B's DUPLICATE_AI decision
 *    applied to a second syntax, deliberately, because the argument transfers
 *    unchanged (see gs1.ts#Gs1MalformedReason). Agreement of two values is a
 *    property of THIS payload, not a property a decoder may rely on; a URI that
 *    states one AI twice is already outside the grammar, so the decoder's
 *    reasoning about the rest of it no longer rests on anything. Same-AI-in-both-
 *    places is if anything a STRONGER signal of trouble than a repeat within one
 *    half: it usually means two systems each wrote the field into the place they
 *    believed was correct, and picking a winner would be exactly the "last one
 *    wins" behaviour 001B removed. The duplicate scan therefore runs over the
 *    whole URI BEFORE any placement or value rule, so the refusal never depends
 *    on which half a decoder happened to look at first.
 *
 * 9. AN AI IN THE WRONG HALF IS AN EXPLICIT REFUSAL (`AI_MISPLACED`), never a
 *    silent drop and never a silent acceptance. AI (10)/(21) in the query, or
 *    AI (11)/(17) in the path, is refused.
 *    EVIDENCE / REASONING: placement in Digital Link is not decoration — it is
 *    the difference between a key qualifier (part of the identity, path) and a
 *    data attribute (a fact about that identity, query). Both misplacements are
 *    reported to occur in the wild, which is exactly why this is a NAMED refusal
 *    rather than a quiet tolerance: a named reason is greppable, is carried on
 *    the classification, costs only the prefill (D4), and can be promoted to
 *    "accepted" by a later task the day a real captured package justifies it.
 *    Accepting it today on the strength of "seen in the wild" would be widening
 *    a standard on hearsay, and it would be unfalsifiable afterwards.
 *
 * 10. AN UNSUPPORTED AI IS REPORTED, NEVER SILENTLY DROPPED — with a deliberate
 *     asymmetry between the two halves:
 *       PATH  — an unsupported key qualifier (e.g. AI (22) consumer product
 *               variant) HALTS path consumption, exactly as gs1.ts halts on an
 *               unsupported AI. Whatever was validated before it is still
 *               returned and is still trustworthy. Note this is NOT forced by
 *               mis-slicing risk: path segments are self-delimiting, so
 *               continuing would parse correctly. It is forced by MEANING — a
 *               key qualifier is part of the item's identity, so decoding past
 *               one we do not understand would attach a lot/serial to an
 *               identity we only partly read.
 *       QUERY — an unsupported AI-shaped attribute (e.g. `3103` net weight) is
 *               recorded and skipped. The query is an unordered set of facts
 *               about an identity already fully established by the path; there
 *               is nothing to halt, and refusing every DL that carries an
 *               attribute NoraMedi does not model would refuse most real ones.
 *     Either way the AI lands in `unsupportedAis`, so a caller can see exactly
 *     what was not understood. gs1.ts reports a single `unsupportedAi` because
 *     its loop halts at the first one; here the query can contribute several, so
 *     this is a list. Same concept, wider shape — not a different concept.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * DELIBERATELY NOT SUPPORTED — and WHY, stated rather than guessed
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * A. THE ALPHANUMERIC AI ALIAS (`/gtin/09521234543213`, `/lot/`, `/ser/`).
 *    NOT SUPPORTED. This is the case this task was explicitly told not to
 *    guess, and it is not guessed. What is true: an alphanumeric short-name
 *    table (gtin=01, lot=10, ser=21, cpv=22, ...) does exist in the Digital
 *    Link literature. What this task could NOT establish to the standard a
 *    clinical identifier deserves, offline and with no network access
 *    permitted: whether those aliases are NORMATIVE in the current version of
 *    the standard or DEPRECATED in favour of the numeric form (there is
 *    published material pointing both ways, and the direction of travel appears
 *    to be deprecation). Supporting them would mean this module accepts
 *    `/gtin/<x>` as an identity claim on the strength of a recollection. So it
 *    does not: `/gtin/...` is not a Digital Link here and degrades to
 *    GENERIC_URL exactly as it does today. NOTHING IS LOST relative to the
 *    pre-001D behaviour, the gap is recorded, and closing it needs one thing —
 *    a reading of the current spec section, or a real captured package.
 *
 * B. A PATH PREFIX BEFORE THE PRIMARY KEY (`/some/prefix/01/<gtin>`).
 *    NOT SUPPORTED — the primary key must be the FIRST path segment. The
 *    standard does permit an arbitrary prefix, so this is a real, acknowledged
 *    gap rather than a claim about the syntax. It is a deliberate one, and the
 *    cost of closing it naively is concrete: scanning the path for a segment
 *    equal to "01" makes every ordinary dated URL — `https://blog.example/
 *    2024/01/15/post` — look like a Digital Link whose GTIN is "15". That
 *    misclassifies a very common URL shape in order to accept a form no NoraMedi
 *    capture has ever produced. Anchoring at the start also keeps the
 *    pre-existing negative controls (a marketing URL merely containing "gs1")
 *    green by construction rather than by luck.
 *
 * C. COMPRESSED / ENCRYPTED DIGITAL LINK URIs. NOT SUPPORTED. A compressed DL
 *    carries its AIs in a base64url binary payload, which needs the standard's
 *    own bit-level codec — a second, wholly separate implementation whose
 *    failure mode is a plausible-looking wrong GTIN. Out of scope, and refused
 *    honestly: a compressed URI has no `/01/` path, so it is simply not a
 *    Digital Link here.
 *
 * D. EVERY OTHER PRIMARY KEY (00 SSCC, 8006 ITIP, 414 GLN, 253 GDTI, ...) and
 *    every other key qualifier (22 CPV). NOT SUPPORTED, on OWNERSHIP grounds
 *    rather than syntax grounds: gs1.ts parses exactly 01/10/11/17/21 because
 *    those are the five AIs NoraMedi's inventory model can actually represent,
 *    and there is no non-GTIN product-identifier column to put anything else in
 *    (wave decision D8 — never invent a GTIN for a non-GS1 identifier). A URI
 *    keyed on a different primary AI is `not_digital_link` here; an unsupported
 *    key qualifier is reported per rule 10.
 *
 * E. QUALIFIER ORDER IS NOT ENFORCED. Digital Link prescribes a sequence for a
 *    GTIN's key qualifiers (CPV, then batch, then serial). This module accepts
 *    `/10/L/21/S` and `/21/S/10/L` alike. Reason: with only two supported
 *    qualifiers, both self-delimiting and both mapping to distinct fields, order
 *    carries no information this decoder uses, and enforcing it would refuse a
 *    package whose every value we read correctly. Recorded as a known
 *    divergence from canonical form, not presented as compliance.
 *
 * WHAT A REFUSAL COSTS (wave decision D4). Nothing but the prefill. This module
 * is pure and is called from aidcClassifier.ts, which is called from
 * scanResolver.ts AFTER the site-scoped custody lookup and BEFORE the literal
 * candidate lists are built from `gs1Probe`. A `refused` Digital Link therefore
 * changes no resolution precedence, no DB lookup, no siteId predicate: the
 * scanned URL still reaches the resolver's literal-match fallbacks exactly as it
 * does today. See the classifier's own header for the integration, and this
 * task's evidence doc for why resolver wiring is deliberately NOT part of 001D.
 */

import {
  GS1_VARIABLE_LENGTH_AI_MAX_LENGTHS,
  normalizeGtin,
  parseGs1Date,
  type Gs1DatePolicy,
  type Gs1Fields,
  type Gs1MalformedReason,
} from './gs1.js';

/** AI (01) GTIN — the one Digital Link primary key NoraMedi's inventory model can represent. */
export const GS1_DIGITAL_LINK_PRIMARY_KEY_AI = '01';

/** Key qualifiers accepted in the PATH, after the primary key. Part of the item's identity. */
export const GS1_DIGITAL_LINK_PATH_QUALIFIER_AIS = ['10', '21'] as const;

/** Data attributes accepted in the QUERY STRING. Facts about an identity the path already established. */
export const GS1_DIGITAL_LINK_QUERY_ATTRIBUTE_AIS = ['11', '17'] as const;

/**
 * A query key is treated as an Application Identifier only if it is a bare
 * 2-4 digit run. Anything else (`linkType`, `utm_source`, `context`) is an
 * ordinary web parameter and is ignored — see rule 6 in the header.
 */
const AI_SHAPED_KEY_RE = /^\d{2,4}$/;

/** The path signature: an http(s) URL whose path begins with the AI (01) key segment. */
const DIGITAL_LINK_PRIMARY_KEY_PATH_PREFIX = `/${GS1_DIGITAL_LINK_PRIMARY_KEY_AI}/`;

/**
 * Why a payload is not a Digital Link AT ALL — as opposed to being one and
 * being refused. The same three-outcome split gs1.ts draws between `not_gs1`
 * and `malformed`, and it is load-bearing for the same reason: "this is an
 * ordinary URL, go match it literally" and "this claimed to be a Digital Link
 * and is not trustworthy" are different facts, and collapsing them would let a
 * broken Digital Link masquerade as a marketing link.
 */
export type Gs1DigitalLinkNonMatchReason =
  /** Not parseable as a URL at all. */
  | 'NOT_A_URL'
  /** A URL, but not http(s) — `tel:`, `mailto:`, `javascript:`, `file:`, ... */
  | 'NON_HTTP_SCHEME'
  /** An http(s) URL whose path does not begin with the AI (01) primary-key segment. */
  | 'NO_PRIMARY_KEY_PATH';

/** Structural refusals that belong to Digital Link SYNTAX rather than to a field's value. */
export type Gs1DigitalLinkSyntaxRefusal =
  /** A key with no value, an empty interior segment, or an odd qualifier run. */
  | 'MALFORMED_PATH'
  /** A query token that is AI-shaped but carries no `=value`. */
  | 'MALFORMED_QUERY'
  /** A percent-escape that decodeURIComponent could not decode. */
  | 'PERCENT_DECODE_FAILED'
  /** The AI (01) value is not a GTIN by gs1.ts#normalizeGtin — wrong length, non-numeric, or a failed mod-10. */
  | 'PRIMARY_KEY_NOT_A_GTIN'
  /** One AI appeared more than once anywhere in the URI, path and query counted together. */
  | 'DUPLICATE_AI'
  /** A supported AI appeared in the wrong half: a key qualifier in the query, or a data attribute in the path. */
  | 'AI_MISPLACED';

/**
 * Every refusal reason. Value-level failures reuse gs1.ts's OWN
 * `Gs1MalformedReason` verbatim — a Digital Link expiry date that fails is
 * `DATE_INVALID_MONTH` for exactly the reason an element-string one is, because
 * it is literally the same six digits checked by the same function.
 */
export type Gs1DigitalLinkRefusalReason = Gs1DigitalLinkSyntaxRefusal | Gs1MalformedReason;

/** Which half of the URI a refusal or an unsupported AI was found in. */
export type Gs1DigitalLinkLocation = 'path' | 'query';

/**
 * Three outcomes, never two — mirroring `Gs1ParseResult`:
 *   not_digital_link — an ordinary URL/literal. Say so; do not report it broken.
 *   refused          — this IS a Digital Link and it is not trustworthy. It must
 *                      NOT be downgraded to "just a URL" by a caller (see
 *                      aidcClassifier.ts), and it must NOT yield a half-decoded
 *                      identity: `fields` is deliberately absent, not partial.
 *   decoded          — every supported AI present validated independently.
 */
export type Gs1DigitalLinkResult =
  | { status: 'not_digital_link'; reason: Gs1DigitalLinkNonMatchReason }
  | {
      status: 'refused';
      reason: Gs1DigitalLinkRefusalReason;
      /** The AI the refusal is about, or null for a whole-URI structural failure. */
      ai: string | null;
      /** Where it was found, or null for a whole-URI structural failure. */
      location: Gs1DigitalLinkLocation | null;
    }
  | {
      status: 'decoded';
      /** The canonical shape — the SAME `Gs1Fields` an element-string parse produces. */
      fields: Gs1Fields;
      /** AI-shaped keys present in the URI that this repo does not model. Reported, never silently dropped. */
      unsupportedAis: readonly string[];
    };

/**
 * Per-decode inputs, explicit rather than ambient — the same discipline
 * gs1.ts's `Gs1ParseOptions` documents.
 *
 * `referenceYear` is REQUIRED here, with no `currentGs1ReferenceYear()` default,
 * on purpose: this module then contains no clock read whatsoever, which a source
 * tripwire can assert. The caller (aidcClassifier.ts) already resolves the year
 * once for its GS1 element-string probe and passes the SAME value here, so one
 * payload can never be decoded against two different centuries.
 */
export interface Gs1DigitalLinkParseOptions {
  /** Four-digit year anchoring GS1 century determination. See gs1.ts#gs1CenturyYear. */
  referenceYear: number;
  /** Which DD=00 rulebook applies to AI (11)/(17). Defaults to 'generic', matching gs1.ts. */
  datePolicy?: Gs1DatePolicy;
}

/** One AI/value pair as it was found in the URI, before any semantic rule is applied. */
interface DigitalLinkEntry {
  ai: string;
  value: string;
  location: Gs1DigitalLinkLocation;
}

function notDigitalLink(reason: Gs1DigitalLinkNonMatchReason): Gs1DigitalLinkResult {
  return { status: 'not_digital_link', reason };
}

function refuse(
  reason: Gs1DigitalLinkRefusalReason,
  ai: string | null,
  location: Gs1DigitalLinkLocation | null,
): Gs1DigitalLinkResult {
  return { status: 'refused', reason, ai, location };
}

/** The one containment point for `new URL` — it throws on garbage and this module never does. */
function parseHttpUri(raw: string): URL | null {
  try {
    return new URL(raw);
  } catch {
    return null;
  }
}

/** The one containment point for percent-decoding — `decodeURIComponent('%ZZ')` throws. */
function percentDecode(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/**
 * Decode one scanned payload as a GS1 Digital Link URI.
 *
 * Pure, deterministic, total (never throws), linear in the payload's length.
 * See the module header for exactly which syntax is supported and on what
 * evidence, and for what was deliberately left unsupported.
 */
export function parseGs1DigitalLink(raw: string, options: Gs1DigitalLinkParseOptions): Gs1DigitalLinkResult {
  const rawSafe = typeof raw === 'string' ? raw : String(raw ?? '');
  const datePolicy = options.datePolicy ?? 'generic';

  const uri = parseHttpUri(rawSafe.trim());
  if (!uri) return notDigitalLink('NOT_A_URL');
  if (uri.protocol !== 'http:' && uri.protocol !== 'https:') return notDigitalLink('NON_HTTP_SCHEME');
  // The signature is checked on the RAW pathname, before any decoding: the
  // primary key must literally be the first path segment. An arbitrary path
  // prefix is a documented non-goal (header, "DELIBERATELY NOT SUPPORTED" B).
  if (!uri.pathname.startsWith(DIGITAL_LINK_PRIMARY_KEY_PATH_PREFIX)) return notDigitalLink('NO_PRIMARY_KEY_PATH');

  // ── Path tokenization. SPLIT FIRST, DECODE SECOND — a lot number may
  // legitimately contain an encoded '/' (%2F), and decoding first would turn one
  // value into two segments and silently restructure the URI.
  const rawSegments = uri.pathname.split('/').slice(1);
  // Tolerate exactly ONE trailing empty segment, i.e. a trailing slash, which
  // real resolvers emit. Any OTHER empty segment ('//') is a structural break
  // and is refused below rather than quietly compacted away.
  if (rawSegments.length > 0 && rawSegments[rawSegments.length - 1] === '') rawSegments.pop();
  if (rawSegments.length % 2 !== 0) return refuse('MALFORMED_PATH', null, 'path');

  const entries: DigitalLinkEntry[] = [];
  for (let i = 0; i < rawSegments.length; i += 2) {
    const rawAi = rawSegments[i]!;
    const rawValue = rawSegments[i + 1]!;
    if (rawAi.length === 0) return refuse('MALFORMED_PATH', null, 'path');
    const ai = percentDecode(rawAi);
    const value = percentDecode(rawValue);
    if (ai === null || value === null) return refuse('PERCENT_DECODE_FAILED', ai, 'path');
    entries.push({ ai, value, location: 'path' });
  }
  // Guaranteed by the signature check, but asserted structurally rather than
  // assumed: the first pair really is the primary key.
  if (entries.length === 0 || entries[0]!.ai !== GS1_DIGITAL_LINK_PRIMARY_KEY_AI) {
    return refuse('MALFORMED_PATH', null, 'path');
  }

  // ── Query tokenization, by hand rather than through URLSearchParams: form
  // semantics would rewrite a literal '+' (a member of the GS1 encodable
  // character set 82) into a space. See rule 7 in the header.
  const rawQuery = uri.search.startsWith('?') ? uri.search.slice(1) : uri.search;
  for (const token of rawQuery.split('&')) {
    // A trailing or doubled '&' produces an empty token. It carries nothing and
    // is not evidence of a broken identifier, so it is skipped, not refused.
    if (token.length === 0) continue;
    const eq = token.indexOf('=');
    const rawKey = eq === -1 ? token : token.slice(0, eq);
    const key = percentDecode(rawKey);
    if (key === null) return refuse('PERCENT_DECODE_FAILED', null, 'query');
    // Not an AI at all — an ordinary web parameter. Ignored by design (rule 6).
    if (!AI_SHAPED_KEY_RE.test(key)) continue;
    if (eq === -1) return refuse('MALFORMED_QUERY', key, 'query');
    const value = percentDecode(token.slice(eq + 1));
    if (value === null) return refuse('PERCENT_DECODE_FAILED', key, 'query');
    entries.push({ ai: key, value, location: 'query' });
  }

  // ── Duplicate scan, over the WHOLE URI, BEFORE any placement or value rule.
  // Path and query are counted together on purpose — see rule 8. Running this
  // first is what makes the refusal independent of which half a reader looks at
  // first, and independent of whether the two values happen to agree.
  const seenAis = new Set<string>();
  for (const entry of entries) {
    if (seenAis.has(entry.ai)) return refuse('DUPLICATE_AI', entry.ai, entry.location);
    seenAis.add(entry.ai);
  }

  const fields: Gs1Fields = { gtin: null, lot: null, manufactureDate: null, expiryDate: null, serial: null };
  const unsupportedAis: string[] = [];
  const pathQualifiers = GS1_DIGITAL_LINK_PATH_QUALIFIER_AIS as readonly string[];
  const queryAttributes = GS1_DIGITAL_LINK_QUERY_ATTRIBUTE_AIS as readonly string[];

  // ── The primary key. gs1.ts#normalizeGtin is the ONLY authority here: it owns
  // the length gate and the one mod-10 in this repo. A failure is fail-closed —
  // no `fields` at all, never a half-decoded identity carrying a lot and an
  // expiry hung off a GTIN we could not verify.
  const primary = entries[0]!;
  const gtin = normalizeGtin(primary.value);
  if (!gtin) return refuse('PRIMARY_KEY_NOT_A_GTIN', GS1_DIGITAL_LINK_PRIMARY_KEY_AI, 'path');
  fields.gtin = gtin;

  // ── Path key qualifiers, in order. An unsupported one HALTS consumption of
  // the rest of the path (rule 10): a key qualifier is part of the identity, so
  // reading past one we do not understand would attach a lot or a serial to an
  // identity we only partly read.
  for (let i = 1; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (entry.location !== 'path') continue;
    if (queryAttributes.includes(entry.ai)) return refuse('AI_MISPLACED', entry.ai, 'path');
    if (!pathQualifiers.includes(entry.ai)) {
      unsupportedAis.push(entry.ai);
      break;
    }
    const refusal = applyVariableLengthField(fields, entry);
    if (refusal) return refusal;
  }

  // ── Query data attributes. Unordered, so an unsupported AI-shaped key is
  // recorded and skipped rather than halting (rule 10).
  for (const entry of entries) {
    if (entry.location !== 'query') continue;
    if (pathQualifiers.includes(entry.ai) || entry.ai === GS1_DIGITAL_LINK_PRIMARY_KEY_AI) {
      return refuse('AI_MISPLACED', entry.ai, 'query');
    }
    if (!queryAttributes.includes(entry.ai)) {
      unsupportedAis.push(entry.ai);
      continue;
    }
    // The date semantics are gs1.ts's, entirely: same YYMMDD field, same century
    // window, same DD=00 rulebook, same refusal vocabulary. There is no second
    // date parser in this module and there must never be one.
    const parsedDate = parseGs1Date(entry.value, entry.ai === '11' ? 'manufacture' : 'expiry', {
      referenceYear: options.referenceYear,
      datePolicy,
    });
    if (!parsedDate.ok) return refuse(parsedDate.reason, entry.ai, 'query');
    if (entry.ai === '11') fields.manufactureDate = parsedDate.date;
    else fields.expiryDate = parsedDate.date;
  }

  return { status: 'decoded', fields, unsupportedAis };
}

/**
 * AI (10) lot / AI (21) serial, under gs1.ts's OWN rules for those fields:
 * a value that trims to nothing is FIELD_EMPTY (EPIC-05-AIDC-001B — a lot of
 * only whitespace identifies nothing and can never be typed back), and the
 * maximum length comes from gs1.ts's exported table rather than from a 20
 * written out a second time.
 *
 * The stored value is the DECODED slice byte for byte, exactly as the
 * element-string path stores the raw slice byte for byte: a lot of "L1 " keeps
 * its trailing space. That divergence from the typed/Excel path is pre-existing
 * and documented in gs1.ts; this module does not quietly close it on one side.
 */
function applyVariableLengthField(fields: Gs1Fields, entry: DigitalLinkEntry): Gs1DigitalLinkResult | null {
  const maxLength = GS1_VARIABLE_LENGTH_AI_MAX_LENGTHS[entry.ai];
  if (maxLength === undefined) return refuse('MALFORMED_PATH', entry.ai, entry.location);
  if (entry.value.trim().length === 0) return refuse('FIELD_EMPTY', entry.ai, entry.location);
  if (entry.value.length > maxLength) return refuse('FIELD_TOO_LONG', entry.ai, entry.location);
  if (entry.ai === '10') fields.lot = entry.value;
  else fields.serial = entry.value;
  return null;
}
