// Ported from NoraMedi server/src/services/inventory/transactionHistoryQuery.ts @35fe2b53 — local localDateTimeToSiteDate helper; performedBy sort uses User.name (NoraStock has no first/last name)..
/**
 * transactionHistoryQuery.ts — EPIC-05-UX-CONV-001F. The pure query-shaping
 * layer behind `GET /api/inventory/transactions` (Stok Yönetimi → İşlem
 * Geçmişi): sort whitelist, filter validation, page bounds.
 *
 * It follows the inventory list convention exactly (listQuery.ts):
 * `?limit=&offset=` paging, `?sort=&order=` against a route-declared
 * allow-list, total in `X-Total-Count`, body stays a plain array (so every
 * existing caller keeps working). Nothing here imports Prisma or Express.
 *
 * FILTER WHITELIST: from, to, type, reason, itemId, performedById, search.
 * SORT WHITELIST:   date, item, type, reason, quantity, performedBy.
 * Cost is never sortable or filterable — no cost figure is exposed here.
 *
 * Tenant scoping is NOT done here: the route ANDs these fragments with its
 * own site scope, so a foreign itemId / performedById simply matches
 * nothing rather than leaking or erroring differently.
 */

import { normalizeSearchTerm, type SortSpec } from './listQuery.js';

/**
 * Local copy of NoraMedi utils/zonedDateTimeParts.ts#getZonedDateTimeParts +
 * utils/helpers.ts#localDateTimeToClinicDate (not present in NoraStock's
 * utils/helpers.ts): the UTC instant of a wall-clock date/time in `timeZone`.
 */
function getZonedDateTimeParts(date: Date, timeZone: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    hourCycle: 'h23',
  }).formatToParts(date);
  // Some ICU builds emit "24" for midnight even with h23; hour 24 IS hour 0.
  let hour = Number(parts.find((part) => part.type === 'hour')?.value ?? '0');
  if (hour === 24) hour = 0;
  return {
    year: Number(parts.find((part) => part.type === 'year')?.value ?? '0'),
    month: Number(parts.find((part) => part.type === 'month')?.value ?? '0'),
    day: Number(parts.find((part) => part.type === 'day')?.value ?? '0'),
    hour,
    minute: Number(parts.find((part) => part.type === 'minute')?.value ?? '0'),
  };
}

export const localDateTimeToSiteDate = (date: string, time: string, timeZone: string) => {
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = time.split(':').map(Number);
  const utcGuess = Date.UTC(year, month - 1, day, hour, minute);
  const zonedGuess = getZonedDateTimeParts(new Date(utcGuess), timeZone);
  const zonedGuessUtc = Date.UTC(zonedGuess.year, zonedGuess.month - 1, zonedGuess.day, zonedGuess.hour, zonedGuess.minute);
  const desiredUtc = utcGuess - (zonedGuessUtc - utcGuess);
  return new Date(desiredUtc);
};

export const TX_HISTORY_DEFAULT_LIMIT = 50;
export const TX_HISTORY_MAX_LIMIT = 100;

export const TX_HISTORY_TYPES = ['in', 'out', 'adjustment'] as const;

/** Wire sort keys. Order/direction is applied by resolveSort(). */
export const TX_HISTORY_SORT_KEYS = ['date', 'item', 'type', 'reason', 'quantity', 'performedBy'] as const;

/** Prisma orderBy fragments, kept structural so this module needs no Prisma import. */
export type TxOrderBy = Record<string, unknown>;

export const TX_HISTORY_SORTS: ReadonlyArray<SortSpec<TxOrderBy>> = [
  { key: 'date', build: (o) => [{ createdAt: o }] },
  { key: 'item', build: (o) => [{ item: { name: o } }] },
  { key: 'type', build: (o) => [{ type: o }] },
  { key: 'reason', build: (o) => [{ reason: o }] },
  { key: 'quantity', build: (o) => [{ quantity: o }] },
  { key: 'performedBy', build: (o) => [{ performedBy: { name: o } }] },
];

/** Default: newest first; `id` breaks ties so pages never repeat or skip a row. */
export const TX_HISTORY_DEFAULT_ORDER_BY: TxOrderBy[] = [{ createdAt: 'desc' }, { id: 'desc' }];
export const TX_HISTORY_TIEBREAKER: TxOrderBy = { id: 'desc' };

export class TransactionHistoryFilterError extends Error {
  readonly code = 'INVENTORY_HISTORY_INVALID_FILTER';
  readonly statusCode = 400;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const REASON_PATTERN = /^[a-z_]{1,40}$/;
const MAX_ID_LENGTH = 64;

function scalar(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed === '' ? undefined : trimmed;
}

function nextCalendarDay(day: string): string {
  const [y, m, d] = day.split('-').map(Number);
  const next = new Date(Date.UTC(y, m - 1, d + 1));
  return `${next.getUTCFullYear()}-${String(next.getUTCMonth() + 1).padStart(2, '0')}-${String(next.getUTCDate()).padStart(2, '0')}`;
}

/**
 * Validate the filter query params into a Prisma `where` fragment. Throws
 * TransactionHistoryFilterError (-> 400) for a malformed value; an absent value
 * contributes nothing. `timeZone` is the site's when the scope is a single
 * site (calendar days are site-local), otherwise 'UTC'.
 */
export function buildTransactionHistoryWhere(
  query: Record<string, unknown>,
  timeZone: string,
): Record<string, unknown> {
  const where: Record<string, unknown> = {};

  const from = scalar(query.from);
  const to = scalar(query.to);
  if ((from && !ISO_DATE.test(from)) || (to && !ISO_DATE.test(to))) {
    throw new TransactionHistoryFilterError('`from` and `to` must be YYYY-MM-DD dates');
  }
  const createdAt: { gte?: Date; lt?: Date } = {};
  if (from) createdAt.gte = localDateTimeToSiteDate(from, '00:00', timeZone);
  // `to` is inclusive of the whole day: exclusive bound = next day 00:00.
  if (to) createdAt.lt = localDateTimeToSiteDate(nextCalendarDay(to), '00:00', timeZone);
  if (createdAt.gte && createdAt.lt && !(createdAt.gte.getTime() < createdAt.lt.getTime())) {
    throw new TransactionHistoryFilterError('`from` must not be later than `to`');
  }
  if (createdAt.gte || createdAt.lt) where.createdAt = createdAt;

  const type = scalar(query.type);
  if (type !== undefined) {
    if (!(TX_HISTORY_TYPES as readonly string[]).includes(type)) {
      throw new TransactionHistoryFilterError('`type` must be one of in, out, adjustment');
    }
    where.type = type;
  }

  const reason = scalar(query.reason);
  if (reason !== undefined) {
    if (!REASON_PATTERN.test(reason)) throw new TransactionHistoryFilterError('`reason` is invalid');
    where.reason = reason;
  }

  for (const [param, field] of [['itemId', 'itemId'], ['performedById', 'performedById']] as const) {
    const value = scalar(query[param]);
    if (value === undefined) continue;
    if (value.length > MAX_ID_LENGTH) throw new TransactionHistoryFilterError(`\`${param}\` is invalid`);
    where[field] = value;
  }

  const search = normalizeSearchTerm(query.search);
  if (search) {
    where.OR = [
      { notes: { contains: search, mode: 'insensitive' } },
      { item: { name: { contains: search, mode: 'insensitive' } } },
    ];
  }

  return where;
}
