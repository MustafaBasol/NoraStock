// Ported from NoraMedi server/src/services/inventory/hibc.ts @35fe2b53 — pure module; clinic wording → site, no logic changes.
/**
 * hibc.ts — EPIC-05-AIDC-001E HIBC / HIBCC supplier-labelling structural decoder.
 *
 * WHAT THIS REPLACES
 * ------------------
 * Before this task, aidcClassifier.ts recognised HIBC by ONE regex —
 * `^\+[A-Z][A-Z0-9]{3}` — and exposed ONE field, `candidateLic`, explicitly
 * documented as "a syntax signature, not a validated HIBCC LIC". Nothing else
 * in the payload was looked at. Falsified empirically before any change:
 *
 *   '+' + 4-char LIC signature ....... ALREADY_CORRECT (as a signature only)
 *   '+1234' correctly NOT promoted ... ALREADY_CORRECT
 *   LIC/PCN split .................... MISSING
 *   check character ................... MISSING ('+A123' and '+ABCD' accepted
 *                                      with no validation whatsoever)
 *   primary vs secondary split ....... MISSING
 *   lot / serial / expiry ............ MISSING
 *   CANONICAL IDENTITY MISMATCH ...... BLOCKER — see "THE BLOCKER" below
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * EPIC-05-AIDC-001E-R1 UPDATE — SECONDARY-STRUCTURE DATE DECODING ADDED
 * ═══════════════════════════════════════════════════════════════════════════
 * The base 001E task above refused EVERY `$$`/`$$+` (date-bearing) secondary
 * structure outright, because it could not establish the date-format
 * selection rule offline with the confidence a clinical expiry date deserves.
 * R1 closed that gap for the EXPIRATION-date family, on a raw (non-summarized)
 * fetch of IDAutomation's HIBC LIC reference page
 * (https://www.barcodefaq.com/udi/hibc/), corroborated by independently
 * computing a twelve-row field-size arithmetic check against that page's own
 * "Production Identifier or Secondary Data Structure Example" table (each row's
 * stated HR size = flag length + that format's date-digit count — twelve
 * checks, all landed exactly). R1 also left THREE things named and refused
 * rather than guessed: the hour-bearing date formats (`$$4`/`$$6`), a
 * manufacture date, and — because the grammar for a SECOND `/` was not yet
 * evidenced to R1's satisfaction — every chained supplemental segment,
 * refused wholesale as `MULTIPLE_SECONDARY_STRUCTURES`.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * EPIC-05-AIDC-001E-R2 UPDATE — SUPPLEMENTAL DATA (THE CHAINED `/DI…` SEGMENTS)
 * ═══════════════════════════════════════════════════════════════════════════
 * Controller review R1 on PR #724 supplied the normative text R1 could not
 * read offline: ANSI/HIBC 2.6-2016's own Supplemental Data syntax, "/" +
 * ASC MH10 Data Identifier + data, and named four concrete identifiers this
 * task's evidence covers — 16D (manufacture date), 14D (expiry date), S
 * (a supplemental serial number, used specifically when the secondary
 * structure already carries a lot), and Q (quantity, which must be LAST when
 * combined with other supplemental fields). This round implements exactly
 * those four, independently corroborated a second way for three of them: a
 * raw fetch of the SAME IDAutomation reference page this task already trusts
 * (see R1 above) quotes, verbatim, "/16D Manufacturing Date (YYYYMMDD)
 * (supplemental to secondary barcode) Numeric 12 8 20130202", "/14D
 * Expiration Date (YYYYMMDD) (supplemental to secondary barcode) Numeric 12
 * 8", "/S Supplemental Serial Number, where the lot number is also required
 * and included in the main secondary data string", a Serial Number row
 * showing "Alphanumeric 20 18 XYZ456789012345678" (an 18-character DB field
 * size) and multiple Lot # rows showing "Alphanumeric 18 18" — independently
 * confirming the controller-supplied 16D/14D/S identifiers, their YYYYMMDD
 * shape, and the 18-character lot/serial maximum. Quantity ('Q') is NOT
 * independently corroborated by that same fetch (the page's supplemental
 * table has no Quantity row at all — R1's own header already recorded that
 * an EARLIER table on the same page states quantity was REMOVED from the
 * ORDINARY Secondary Data Structure); Q is implemented here on the
 * controller-supplied citation alone, and — see QUANTITY MAPPING POLICY below
 * — is wired as DISPLAY-ONLY metadata specifically because that one field's
 * evidence is thinner than the other three, so a wrong parse of it can never
 * reach a database write.
 *
 * WHAT CHANGED, PRECISELY:
 *   - the message grammar widens from "primary [ / secondary ]" to
 *     "primary [ / secondary [ / supplemental ]* ]" — a message may now carry
 *     the secondary structure PLUS any number of chained supplemental
 *     segments, each its own "/" + DI + data. `MULTIPLE_SECONDARY_STRUCTURES`
 *     is RETIRED as a refusal reason — it described exactly this shape, and
 *     this round proves the shape rather than refusing it;
 *   - `HibcFields` gains `manufactureDate` (from `/16D`) and `quantity` (from
 *     `/Q`, package metadata, never auto-applied to inventory — see below);
 *   - a supplemental `/14D` expiry and a secondary `$$…`/`$$+…` expiry may now
 *     BOTH be present on the same message. Same value: accepted (idempotent).
 *     Different value: refused as `EXPIRY_DATE_CONFLICT` — this module will
 *     not silently pick a winner between two decoded dates that disagree.
 *     Symmetrically, a secondary `$+`/`$$+…` serial and a supplemental `/S`
 *     serial: same value accepted, different value refused as
 *     `SERIAL_CONFLICT`;
 *   - the secondary structure's lot/serial value, and the supplemental `/S`
 *     value, are now capped at 18 characters (`HIBC_LOT_SERIAL_MAX_LENGTH`),
 *     refused as `FIELD_TOO_LONG` over that — base 001E's non-goal D ("no
 *     maximum imposed") is RETIRED, on the corroborated evidence above;
 *   - an UNRECOGNISED supplemental identifier, an EMPTY supplemental segment,
 *     a repeated supplemental identifier, or a `/Q` that is not the LAST
 *     supplemental segment all refuse the WHOLE message — see "WHAT IS STILL
 *     REFUSED" below. No byte is ever silently dropped.
 *
 * MMYY POLICY — NO LONGER MERELY BORROWED FROM GS1. Controller review R1
 * confirmed the "no day printed -> last day of the month" reading of an
 * implicit-MMYY HIBC date is itself HIBCC-sourced, not an assumption copied
 * from gs1.ts's own 'generic' AI (11)/(17) DD=00 convention. The
 * IMPLEMENTATION stays independent regardless (D1, zero imports) — see
 * `parseHibcMmyy` below — but the documentation no longer hedges this as "the
 * same shape of question answered the same way by coincidence"; it is a
 * HIBC rule in its own right, corroborated a second time by this round's own
 * evidence fetch, which was written by the same reference author.
 *
 * CENTURY POLICY — TWO DIFFERENT KINDS OF RULE, NAMED SEPARATELY, ON PURPOSE.
 * HIBC_STANDARD_RULE: an HIBC date field that prints a 2-digit year (MMYY,
 * MMDDYY, YYMMDD, Julian YYJJJ) IS, by the standard's own construction, a
 * 2-digit year — this module has evidence for the DIGIT WIDTH of every date
 * format it decodes and treats that width as normative.
 * NORAMEDI_CENTURY_INTERPRETATION_POLICY: which CENTURY a given 2-digit year
 * resolves to is NOT a rule this task could verify inside ANSI/HIBC
 * 2.6-2016 itself (controller review R2 did not supply one, and R1's fetch
 * attempts at HIBCC's own "How to Use HIBCC UDI Date Formats" guide failed —
 * see R1's header above, preserved for that history). `hibcCenturyYear`
 * below is therefore labelled and documented as a NoraMedi APPLICATION
 * POLICY — the same 49-past/50-future sliding window gs1.ts's own
 * `gs1CenturyYear` applies to GS1 dates, reimplemented independently here
 * because both modules face the identical shape of question (a 2-digit year
 * with no other century signal), NOT because it is claimed to be an HIBC
 * standard mandate. This distinction is why `/16D` and `/14D` — whose
 * supplemental grammar prints a full 4-digit YYYYMMDD year — need NO century
 * policy at all: `hibcCenturyYear` is called ONLY from the four 2-digit-year
 * secondary-structure date parsers (`parseHibcMmyy`/`Mmddyy`/`Yymmdd`/
 * `Julian`), never from `parseHibcYyyymmdd`.
 *
 * QUANTITY MAPPING POLICY — PACKAGE METADATA, NEVER AN INVENTORY WRITE.
 * HIBC's package quantity (`/Q`) answers "how many units does THIS PACKAGE
 * itself contain" — a manufacturer-printed fact about the box. NoraMedi's
 * batch-receive `quantity` answers "how many of these did the operator just
 * count into stock" — an operator-entered fact about a receiving event. They
 * are related but not identical (a receive of 3 boxes of a `/Q10` package is
 * 30 units, not 3, and this module has no way to know how many BOXES were
 * scanned), and — see the R2 evidence note above — the `/Q` evidence itself is
 * the thinnest of this round's four supplemental fields. `HibcFields.quantity`
 * is therefore surfaced ONLY as read-only display metadata (mirrored through
 * `HibcParsedDto`/`HibcParsed` exactly like `lic`/`pcn`/`unitOfMeasure`); no
 * code path in this task maps it onto `Gs1ReceivePayload.quantity` or any
 * other write. See scanResolver.ts / gs1Scan.ts for where that boundary is
 * enforced by omission.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * EPIC-05-AIDC-001E-R3 UPDATE — /Q REQUIRES UOM 9, AND THE CHECK CHARACTER'S
 * VALUE IS NOW VERIFIED (MODULO-43)
 * ═══════════════════════════════════════════════════════════════════════════
 * Controller review R2 on PR #724 accepted the R2 supplemental-field work but
 * required two closures before merge, both supplied as normative citations
 * this round implements directly (no offline corroboration attempt needed —
 * unlike R1/R2, the controller supplied the rule itself, not just a pointer):
 *
 * 1. Q_REQUIRES_UOM_9 (ANSI/HIBC 2.6 §2.3.2.4). The supplemental Quantity DI
 *    `Q` is defined for VARIABLE-QUANTITY packages, which the standard signals
 *    through unit-of-measure `9`. R2 accepted a `/Q` on ANY unit-of-measure;
 *    R3 refuses one whose primary `unitOfMeasure !== '9'` as
 *    `QUANTITY_UOM_INVALID` (`HIBC_QUANTITY_REQUIRED_UNIT_OF_MEASURE`),
 *    checked AFTER the existing digit-shape (`QUANTITY_INVALID`) and
 *    "must be last" (`QUANTITY_NOT_LAST`) rules — a `/Q` that is both
 *    malformed/misplaced AND UOM-mismatched still reports the more specific
 *    pre-existing reason, so no previously-passing refusal test needed to
 *    change reason. The QUANTITY MAPPING POLICY above (display-only, never an
 *    inventory write) is UNCHANGED — this is an additional gate on top of it,
 *    not a replacement.
 *
 * 2. MOD-43 CHECK CHARACTER (ANSI/HIBC 2.6 Appendix B) — RETIRES non-goal B.
 *    R2's header recorded that this task's own arithmetic, run against a
 *    RECALLED published example, reproduced NEITHER of the two candidate
 *    spans it tried (flag character included or excluded) — a falsified
 *    recollection, not a resolved rule, so no validator shipped. Controller
 *    review R3 supplied the deterministic rule directly instead of a source
 *    to re-derive it from: compute the Modulo-43 sum over the WHOLE message
 *    EXCLUDING the final (check) character — the flag, LIC, PCN,
 *    unit-of-measure, and any secondary/supplemental structure ALL count —
 *    using `HIBC_CHARACTER_SET`'s own 0-42 ORDER (the SAME exported table
 *    this module already used for MEMBERSHIP; its order was previously
 *    documented as "deliberately NOT relied upon anywhere" — R3 is the first
 *    and only place that changes, see `hibcCheckCharacter`). The computed
 *    character is compared against the message's actual final character;
 *    a mismatch refuses the WHOLE message as `CHECK_CHARACTER_INVALID` —
 *    `fields` is never populated on that path, exactly like every other
 *    refusal. This check runs LAST, only after every other structural rule in
 *    this module has already validated cleanly, so no previously-passing
 *    REFUSAL test's reason changes (a message refused for e.g.
 *    `PRIMARY_TRUNCATED` or `CHARSET_INVALID` never reaches the checksum gate
 *    at all) — only fixtures that previously reached `decoded` needed their
 *    trailing character corrected to a real Modulo-43 value, which this
 *    round's test suite update does throughout.
 *
 *    NAMED CONSEQUENCE, RESOLVED: base 001E's test K3 (and R2's U5) pinned
 *    that a message truncated exactly at a `/` separator decoded as
 *    primary-only, because the lost separator was read as an (unverified)
 *    check character and `/` really is an HIBC character. A verified
 *    checksum closes this: the truncated message's real last character
 *    (`/`) essentially never equals the Modulo-43 value computed over what
 *    remains, so the message now refuses as `CHECK_CHARACTER_INVALID`
 *    instead of silently decoding a truncated read. Both tests are REWRITTEN
 *    to pin the new (safer) behaviour, kept as history in their own comments.
 *
 *    `HibcResult`'s decoded variant renames `checkCharacterUnverified` to
 *    `checkCharacter` — the old name is now false on every value the module
 *    actually returns. No other module reads this field (checked: neither
 *    `scanResolver.ts` nor `aidcClassifier.ts` project it into
 *    `HibcParsedDto`/`HibcParsed`, so the rename's blast radius is this file
 *    and its own test suite).
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * EPIC-05-AIDC-001E-R4 UPDATE — SPACE IS A LEGAL CHECK CHARACTER; THE PARSER
 * NOW READS THE EXACT PAYLOAD
 * ═══════════════════════════════════════════════════════════════════════════
 * Controller review R3 on PR #724 accepted every R3 closure but named ONE
 * remaining standards-correctness blocker, already on record as a NAMED,
 * NEWLY-VISIBLE limitation in R3's own evidence (EPIC-05-AIDC-001E-R1_HIBC_
 * SECONDARY_DATES.md §15.2's "one narrow limitation newly measured" note, and
 * this file's own pre-R4 trim-site comment): ANSI/HIBC 2.6 explicitly lists
 * SPACE (Code 39 / `HIBC_CHARACTER_SET` value 38) as a legal Modulo-43 check
 * character, so a standards-valid message whose real, printed check character
 * IS a space could never round-trip through this decoder — the pre-R4
 * `rawSafe.trim()` stripped it before the R3 checksum gate ever saw it,
 * refusing (or misreading) a message that a real label printer could
 * genuinely produce.
 *
 * THE FIX: `parseHibc` no longer trims its input AT ALL. It reads the EXACT
 * string it is handed, character for character. This is safe, not merely
 * permissive, because of where the exact string now comes from — see
 * aidcClassifier.ts's HIBC_EXACT_INPUT and scanResolver.ts's plumbing to it:
 *
 *   - `aidcClassifier.ts#classifyAidcPayload` keeps its existing
 *     `normalizedRaw` (`raw.trim()`) for EVERY other branch (NoraMedi-internal
 *     prefix match, GS1 element string, GS1 Digital Link, plain GTIN, generic
 *     URL, generic literal) — byte-identical to pre-R4 behaviour. Only the
 *     HIBC branch now calls `parseHibc(rawSafe, …)` — the UNTRIMMED input —
 *     instead of `parseHibc(normalizedRaw, …)`. No other module, and no other
 *     branch of this one, is touched.
 *   - `scanResolver.ts#resolveScan` keeps its existing `code = rawCode.trim()`
 *     for every DB/literal lookup (custody QR, batch serial, batch/item
 *     manufacturer barcode, item GTIN — the 1..5 precedence is completely
 *     unchanged) and now calls `classifyAidcPayload(rawCode, …)` — the
 *     UNTRIMMED parameter it always had — instead of `classifyAidcPayload(code,
 *     …)`. `classification.normalizedRaw` is unaffected (`rawCode.trim() ===
 *     code`, trim is idempotent), so every non-HIBC code path, every candidate
 *     list and every siteId predicate is byte-for-byte what it was before
 *     this round.
 *
 * WHY THIS DOES NOT REOPEN A TRANSPORT-GARBAGE PROBLEM. This module could not,
 * on its own, tell a genuine trailing check-character space apart from an
 * incidental trailing space/CR/LF/TAB a transport appended after the real
 * payload — so it does not try to. It relies on evidence gathered ONE LAYER
 * OUT, at NoraMedi's actual two scan transports (both inspected directly, not
 * assumed):
 *
 *   CAMERA_EMBEDS_CRLF = NO. Every camera decode path
 *   (src/components/inventory/frameDecoders.ts — the native `BarcodeDetector`
 *   wrapper, the native+Data-Matrix supplement, and the iOS jsQR/ZXing
 *   fallback) already calls `.trim()` on the decoded string before returning
 *   it as a `FrameCandidate` — this predates R4 and is untouched by it (D9,
 *   "camera decoder libraries" is a named non-goal for this round). No CR/LF
 *   is ever embedded; the pre-existing trim already removes trailing
 *   whitespace of any kind at the browser layer, before the value is ever
 *   sent to the server.
 *
 *   WEDGE_EMBEDS_CRLF = NO. src/components/inventory/ScanInput.tsx's
 *   `handleKeyDown` treats Enter as a distinct keydown event that calls
 *   `submit()` directly (`e.key === 'Enter'` returns early) — it is never
 *   pushed into the keystroke buffer, so a keyboard-wedge scanner's trailing
 *   Enter never becomes a CR/LF byte inside the scanned string. `submit()`
 *   ALSO calls `.trim()` on the buffered value (line 63, pre-existing,
 *   untouched by this round) before ever calling `onScan`.
 *
 * THE HONEST CONSEQUENCE, STATED PLAINLY: because BOTH real browser-side
 * transports already strip trailing whitespace before a scanned value ever
 * leaves the browser, NEITHER can, today, actually deliver a genuine
 * trailing-space HIBC check character to this server at all — this decoder's
 * new capability is exercised by this task's own test suites (which call
 * `parseHibc`/`classifyAidcPayload`/`resolveScan` directly with the exact
 * byte sequence) and by any FUTURE or non-browser caller of this same
 * server-side path (a direct API integration, a different physical scanner
 * transport that does not pre-trim), but not by NoraMedi's current UI. Fixing
 * the frontend's own `.trim()` calls is explicitly OUT OF SCOPE for this round
 * (camera decoder libraries are a named non-goal, and ScanInput.tsx's trim was
 * not part of this task's mandate) — recorded here as a KNOWN_LIMITATION
 * rather than silently left unstated. TRANSPORT_WHITESPACE_POLICY, stated
 * once: this module accepts the EXACT payload it receives and refuses
 * (fail-closed, never guesses) any leading/trailing whitespace or control byte
 * it cannot itself prove is a legal HIBC character at that position — no
 * transport-cleanup rule is invented inside this file.
 *
 * WHAT ELSE THIS RETIRES. The pre-R4 `.trim()`'s OTHER effect — silently
 * absorbing a payload with incidental surrounding whitespace (a leading space
 * before the '+' flag, for instance) — is also gone. A leading space before
 * '+' now fails the flag-character check exactly like any other non-'+'
 * leading character (`NO_FLAG_CHARACTER`, `not_hibc`) rather than being
 * silently trimmed away and decoded as if the space had never been typed.
 * This is the correct, symmetric reading of "read the exact payload": it is
 * not "trim less at the end but still trim at the start".
 *
 * RAW_PERSISTENCE_POLICY (§8, controller review R4). This fix changes what
 * `parseHibc`/`classifyAidcPayload`/`resolveScan` DECODE from an exact input.
 * It changes NOTHING about what gets WRITTEN to `InventoryBatch.
 * manufacturerBarcode` / `InventoryItem.barcode`: `scanResolver.ts`'s own
 * literal-match candidates are still built from `code` (`rawCode.trim()`,
 * unchanged), and the batch-receive UI
 * (src/components/inventory/Gs1ReceiveModal.tsx's `rawCode` prop) is populated
 * from the SAME already-trimmed frontend scan value described above. So even
 * where a real scan could someday deliver a genuine trailing-space check
 * character to this module (a non-UI caller of the same API), that trailing
 * byte was never going to be, and is still not, persisted into
 * `manufacturerBarcode`/`barcode` literally — the literal-match column has
 * ALWAYS stored a normalized (trimmed) string, for any trailing-whitespace
 * payload, not merely a space-checksum one. This does not destroy the
 * standards-valid HIBC IDENTITY (LIC+PCN+unit-of-measure and every
 * secondary/supplemental field decode identically regardless of the trailing
 * check character's value — the checksum is a validation artifact over the
 * message, not a component of the LIC/PCN identity itself, see THE BLOCKER
 * below); it does mean the persisted literal string cannot itself be
 * Modulo-43-reverified later. Pre-existing behaviour, unchanged by this round,
 * reported rather than silently altered.
 *
 * See the EPIC-05-AIDC-001E-R1, EPIC-05-AIDC-001E-R2, EPIC-05-AIDC-001E-R3 and
 * EPIC-05-AIDC-001E-R4 evidence documents under this repo's program evidence
 * directory for the full citation trail, the field-size arithmetic checks,
 * and the KNOWN_LIMITATIONS each round shipped with.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * THE BLOCKER — HIBC PRODUCT IDENTITY HAS NO CANONICAL HOME IN THIS SCHEMA
 * ═══════════════════════════════════════════════════════════════════════════
 * HIBC's primary product identifier is LIC + PCN. It is NOT a GTIN, it is not
 * derived from a GTIN, and it cannot be converted into one: the LIC is a
 * HIBCC-assigned labeler code drawn from an alphanumeric character set, and no
 * mapping from it into a GS1 company prefix exists that a decoder could compute.
 *
 * NoraMedi's canonical product identity is `InventoryItem.gtin` — canonical
 * GTIN-14, `@@unique([siteId, gtin])`. The only other identifier column is
 * `InventoryItem.barcode`, which is LEGACY FREE-TEXT and whose schema comment
 * records that overloading it was CONSIDERED AND REJECTED, because clinics have
 * put internal SKUs, shelf labels and EAN-13s in it.
 *
 * So THIS MODULE NEVER PRODUCES A GTIN. Not by hashing, not by zero-padding,
 * not by any encoding (wave decision D8). A fabricated GTIN would collide with
 * a real per-site uniqueness constraint and mis-identify a product a clinician
 * uses on a patient — the exact failure gs1.ts's header was written to prevent,
 * one layer further out. `HibcFields` therefore has NO `gtin` member at all;
 * this is enforced by a source tripwire, not merely by convention. Neither R1's
 * expiry date nor R2's manufacture date / quantity / supplemental serial touch
 * that boundary at all: every one is a traceability or package-metadata fact,
 * never a product identifier.
 *
 * WHAT THAT COSTS, STATED PLAINLY: a decoded HIBC package resolves to an
 * InventoryItem ONLY if a clinic has already stored that literal string itself
 * in `barcode` / `manufacturerBarcode`. This module makes a HIBC scan
 * STRUCTURED (the traceability fields the model does own — lot, serial,
 * expiry and now manufacture date — become readable), but it does not and
 * cannot make a HIBC product IDENTIFIABLE. Closing that needs a schema
 * change, which is NOT authorized by this task; the missing invariant, the
 * required field(s), a compatibility plan, an expand/migrate/contract
 * sequence and a rollback are written up as a PROPOSAL ONLY in this task's
 * evidence document. Nothing here implements any part of it, and
 * server/prisma/** is untouched.
 *
 * PURITY (wave decision D2, identical contract to gs1.ts / gs1DigitalLink.ts /
 * gs1HealthcareProfile.ts / aidcCarrier.ts): no Prisma import, no siteId, NO
 * NETWORK OF ANY KIND, no filesystem, no ambient state, and this module never
 * throws — there is no operation in it that can. In particular there is NO
 * HIBCC REGISTRY LOOKUP: a LIC is validated for SHAPE and never for EXISTENCE,
 * because "is this a registered labeler?" is a question only a remote registry
 * can answer and answering it would put a third-party network call on a
 * clinic's scan path. Enforced, not merely stated, by the no-network source
 * tripwire in inventoryHibcDecoder.test.ts. `referenceYear` stays an EXPLICIT
 * PARAMETER, never a `Date.now()` read inside this module — the clock read
 * stays visible at the call site, exactly as gs1.ts's own
 * `currentGs1ReferenceYear()` discipline requires. R2's `/16D`/`/14D` dates
 * need no `referenceYear` at all (see CENTURY POLICY above) — the parameter
 * stays REQUIRED regardless, so the decode remains a pure function of exactly
 * two arguments with no conditional clock branch.
 *
 * ZERO IMPORTS, DELIBERATELY (wave decision D1). This module imports nothing —
 * not even gs1.ts. That is the correct expression of "one owner per rule" here:
 *   - it owns NO GTIN logic, NO mod-10 and NO GTIN normalizer, because a HIBC
 *     identifier is not a GTIN (see THE BLOCKER);
 *   - it reuses no date-parsing FUNCTION from gs1.ts (there is exactly one
 *     `parseGs1Date`, and it stays GS1's own — see N1's source tripwire, still
 *     enforced). Where this module's date logic reaches the SAME conclusion as
 *     gs1.ts's (the sliding century window; "no day stated" resolves to the
 *     month's last day), each is written out again, independently, in this
 *     file — see MMYY POLICY / CENTURY POLICY above for what is and is not an
 *     HIBC-sourced rule among those;
 *   - the lot/serial maximum length IS now an HIBC-normative number (18 —
 *     R2, corroborated above), but it is its OWN named constant
 *     (`HIBC_LOT_SERIAL_MAX_LENGTH`), never GS1's
 *     `GS1_VARIABLE_LENGTH_AI_MAX_LENGTHS` table (which is GS1's own AI-20
 *     rule and coincidentally not even the same number).
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * THE RULE THIS TASK APPLIED WHEN THE STANDARD WAS UNCERTAIN
 * ═══════════════════════════════════════════════════════════════════════════
 * Every candidate rule was sorted by ITS FAILURE MODE IF THE RECOLLECTION/
 * SOURCE IS WRONG:
 *
 *   (i)  A rule whose worst case is REFUSING A VALID PACKAGE is implemented and
 *        fails closed. A refusal costs the scan-prefill and nothing else (wave
 *        decision D4): `candidateLic` is preserved byte-for-byte, the
 *        classification stays HIBC_CANDIDATE, and scanResolver.ts's literal
 *        candidate lists run exactly as they do today. It is also LOUD — a
 *        named, greppable reason that a real captured package can settle.
 *
 *   (ii) A rule whose worst case is PRODUCING A WRONG VALUE — a wrong expiry
 *        date, a wrong quantity, a lot read out of a field that was not one —
 *        is NOT implemented at any confidence short of independently
 *        corroborated evidence, because that is the failure that silently
 *        mis-identifies a medical device's traceability data. It is recorded
 *        as an explicit limitation instead. R2's 16D/14D/S decode and its
 *        18-character maximum clear this bar via the field-size arithmetic
 *        described above; the `/Q` grammar (shape and "must be last") clears
 *        it on the controller-supplied citation but is DELIBERATELY confined
 *        to a read-only field so a wrong parse can never become a wrong stock
 *        write; the century window remains a NAMED APPLICATION POLICY rather
 *        than a claimed HIBC citation, for the same reason it was in R1.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * WHAT IS SUPPORTED, AND THE EVIDENCE FOR EACH
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * 1. THE FLAG CHARACTER. HIBC data begins with '+'.
 *    EVIDENCE: this is HIBC's defining signature and is already the repo's
 *    pre-existing, already-tested behaviour (aidcClassifier.ts's
 *    HIBC_PRIMARY_SIGNATURE_RE, EPIC-05-AIDC-001A). This module does not widen
 *    it: exactly the payloads that were HIBC_CANDIDATE before this task are
 *    HIBC_CANDIDATE after it.
 *
 * 2. THE LIC — the first four characters after the flag, first ALPHABETIC and
 *    the remaining three alphanumeric.
 *    EVIDENCE: the HIBCC Labeler Identification Code is a four-character code
 *    of exactly that shape, and again this is the pre-existing signature this
 *    repo already ships. SHAPE ONLY: no registry, no existence check.
 *
 * 3. THE CHARACTER SET — the 43 characters of Code 39: the digits, the
 *    UPPERCASE letters, and `- . <space> $ / + %`. Anything else is refused as
 *    CHARSET_INVALID.
 *    EVIDENCE: HIBC is defined over the Code 39 character set (which is why its
 *    check character is a modulo-43 one). Lowercase is not a member, and a
 *    lowercase payload is therefore a refusal rather than a value.
 *
 * 4. THE PRIMARY DATA STRUCTURE — `+` LIC(4) PCN UOM, where UOM is a single
 *    digit and is the LAST character of the primary data, and the PCN is
 *    everything between the LIC and the UOM.
 *    EVIDENCE: the HIBC primary data structure is the labeler code, the
 *    product/catalog number, and a single-digit unit-of-measure identifier, in
 *    that order. The split is positional and requires no length table.
 *
 * 5. THE CHECK CHARACTER — the LAST character of the whole message, at a
 *    POSITION that makes the PCN/UOM split unambiguous, and — EPIC-05-AIDC-
 *    001E-R3, RETIRING "DELIBERATELY NOT SUPPORTED" B — a VALUE that is now
 *    VERIFIED: a Modulo-43 checksum (ANSI/HIBC 2.6 Appendix B) computed over
 *    the rest of the message using `HIBC_CHARACTER_SET`'s own 0-42 order (see
 *    `hibcCheckCharacter` and the module header's EPIC-05-AIDC-001E-R3
 *    UPDATE). A mismatch refuses the whole message as
 *    `CHECK_CHARACTER_INVALID` before any field is exposed. Returned as
 *    `checkCharacter` (renamed from `checkCharacterUnverified`, which is now
 *    false on every value this module actually returns).
 *
 * 6. THE SECONDARY DATA STRUCTURE, when present, separated from the primary by
 *    a single '/'. FOUR families of secondary data identifier are decoded:
 *
 *      `$`    -> lot, no date
 *      `$+`   -> serial, no date
 *      `$$…`  -> an EXPIRY DATE followed by a LOT
 *      `$$+…` -> an EXPIRY DATE followed by a SERIAL
 *
 *    The `$$…`/`$$+…` families carry an OPTIONAL single format-flag digit
 *    right after the `$$`/`$$+` prefix, selecting the date's shape:
 *
 *      (no digit) -> MMYY    (4 digits: month, year)   — implicit
 *      '2'        -> MMDDYY  (6 digits: month, day, year)
 *      '3'        -> YYMMDD  (6 digits: year, month, day)
 *      '5'        -> YYJJJ   (5 digits: year, Julian day-of-year 001-366)
 *      '7'        -> NO DATE — lot/serial only (the standard's own alternate
 *                    encoding of the bare `$`/`$+` forms, decoded identically)
 *      '4' / '6'  -> YYMMDDHH / YYJJJHH (hour-bearing) — still REFUSED (no
 *                    field to hold the hour — see "DELIBERATELY NOT SUPPORTED")
 *
 *    DISAMBIGUATING "no digit" FROM AN EXPLICIT FLAG: an HIBC month (MM) is
 *    01-12, so its first digit is ALWAYS '0' or '1' — a set DISJOINT from the
 *    explicit flag digits {2,3,4,5,6,7}. A single lookahead character decides
 *    unambiguously.
 *
 *    The lot/serial VALUE decoded out of a `$`/`$+`/`$$…`/`$$+…` family is now
 *    capped at `HIBC_LOT_SERIAL_MAX_LENGTH` (18) — R2, see the module-header
 *    evidence above — refused as `FIELD_TOO_LONG` when exceeded.
 *
 *    Whatever text is actually consumed as the identifier — '$$', '$$3',
 *    '$$+5', '$$7', ... — is returned VERBATIM as `secondaryDataIdentifier`.
 *
 *    EVIDENCE (base 001E, date-free forms). ANSI/HIBC 2.6-2016 (R2026), Table
 *    2 (§2.2.1), Appendix E1.1/E1.2, Appendix F Table F1 — see tests Y16/Y17
 *    for the worked-example citations, controller review PR #706.
 *    EVIDENCE (R1, dated forms). IDAutomation's HIBC LIC reference page
 *    (https://www.barcodefaq.com/udi/hibc/), "Production Identifier or
 *    Secondary Data Structure Example" table, citing the same ANSI/HIBC
 *    2.6-2016 revision — twelve-row field-size arithmetic check, see the
 *    module header's EPIC-05-AIDC-001E-R1 UPDATE.
 *
 * 6-R2. SUPPLEMENTAL DATA — one or more CHAINED segments, each its own '/'
 *    followed by an ASC MH10 Data Identifier and its data, following the
 *    secondary structure. Grammar: `primary [ / secondary [ / supplemental ]* ]`.
 *    FOUR supplemental identifiers are decoded:
 *
 *      `16D` + YYYYMMDD (8 digits) -> MANUFACTURE DATE (`HibcFields.manufactureDate`)
 *      `14D` + YYYYMMDD (8 digits) -> EXPIRY DATE (`HibcFields.expiryDate`)
 *      `S`   + 1..18 alphanumeric  -> a SUPPLEMENTAL SERIAL NUMBER
 *                                     (`HibcFields.serial`) — used when the
 *                                     secondary structure already carries a lot
 *      `Q`   + 1..5 numeric digits -> QUANTITY (`HibcFields.quantity`,
 *                                     DISPLAY-ONLY metadata — see QUANTITY
 *                                     MAPPING POLICY above). Must be the LAST
 *                                     supplemental segment when combined with
 *                                     others, and (EPIC-05-AIDC-001E-R3,
 *                                     ANSI/HIBC 2.6 §2.3.2.4) refused as
 *                                     `QUANTITY_UOM_INVALID` unless the
 *                                     primary unit-of-measure is '9'.
 *
 *    Unlike `16D`/`14D` (a fixed 8-digit YYYYMMDD field, so its digits never
 *    need a terminating delimiter to know where they end), `S` and `Q` are
 *    variable-length: this module never infers their boundary heuristically —
 *    each supplemental segment is bounded structurally by the '/' delimiters
 *    the message itself carries (the same delimiter the secondary structure
 *    already uses), so a variable-length supplemental field's value is
 *    "everything from right after its Data Identifier to the next '/' (or the
 *    end of the message)", never a guessed cut point inside a longer run.
 *
 *    CONFLICTS ARE NEVER SILENTLY RESOLVED. A supplemental `/14D` and a
 *    secondary `$$…`/`$$+…` expiry may both be present: identical value is
 *    accepted, a DIFFERENT value refuses the whole message as
 *    `EXPIRY_DATE_CONFLICT`. Symmetrically for a supplemental `/S` against a
 *    secondary `$+`/`$$+…` serial: identical accepted, different refused as
 *    `SERIAL_CONFLICT`. A REPEATED supplemental identifier (two `/16D`
 *    segments, for instance) is refused as `SUPPLEMENTAL_DUPLICATE_IDENTIFIER`
 *    regardless of whether the two values agree — this module does not parse
 *    "the same field said twice" as meaningfully different from "the same
 *    field said twice, differently", because a grammar that permits either
 *    shape has stopped being one this module can reason about positionally.
 *
 *    EVIDENCE: controller review R2 on PR #724 supplied the normative
 *    ANSI/HIBC 2.6-2016 Supplemental Data syntax and all four identifiers
 *    above. Independently corroborated a second way (this task's own fetch,
 *    not merely re-quoted) for 16D/14D/S and the 18-character maximum via
 *    IDAutomation's reference page (see the module header's EPIC-05-AIDC-001E-
 *    R2 UPDATE for the exact quoted rows). `Q` rests on the controller
 *    citation alone — see QUANTITY MAPPING POLICY for why that is safe to ship
 *    anyway.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * DELIBERATELY NOT SUPPORTED — refused, never guessed
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * A. THE HOUR-BEARING DATE FORMATS (`$$4`/`$$6`/`$$+4`/`$$+6`, i.e. YYMMDDHH /
 *    YYJJJHH) are DETECTED and REFUSED as SECONDARY_DATE_FORMAT_UNSUPPORTED.
 *    `HibcFields.expiryDate` is a calendar-date `Date`; there is no field to
 *    hold an hour, and silently dropping the two trailing digits would be
 *    discarding data this module has no basis to prove is safe to discard.
 *
 * B. THE CHECK CHARACTER'S VALUE — RETIRED, EPIC-05-AIDC-001E-R3. Kept here as
 *    history: base 001E/R1/R2 could not establish the exact SPAN the Modulo-43
 *    sum covers (the ALGORITHM FAMILY — Code 39 modulo-43 over the
 *    43-character set — was never in doubt), and the arithmetic run against a
 *    RECALLED published example reproduced NEITHER of the two candidate spans
 *    tried. Controller review R3 supplied the span directly (see the module
 *    header's EPIC-05-AIDC-001E-R3 UPDATE and `hibcCheckCharacter`): the whole
 *    message excluding the final character, HIBC_CHARACTER_SET's own order. A
 *    single-character transposition inside a PCN, lot, serial or date IS now
 *    detected — it changes the computed checksum, which then disagrees with
 *    the message's actual final character, refusing as
 *    `CHECK_CHARACTER_INVALID`.
 *
 * C. AN UNRECOGNISED SUPPLEMENTAL DATA IDENTIFIER. A `/` followed by anything
 *    other than `16D`/`14D`/`S`/`Q` refuses the WHOLE message as
 *    `SUPPLEMENTAL_IDENTIFIER_UNSUPPORTED` — never skipped, never partially
 *    decoded around. Same fail-closed treatment for an EMPTY supplemental
 *    segment (`SUPPLEMENTAL_EMPTY`, e.g. a trailing or doubled '/').
 *
 * D. LOT/SERIAL LENGTHS OVER 18 CHARACTERS. Refused as `FIELD_TOO_LONG` — R2
 *    RETIRES base 001E's non-goal D ("no maximum imposed"), on the
 *    corroborated 18-character evidence above.
 *
 * E. A SECONDARY-ONLY SYMBOL (`+$$…`), and the LINK CHARACTER that binds a
 *    separate secondary symbol back to its primary. NOT SUPPORTED. A payload
 *    beginning `+$` fails the LIC signature and is `not_hibc`, exactly as it is
 *    today — nothing regresses.
 *
 * F. HIBC PROVIDER (health-care-provider) APPLICATIONS. Out of scope entirely.
 *
 * G. ANY REGISTRY OR NETWORK VALIDATION OF THE LIC. See PURITY above.
 *
 * WHAT A REFUSAL COSTS (wave decision D4). Nothing but the new prefill. This
 * module is pure and is called from aidcClassifier.ts, which is called from
 * scanResolver.ts AFTER the site-scoped custody lookup and BEFORE the literal
 * candidate lists are built. A `refused` HIBC message therefore changes no
 * resolution precedence, no DB lookup and no siteId predicate.
 */

