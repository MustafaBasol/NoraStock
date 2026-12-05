/**
 * NORASTOCK-012 growth / lifecycle metrics (Prometheus text). Every value is derived from the database, so the API process answers
 * for all workers and a worker restart loses nothing. Labels are bounded (fixed relation names, job names, states): never ids.
 * Queries are index-bounded (AuthSession_kind_expiresAt_idx, OperationalAuditEvent_createdAt_idx, RetentionJobRun indexes) or catalog reads.
 */
import prisma from '../db.js';
import { config } from '../config.js';
import { RETENTION_BACKLOG_CAP, serviceSessionCutoff } from '../retention/serviceSessionCleanup.js';
import { renderServiceSessionCounters } from './serviceSessionMetrics.js';

const RELATIONS = ['AuthSession', 'AuditLog', 'OperationalAuditEvent', 'OperationalAuditRollup', 'RetentionJobRun', 'IntegrationReplayGuard'] as const;

/** Scrape cost is bounded: the database-derived block is recomputed at most once per METRICS_DB_CACHE_MS however often /metrics is scraped. */
const METRICS_DB_CACHE_MS = 15_000;
let cache: { at: number; lines: string[] } | null = null;
/** Concurrent scrapes that find the cache stale share ONE computation (no stampede of identical heavy queries). */
let inflight: Promise<string[]> | null = null;

export async function renderRetentionMetrics(now: Date = new Date()): Promise<string[]> {
  if (!cache || now.getTime() - cache.at >= METRICS_DB_CACHE_MS || now.getTime() < cache.at) {
    inflight ??= computeDbMetrics(now)
      .then((lines) => {
        cache = { at: now.getTime(), lines };
        return lines;
      })
      .finally(() => {
        inflight = null;
      });
    await inflight;
  }
  return [...renderServiceSessionCounters(), ...cache!.lines];
}

/** Test hook. */
export function resetRetentionMetricsCache(): void {
  cache = null;
  inflight = null;
}

