/**
 * Treatment case number display — the single place the `TD-000125` string is built.
 *
 * `caseNumber` is the clinic-scoped integer assigned by the server (never the row UUID, never editable). It is
 * stored apart from the title; the title is never rewritten to carry it, so the two always stay distinguishable:
 * `TD-000125 · Implant Treatment`. Keep the format in sync with server/src/utils/treatmentCaseNumber.ts.
 */

export const TREATMENT_CASE_NUMBER_PREFIX = 'TD';
const WIDTH = 6;

export interface CaseNumberLike {
  caseNumber?: number | null;
  title?: string | null;
}

/** `TD-000125`, or null when the case has no number (older API payloads / not yet numbered). */
export function formatTreatmentCaseNumber(caseNumber: number | null | undefined): string | null {
  if (typeof caseNumber !== 'number' || !Number.isInteger(caseNumber) || caseNumber <= 0) return null;
  return `${TREATMENT_CASE_NUMBER_PREFIX}-${String(caseNumber).padStart(WIDTH, '0')}`;
}

/** `TD-000125 · Implant Treatment` for plain-text contexts (<option>, titles, exports). Falls back to the bare title. */
export function formatTreatmentCaseLabel(tc: CaseNumberLike | null | undefined): string {
  if (!tc) return '';
  const number = formatTreatmentCaseNumber(tc.caseNumber);
  const title = tc.title ?? '';
  if (!number) return title;
  return title ? `${number} · ${title}` : number;
}

/**
 * Client-side match for lists that filter locally (never used for server-paginated lists, which search on the
 * server). Matches the formatted number, the bare digits, or any zero-stripped form of either.
 */
export function matchesTreatmentCaseNumber(caseNumber: number | null | undefined, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return false;
  const formatted = formatTreatmentCaseNumber(caseNumber);
  if (!formatted) return false;
  const digits = q.replace(/^td-?\s*/, '');
  if (!/^\d+$/.test(digits)) return false;
  return formatted.toLowerCase().includes(q) || String(caseNumber).includes(String(Number(digits)));
}