/** HIBC data begins with this flag character. */
export const HIBC_FLAG_CHARACTER = '+';

/** The HIBCC Labeler Identification Code is exactly four characters. */
export const HIBC_LIC_LENGTH = 4;

/** LIC shape: first character alphabetic, remaining three alphanumeric. SHAPE ONLY — never a registry check. */
const HIBC_LIC_RE = /^[A-Z][A-Z0-9]{3}$/;

/** The unit-of-measure identifier is one digit and terminates the primary data. */
const HIBC_UNIT_OF_MEASURE_RE = /^[0-9]$/;

/**
 * Maximum product/catalog-number length. See "WHAT IS SUPPORTED" rule 4.
 * A wrong value here refuses a valid package (category (i)) — it can never
 * produce a wrong identifier.
 */
export const HIBC_PCN_MAX_LENGTH = 18;

/** Separates the primary data structure from the secondary one, and each chained supplemental segment from the ones before it (EPIC-05-AIDC-001E-R2). */
export const HIBC_SECONDARY_SEPARATOR = '/';

/**
 * The 43 characters of the Code 39 set, which is HIBC's character set.
 * Used for MEMBERSHIP (every character-set validation in this module) AND —
 * EPIC-05-AIDC-001E-R3 — for its 0-42 ORDER, the one rule that ever needed it:
 * the Modulo-43 check character (`hibcCheckCharacter`, ANSI/HIBC 2.6 Appendix
 * B). Before R3 this module deliberately never computed that checksum, so the
 * order was unused; it is now load-bearing.
 */