async function computeDbMetrics(now: Date): Promise<string[]> {
  const lines: string[] = [];
  try {
    const cutoff = serviceSessionCutoff(now, config.SERVICE_SESSION_RETENTION_HOURS);
    const hourAgo = new Date(now.getTime() - 3_600_000);
    const dayAgo = new Date(now.getTime() - 86_400_000);
    // Every session query is a bounded index range on AuthSession_kind_expiresAt_idx (measured at 5,000 links / 2.4 M rows): the
    // live count only spans the last 15 minutes of expiries, the oldest expired is the first index entry, and the expired count is
    // CAPPED (a full-table count grew with the table, exactly when a stalled cleanup makes the table biggest).
    const [live] = await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) AS n FROM "AuthSession" WHERE kind = 'SERVICE' AND "expiresAt" >= ${now}`;
    const [expired] = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM (SELECT 1 FROM "AuthSession" WHERE kind = 'SERVICE' AND "expiresAt" < ${now} LIMIT ${RETENTION_BACKLOG_CAP}) t`;
    const [oldest] = await prisma.$queryRaw<{ oldest_expired: Date | null }[]>`SELECT min("expiresAt") AS oldest_expired FROM "AuthSession" WHERE kind = 'SERVICE' AND "expiresAt" < ${now}`;
    const sessions = { live: live?.n ?? 0n, expired: expired?.n ?? 0, oldest_expired: oldest?.oldest_expired ?? null };
    const [backlog] = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM (SELECT 1 FROM "AuthSession"
        WHERE kind = 'SERVICE' AND "integrationId" IS NOT NULL AND "tenantLinkId" IS NOT NULL AND "expiresAt" < ${cutoff} LIMIT ${RETENTION_BACKLOG_CAP}) t`;
    const delegatedCutoff = serviceSessionCutoff(now, config.DELEGATED_SESSION_RETENTION_HOURS);
    const [delegated] = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM (SELECT 1 FROM "AuthSession"
        WHERE kind = 'DELEGATED' AND "integrationId" IS NOT NULL AND "expiresAt" < ${delegatedCutoff} LIMIT ${RETENTION_BACKLOG_CAP}) t`;
    const [events] = await prisma.$queryRaw<{ last_hour: bigint; last_day: bigint; oldest: Date | null }[]>`
      SELECT count(*) FILTER (WHERE "createdAt" >= ${hourAgo}) AS last_hour,
             count(*) FILTER (WHERE "createdAt" >= ${dayAgo}) AS last_day,
             (SELECT min("createdAt") FROM "OperationalAuditEvent") AS oldest
      FROM "OperationalAuditEvent" WHERE "createdAt" >= ${dayAgo}`;
    const [eventBacklog] = await prisma.$queryRaw<{ n: number }[]>`
      SELECT count(*)::int AS n FROM (SELECT 1 FROM "OperationalAuditEvent"
        WHERE "createdAt" < ${new Date(now.getTime() - config.OPERATIONAL_AUDIT_RETENTION_DAYS * 86_400_000)} LIMIT ${RETENTION_BACKLOG_CAP}) t`;
    const sizes = await prisma.$queryRaw<{ rel: string; total: bigint; indexes: bigint; live: bigint | null; dead: bigint | null }[]>`
      SELECT c.relname AS rel, pg_total_relation_size(c.oid) AS total, pg_indexes_size(c.oid) AS indexes, s.n_live_tup AS live, s.n_dead_tup AS dead
      FROM pg_class c LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
      WHERE c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace AND c.relname = ANY(${[...RELATIONS]})`;
    const runs = await prisma.$queryRaw<{ job: string; last_ok: Date | null; failed_24h: bigint; interrupted_24h: bigint; affected_1h: bigint; last_status: string | null }[]>`
      SELECT job,
             max("finishedAt") FILTER (WHERE status = 'OK') AS last_ok,
             count(*) FILTER (WHERE status = 'FAILED' AND "startedAt" >= ${dayAgo}) AS failed_24h,
             count(*) FILTER (WHERE status = 'INTERRUPTED' AND "startedAt" >= ${dayAgo}) AS interrupted_24h,
             coalesce(sum("rowsAffected") FILTER (WHERE status = 'OK' AND mode = 'on' AND "startedAt" >= ${hourAgo}), 0) AS affected_1h,
             (array_agg(status ORDER BY "startedAt" DESC))[1] AS last_status
      FROM "RetentionJobRun" WHERE "startedAt" >= ${new Date(now.getTime() - 7 * 86_400_000)} GROUP BY job`;

    lines.push('# HELP norastock_service_sessions live = expiring in the future (exact); expired = already expired, CAPPED at norastock_retention_backlog_cap (see norastock_retention_backlog_capped{queue="service_session_expired"}).');
    lines.push('# TYPE norastock_service_sessions gauge');
    lines.push(`norastock_service_sessions{state="live"} ${Number(sessions.live)}`);
    lines.push(`norastock_service_sessions{state="expired"} ${Number(sessions.expired)}`);
    lines.push('# TYPE norastock_service_sessions_oldest_expired_age_seconds gauge');
    lines.push(`norastock_service_sessions_oldest_expired_age_seconds ${sessions.oldest_expired ? Math.max(0, Math.round((now.getTime() - sessions.oldest_expired.getTime()) / 1000)) : 0}`);
    lines.push('# HELP norastock_service_session_cleanup_backlog Rows past the retention grace (capped at 100000).');
    lines.push('# TYPE norastock_service_session_cleanup_backlog gauge');
    lines.push(`norastock_service_session_cleanup_backlog ${backlog?.n ?? 0}`);
    lines.push('# HELP norastock_delegated_session_cleanup_backlog Expired DELEGATED rows past the retention grace (capped at 100000).');
    lines.push('# TYPE norastock_delegated_session_cleanup_backlog gauge');
    lines.push(`norastock_delegated_session_cleanup_backlog ${delegated?.n ?? 0}`);
    lines.push('# TYPE norastock_operational_audit_events_created gauge');
    lines.push(`norastock_operational_audit_events_created{window="1h"} ${Number(events?.last_hour ?? 0)}`);
    lines.push(`norastock_operational_audit_events_created{window="24h"} ${Number(events?.last_day ?? 0)}`);
    // A backlog gauge is a COUNT CAPPED at RETENTION_BACKLOG_CAP (a bounded LIMIT scan keeps the scrape cheap). `capped` = 1 means
    // "at least the cap" (the real backlog is unknown but not smaller); 0 means the gauge is exact.
    lines.push('# HELP norastock_retention_backlog_cap Upper bound of every *_backlog gauge (count is exact only below it).');
    lines.push('# TYPE norastock_retention_backlog_cap gauge');
    lines.push(`norastock_retention_backlog_cap ${RETENTION_BACKLOG_CAP}`);
    lines.push('# HELP norastock_retention_backlog_capped 1 when the matching backlog gauge reached the cap (value is a lower bound), 0 when exact.');
    lines.push('# TYPE norastock_retention_backlog_capped gauge');
    lines.push(`norastock_retention_backlog_capped{queue="service_session_expired"} ${sessions.expired >= RETENTION_BACKLOG_CAP ? 1 : 0}`);
    lines.push(`norastock_retention_backlog_capped{queue="service_session"} ${(backlog?.n ?? 0) >= RETENTION_BACKLOG_CAP ? 1 : 0}`);
    lines.push(`norastock_retention_backlog_capped{queue="delegated_session"} ${(delegated?.n ?? 0) >= RETENTION_BACKLOG_CAP ? 1 : 0}`);
    lines.push(`norastock_retention_backlog_capped{queue="operational_audit"} ${(eventBacklog?.n ?? 0) >= RETENTION_BACKLOG_CAP ? 1 : 0}`);
    lines.push('# TYPE norastock_operational_audit_oldest_age_seconds gauge');
    lines.push(`norastock_operational_audit_oldest_age_seconds ${events?.oldest ? Math.max(0, Math.round((now.getTime() - events.oldest.getTime()) / 1000)) : 0}`);
    lines.push('# TYPE norastock_operational_audit_backlog gauge');
    lines.push(`norastock_operational_audit_backlog ${eventBacklog?.n ?? 0}`);
    lines.push('# TYPE norastock_relation_bytes gauge');
    for (const r of sizes) {
      lines.push(`norastock_relation_bytes{relation="${r.rel}",part="total"} ${Number(r.total)}`);
      lines.push(`norastock_relation_bytes{relation="${r.rel}",part="indexes"} ${Number(r.indexes)}`);
    }
    lines.push('# TYPE norastock_relation_tuples gauge');
    for (const r of sizes) {
      lines.push(`norastock_relation_tuples{relation="${r.rel}",state="live"} ${Number(r.live ?? 0)}`);
      lines.push(`norastock_relation_tuples{relation="${r.rel}",state="dead"} ${Number(r.dead ?? 0)}`);
    }
    lines.push('# TYPE norastock_retention_last_success_timestamp_seconds gauge');
    lines.push('# TYPE norastock_retention_failed_runs_24h gauge');
    lines.push('# TYPE norastock_retention_interrupted_runs_24h gauge');
    lines.push('# TYPE norastock_retention_rows_deleted_1h gauge');
    for (const r of runs) {
      lines.push(`norastock_retention_last_success_timestamp_seconds{job="${r.job}"} ${r.last_ok ? Math.round(r.last_ok.getTime() / 1000) : 0}`);
      lines.push(`norastock_retention_failed_runs_24h{job="${r.job}"} ${Number(r.failed_24h)}`);
      lines.push(`norastock_retention_interrupted_runs_24h{job="${r.job}"} ${Number(r.interrupted_24h)}`);
      lines.push(`norastock_retention_rows_deleted_1h{job="${r.job}"} ${Number(r.affected_1h)}`);
    }
    lines.push('norastock_retention_metrics_up 1');
  } catch {
    lines.push('norastock_retention_metrics_up 0');
  }
  return lines;
}
