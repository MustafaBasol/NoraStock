// Ported from NoraMedi server/src/services/reportExport/formulaSafety.ts @35fe2b53 — verbatim.
/**
 * formulaSafety.ts — spreadsheet formula-injection neutralization (US-07.3-P1,
 * trigger set widened by F3-SEC-007 / source finding F51-SEC-019).
 *
 * OWASP CSV/Excel formula-injection: a text cell whose value begins with
 * `=`, `+`, `-`, or `@` can be interpreted as a formula by spreadsheet
 * software when the file is opened, letting attacker-controlled text (e.g. a
 * filter value or a joined label) execute a formula on the recipient's
 * machine. Neutralized by prefixing such values with a leading apostrophe,
 * which forces every spreadsheet application to render the cell as literal
 * text instead of evaluating it.
 *
 * Only applied to TEXT cells. Numeric/currency/date/datetime/boolean columns
 * are never routed through this — they stay real numeric/date/boolean cell
 * values, so a legitimate negative number (e.g. -150) must never be turned
 * into a string just because it starts with "-".
 *
 * ── Why `value[0]` alone is not enough (F3-SEC-007) ───────────────────────
 * Checking only character 0 leaves a whole bypass class open, because several
 * spreadsheet import paths skip leading whitespace and then evaluate what
 * follows. All of these reach a formula context despite not *starting* with a
 * trigger character: a leading ordinary space, TAB, CR, LF or NBSP followed
 * by `=1+1`. The NBSP case matters most because it is invisible in every UI
 * that displays the stored value.
 *
 * A raw leading TAB / CR / LF is additionally suspicious on its own merit,
 * without any trigger character following it, because those same import paths
 * treat a leading control character as the start of a formula context.
 *
 * Locale-dependent FULL-WIDTH initiators (U+FF1D, U+FF0B, U+FF0D, U+FF20) are
 * included in the trigger set as well: full-width/IME input is normalized to
 * its half-width equivalent in a formula context, and no legitimate value in
 * this product (patient/practitioner names, treatment titles, phones,
 * currency/method/status tokens) begins with one, so covering them costs
 * nothing in output fidelity.
 *
 * ── What is deliberately NOT treated as dangerous ─────────────────────────
 * A leading space (or NBSP, TAB, …) is only meaningful when a trigger
 * character follows it. " Ayse", "   " (whitespace only), "" and any text
 * that merely CONTAINS "=" ("a=b") are all returned byte-identical.
 * Whitespace by itself is never neutralized, so ordinary values that happen
 * to be padded are not corrupted.
 *
 * A value that already carries the neutralizing apostrophe is left alone, so
 * neutralization is idempotent and can never double-prefix.
 *
 * ── Single contract ───────────────────────────────────────────────────────
 * This module is the ONE spreadsheet formula-safety contract in the
 * repository. Its consumers must not restate the trigger list:
 *   - services/reportExport/xlsxBuilder.ts  (TEXT columns)
 *   - services/reportExport/pdfBuilder.ts   (TEXT columns)
 *   - services/reports/revenueCsvExport.ts  (TEXT columns, F3-SEC-007)
 *   - services/migration/reports/formulaGuard.ts — the migration-report guard,
 *     which imports the character sets below and adds only the wrapper it
 *     needs (accepts `unknown`, escapes whole rows). Before F3-SEC-007 it
 *     carried its own stricter copy of these rules; the two are now one
 *     implementation so they cannot drift apart again.
 */

/**
 * The characters a spreadsheet reads as "a formula starts here".
 *
 * Exported so a test (or a stricter caller) can enumerate them rather than
 * restate them — a test that hard-codes its own copy stops testing the
 * contract the moment the contract is extended.
 */
export const FORMULA_TRIGGER_CHARS: readonly string[] = [
  // ASCII
  '=',
  '+',
  '-',
  '@',
  // Full-width (locale-dependent formula initiators)
  '＝', // ＝
  '＋', // ＋
  '－', // －
  '＠', // ＠
];

/**
 * Characters skipped before looking for a trigger character.
 *
 * Beyond ordinary space: TAB / CR / LF / VT / FF, plus NBSP (U+00A0), the
 * ideographic space (U+3000) and the zero-width marks BOM (U+FEFF) and ZWSP
 * (U+200B). The invisible ones matter most: a value that renders as
 * `=cmd|...` behind an unseen leading NBSP looks harmless everywhere it is
 * displayed. `String.prototype.trim()` is not used here because it does NOT
 * remove U+200B.
 */
export const LEADING_SKIP_CHARS: ReadonlySet<string> = new Set([
  ' ',
  '\t',
  '\r',
  '\n',
  '\v',
  '\f',
  ' ', // NBSP
  '　', // ideographic space
  '﻿', // BOM / zero-width no-break space
  '​', // zero-width space
]);

/**
 * Raw control characters that make a value suspicious by themselves, without
 * any trigger character following them.
 */
export const LEADING_CONTROL_CHARS: ReadonlySet<string> = new Set(['\t', '\r', '\n']);

/** The neutralizing prefix. */
export const FORMULA_NEUTRALIZING_PREFIX = "'";

export function isFormulaInjectionCandidate(value: string): boolean {
  if (typeof value !== 'string' || value.length === 0) return false;

  // Already neutralized — re-prefixing would double the apostrophe and corrupt
  // the rendered value.
  if (value[0] === FORMULA_NEUTRALIZING_PREFIX) return false;

  // A leading raw control character is neutralized on its own merit.
  if (LEADING_CONTROL_CHARS.has(value[0])) return true;

  // Skip leading whitespace/invisible marks, then look for a trigger. A value
  // that is entirely whitespace falls out of the loop and is NOT a candidate.
  let index = 0;
  while (index < value.length && LEADING_SKIP_CHARS.has(value[index])) index += 1;
  if (index >= value.length) return false;

  return FORMULA_TRIGGER_CHARS.includes(value[index]);
}

export function neutralizeFormulaInjection(value: string): string {
  if (isFormulaInjectionCandidate(value)) {
    return `${FORMULA_NEUTRALIZING_PREFIX}${value}`;
  }
  return value;
}