export const HIBC_CHARACTER_SET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-. $/+%';

const HIBC_CHARACTER_SET_MEMBERS: ReadonlySet<string> = new Set(HIBC_CHARACTER_SET.split(''));

/**
 * The secondary data identifiers this module decodes as DATE-FREE. Longest
 * first: the ordering is load-bearing, because `$+` and `$$` both begin with
 * `$`, and `$$+` begins with `$$`.
 */
export const HIBC_SECONDARY_SERIAL_IDENTIFIER = '$+';
export const HIBC_SECONDARY_LOT_IDENTIFIER = '$';

/** The date-bearing secondary prefix (lot family). Covers `$$…`. */
export const HIBC_SECONDARY_DATED_IDENTIFIER_PREFIX = '$$';
/** The date-bearing secondary prefix (serial family), checked BEFORE the bare `$$` prefix. */
export const HIBC_SECONDARY_DATED_SERIAL_PREFIX = '$$+';

/**
 * NoraMedi APPLICATION POLICY maximum for a decoded lot or serial value —
 * NOT merely a refusal-avoidance number: ANSI/HIBC 2.6-2016's own DB field
 * size for the Lot/Batch and Serial Number fields is 18 alphanumeric
 * characters (EPIC-05-AIDC-001E-R2 evidence — see the module header). Applies
 * to a value decoded from the secondary structure (`$`/`$+`/`$$…`/`$$+…`) AND
 * from a supplemental `/S` field alike — the same field, two possible
 * sources.
 */
