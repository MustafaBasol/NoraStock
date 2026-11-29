/**
 * dateRangePresets.ts — EPIC-05-UX-CONV-002. Pure calendar arithmetic behind
 * the inventory reports' date-range control.
 *
 * ── WHY THIS IS ITS OWN PURE MODULE ──────────────────────────────────────
 * "Bu Ay" has to mean the same 31 days on the Consumption Report and on Cost
 * & Profitability, and it has to survive a refresh, a bookmark and a
 * timezone. That is calendar logic, not view logic, so it lives where it can
 * be tested exhaustively without rendering anything (the same reasoning
 * stockNavigation.ts and custodyStateMachine.ts already follow here).
 *
 * ── THE TIMEZONE CONTRACT, AND THE BUG IT AVOIDS ─────────────────────────
 * Every function here works on and returns `YYYY-MM-DD` CALENDAR DAY strings
 * and never an instant. The backend
 * (services/inventory/consumptionCostReport.ts#resolveReportWindow, and now
 * routes/treatmentCosting.ts#parseBoundary) turns those days into UTC
 * boundaries IN THE CLINIC'S OWN TIMEZONE, which is the only place that
 * conversion can be done correctly — the browser does not know the clinic's
 * timezone, and the clinic's timezone is not necessarily the user's.
 *
 * So the wrong thing to do, and the thing this module exists to prevent, is
 * `new Date().toISOString().slice(0, 10)`. For a user in Istanbul at 01:30
 * that yields YESTERDAY, because toISOString() renders UTC. Every day string
 * here is built from the LOCAL calendar fields (`getFullYear`/`getMonth`/
 * `getDate`), which is the calendar the user is actually looking at, and is
 * then reinterpreted in the clinic's timezone server-side.
 *
 * `to` is always INCLUSIVE of its own day, matching both backends.
 */

export type DateRange = { from: string; to: string };

export const DATE_RANGE_PRESETS = [
  'thisMonth',
  'previousMonth',
  'last30Days',
  'last90Days',
  'thisYear',
] as const;

export type DateRangePreset = (typeof DATE_RANGE_PRESETS)[number];

/** `YYYY-MM-DD` for a Date, read from its LOCAL calendar fields — never UTC. */
export function toDayString(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

/** Parse `YYYY-MM-DD` into a LOCAL-midnight Date. Returns null for anything else. */
export function fromDayString(day: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) return null;
  const [, y, m, d] = match;
  const date = new Date(Number(y), Number(m) - 1, Number(d));
  // Reject a well-formed but non-existent day (2026-02-30 rolls over to
  // March 2 in the Date constructor, which would silently shift a range).
  return toDayString(date) === day ? date : null;
}

/** Whole days between two day strings, inclusive of both ends. 0 when unparseable. */
export function inclusiveDayCount(range: DateRange): number {
  const from = fromDayString(range.from);
  const to = fromDayString(range.to);
  if (!from || !to) return 0;
  // Compared through UTC of the same calendar fields so a DST transition
  // inside the range cannot make a day 23 or 25 hours long here.
  const a = Date.UTC(from.getFullYear(), from.getMonth(), from.getDate());
  const b = Date.UTC(to.getFullYear(), to.getMonth(), to.getDate());
  if (b < a) return 0;
  return Math.round((b - a) / 86_400_000) + 1;
}

/**
 * Resolve a preset against a reference "today".
 *
 * `now` is injectable so every case is testable at a fixed instant — a test
 * that resolved against the real clock would pass on the 15th and fail on
 * the 1st.
 */
export function resolvePreset(preset: DateRangePreset, now: Date = new Date()): DateRange {
  const year = now.getFullYear();
  const month = now.getMonth();
  const today = toDayString(now);

  switch (preset) {
    case 'thisMonth':
      // Ends TODAY, not at the end of the month: a report cannot cover days
      // that have not happened, and padding the range with future days makes
      // every trend chart end in a run of misleading zeros.
      return { from: toDayString(new Date(year, month, 1)), to: today };

    case 'previousMonth': {
      // Day 0 of month M is the last day of M-1 — no month-length table, and
      // correct across a February in a leap year.
      const start = new Date(year, month - 1, 1);
      const end = new Date(year, month, 0);
      return { from: toDayString(start), to: toDayString(end) };
    }

    case 'last30Days':
      // 30 days INCLUDING today, so the window is exactly 30 days long
      // (offset 29, not 30) — the off-by-one that otherwise makes "son 30
      // gün" quietly mean 31.
      return { from: toDayString(addDays(now, -29)), to: today };

    case 'last90Days':
      return { from: toDayString(addDays(now, -89)), to: today };

    case 'thisYear':
      return { from: toDayString(new Date(year, 0, 1)), to: today };
  }
}

/** Local-calendar day arithmetic; month/year rollover handled by Date itself. */
export function addDays(date: Date, days: number): Date {
  const next = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  next.setDate(next.getDate() + days);
  return next;
}

/**
 * Which preset (if any) a range currently equals, so the control can light
 * up the active chip after a refresh or a shared link — the state lives in
 * the URL as two dates, never as a preset name, so the range remains
 * unambiguous even when "this month" has since rolled over.
 */
export function matchPreset(range: DateRange, now: Date = new Date()): DateRangePreset | null {
  for (const preset of DATE_RANGE_PRESETS) {
    const candidate = resolvePreset(preset, now);
    if (candidate.from === range.from && candidate.to === range.to) return preset;
  }
  return null;
}

/**
 * Clamp a user-entered range into something a report can actually run.
 *
 * Returns the range unchanged when it is already valid. An inverted range
 * (from after to) is corrected by swapping rather than rejected — a user
 * mid-edit has typed one of the two ends and should not be shown an error
 * for a state they are about to leave.
 */
export function normalizeRange(range: DateRange): DateRange {
  const from = fromDayString(range.from);
  const to = fromDayString(range.to);
  if (!from || !to) return range;
  return from.getTime() > to.getTime() ? { from: range.to, to: range.from } : range;
}
