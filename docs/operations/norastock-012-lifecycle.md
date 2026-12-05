# NORASTOCK-012: service-session lifecycle and operational audit retention

Status: implemented and verified **locally** (disposable PostgreSQL 16 in Docker). Hosted CI has NOT run on this change. Nothing here is deployed to staging or production.
Production start remains blocked by the other open gates in `production-cohosting-feasibility-tr.md` section 12.3 (real-host reboot rehearsal G8, firewall on the real host, certificate rotation) and by the owner decisions in section 5.

## 1. Problem

Integration SERVICE sessions (`AuthSession.kind = 'SERVICE'`, 15 minutes, not refreshable) were created on every token exchange and never deleted, and every exchange also wrote a protected `AuditLog` row
(`integration.service.token.exchange`). At 225 links on a 5-minute cadence that is 288 sessions + 288 audit rows per link per day, unbounded. Staging measured 340,100 SERVICE rows
(114,601 in the last 24 h) and ~340k legacy exchange audit rows.

## 2. Architecture (all inside NoraStock; no NoraMedi change)

| Piece | What it does |
|---|---|
| `issueServiceSession` (`src/auth/sessions.ts`) | Find-or-create under a transaction-scoped advisory lock keyed by `userId|tenantLinkId|kid`. Reuses a live session only when the contract in section 3 holds; otherwise creates one session + one `OperationalAuditEvent` in the same transaction. |
| `OperationalAuditEvent` | One row per CREATED session (action `integration.service.session.established`). Raw, short-lived (section 5). |
| `OperationalAuditRollup` | Per UTC day, per organization, per integration, per action counter. Receives (a) events folded in by retention and (b) the live `integration.service.session.reused` counter (one upsert per reuse, no row per call). Carries no actor, IP or user agent. |
| `RetentionJobRun` | Run ledger and lease row (`RUNNING` / `OK` / `FAILED` / `INTERRUPTED`), heartbeat, counts, sanitized error (class + code only). |
| `cleanupServiceSessions` (`src/retention/serviceSessionCleanup.ts`) | Deletes expired-beyond-grace SERVICE sessions in bounded batches. |
| `retainOperationalAudit` (`src/retention/operationalAudit.ts`) | Folds events older than the raw retention into the rollup and deletes them in ONE statement (atomic), then prunes old rollups and old run-ledger rows. |
| `runRetention` + worker loop | Every `RETENTION_INTERVAL_MS` (5 min) the worker runs both jobs independently; one failing never blocks the other. CLI: `tsx scripts/ops/retention.ts [--dry-run] [--max-batches N]`. |

### Cleanup eligibility (exact predicate)

`kind = 'SERVICE' AND integrationId IS NOT NULL AND tenantLinkId IS NOT NULL AND expiresAt < now() - SERVICE_SESSION_RETENTION_HOURS`

It therefore never touches: PASSWORD / FEDERATED / DELEGATED sessions, live sessions, sessions still inside the grace period, rows without service binding, other tenants' live rows. Revocation does not
make a row eligible earlier (a revoked row waits for expiry + grace, so revocation evidence stays queryable for the grace period). Replay evidence (`IntegrationReplayGuard`) and the protected `AuditLog`
are separate tables and are never touched by this job. Because the grace (24 h) is strictly longer than the access-token lifetime, **a token can never outlive its deleted row**, and an expired or
revoked token can never become valid again: the session row is the authority (`authenticate()` loads it on every request); a missing row is `SESSION_INVALID`.

### Bounds, scheduling, recovery

- Batch `RETENTION_BATCH_SIZE` (1000) rows, at most `RETENTION_MAX_BATCHES_PER_RUN` (20) batches per run = 20,000 rows per run, one run per 5 minutes (5.76 M rows/day capacity).
- Each batch is its own transaction: `SELECT ... ORDER BY expiresAt LIMIT n FOR UPDATE SKIP LOCKED`, `lock_timeout` 2 s, `statement_timeout` 30 s. Rows locked by anything else are skipped, never waited on.
- Lease: `pg_try_advisory_xact_lock` plus a `RUNNING` row. A second worker/CLI run gets "skipped". A `RUNNING` row whose heartbeat is older than `RETENTION_LEASE_SECONDS` (900) is marked `INTERRUPTED` and the next run takes over. `finishRun`/`heartbeat` only update rows that are still `RUNNING`.
- A crash between batches loses nothing: every batch is committed and idempotent; the next run continues from the oldest eligible row.
- Failure of a batch rolls that batch back, records `FAILED` with `ErrorName:code` only (driver messages can carry statement text), and rethrows.
- Dry-run counts and records the run but deletes and rolls up nothing.