export const HIBC_LOT_SERIAL_MAX_LENGTH = 18;

/** The date-format flag digit immediately after `$$`/`$$+`, mapped to the digit-count shape it selects. */
type HibcDateFormat = 'MMYY' | 'MMDDYY' | 'YYMMDD' | 'JULIAN';

const HIBC_DATE_FORMAT_BY_FLAG: Readonly<Record<string, HibcDateFormat>> = {
  '2': 'MMDDYY',
  '3': 'YYMMDD',
  '5': 'JULIAN',
};

/** Explicit flags for a REAL, NAMED date format this module still refuses (hour-bearing). */
const HIBC_UNSUPPORTED_DATE_FLAGS: ReadonlySet<string> = new Set(['4', '6']);

/** The flag meaning "no date after all — lot/serial only", the standard's own alternate encoding of the bare `$`/`$+` forms. */
const HIBC_NO_DATE_FLAG = '7';

/** How many digits each supported secondary-structure date format consumes, immediately after any flag digit. */
const HIBC_DATE_FIELD_WIDTH: Readonly<Record<HibcDateFormat, number>> = {
  MMYY: 4,
  MMDDYY: 6,
  YYMMDD: 6,
  JULIAN: 5,
};

/**
 * EPIC-05-AIDC-001E-R2 — the four supplemental (chained "/DI…") identifiers
 * this module decodes. See rule 6-R2 for the grammar and evidence.
 */
