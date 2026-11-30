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
 * Additive (integration history parity): reasons, ownIntegrationReasons, excludeOwnIntegrationReasons, actorSubject (see
 * buildTransactionHistoryWhere; the own-integration ones need the calling integration's context, else 400).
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
/**
 * The calling integration of a FEDERATED / DELEGATED session (null for native sessions): its `externalSource` and id, and - for
 * `actorSubject` - the NoraStock user its ExternalIdentity of that subject resolves to (null when the subject has none).
 */
export type TransactionHistoryIntegrationContext = { source: string; integrationId: string; actorUserId?: string | null };

const MAX_LIST = 20;
type ReasonEntry = { reason: string; refType: string | null };
function reasonList(raw: unknown, param: string, withRefType: boolean): ReasonEntry[] | undefined {
  const v = scalar(raw);
  if (v === undefined) return undefined;
  const parts = v.split(',').map((x) => x.trim()).filter((x) => x !== '');
  if (parts.length === 0 || parts.length > MAX_LIST) throw new TransactionHistoryFilterError(`\`${param}\` is invalid`);
  return parts.map((part) => {
    const [reason, refType, extra] = part.split(':');
    if (!reason || !REASON_PATTERN.test(reason) || extra !== undefined || (refType !== undefined && (!withRefType || !REASON_PATTERN.test(refType)))) {
      throw new TransactionHistoryFilterError(`\`${param}\` is invalid`);
    }
    return { reason, refType: refType ?? null };
  });
}
const entryWhere = (e: ReasonEntry) => (e.refType ? { reason: e.reason, externalRefType: e.refType } : { reason: e.reason });
/** Rows written by the calling integration (its source; written by it, or by no recorded integration = rows from before the column). */
const ownWhere = (c: TransactionHistoryIntegrationContext) => ({ AND: [{ externalSource: c.source }, { OR: [{ writtenByIntegrationId: null }, { writtenByIntegrationId: c.integrationId }] }] });
/**
 * NOT(own AND (match OR ...)), written positively: Prisma's `NOT` over nullable columns would also drop the NULL rows (native rows have
 * externalSource NULL), so every escape is spelled out.
 */
function notOwnWhere(c: TransactionHistoryIntegrationContext, extra: Array<Record<string, unknown>>): Record<string, unknown> {
  return {
    OR: [
      { externalSource: null },
      { externalSource: { not: c.source } },
      { AND: [{ writtenByIntegrationId: { not: null } }, { writtenByIntegrationId: { not: c.integrationId } }] },
      ...extra,
    ],
  };
}

export function buildTransactionHistoryWhere(
  query: Record<string, unknown>,
  timeZone: string,
  integration: TransactionHistoryIntegrationContext | null = null,
): Record<string, unknown> {
  const where: Record<string, unknown> = {};
  const and: Array<Record<string, unknown>> = [];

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

  // Reason as an INTEGRATED PRODUCT shows it (its own vocabulary for the rows it wrote), additive:
  //   (reason IN reasons AND NOT own-row-matching excludeOwnIntegrationReasons) OR (own row matching ownIntegrationReasons)
  // entries are `reason` or `reason:externalRefType`. "own" = written by the CALLING integration; another integration's rows can match
  // only through the plain `reasons` list, exactly like `reason`.
  const reasons = reasonList(query.reasons, 'reasons', false);
  const ownReasons = reasonList(query.ownIntegrationReasons, 'ownIntegrationReasons', true);
  const excludeOwn = reasonList(query.excludeOwnIntegrationReasons, 'excludeOwnIntegrationReasons', true);
  if (reasons && reason !== undefined) throw new TransactionHistoryFilterError('`reason` and `reasons` are exclusive');
  if ((ownReasons || excludeOwn) && !integration) throw new TransactionHistoryFilterError('integration reason filters need an integration session');
  if (excludeOwn && !reasons && reason === undefined) throw new TransactionHistoryFilterError('`excludeOwnIntegrationReasons` narrows `reasons`');
  if (reasons || ownReasons || excludeOwn) {
    let base: Record<string, unknown> | null = reasons ? { reason: { in: reasons.map((r) => r.reason) } } : reason !== undefined ? { reason } : null;
    delete where.reason;
    if (base && excludeOwn) {
      // NOT any entry: reason differs, or (entry with a ref type) the ref type differs / is absent
      const notAny = { AND: excludeOwn.map((e) => ({ OR: [{ reason: { not: e.reason } }, ...(e.refType ? [{ externalRefType: null }, { externalRefType: { not: e.refType } }] : [])] })) };
      base = { AND: [base, notOwnWhere(integration!, [notAny])] };
    }
    const own = ownReasons ? { AND: [ownWhere(integration!), { OR: ownReasons.map(entryWhere) }] } : null;
    and.push(base && own ? { OR: [base, own] } : (base ?? own)!);
  }

  for (const [param, field] of [['itemId', 'itemId'], ['performedById', 'performedById']] as const) {
    const value = scalar(query[param]);
    if (value === undefined) continue;
    if (value.length > MAX_ID_LENGTH) throw new TransactionHistoryFilterError(`\`${param}\` is invalid`);
    where[field] = value;
  }

  // The human who acted, as the calling integration knows him (its external subject), additive: rows he performed himself - except the
  // calling integration's SERVICE rows, which are attributed to their `act` reference - plus the calling integration's rows written on
  // his behalf (externalActorRef = subject). Another integration's service rows never match through their act reference.
  const actorSubject = scalar(query.actorSubject);
  if (actorSubject !== undefined) {
    if (actorSubject.length > MAX_ID_LENGTH) throw new TransactionHistoryFilterError('`actorSubject` is invalid');
    if (!integration) throw new TransactionHistoryFilterError('`actorSubject` needs an integration session');
    if (where.performedById !== undefined) throw new TransactionHistoryFilterError('`performedById` and `actorSubject` are exclusive');
    const onBehalf = { AND: [ownWhere(integration), { externalActorRef: actorSubject }] };
    const self = integration.actorUserId ? { AND: [{ performedById: integration.actorUserId }, notOwnWhere(integration, [{ externalActorRef: null }])] } : null;
    and.push(self ? { OR: [self, onBehalf] } : onBehalf);
  }

  const search = normalizeSearchTerm(query.search);
  if (search) {
    where.OR = [
      { notes: { contains: search, mode: 'insensitive' } },
      { item: { name: { contains: search, mode: 'insensitive' } } },
    ];
  }

  if (and.length) where.AND = and;
  return where;
}