## 3. Token / session reuse security contract

A live session is reused by an exchange ONLY if all of the following hold; otherwise a new session is created:

1. the assertion was fully verified first (signature, `kid` ACTIVE, replay guard, link ACTIVE, `serviceAccessEnabled`, sites, entitlement, scope intersection): reuse comes after, never instead of, any check;
2. same service user, integration, tenant link, signing key id (`assertionKid`), `actorRef` (equality incl. NULL), identical site set and identical scope set (compared as canonical sets, stored arrays are never re-sorted);
3. not revoked, and at least `SERVICE_SESSION_REUSE_MIN_REMAINING_SECONDS` (180) remain.

Expiry is never extended; the access token TTL is `min(ACCESS_TOKEN_TTL_SECONDS, remaining session lifetime)`, so no token outlives its session. Authority is re-evaluated per request: `authenticate()` loads the session and rejects
revoked/expired/inactive-user sessions, an integration that is not ACTIVE, and a signing key that is not ACTIVE; the integration route checks the tenant link status, `serviceAccessEnabled`, organization CLOSED/SUSPENDED and site state.
Revoking sessions (link suspension, service access off, key retirement) kills every token ever minted from that session, reused or not.

Verified by test (real PostgreSQL): identical grants reuse one row; different actor / scopes / sites never share; <180 s remaining, revoked or expired rows are not reused; a past-expiry session is never revived
and its expiry is untouched; a replayed assertion is still refused; tenants are isolated; concurrent identical exchanges produce exactly one session; a stuck advisory lock falls back (after `lock_timeout` 1.5 s) to an independent
session instead of failing the exchange; and an **equivalence matrix**: after each of integration retired, organization closed, tenant link suspended, service identity disabled, service access disabled, signing key retired,
entitlements revoked and organization suspended, the request made with a REUSED token is never more permissive than one made with a freshly issued session (and where the platform refuses a new exchange, the old token is dead too).
Not applicable: "role changes" (SERVICE sessions carry no human role; their authority is the scope set fixed in the session and the link, and a changed scope set means no reuse).
No token, assertion or key is written to logs, metrics or audit: the event metadata holds `sessionId`, `kid`, scopes, site count, `onBehalfOf` (actorRef), IP and the first 120 characters of the user agent.

Traceability of a reuse: a reuse writes no raw row. It increments the per-day `integration.service.session.reused` rollup counter and the process logs one structured line (`evt: integration.service.token.exchange`,
integration, organization, `kid`, `sessionId`, `reused`, IP; no token) per exchange. Container log retention therefore defines how long per-exchange attribution exists. **Owner sign-off required** (section 5).

## 4. Audit classification and eligibility

| Class | Examples | Where | Retention |
|---|---|---|---|
| PROTECTED | security failures / rejected exchanges, suspicious exchanges, authorization denials and changes, revocation evidence, inventory, custody, financial, migration, privacy, legal, `integration.service.identity.created` | append-only `AuditLog` (trigger `ns_reject_ledger_mutation`) | never deleted by this feature; only the tenant purge can remove them (existing, bypass GUC unchanged) |
| OPERATIONAL | `integration.service.session.established` (session creation) | `OperationalAuditEvent` | raw `OPERATIONAL_AUDIT_RETENTION_DAYS`, then folded into daily rollups |
| COUNTER | `integration.service.session.reused` | `OperationalAuditRollup` | `OPERATIONAL_AUDIT_ROLLUP_RETENTION_DAYS` |

A new action is OPERATIONAL only if it is written by `OperationalAuditEvent.create` in code; there is no pattern-based classification and nothing is reclassified at runtime. The rollup key is `(UTC day, organization, integration, action)` and the fold-and-delete is
one SQL statement (CTE), idempotent (late arrivals add to the existing day) and tenant-isolated. The legacy ~340k `integration.service.token.exchange` rows in staging are PROTECTED history and are left untouched
(no deletion, no trigger disabling, no migration of them, no bypass).

## 5. Retention configuration and owner decisions