const HIBC_SUPPLEMENTAL_MANUFACTURE_DATE_DI = '16D';
const HIBC_SUPPLEMENTAL_EXPIRY_DATE_DI = '14D';
const HIBC_SUPPLEMENTAL_SERIAL_DI = 'S';
const HIBC_SUPPLEMENTAL_QUANTITY_DI = 'Q';

/** `/16D` and `/14D` both carry a full 4-digit-year YYYYMMDD date — no century policy is needed for either (see CENTURY POLICY in the module header). */
const HIBC_SUPPLEMENTAL_DATE_DIGIT_WIDTH = 8;

/** `/Q`'s digit shape (EPIC-05-AIDC-001E-R2, controller-supplied citation). */
const HIBC_QUANTITY_RE = /^\d{1,5}$/;

/**
 * EPIC-05-AIDC-001E-R3 — ANSI/HIBC 2.6 §2.3.2.4: the supplemental Quantity DI
 * `Q` is defined for VARIABLE-QUANTITY packages, which the standard signals
 * through unit-of-measure `9`. A `/Q` segment on any other unit-of-measure
 * is refused (`QUANTITY_UOM_INVALID`) rather than accepted and mis-scoped.
 */
export const HIBC_QUANTITY_REQUIRED_UNIT_OF_MEASURE = '9';

/**
 * Why a payload is not HIBC AT ALL — as opposed to being HIBC and being
 * refused. The same three-outcome split gs1.ts draws between `not_gs1` and
 * `malformed`.
 *
 * These two reasons together reproduce the pre-001E signature EXACTLY, so no
 * payload that was HIBC_CANDIDATE before this task stops being one.
 */
export type HibcNonMatchReason =
  /** Does not begin with the '+' flag character. */
  | 'NO_FLAG_CHARACTER'
  /** Begins with '+' but the next four characters are not LIC-shaped (e.g. '+1234', '+', '+a123'). */
  | 'NO_LIC_SIGNATURE';

/** Which part of the message a refusal is about. */
export type HibcPart = 'primary' | 'secondary' | 'supplemental';

/** Every way a payload that IS HIBC-shaped can be refused. */
export type HibcRefusalReason =
  /** A character outside the 43-character HIBC/Code 39 set (lowercase, '*', '#', a control byte, non-ASCII). */
  | 'CHARSET_INVALID'
  /** Too short to contain a PCN, a unit-of-measure digit and a check character after the LIC. */
  | 'PRIMARY_TRUNCATED'
  /** The product/catalog number trims to nothing — it identifies no product and can never be typed back. */
  | 'PCN_EMPTY'
  /** The product/catalog number exceeds HIBC_PCN_MAX_LENGTH. */
  | 'PCN_TOO_LONG'
  /** The character in the unit-of-measure position is not a digit. */
  | 'UNIT_OF_MEASURE_INVALID'
  /** A '/' with nothing after it (the secondary structure specifically). */
  | 'SECONDARY_EMPTY'
  /** A hour-bearing dated secondary format ($$4/$$6/$$+4/$$+6), or any other date-flag digit this module does not recognise. */
  | 'SECONDARY_DATE_FORMAT_UNSUPPORTED'
  /** A recognised secondary date format, but fewer characters remain in the message than that format's digit count requires. */
  | 'SECONDARY_DATE_TRUNCATED'
  /** The secondary date digits contain a non-digit character. */
  | 'SECONDARY_DATE_NON_NUMERIC'
  /** The month portion of a decoded secondary date is outside 01-12. */
  | 'SECONDARY_DATE_INVALID_MONTH'
  /** The day portion of a decoded secondary date is outside the valid range for that month/year. */
  | 'SECONDARY_DATE_INVALID_DAY'
  /** The Julian day-of-year portion of a decoded secondary date is outside 001-365 (366 in a leap year). */
  | 'SECONDARY_DATE_INVALID_JULIAN_DAY'
  /** A secondary data identifier outside the families this module decodes. */
  | 'SECONDARY_IDENTIFIER_UNSUPPORTED'
  /** A lot or serial that trims to nothing (the EPIC-05-AIDC-001B FIELD_EMPTY argument, applied to a second/third syntax). */
  | 'FIELD_EMPTY'
  /** A lot or serial (from the secondary structure OR a supplemental `/S`) exceeds HIBC_LOT_SERIAL_MAX_LENGTH (EPIC-05-AIDC-001E-R2). */
  | 'FIELD_TOO_LONG'
  /** An empty chained supplemental segment ("/…//" or a trailing "/") — EPIC-05-AIDC-001E-R2. */
  | 'SUPPLEMENTAL_EMPTY'
  /** A supplemental data identifier outside {16D, 14D, S, Q} — EPIC-05-AIDC-001E-R2. */
  | 'SUPPLEMENTAL_IDENTIFIER_UNSUPPORTED'
  /** A `/16D` or `/14D` segment with fewer than 8 digits after the identifier — EPIC-05-AIDC-001E-R2. */
  | 'SUPPLEMENTAL_DATE_TRUNCATED'
  /** A `/16D` or `/14D` segment whose digit run is not exactly 8 characters (too long, or trailing non-date content) — EPIC-05-AIDC-001E-R2. */
  | 'SUPPLEMENTAL_DATE_MALFORMED'
  /** A `/16D` or `/14D` segment whose 8 characters are not all digits — EPIC-05-AIDC-001E-R2. */
  | 'SUPPLEMENTAL_DATE_NON_NUMERIC'
  /** A `/16D` or `/14D` month outside 01-12 — EPIC-05-AIDC-001E-R2. */
  | 'SUPPLEMENTAL_DATE_INVALID_MONTH'
  /** A `/16D` or `/14D` day outside the valid range for that month/year — EPIC-05-AIDC-001E-R2. */
  | 'SUPPLEMENTAL_DATE_INVALID_DAY'
  /** The same supplemental data identifier appeared more than once — EPIC-05-AIDC-001E-R2. */
  | 'SUPPLEMENTAL_DUPLICATE_IDENTIFIER'
  /** A supplemental `/14D` expiry disagrees with a secondary `$$…`/`$$+…` expiry already decoded — EPIC-05-AIDC-001E-R2. Neither is silently preferred. */
  | 'EXPIRY_DATE_CONFLICT'
  /** A supplemental `/S` serial disagrees with a secondary `$+`/`$$+…` serial already decoded — EPIC-05-AIDC-001E-R2. Neither is silently preferred. */
  | 'SERIAL_CONFLICT'
  /** A `/Q` segment whose digits are not 1-5 numeric characters — EPIC-05-AIDC-001E-R2. */
  | 'QUANTITY_INVALID'
  /** A `/Q` segment present but not the LAST supplemental segment — EPIC-05-AIDC-001E-R2 (the standard requires quantity, when combined with other supplemental fields, to be last). */
  | 'QUANTITY_NOT_LAST'
  /** A `/Q` segment present while the primary unit-of-measure is not '9' — EPIC-05-AIDC-001E-R3, ANSI/HIBC 2.6 §2.3.2.4 (variable-quantity packages only). */
  | 'QUANTITY_UOM_INVALID'
  /** The message's Modulo-43 check character does not match the value computed over the rest of the message — EPIC-05-AIDC-001E-R3, ANSI/HIBC 2.6 Appendix B. RETIRES non-goal B: the check character's VALUE is now verified, not merely positioned. */
  | 'CHECK_CHARACTER_INVALID';

/**
 * The decoded HIBC payload.
 *
 * THERE IS NO `gtin` MEMBER, AND THERE MUST NEVER BE ONE (wave decision D8) —
 * see THE BLOCKER in the module header.
 */
export interface HibcFields {
  /** The HIBCC Labeler Identification Code, shape-validated only. Never checked against a registry. */
  lic: string;
  /** The product/catalog number, verbatim as printed between the LIC and the unit-of-measure digit. */
  pcn: string;
  /** The single-digit unit-of-measure identifier, as read. Not interpreted into a packaging level. */
  unitOfMeasure: string;
  /** The secondary data identifier exactly as read ('$', '$+', '$$', '$$3', '$$+5', '$$7', ...), or null when there was no secondary structure. */
  secondaryDataIdentifier: string | null;
  /** Batch/lot number from a `$`/`$$…` secondary structure, at most HIBC_LOT_SERIAL_MAX_LENGTH characters. */
  lot: string | null;
  /** Serial number from a `$+`/`$$+…` secondary structure or a supplemental `/S` field (EPIC-05-AIDC-001E-R2), at most HIBC_LOT_SERIAL_MAX_LENGTH characters. When BOTH sources are present they must agree — see EXPIRY_DATE_CONFLICT's sibling, SERIAL_CONFLICT. */
  serial: string | null;
  /** Expiry date from a `$$…`/`$$+…` secondary structure or a supplemental `/14D` field (EPIC-05-AIDC-001E-R2). When BOTH sources are present they must agree — see SERIAL_CONFLICT's sibling, EXPIRY_DATE_CONFLICT. `null` when the message carried neither — an ABSENT date, never invented. */
  expiryDate: Date | null;
  /** Manufacture date from a supplemental `/16D` field (EPIC-05-AIDC-001E-R2). `null` when absent. */
  manufactureDate: Date | null;
  /** Package quantity from a supplemental `/Q` field (EPIC-05-AIDC-001E-R2), refused unless the primary unit-of-measure is '9' (EPIC-05-AIDC-001E-R3, ANSI/HIBC 2.6 §2.3.2.4 — `QUANTITY_UOM_INVALID` otherwise) — DISPLAY-ONLY package metadata, never auto-applied to any inventory write (see QUANTITY MAPPING POLICY in the module header). `null` when absent. */
  quantity: number | null;
}

/**
 * Three outcomes, never two — mirroring `Gs1ParseResult` and
 * `Gs1DigitalLinkResult`:
 *   not_hibc — an ordinary barcode/literal.
 *   refused  — this IS HIBC-shaped and it is not trustworthy. `fields` is
 *              deliberately absent, not partial.
 *   decoded  — every structure this module supports validated independently.
 */
export type HibcResult =
  | { status: 'not_hibc'; reason: HibcNonMatchReason }
  | {
      status: 'refused';
      reason: HibcRefusalReason;
      /** The 4-character LIC-shaped signature as read. Unvalidated against any registry. */
      candidateLic: string;
      /** Which part of the message failed, or null for a whole-message failure. */
      part: HibcPart | null;
    }
  | {
      status: 'decoded';
      /** Identical to `fields.lic`; present so a caller can read the branch key uniformly across both outcomes. */
      candidateLic: string;
      fields: HibcFields;
      /**
       * The last character of the message — EPIC-05-AIDC-001E-R3: its VALUE is
       * now VERIFIED (Modulo-43 over the rest of the message, ANSI/HIBC 2.6
       * Appendix B). A `decoded` result is returned ONLY when this character
       * matches the computed value; a mismatch refuses as
       * `CHECK_CHARACTER_INVALID` before any field is ever exposed. RETIRES
       * `checkCharacterUnverified` (non-goal B) — see the module header's
       * EPIC-05-AIDC-001E-R3 UPDATE.
       */
      checkCharacter: string;
    };

/**
 * Per-decode inputs, explicit rather than ambient.
 */
export interface HibcParseOptions {
  /**
   * Four-digit year anchoring century determination for a decoded
   * `$$…`/`$$+…` secondary-structure date. A NoraMedi APPLICATION POLICY, not
   * an HIBC standard citation — see CENTURY POLICY in the module header.
   * Unused by a supplemental `/16D`/`/14D` date (which prints its own
   * 4-digit year), but the parameter stays REQUIRED regardless, so the decode
   * remains a pure function of exactly two arguments with no conditional
   * clock branch.
   */
  referenceYear: number;
}

/**
 * EPIC-05-AIDC-001E-R3 — ANSI/HIBC 2.6 Appendix B Modulo-43 check character.
 * Pure, deterministic, no network/DB/environment/clock: sums the 0-42 value
 * (per `HIBC_CHARACTER_SET`'s own ordering — the SAME authoritative table
 * already exported for membership, now also read for its order) of every
 * character in `messageWithoutCheckCharacter`, takes the sum modulo 43, and
 * maps that back to the character at that index. Every character reaching
 * this function has already passed the whole-message charset membership
 * loop in `parseHibc`, so `indexOf` here can never return -1.
 *
 * SPAN: the WHOLE message minus its final (check) character — the flag
 * character, LIC, PCN, unit-of-measure, and any secondary/supplemental
 * structure are ALL included. This is a controller-directed, deterministic
 * span, not a claimed match to any single worked example; the R2-era
 * evidence note recorded that a recalled published example reproduced
 * NEITHER of the two candidate spans tested at the time (flag included or
 * excluded) — that measurement falsified the RECOLLECTION, not this span,
 * and is preserved as history in the EPIC-05-AIDC-001E_HIBC_DECODER.md
 * evidence document.
 */
function hibcCheckCharacter(messageWithoutCheckCharacter: string): string {
  let sum = 0;
  for (const character of messageWithoutCheckCharacter) {
    sum += HIBC_CHARACTER_SET.indexOf(character);
  }
  return HIBC_CHARACTER_SET[sum % HIBC_CHARACTER_SET.length];
}

function notHibc(reason: HibcNonMatchReason): HibcResult {
  return { status: 'not_hibc', reason };
}

function refuse(reason: HibcRefusalReason, candidateLic: string, part: HibcPart | null): HibcResult {
  return { status: 'refused', reason, candidateLic, part };
}

/**
 * NORAMEDI_CENTURY_INTERPRETATION_POLICY (see the module header's CENTURY
 * POLICY section — this is explicitly NOT a claimed HIBC_STANDARD_RULE).
 * Two-digit-year windowing for a decoded secondary-structure date only. The
 * SAME sliding window gs1.ts's `gs1CenturyYear` applies to GS1 dates — 49
 * years past, 50 years future, anchored on an explicit `referenceYear` — is
 * applied here because both modules face the identical shape of question.
 * REIMPLEMENTED, not imported — see the module header's D1/PURITY notes.
 */
function hibcCenturyYear(yy: number, referenceYear: number): number {
  const currentCentury = Math.floor(referenceYear / 100) * 100;
  const difference = yy - (referenceYear % 100);
  if (difference >= 51) return currentCentury - 100 + yy;
  if (difference <= -50) return currentCentury + 100 + yy;
  return currentCentury + yy;
}

function isHibcLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

const HIBC_DAYS_IN_MONTH: readonly number[] = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

function hibcDaysInMonth(year: number, month: number): number {
  if (month === 2 && isHibcLeapYear(year)) return 29;
  return HIBC_DAYS_IN_MONTH[month - 1];
}

type HibcDateOutcome = { ok: true; date: Date } | { ok: false; reason: HibcRefusalReason };

/**
 * HIBC_STANDARD_RULE (EPIC-05-AIDC-001E-R2 — no longer merely borrowed from
 * GS1's shape, see MMYY POLICY in the module header). MMYY carries no day at
 * all; this module resolves it to the LAST day of the stated month.
 */
function parseHibcMmyy(digits: string, referenceYear: number): HibcDateOutcome {
  if (!/^\d{4}$/.test(digits)) return { ok: false, reason: 'SECONDARY_DATE_NON_NUMERIC' };
  const mm = Number(digits.slice(0, 2));
  const yy = Number(digits.slice(2, 4));
  if (mm < 1 || mm > 12) return { ok: false, reason: 'SECONDARY_DATE_INVALID_MONTH' };
  const year = hibcCenturyYear(yy, referenceYear);
  const day = hibcDaysInMonth(year, mm);
  return { ok: true, date: new Date(Date.UTC(year, mm - 1, day)) };
}

function parseHibcMmddyy(digits: string, referenceYear: number): HibcDateOutcome {
  if (!/^\d{6}$/.test(digits)) return { ok: false, reason: 'SECONDARY_DATE_NON_NUMERIC' };
  const mm = Number(digits.slice(0, 2));
  const dd = Number(digits.slice(2, 4));
  const yy = Number(digits.slice(4, 6));
  if (mm < 1 || mm > 12) return { ok: false, reason: 'SECONDARY_DATE_INVALID_MONTH' };
  const year = hibcCenturyYear(yy, referenceYear);
  if (dd < 1 || dd > hibcDaysInMonth(year, mm)) return { ok: false, reason: 'SECONDARY_DATE_INVALID_DAY' };
  return { ok: true, date: new Date(Date.UTC(year, mm - 1, dd)) };
}