| Setting | Default | Production behaviour |
|---|---|---|
| `SERVICE_SESSION_CLEANUP_MODE` | `on` | mandatory; `off` is refused at startup; `dry-run` allowed for rollout (worker logs a warning) |
| `SERVICE_SESSION_RETENTION_HOURS` | 24 (grace) | must exceed the access-token TTL |
| `SERVICE_SESSION_REUSE` / `_MIN_REMAINING_SECONDS` | `on` / 180 | `off` restores one session per exchange (rollback switch) |
| `OPERATIONAL_AUDIT_RETENTION_MODE` | dev/test `on`; **production `dry-run`** | deletion is irreversible, so production never enables it implicitly; `off` refused; `on` requires an explicit `OPERATIONAL_AUDIT_RETENTION_DAYS` |
| `OPERATIONAL_AUDIT_RETENTION_DAYS` | 14 (technical default, not approved) | must be set explicitly for `on` in production |
| `OPERATIONAL_AUDIT_ROLLUP_RETENTION_DAYS` | 730 | |
| `RETENTION_BATCH_SIZE` / `_MAX_BATCHES_PER_RUN` / `_INTERVAL_MS` / `_LEASE_SECONDS` | 1000 / 20 / 300000 / 900 | |

Session cleanup and operational-audit deletion are separate switches: the first is a mandatory technical hygiene job over data with no evidentiary value; the second deletes audit data and needs an approved period.

### Justification of the provisional durations (technical reasoning, NOT legal advice)

- **Grace 24 h**: 96x the 15-minute session lifetime; keeps just-expired and revoked session rows queryable for a day of incident triage while bounding the table to ~2 days of rows (measured, section 7). NoraMedi keeps `AuthSession` 90 days because it holds human refresh-token-theft evidence; SERVICE sessions have no refresh token and no human subject, so that reasoning does not carry over.
- **Raw events 14 days**: the events contain IP, user agent and `onBehalfOf` (an external actor reference), i.e. potentially personal data. NoraMedi's closest precedent for telemetry-grade access data is 14 days (`sensitiveAccessDays`, floor 7); its evidence-grade data is 90-365 days. 14 days keeps a two-week investigation window for key-compromise questions while minimizing identifiable data.
- **Rollups 730 days**: no actor, no IP, no user agent; only counts per day/organization/integration/action. Allows 2-year volume and anomaly trend analysis (a sudden jump in reuse of a key). Negligible size (section 7).
- What is **retained**: protected audit (unchanged), rollups, run ledger (90-day prune), live sessions. **Deleted**: expired SERVICE sessions after the grace, raw events after the retention. **Aggregated**: events -> daily counts. Actors are identifiable only in raw events (and in logs) for the raw period; after that only per-integration/per-organization counts remain. Investigations that remain possible after the period: "how many sessions/reuses did integration X make for organization Y on day D", key-compromise windows via the protected key/revocation audit; not possible: who (which actor reference) or from which IP.
- **Legal / contractual approval**: required before enabling production deletion and before relying on the periods in a customer/KVKK document. Configurability is not compliance. Decisions needed from the owner (and counsel where applicable): (1) the raw event period (14 days proposed; the 5000-link size in section 7 favours 7), (2) the rollup period, (3) acceptance that per-exchange attribution of a REUSED exchange exists only in container logs and the daily counter, (4) whether any customer contract requires longer retention of integration access evidence, (5) the log retention period of the NoraStock API container.

## 6. DELEGATED (and other) sessions