function parseHibcYymmdd(digits: string, referenceYear: number): HibcDateOutcome {
  if (!/^\d{6}$/.test(digits)) return { ok: false, reason: 'SECONDARY_DATE_NON_NUMERIC' };
  const yy = Number(digits.slice(0, 2));
  const mm = Number(digits.slice(2, 4));
  const dd = Number(digits.slice(4, 6));
  if (mm < 1 || mm > 12) return { ok: false, reason: 'SECONDARY_DATE_INVALID_MONTH' };
  const year = hibcCenturyYear(yy, referenceYear);
  if (dd < 1 || dd > hibcDaysInMonth(year, mm)) return { ok: false, reason: 'SECONDARY_DATE_INVALID_DAY' };
  return { ok: true, date: new Date(Date.UTC(year, mm - 1, dd)) };
}

function parseHibcJulian(digits: string, referenceYear: number): HibcDateOutcome {
  if (!/^\d{5}$/.test(digits)) return { ok: false, reason: 'SECONDARY_DATE_NON_NUMERIC' };
  const yy = Number(digits.slice(0, 2));
  const dayOfYear = Number(digits.slice(2, 5));
  const year = hibcCenturyYear(yy, referenceYear);
  const maxDay = isHibcLeapYear(year) ? 366 : 365;
  if (dayOfYear < 1 || dayOfYear > maxDay) return { ok: false, reason: 'SECONDARY_DATE_INVALID_JULIAN_DAY' };
  // Julian day 1 is 1 January; Date.UTC's day argument is 1-based, so day-of-year N is (N-1) days after 1 Jan.
  return { ok: true, date: new Date(Date.UTC(year, 0, dayOfYear)) };
}

function parseHibcSecondaryDate(format: HibcDateFormat, digits: string, referenceYear: number): HibcDateOutcome {
  switch (format) {
    case 'MMYY':
      return parseHibcMmyy(digits, referenceYear);
    case 'MMDDYY':
      return parseHibcMmddyy(digits, referenceYear);
    case 'YYMMDD':
      return parseHibcYymmdd(digits, referenceYear);
    case 'JULIAN':
      return parseHibcJulian(digits, referenceYear);
  }
}

/**
 * EPIC-05-AIDC-001E-R2 — the supplemental `/16D`/`/14D` YYYYMMDD parser. A
 * FULL 4-digit year is printed, so — unlike the secondary-structure formats
 * above — this needs NO century policy at all (see CENTURY POLICY in the
 * module header). The 8-digit width is checked EXACTLY: a supplemental
 * segment is bounded by the message's own '/' delimiters (see rule 6-R2), so
 * there is no trailing lot/serial text to separate from the date the way the
 * secondary-structure parsers must.
 */
function parseHibcYyyymmdd(digits: string): HibcDateOutcome {
  if (digits.length !== HIBC_SUPPLEMENTAL_DATE_DIGIT_WIDTH) {
    return { ok: false, reason: digits.length < HIBC_SUPPLEMENTAL_DATE_DIGIT_WIDTH ? 'SUPPLEMENTAL_DATE_TRUNCATED' : 'SUPPLEMENTAL_DATE_MALFORMED' };
  }
  if (!/^\d{8}$/.test(digits)) return { ok: false, reason: 'SUPPLEMENTAL_DATE_NON_NUMERIC' };
  const year = Number(digits.slice(0, 4));
  const mm = Number(digits.slice(4, 6));
  const dd = Number(digits.slice(6, 8));
  if (mm < 1 || mm > 12) return { ok: false, reason: 'SUPPLEMENTAL_DATE_INVALID_MONTH' };
  if (dd < 1 || dd > hibcDaysInMonth(year, mm)) return { ok: false, reason: 'SUPPLEMENTAL_DATE_INVALID_DAY' };
  return { ok: true, date: new Date(Date.UTC(year, mm - 1, dd)) };
}

type HibcDatedFieldOutcome =
  | { status: 'refused'; reason: HibcRefusalReason }
  | { status: 'no_date'; identifier: string; value: string }
  | { status: 'dated'; identifier: string; value: string; expiryDate: Date };

/**
 * Decode the tail of a secondary body after its `$$` or `$$+` prefix has
 * already been consumed by the caller. `prefix` is that consumed text —
 * `HIBC_SECONDARY_DATED_IDENTIFIER_PREFIX` or
 * `HIBC_SECONDARY_DATED_SERIAL_PREFIX` — used only to reconstruct the
 * verbatim `secondaryDataIdentifier` this module always returns. See rule
 * 6's grammar and the disambiguation argument.
 */
function decodeHibcDatedSecondary(rest: string, prefix: string, referenceYear: number): HibcDatedFieldOutcome {
  const flagChar = rest.length > 0 ? rest[0] : undefined;
  const isKnownFlag =
    flagChar !== undefined && (flagChar in HIBC_DATE_FORMAT_BY_FLAG || HIBC_UNSUPPORTED_DATE_FLAGS.has(flagChar) || flagChar === HIBC_NO_DATE_FLAG);

  if (isKnownFlag && flagChar === HIBC_NO_DATE_FLAG) {
    const value = rest.slice(1);
    if (value.trim().length === 0) return { status: 'refused', reason: 'FIELD_EMPTY' };
    if (value.length > HIBC_LOT_SERIAL_MAX_LENGTH) return { status: 'refused', reason: 'FIELD_TOO_LONG' };
    return { status: 'no_date', identifier: `${prefix}${HIBC_NO_DATE_FLAG}`, value };
  }
  if (isKnownFlag && flagChar !== undefined && HIBC_UNSUPPORTED_DATE_FLAGS.has(flagChar)) {
    return { status: 'refused', reason: 'SECONDARY_DATE_FORMAT_UNSUPPORTED' };
  }

  // No recognised explicit flag digit -> implicit MMYY (MM's first digit is
  // always '0' or '1', disjoint from every explicit flag digit tested above).
  const format: HibcDateFormat = isKnownFlag ? HIBC_DATE_FORMAT_BY_FLAG[flagChar as string] : 'MMYY';
  const afterFlag = isKnownFlag ? rest.slice(1) : rest;
  const width = HIBC_DATE_FIELD_WIDTH[format];
  if (afterFlag.length < width) return { status: 'refused', reason: 'SECONDARY_DATE_TRUNCATED' };
  const dateDigits = afterFlag.slice(0, width);
  const value = afterFlag.slice(width);
  const dateOutcome = parseHibcSecondaryDate(format, dateDigits, referenceYear);
  if (!dateOutcome.ok) return { status: 'refused', reason: dateOutcome.reason };
  if (value.trim().length === 0) return { status: 'refused', reason: 'FIELD_EMPTY' };
  if (value.length > HIBC_LOT_SERIAL_MAX_LENGTH) return { status: 'refused', reason: 'FIELD_TOO_LONG' };
  const identifier = isKnownFlag ? `${prefix}${flagChar}` : prefix;
  return { status: 'dated', identifier, value, expiryDate: dateOutcome.date };
}

type HibcSupplementalOutcome =
  | { status: 'refused'; reason: HibcRefusalReason }
  | { status: 'manufactureDate'; date: Date }
  | { status: 'expiryDate'; date: Date }
  | { status: 'serial'; value: string }
  | { status: 'quantity'; value: number };

/**
 * EPIC-05-AIDC-001E-R2 — decode ONE chained supplemental segment (the text
 * between two '/' delimiters, after the secondary structure). See rule 6-R2
 * for the grammar and evidence.
 */
function decodeHibcSupplementalSegment(segment: string): HibcSupplementalOutcome {
  if (segment.length === 0) return { status: 'refused', reason: 'SUPPLEMENTAL_EMPTY' };
  if (segment.startsWith(HIBC_SUPPLEMENTAL_MANUFACTURE_DATE_DI)) {
    const outcome = parseHibcYyyymmdd(segment.slice(HIBC_SUPPLEMENTAL_MANUFACTURE_DATE_DI.length));
    if (!outcome.ok) return { status: 'refused', reason: outcome.reason };
    return { status: 'manufactureDate', date: outcome.date };
  }
  if (segment.startsWith(HIBC_SUPPLEMENTAL_EXPIRY_DATE_DI)) {
    const outcome = parseHibcYyyymmdd(segment.slice(HIBC_SUPPLEMENTAL_EXPIRY_DATE_DI.length));
    if (!outcome.ok) return { status: 'refused', reason: outcome.reason };
    return { status: 'expiryDate', date: outcome.date };
  }
  if (segment.startsWith(HIBC_SUPPLEMENTAL_SERIAL_DI)) {
    const value = segment.slice(HIBC_SUPPLEMENTAL_SERIAL_DI.length);
    if (value.trim().length === 0) return { status: 'refused', reason: 'FIELD_EMPTY' };
    if (value.length > HIBC_LOT_SERIAL_MAX_LENGTH) return { status: 'refused', reason: 'FIELD_TOO_LONG' };
    return { status: 'serial', value };
  }
  if (segment.startsWith(HIBC_SUPPLEMENTAL_QUANTITY_DI)) {
    const digits = segment.slice(HIBC_SUPPLEMENTAL_QUANTITY_DI.length);
    if (!HIBC_QUANTITY_RE.test(digits)) return { status: 'refused', reason: 'QUANTITY_INVALID' };
    return { status: 'quantity', value: Number(digits) };
  }
  return { status: 'refused', reason: 'SUPPLEMENTAL_IDENTIFIER_UNSUPPORTED' };
}

/**
 * Decode one scanned payload as an HIBC supplier-labelling message.
 *
 * Pure, deterministic, total (there is no operation in this function that can
 * throw), linear in the payload's length. See the module header for exactly
 * which structures are supported and on what evidence, for the things that
 * were refused rather than guessed, and for THE BLOCKER.
 */
export function parseHibc(raw: string, options: HibcParseOptions): HibcResult {
  const referenceYear = options.referenceYear;
  // EPIC-05-AIDC-001E-R4: NO TRIM. This parser reads the EXACT string it is
  // handed. ANSI/HIBC 2.6 lists SPACE as a legal Modulo-43 check character, so
  // a `.trim()` here would strip a standards-valid message's real, printed
  // final character before the checksum gate at the end of this function ever
  // saw it. See the module header's EPIC-05-AIDC-001E-R4 UPDATE for why this
  // is safe: the caller (aidcClassifier.ts's HIBC_EXACT_INPUT) hands this
  // function the untrimmed original payload, and NoraMedi's own scan
  // transports (camera decoders, the keyboard-wedge input) already strip
  // their own trailing whitespace before a value ever reaches the server —
  // this module does not need to, and must not, invent its own transport
  // cleanup on top of that. Any leading/trailing whitespace or control byte
  // still present here is either genuine HIBC data (a real check-character
  // space) or unproven transport noise this module has no basis to discard;
  // NO_FLAG_CHARACTER / CHARSET_INVALID is the correct, fail-closed answer
  // either way.
  const message = typeof raw === 'string' ? raw : String(raw ?? '');

  // ── The signature, reproducing the pre-001E classifier regex exactly so that
  // no payload changes branch (D6). A payload that fails here is an ordinary
  // literal, NOT a broken HIBC message.
  if (message[0] !== HIBC_FLAG_CHARACTER) return notHibc('NO_FLAG_CHARACTER');
  const candidateLic = message.slice(1, 1 + HIBC_LIC_LENGTH);
  if (!HIBC_LIC_RE.test(candidateLic)) return notHibc('NO_LIC_SIGNATURE');

  // ── Character set. Checked over the WHOLE message before any positional
  // rule, so the refusal never depends on how far a reader got.
  for (const character of message) {
    if (!HIBC_CHARACTER_SET_MEMBERS.has(character)) return refuse('CHARSET_INVALID', candidateLic, null);
  }

  // ── The check character occupies the LAST position. Extracted here so the
  // PCN/UOM split below stays unambiguous; its VALUE is verified against the
  // Modulo-43 span at the very end of this function (EPIC-05-AIDC-001E-R3,
  // see `hibcCheckCharacter` above) — kept in a variable still named
  // `checkCharacterUnverified` because that is exactly its status until then.
  const checkCharacterUnverified = message.slice(-1);
  const body = message.slice(1, message.length - 1);

  // ── EPIC-05-AIDC-001E-R2: the message now splits into an UNBOUNDED number
  // of '/'-delimited segments — primary, an optional secondary structure, and
  // any number of chained supplemental segments after it. `MULTIPLE_SECONDARY_
  // STRUCTURES` (base 001E/R1's blanket refusal for a second '/') is RETIRED —
  // see the module header's EPIC-05-AIDC-001E-R2 UPDATE.
  const segments = body.split(HIBC_SECONDARY_SEPARATOR);
  const primaryBody = segments[0];
  const secondaryBody = segments.length >= 2 ? segments[1] : null;
  const supplementalSegments = segments.length >= 3 ? segments.slice(2) : [];

  // ── Primary data: LIC(4) + PCN(1..18) + UOM(1). The shortest legal primary
  // body is therefore LIC + one PCN character + the UOM digit.
  if (primaryBody.length < HIBC_LIC_LENGTH + 2) return refuse('PRIMARY_TRUNCATED', candidateLic, 'primary');
  const pcn = primaryBody.slice(HIBC_LIC_LENGTH, primaryBody.length - 1);
  const unitOfMeasure = primaryBody.slice(-1);
  if (!HIBC_UNIT_OF_MEASURE_RE.test(unitOfMeasure)) return refuse('UNIT_OF_MEASURE_INVALID', candidateLic, 'primary');
  // A product number of only spaces (space IS an HIBC character) identifies
  // nothing and can never be typed back — the EPIC-05-AIDC-001B FIELD_EMPTY
  // argument, applied to a second syntax. Ordered before the length rule for
  // the same reason 001B ordered it before FIELD_TOO_LONG: a blank run carries
  // no content, however long it is.
  if (pcn.trim().length === 0) return refuse('PCN_EMPTY', candidateLic, 'primary');
  if (pcn.length > HIBC_PCN_MAX_LENGTH) return refuse('PCN_TOO_LONG', candidateLic, 'primary');

  const fields: HibcFields = {
    lic: candidateLic,
    pcn,
    unitOfMeasure,
    secondaryDataIdentifier: null,
    lot: null,
    serial: null,
    expiryDate: null,
    manufactureDate: null,
    quantity: null,
  };

  if (secondaryBody !== null) {
    if (secondaryBody.length === 0) return refuse('SECONDARY_EMPTY', candidateLic, 'secondary');

    // ORDER IS LOAD-BEARING: '$$+' also starts with '$$', and both '$$' and
    // '$+' also start with '$'. The longest, most specific prefix is always
    // tested first, so a dated-serial message can never be mistaken for a
    // dated-lot or a bare lot/serial message.
    if (secondaryBody.startsWith(HIBC_SECONDARY_DATED_SERIAL_PREFIX)) {
      const outcome = decodeHibcDatedSecondary(
        secondaryBody.slice(HIBC_SECONDARY_DATED_SERIAL_PREFIX.length),
        HIBC_SECONDARY_DATED_SERIAL_PREFIX,
        referenceYear,
      );
      if (outcome.status === 'refused') return refuse(outcome.reason, candidateLic, 'secondary');
      fields.secondaryDataIdentifier = outcome.identifier;
      fields.serial = outcome.value;
      if (outcome.status === 'dated') fields.expiryDate = outcome.expiryDate;
    } else if (secondaryBody.startsWith(HIBC_SECONDARY_SERIAL_IDENTIFIER)) {
      const serial = secondaryBody.slice(HIBC_SECONDARY_SERIAL_IDENTIFIER.length);
      if (serial.trim().length === 0) return refuse('FIELD_EMPTY', candidateLic, 'secondary');
      if (serial.length > HIBC_LOT_SERIAL_MAX_LENGTH) return refuse('FIELD_TOO_LONG', candidateLic, 'secondary');
      fields.secondaryDataIdentifier = HIBC_SECONDARY_SERIAL_IDENTIFIER;
      fields.serial = serial;
    } else if (secondaryBody.startsWith(HIBC_SECONDARY_DATED_IDENTIFIER_PREFIX)) {
      const outcome = decodeHibcDatedSecondary(
        secondaryBody.slice(HIBC_SECONDARY_DATED_IDENTIFIER_PREFIX.length),
        HIBC_SECONDARY_DATED_IDENTIFIER_PREFIX,
        referenceYear,
      );
      if (outcome.status === 'refused') return refuse(outcome.reason, candidateLic, 'secondary');
      fields.secondaryDataIdentifier = outcome.identifier;
      fields.lot = outcome.value;
      if (outcome.status === 'dated') fields.expiryDate = outcome.expiryDate;
    } else if (secondaryBody.startsWith(HIBC_SECONDARY_LOT_IDENTIFIER)) {
      const lot = secondaryBody.slice(HIBC_SECONDARY_LOT_IDENTIFIER.length);
      if (lot.trim().length === 0) return refuse('FIELD_EMPTY', candidateLic, 'secondary');
      if (lot.length > HIBC_LOT_SERIAL_MAX_LENGTH) return refuse('FIELD_TOO_LONG', candidateLic, 'secondary');
      fields.secondaryDataIdentifier = HIBC_SECONDARY_LOT_IDENTIFIER;
      fields.lot = lot;
    } else {
      return refuse('SECONDARY_IDENTIFIER_UNSUPPORTED', candidateLic, 'secondary');
    }

    // ── EPIC-05-AIDC-001E-R2: the chained supplemental segments, decoded only
    // once the secondary structure itself decoded cleanly (see rule 6-R2).
    if (supplementalSegments.length > 0) {
      const seenSupplementalKinds = new Set<Exclude<HibcSupplementalOutcome['status'], 'refused'>>();
      for (let i = 0; i < supplementalSegments.length; i++) {
        const outcome = decodeHibcSupplementalSegment(supplementalSegments[i]);
        if (outcome.status === 'refused') return refuse(outcome.reason, candidateLic, 'supplemental');

        if (seenSupplementalKinds.has(outcome.status)) {
          return refuse('SUPPLEMENTAL_DUPLICATE_IDENTIFIER', candidateLic, 'supplemental');
        }
        seenSupplementalKinds.add(outcome.status);

        if (outcome.status === 'quantity') {
          if (i !== supplementalSegments.length - 1) {
            return refuse('QUANTITY_NOT_LAST', candidateLic, 'supplemental');
          }
          // EPIC-05-AIDC-001E-R3, ANSI/HIBC 2.6 §2.3.2.4: /Q is defined for
          // variable-quantity packages, signalled by unit-of-measure '9'.
          if (fields.unitOfMeasure !== HIBC_QUANTITY_REQUIRED_UNIT_OF_MEASURE) {
            return refuse('QUANTITY_UOM_INVALID', candidateLic, 'supplemental');
          }
        }

        switch (outcome.status) {
          case 'manufactureDate':
            fields.manufactureDate = outcome.date;
            break;
          case 'expiryDate':
            if (fields.expiryDate !== null && fields.expiryDate.getTime() !== outcome.date.getTime()) {
              return refuse('EXPIRY_DATE_CONFLICT', candidateLic, 'supplemental');
            }
            fields.expiryDate = outcome.date;
            break;
          case 'serial':
            if (fields.serial !== null && fields.serial !== outcome.value) {
              return refuse('SERIAL_CONFLICT', candidateLic, 'supplemental');
            }
            fields.serial = outcome.value;
            break;
          case 'quantity':
            fields.quantity = outcome.value;
            break;
        }
      }
    }
  }

  // ── EPIC-05-AIDC-001E-R3, ANSI/HIBC 2.6 Appendix B: the FINAL gate, run only
  // once every other structure in the message has already validated cleanly.
  // A structurally decoded payload is NEVER exposed on a checksum mismatch —
  // the whole message refuses, `fields` stays absent, exactly like every
  // other refusal in this module.
  const expectedCheckCharacter = hibcCheckCharacter(message.slice(0, -1));
  if (expectedCheckCharacter !== checkCharacterUnverified) {
    return refuse('CHECK_CHARACTER_INVALID', candidateLic, null);
  }

  return { status: 'decoded', candidateLic, fields, checkCharacter: checkCharacterUnverified };
}