DELEGATED sessions come from human-driven token exchange (15 min, not refreshable, FK-free like SERVICE). Staging: 126 rows total, 0 in the last 24 h; expected growth at standalone scale is small and bounded by human activity, not by a
5-minute machine cadence. Their refresh token is never exposed, so the same eligibility predicate would be safe, but the benefit is negligible, so **they are not cleaned by this release** (decision: do not widen the job without a measured need;
a separate follow-up task can add `kind = 'DELEGATED'` to the same predicate, with tests). Reuse is NOT applied to DELEGATED (a human session has per-user role and per-request context). PASSWORD/FEDERATED sessions need revoked-row retention for refresh-token theft
detection (`rotateRefreshToken` revokes all sessions when a revoked session's token is replayed), so they require their own policy (follow-up, owner decision); 15 rows in staging today.

## 7. Growth measurements

All numbers are from PostgreSQL 16 in Docker on the developer workstation (not production hardware; absolute latencies are indicative). Labels: **[measured]** real code path / real engine; **[synthetic]** rows generated directly in SQL with the production
schema and indexes (population and cleanup behaviour are real, the exchange path is not); **[extrapolated]** arithmetic from measurements.

Per link per day: old = 288 sessions + 288 AuditLog rows (5-minute cadence). New = 96 sessions + 96 events (15-minute session, reuse for the exchanges inside it) [model, matches bench A: 225 sessions for 4 cycles of 225 exchanges].

### 7.1 Real exchanges, 225 links, 4 cycles, concurrency 2 [measured]

| | exchange p50 / p95 / p99 (ms) | WAL per exchange | sessions after 4 cycles | exchange AuditLog rows |
|---|---|---|---|---|
| old 2fddc57 | 21-27 / 25-47 / 27-59 | ~2.7 KB (4.3 KB first) | 900 | 900 |
| new, reuse path (cycles 2-4) | 26-29 / 34-47 / 35-57 | 0.7-1.0 KB | 225 | 0 (225 events, 1 per session) |
| new, forced create each time (worst case, no reuse) | 28-31 / 36-39 / 41-44 | ~2.4-2.6 KB | 900 | 0 (900 events) |

The reuse path costs a few ms more at p50 (advisory lock + counter upsert) and writes about a third of the WAL; the create path is no more expensive than the old path. DB connections peak stayed at 3 (pool of the test process).

### 7.2 Steady-state population and cleanup, new code [synthetic]

| Links | rows/day (sessions = events) | AuthSession (2 days, grace) | OperationalAuditEvent (15 days) | cleanup rows/s sessions / events | WAL for one day of cleanup | runs to drain 1 day backlog (20k/run) |
|---|---|---|---|---|---|---|
| 225 | 21,600 | 30 MB / 43,200 rows | 189 MB / 324,000 rows | 35.6k / 48.2k | 2.4 + 4.5 MB | 2 (10 min) |
| 1,000 | 96,000 | 133 MB / 192,000 | 841 MB / 1.44 M | 30.7-40.0k / 26.0-30.1k | 52.7 + 74-102 MB | 5 (25 min) |
| 5,000 | 480,000 | 661 MB / 960,007 | 4.2 GB / 7.2 M | 28.8k / 19.9k | 264.5 + 373.7 MB | 24 (2 h) |

Per run: avg 300-690 ms, max 878 ms (1000-row batches); capacity headroom over the daily need 266x / 60x / 12x. Rollup correctness: sum of rollup counts equals deleted events in every run (21,602 = 21,602; 96,053 = 96,053; 481,836 = 481,836).
Old model for one day [synthetic]: 225 links 87 MB, 1,000 links 388 MB, 5,000 links 1.94 GB **per day, unbounded** (AuditLog + AuthSession, heap + indexes), i.e. the new steady state at 1,000 links (~0.97 GB, dominated by 14 days of raw events) equals ~2.5 days of the old growth and then stops growing.
Rollup at 730 days [extrapolated]: ~1 row per (org, integration, action) per day; ~164k rows at 225 links, ~3.65 M at 5,000, still small next to the raw table; measure before enabling at 5,000 links.

### 7.3 Autovacuum and space reuse [measured at 1,000 links]

Without storage parameters, after deleting 96,053 events autovacuum had NOT run (default threshold 20% of 1.44 M rows = 288k dead tuples), leaving all dead rows in place. The migration therefore sets `autovacuum_vacuum_scale_factor = 0.02` on `AuthSession` and `OperationalAuditEvent`
(and fillfactor 70 on the in-place-updated rollup). With it, autovacuum ran within seconds of the deletes (dead tuples 0), and the next day's inserts reused the freed space: heap size unchanged (703.1 MB -> 703.1 MB events, 88.2 -> 88.7 MB sessions), index growth 138 -> 141 MB.
No `VACUUM FULL` is used or needed; if index bloat becomes visible in `norastock_relation_bytes{part="indexes"}`, a planned `REINDEX CONCURRENTLY` is the tool, not a routine job.

### 7.5 Live exchanges while cleanup runs [measured, 225 links, concurrency 2]

Cycle 3 ran session cleanup and audit retention back-to-back (far harsher than the 5-minute cadence) against a 100,000-row backlog of each kind; 80,000 rows were deleted/rolled up inside that one 3.6 s cycle. Exchange latency p50/p95/p99 (ms): neighbouring cycles 24.7 / 31.3 / 34.5 and 25.8 / 34.3 / 38.1;
during cleanup 32.2 / 41.6 / 44.8 (about +7 ms p50, +10 ms p95). No session waited on a lock (sampled every 100 ms, maximum lock waiters 0), no exchange failed, connection count rose from 3 to 4 (the cleanup's own). WAL per exchange in that cycle is inflated by the cleanup's own WAL (43 KB attributed).

### 7.4 Not measured

Multi-day soak; production hardware; contention at 1,000+ links (see 7.5 for 225); PITR/WAL archive volume on the real host (WAL numbers above are PostgreSQL generation, not archive); the cost of `/metrics` queries at 5,000 links (bounded by design: 15 s in-process cache, index-bounded or catalog queries, backlog count capped at 100,000).

## 8. Metrics and alerts

`/metrics` (private network, `Authorization: Bearer $METRICS_TOKEN`, refused otherwise; tested) adds, all DB-derived and cached 15 s: `norastock_service_sessions{state=live|expired}`, `norastock_service_sessions_oldest_expired_age_seconds`,
`norastock_service_session_cleanup_backlog` (capped 100,000), `norastock_operational_audit_events_created{window=1h|24h}`, `norastock_operational_audit_oldest_age_seconds`, `norastock_operational_audit_backlog`,
`norastock_relation_bytes{relation,part}`, `norastock_relation_tuples{relation,state}`, `norastock_retention_last_success_timestamp_seconds{job}`, `norastock_retention_failed_runs_24h{job}`, `norastock_retention_interrupted_runs_24h{job}`,
`norastock_retention_rows_deleted_1h{job}`, `norastock_retention_metrics_up`, plus in-process `norastock_service_token_exchanges_total{outcome=session_created|session_reused|...}` and service-request counters.
Label values are fixed names (relations, jobs, states, outcomes, windows); never ids, tenants, IPs or tokens (tested).

Suggested alerts: cleanup backlog > 40,000 for 30 min; oldest expired age > grace + 2 h; no successful run for 30 min (`time() - last_success`); failed runs 24 h > 0; interrupted runs repeating; dead tuples of `AuthSession`/`OperationalAuditEvent` > 20% of live; relation bytes growing > 1.5x the 7-day trend; `norastock_retention_metrics_up == 0`; and a running mode of `dry-run` more than 14 days in production (worker logs a warning at start).

## 9. Production enablement, rollback, recovery

1. Deploy (migration `20261216100000_service_session_lifecycle` is additive: one index, three tables, storage parameters; no existing trigger, ledger or row is touched). Defaults: cleanup `on`, reuse `on`, audit deletion `dry-run`.
2. Observe at least 7 days: run ledger, backlog, relation sizes, dry-run counts of operational events. Obtain the owner decisions in section 5.
3. Enable audit deletion: set `OPERATIONAL_AUDIT_RETENTION_MODE=on` and `OPERATIONAL_AUDIT_RETENTION_DAYS=<approved>`; restart worker. The first real run is bounded (20,000 rows/run), so a large backlog drains over several runs.
4. Rollback levers (fastest first): `SERVICE_SESSION_REUSE=off` (back to one session per exchange; events still written); `OPERATIONAL_AUDIT_RETENTION_MODE=dry-run` (stops deletion); application rollback to the previous release (the new tables are ignored by it, but it writes one AuditLog row per exchange again and nothing cleans up: growth resumes, so keep this short). Dropping the three tables and the index is the schema rollback, after the application rollback. Deleted rows are not restorable except from backup.
5. Recovery: a crashed or killed worker leaves a `RUNNING` row that is taken over after `RETENTION_LEASE_SECONDS`; re-running is always safe. A backup restored to an older point re-introduces rows that the job removes again on its next runs (the predicates are timestamp based and idempotent).

Backup/PITR impact: deletes and rollups generate WAL (section 7.2: a day of cleanup at 1,000 links ~130-160 MB); deleted rows remain in earlier backups and WAL archives until those expire, so the effective deletion horizon is retention + backup retention; document that in any privacy notice. Total database growth stops being linear (section 7.2); the feasibility estimate in section 3 of `production-cohosting-feasibility-tr.md` should be re-based on these numbers at the real link count.
The private-only production architecture and the approved 8 GB VPS sizing are unchanged (no new service, one extra periodic job in the existing worker; memory use is bounded by the 1000-row batches).

## 10. Verification status and limitations

Local, disposable PostgreSQL 16: lifecycle DB test file (37 tests incl. the revocation matrix, SKIP LOCKED, atomic rollback, `/metrics` protection); full NoraStock DB suite and unit suite (see the final report for the latest counts); fresh and upgrade migration produce an identical schema (pg_dump comparison; 1,000 pre-existing session rows preserved); the retention SQL and metrics run under a least-privilege application role (non-superuser, DML only, no DDL); backup/restore with per-table fingerprints identical, append-only trigger and storage parameters preserved, `prisma migrate status` up to date on the restored database; API image and web build.
NOT done / limits: hosted CI; staging deployment (frozen); real-host reboot rehearsal (G8) and firewall on the real host; benchmarks are workstation-Docker, partly synthetic, and 1,000/5,000-link figures are not from real exchanges; no multi-day soak; legal/contract review of the periods is outstanding.
