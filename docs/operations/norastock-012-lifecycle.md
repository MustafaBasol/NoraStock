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

Verified by test (real PostgreSQL; the absolute-outcome and race suites are in 3.2 / 3.3): identical grants reuse one row; different actor / scopes / sites never share; <180 s remaining, revoked or expired rows are not reused; a past-expiry session is never revived
and its expiry is untouched; a replayed assertion is still refused; tenants are isolated; concurrent identical exchanges produce exactly one session; a stuck advisory lock falls back (after `lock_timeout` 1.5 s) to an independent
session instead of failing the exchange; and an **equivalence matrix**: after each of integration retired, organization closed, tenant link suspended, service identity disabled, service access disabled, signing key retired,
entitlements revoked and organization suspended, the request made with a REUSED token is never more permissive than one made with a freshly issued session (and where the platform refuses a new exchange, the old token is dead too).
Not applicable: "role changes" (SERVICE sessions carry no human role; their authority is the scope set fixed in the session and the link, and a changed scope set means no reuse).
No token, assertion or key is written to logs, metrics or audit: the event metadata holds `sessionId`, `kid`, scopes, site count, `onBehalfOf` (actorRef), IP and the first 120 characters of the user agent.

### 3.1 Durable security trace (decision after the 2026-12-05 review)

The first design left the per-exchange attribution of a REUSED exchange to container logs. That is not durable evidence: the production compose uses Docker `json-file` with `max-size 10m, max-file 5` (about 50 MB per container, no shipping to a central
store, lost on container recreation), which at 5,000 links holds only hours of exchange lines. Docker logs remain a diagnostic aid and are NOT relied on.
The durable, bounded trace is the `OperationalAuditEvent` row of the session: **one row per created session** (`id` = session id: primary-key lookup, no new index), written in the creating transaction and **updated in place by every reuse**:

| Investigation question | Where it is answered |
|---|---|
| which service identity authenticated | `actorUserId` (service user) + `integrationId` |
| which integration / tenant | `integrationId`, `organizationId`, `entityId` (tenant link) |
| which clinic scope | `siteId` (first), `metadata.siteIds` (all asserted sites) and `metadata.scopes` |
| which actor | `metadata.onBehalfOf` (opaque actor reference; reuse requires the identical value, so it holds for every reuse) |
| which signing key | `metadata.kid` |
| when | `createdAt` (creation), `metadata.lastReusedAt` (latest reuse), `metadata.expiresAt` |
| created or reused, how often | the row exists (created); `metadata.reuseCount`; `metadata.fallback = true` when created by the lock-timeout fallback |
| from where | creation `ip` / `userAgent`; `metadata.reuseIps` = at most 5 DISTINCT reuse IPs (bounded) |
| subsequently revoked | `AuthSession.revokedAt` while the session row exists (expiry + 24 h) and, permanently, the protected AuditLog rows of the cause with the number of sessions cut: `integration.link.suspended`, `integration.service_access.disabled`, `platform.integration_key_retired` (each carries `sessionsRevoked`) |
| failed / suspicious / unauthorized exchanges | unchanged: AuditLog `integration.service.token.rejected` (replay, forged signature, bad claims...); policy refusals (suspended link, disabled access, closed organization, unlinked site) are answered 403 without an audit row, as before this release |

Bounded: events grow with SESSIONS, never with exchanges (a reuse is an in-place UPDATE of an existing row: no new row, no AuditLog row; verified: 10 reused exchanges add 0 AuditLog rows). No token, assertion, key or credential is stored (tested: no JWT-shaped string, no
secret/password/refresh words). Retention of the trace is the raw-event retention (section 5); after it only the daily counters remain. The per-day `integration.service.session.reused` counter and the structured log line remain as cheap cross-checks.
Cost: one extra single-row UPDATE per reuse (WAL, latency and HOT ratio measured in section 7.7).

### 3.2 Absolute authorization (real HTTP, real tokens)

`serviceAuthorizationAbsolute.test.ts` (17 tests, PostgreSQL) does not compare reused with new tokens; it pins the absolute outcome of the canonical contract for tokens issued before the change (the first token and the reuse-path token of one session), a token issued after it, reads (`GET /items`, `GET /movements`) and mutations
(`POST /consume`, `POST /reversals`), and proves a refused mutation changes no stock, ledger, idempotency, audit, reservation or outbox row. Results (previously issued / newly issued; other clinic of the same organization; standalone organization):

| State | New exchange | Old token read / write | Other clinic | Standalone org |
|---|---|---|---|---|
| integration retired (client DISABLED) or not ACTIVE | 401 | 401 / 401 | cut (same integration) | cut (same integration) |
| organization CLOSED | 403 ORGANIZATION_CLOSED | 403 / 403 | cut (organization-wide) | works |
| organization SUSPENDED | 200 | **200 / 423 ORGANIZATION_SUSPENDED** (contract: reads open, writes park-and-retry) | reads 200, writes 423 | works |
| entitlement revoked (`inventory` disabled) | 200 (the exchange does not consult entitlements) | 403 MODULE_NOT_ENTITLED on both read endpoints and writes (token is unusable) | cut | works |
| tenant link suspended / service access disabled | 403 TENANT_SUSPENDED / SERVICE_ACCESS_DISABLED | 403 / 403 | cut | works |
| service identity deactivated | 403 SERVICE_USER_DISABLED | 401 / 401 | cut (identity is per integration x organization) | works |
| signing key retired (rotation) | 401 for the retired kid; the new kid works with a NEW session | 401 / 401 | cut | cut (same key) |
| explicit session revocation | 200 with a NEW session | 401 / 401 | cut for that link | works |
| clinic suspended by NoraMedi (remote state) | 403 SITE_SUSPENDED when asserted | 403 / 403 for that clinic; `/movements` drops it | **works** | works |
| clinic unlinked | 403 SITE_NOT_LINKED | 403 / 403 for that clinic | works | works |
| clinic inactive (`Site.isActive = false`) | 200 | 200 / **423 SITE_INACTIVE** for that clinic | works | works |
| expired or cleaned-up session | n/a | 401 / 401 | n/a | n/a |

No blanket rule was added: the outcomes above ARE the existing semantics (nothing in `src/` changed for this). Finding: no authorization defect was found. Observation (not a defect): an exchange for an organization whose `inventory` entitlement is revoked still mints a session; every request made with it is refused (403), so no access results, but one session row per 15 min per link is created until the entitlement returns; the entitlement check could be added to the exchange as a future refinement.

### 3.3 Races and the lock-timeout fallback

`serviceSessionRaces.test.ts` (18 tests): 16 exchanges (reuse path included) racing each of organization CLOSED / SUSPENDED, entitlement revocation, service identity deactivation, signing key retirement and service access disabled: after the change commits, EVERY token obtained (before, during or after) is refused with the contract code, refused writes
change nothing and no interleaving ever produced a 5xx; reuse racing explicit revocation: a token works exactly when its session row is not revoked, a new exchange never lands on a revoked row; cleanup racing validation: a live session survives two concurrent cleanup runs over 3,000 aged rows and answers 200, an expired-beyond-grace token is only ever 401.
**Fallback**: the advisory lock is held by another connection, the exchange passes all its checks, the state then changes WHILE it waits (the wait is deterministic: 1.5 s lock timeout), and the fallback session is created after the change: its token is refused exactly like any other (organization CLOSED, SUSPENDED, entitlement, access disabled, key retired, identity disabled).
A fallback session carries exactly the verified grants (tenant link, sites, scopes, `kid`, actor), the normal 15-minute expiry (never extended; the access token never outlives it), is marked `fallback: true` in its event and counted in `norastock_service_token_exchanges_total{outcome="session_fallback"}`, its assertion stays single-use (replay refused 401 ASSERTION_REPLAYED), and it cannot reach another organization's clinic (403).
Bounded: N exchanges blocked on the lock create at most N sessions (12 -> 12, none failed, all finished in < 15 s) and they drain through the normal cleanup. This is the pre-reuse behaviour (one session per exchange) and it only occurs while the lock is contended; the existing per-IP rejected-call limiter is unchanged (it counts 401s, not successes).

### 3.4 Known limits of the trace and of the fallback (review follow-up)

- **Transitional untraced reuse.** The durable per-session trace (3.1) is the `OperationalAuditEvent` row written when a session is CREATED and updated in place by every reuse. A SERVICE session that was created BEFORE this version was deployed has no such row: a
  reuse of it still works and is still counted (the per-day rollup counter `integration.service.session.reused` and the structured log line), but the in-place `UPDATE ... WHERE id = <session>` matches no row, so no per-session `reuseCount` / `lastReusedAt` / `reuseIps` exist for it.
  The window closes by itself: such a session lives at most the normal SERVICE session lifetime (15 minutes, never extended) after the deploy, and every session created afterwards carries its row. Investigations of that first quarter hour after the deploy must use the rollup counter and the logs.
- **The lock-timeout fallback is not only about the advisory lock.** The fallback (an independent create instead of a failed exchange) fires on PostgreSQL `55P03` (lock timeout) and on Prisma `P2028` / `P2034` (interactive-transaction timeout / write conflict). `P2028` also occurs when the
  connection pool is exhausted (the transaction cannot start within `maxWait`), i.e. under general database pressure, not just under contention on one `userId|tenantLinkId|kid` key. In that situation every blocked exchange creates its own session (the pre-reuse behaviour), which adds load
  exactly when the database is already struggling; the sessions are valid, bounded by 15 minutes, drained by the normal cleanup and carry `fallback: true`. The only limiter on that path is the existing per-IP rejected-call limiter, which counts 401s, not successes: it does not bound how many
  successful fallback exchanges a legitimate caller makes. Watch `norastock_service_token_exchanges_total{outcome="session_fallback"}`; a sustained non-zero rate means pool exhaustion or lock contention to investigate, not a normal state.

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
| `SERVICE_SESSION_RETENTION_HOURS` | 24 (grace; accepted by the owner as the provisional technical period) | must exceed the access-token TTL |
| `DELEGATED_SESSION_CLEANUP_MODE` / `_RETENTION_HOURS` | dev/test `on`; **production `dry-run`**; 24 | independent third switch (section 6); `off` refused in production; deletion needs the owner's explicit `on` |
| `SERVICE_SESSION_REUSE` / `_MIN_REMAINING_SECONDS` | `on` / 180 | `off` restores one session per exchange (rollback switch) |
| `OPERATIONAL_AUDIT_RETENTION_MODE` | dev/test `on`; **production `dry-run`** | deletion is irreversible, so production never enables it implicitly; `off` refused; `on` requires an explicit `OPERATIONAL_AUDIT_RETENTION_DAYS` |
| `OPERATIONAL_AUDIT_RETENTION_DAYS` | 14 (technical default, not approved) | must be set explicitly for `on` in production |
| `OPERATIONAL_AUDIT_ROLLUP_RETENTION_DAYS` | 730 | |
| `RETENTION_BATCH_SIZE` / `_MAX_BATCHES_PER_RUN` / `_INTERVAL_MS` / `_LEASE_SECONDS` | 1000 / 20 / 300000 / 900 | not increased: measured headroom is 12x at 5,000 links (section 7.2) |
| `RETENTION_LOCK_TIMEOUT_MS` / `RETENTION_STATEMENT_TIMEOUT_MS` | 2000 / 30000 | per batch; a timed-out batch rolls back completely (section 7.7) |

Session cleanup, DELEGATED cleanup and operational-audit deletion are three independent switches (tested in every combination): the first is a mandatory technical hygiene job over data with no evidentiary value; the others delete data that carries a user id / ip / actor reference and are `dry-run` in production until approved.
**Provisional status (owner, 2026-12-05):** 24 h session grace is accepted as the provisional technical period; raw operational events 14 days and rollups 730 days remain PROVISIONAL, are not legally approved retention periods, and production audit deletion stays `dry-run` until separately authorized. Dry-run provably deletes nothing
(events, rollups, run ledger, AuditLog) and still records the run with the count it WOULD delete (`retentionModes.test.ts`, 4 tests).

Technical, contractual and security implications of the provisional values: (a) technical - they bound the tables (section 7); shortening raw events to 7 days halves the largest table at 5,000 links; (b) contractual - a customer contract or DPA may demand a longer (or shorter) access-evidence period: unknown, owner/counsel to confirm; the protected AuditLog (rejections, revocations, identity creation, all business evidence) is not subject to this job; (c) security - the per-session trace
(section 3.1) means an investigation can answer "who/which key/which clinic/from where/how often" for 14 days at session granularity, and per-day counts for 730 days; older questions about a specific reuse cannot be answered. Not claimed: legal or regulatory compliance.

### Justification of the provisional durations (technical reasoning, NOT legal advice)

- **Grace 24 h**: 96x the 15-minute session lifetime; keeps just-expired and revoked session rows queryable for a day of incident triage while bounding the table to ~2 days of rows (measured, section 7). NoraMedi keeps `AuthSession` 90 days because it holds human refresh-token-theft evidence; SERVICE sessions have no refresh token and no human subject, so that reasoning does not carry over.
- **Raw events 14 days**: the events contain IP, user agent and `onBehalfOf` (an external actor reference), i.e. potentially personal data. NoraMedi's closest precedent for telemetry-grade access data is 14 days (`sensitiveAccessDays`, floor 7); its evidence-grade data is 90-365 days. 14 days keeps a two-week investigation window for key-compromise questions while minimizing identifiable data.
- **Rollups 730 days**: no actor, no IP, no user agent; only counts per day/organization/integration/action. Allows 2-year volume and anomaly trend analysis (a sudden jump in reuse of a key). Negligible size (section 7).
- What is **retained**: protected audit (unchanged), rollups, run ledger (90-day prune), live sessions. **Deleted**: expired SERVICE sessions after the grace, raw events after the retention. **Aggregated**: events -> daily counts. Actors are identifiable only in raw events (and in logs) for the raw period; after that only per-integration/per-organization counts remain. Investigations that remain possible after the period: "how many sessions/reuses did integration X make for organization Y on day D", key-compromise windows via the protected key/revocation audit; not possible: who (which actor reference) or from which IP.
- **Legal / contractual approval**: required before enabling production deletion and before relying on the periods in a customer/KVKK document. Configurability is not compliance. Decisions needed from the owner (and counsel where applicable): (1) the raw event period (14 days proposed; the 5000-link size in section 7 favours 7), (2) the rollup period, (3) acceptance that per-exchange attribution of a REUSED exchange exists only in container logs and the daily counter, (4) whether any customer contract requires longer retention of integration access evidence, (5) the log retention period of the NoraStock API container.

## 6. DELEGATED (and other) sessions

Inspected facts: a DELEGATED session is created per server-side human token exchange (15 min), is never refreshable (its refresh token is never returned; `rotateRefreshToken` refuses the kind; no `RefreshTokenTombstone` is ever written for it), has no foreign keys pointing at it, carries `integrationId` and `assertionKid` but no tenant link; replay prevention lives in
`IntegrationReplayGuard` (own purge by expiry); and **every** DELEGATED exchange already writes a protected, append-only AuditLog row (`integration.token.exchange`), so the session row holds no evidence of its own beyond a day of triage. Staging has 126 rows, 0 in the last 24 h.
Decision: **implemented, narrowly**: the same engine, a separate job (`delegated-session-cleanup`), separate mode and grace, predicate `kind = 'DELEGATED' AND integrationId IS NOT NULL AND expiresAt < now - grace`. Production default is `dry-run` (the rows carry a user id, ip and user agent): it observes and records what it would delete; the owner enables `DELEGATED_SESSION_CLEANUP_MODE=on` after the same 7-day observation.
Tested (`delegatedSessionCleanup.test.ts`, 6 tests + config tests): only expired-beyond-grace DELEGATED rows go; live, in-grace, PASSWORD, FEDERATED, unbound DELEGATED and SERVICE rows survive; the SERVICE job never touches DELEGATED rows and vice versa; AuditLog, replay guard, tombstones, identities and users are unchanged; a deleted/expired token is only ever 401 while live ones keep working; dry-run, bounded runs, run ledger and metrics (`norastock_delegated_session_cleanup_backlog`).
Token REUSE is deliberately NOT implemented for DELEGATED (a human session has per-user role and request context). PASSWORD / FEDERATED retention stays out of scope: `rotateRefreshToken` revokes every session of a user when a revoked session's refresh token is replayed, so revoked rows are theft evidence and need their own policy (follow-up; 15 rows in staging).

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

Multi-day soak; production hardware; contention at 1,000+ links (see 7.5 for 225); PITR/WAL archive volume on the real host (WAL numbers above are PostgreSQL generation, not archive).

### 7.5b Cleanup under real lock and statement timeouts [measured, real PostgreSQL 16, `retentionTimeouts.test.ts`, 6 tests]

An ACCESS EXCLUSIVE lock held on `AuthSession` by another connection makes the batch fail at `lock_timeout` (2 s default; the test lowers it to 300 ms): the batch transaction rolls back completely (row count unchanged, no rollup written, no event lost), the `RetentionJobRun` row ends `FAILED` with `error = Class:code` only (no SQL, no data), the lease is released, and the NEXT run after the lock is gone deletes the rows and writes exactly one rollup increment (no duplicate; sum of rollups equals deleted events).
A row lock on a rollup row blocks the operational-audit batch the same way. A deliberately slow delete (trigger with `pg_sleep`) hits `statement_timeout` (200 ms in the test, 30 s default) with the same rollback/status/lease outcome. A `RUNNING` row whose lease expired is taken over by the next run; concurrent rollup upserts add up (no lost update). Batch sizes were NOT increased.

### 7.6 `/metrics` at 5,000 links [measured, synthetic, workstation Docker, PostgreSQL 16]

Dataset: 960,007 live SERVICE sessions + 7.2 M events (steady state), then +1.44 M expired sessions (a stalled cleanup: 1.92 M eligible rows, 2.4 M sessions, 8.64 M events, 5.1 GB). Findings:
- Before the change the session gauge was ONE full index scan over all SERVICE rows: 368 ms average, 833 ms max in PostgreSQL (3 parallel workers) with the backlog, and it grows with the table exactly when cleanup stalls. The backlog gauge on a non-ordered LIMIT used a sequential scan (up to 543 ms).
- Changed (`retentionMetrics.ts`): live count = index range of the last 15 minutes (1 ms), oldest expired = first index entry (0.3 ms), expired count CAPPED at 100,000 (136 ms, index-only, 387 buffers), all on `AuthSession_kind_expiresAt_idx`; relation sizes are catalog lookups (1.9 ms); events: 50-100 ms; the capped counts are explicit: `norastock_retention_backlog_capped{queue="service_session_expired"|"service_session"|"delegated_session"|"operational_audit"}` is 1 when the figure is a lower bound.
- Latency of one cold scrape (all queries, 15 samples): before 502 ms p50 / 869 ms p95 (steady state), 867 / 1,274 ms (large backlog); after 270 / 625 ms (steady) and 255 / 783 ms (large backlog). Cached scrape (15 s in-process cache): 0.002-0.005 ms, 0 database transactions over 500 scrapes. 40 parallel cold scrapes: one shared computation (5-39 database transactions in total, at most 3 backends), wall 193-274 ms.
- CPU: the PostgreSQL container averaged 20 % of one core over the sampled collections with brief peaks of 130-157 % (parallel workers of the remaining exact counts) while 40 collections were forced back to back; at the real cadence (one collection per 15 s per scrape interval) this is well below 1 % of a core. Connections: at most 3 concurrent backends.
- Decision: no further change needed; the remaining cost is an index-bounded 100-150 ms query once per cache window. `/metrics` stays authenticated (Bearer, unchanged; tested). No high-cardinality label was added (queue and outcome only).

### 7.7 Cost of the per-session trace update on reuse [measured, 5,000 synthetic links, 7.2 M events, one clean run]

Correction of an earlier draft of this section: at the 5-minute cadence one link makes 288 exchanges/day = 96 creations + **192 reuses**, so reuses per day are 43,200 (225 links), 192,000 (1,000) and 960,000 (5,000); an earlier figure of 1/3 of that was wrong and is withdrawn.
Method (`bench-r.ts`, disposable PostgreSQL 16, 8 concurrent workers, the production SQL of the reuse path: rollup upsert + event UPDATE in one transaction, 24 simulated 5-minute cycles = 1,667 creations and 3,333 reuses per cycle, a CHECKPOINT every cycle = worst-case full-page-image load of a 5-minute checkpoint_timeout; one earlier run that overlapped with another process was discarded and is kept only as `-INVALID-`):

| Variant (2 simulated hours, 40,008 creations, 75,015 reuses) | WAL total | trace-attributable WAL | HOT ratio (events) | tx latency p50 / p95 / p99 | lock waiters |
|---|---|---|---|---|---|
| D insert only (no reuse) | 308.7 MB | - | - | - | 0 |
| E reuse with rollup upsert only (no event UPDATE) | 306.1 MB | ~0 (rollup upsert is 100 % HOT) | - | 7.5 / 21.8 / 31.9 ms | 0 |
| **A current: + event UPDATE, fillfactor 100** | **496.0 MB** | **~190 MB = 2.5 KB per reuse** | 69.7 % | 12.5 / 36.7 / 50.6 ms | 0 |
| B event table fillfactor 80 | 443.3 MB | ~137 MB = 1.8 KB per reuse | 81.1 % | 13.9 / 36.6 / 50.3 ms | 0 |
| C fillfactor 100, no explicit checkpoints | 271.0 MB | (no matching insert-only control) | 71.5 % | 12.9 / 33.4 / 43.0 ms | 0 |

Throughput 485 reuse transactions/s at 8 workers (the real peak need is 3,333 per 5 minutes = 11/s). Event heap +40 MB and indexes +4.4 MB per simulated 2 h (of which the creations account for about 13 MB heap): the UPDATE rewrites a row in the same recently filled pages; dead versions were 34,038 at the end (autovacuum did not yet run in the 2.5 minutes of the run); one VACUUM left 0 dead tuples and the table size stable (4,447 MB heap + 695 MB indexes for 7.2 M + 40 k rows). No lock waits were observed in 1,414 samples (rollup rows are per organization, so they are not contended).

Extrapolation to a full day (288 cycles = x12 of the 24-cycle window; 225 and 1,000 links scale linearly) for the TRACE UPDATE alone with a 5-minute checkpoint: **225 links about 0.11 GB/day, 1,000 links about 0.49 GB/day, 5,000 links about 2.4 GB/day** (fillfactor 80: 0.08 / 0.35 / 1.8 GB/day). For comparison one day of cleanup WAL is 0.007 / 0.13-0.16 / 0.64 GB (section 7.2) and the event INSERTs themselves are the largest single WAL consumer in the lifecycle (this run: about 3.7 GB/day at 5,000 links, dominated by full-page images of the random-UUID primary key index after each checkpoint; the same inserts existed before this change). With 7 days of WAL archive the trace update adds about 0.8 / 3.4 / 17 GB to the backup/PITR volume at 225 / 1,000 / 5,000 links.
Decision: the current implementation is **accepted for the approved production sizing** (hundreds of links): latency and contention are negligible and the increment is below one day of cleanup WAL at 1,000 links. **No fillfactor, partitioning or other tuning was applied**: fillfactor 80 would save only about 28 % of the trace WAL for about 25 % more table size, which is not justified by this evidence. Re-evaluate with real production figures (WAL archive growth per day, `pg_stat_user_tables` HOT ratio of `OperationalAuditEvent`) after the 7-day observation; the levers, in order, are: a longer checkpoint interval (fewer full-page images), fillfactor 80-90 on `OperationalAuditEvent`, recording only the first reuse of a session (halves the updates).

## 8. Metrics and alerts

`/metrics` (private network, `Authorization: Bearer $METRICS_TOKEN`, refused otherwise; tested) adds, all DB-derived and cached 15 s: `norastock_service_sessions{state=live|expired}`, `norastock_service_sessions_oldest_expired_age_seconds`,
`norastock_service_session_cleanup_backlog` and `norastock_delegated_session_cleanup_backlog` (both capped 100,000; `norastock_retention_backlog_cap` states the cap and `norastock_retention_backlog_capped{queue=service_session|delegated_session|operational_audit}` is 1 when a gauge is a LOWER BOUND, 0 when exact), `norastock_operational_audit_events_created{window=1h|24h}`, `norastock_operational_audit_oldest_age_seconds`, `norastock_operational_audit_backlog`,
`norastock_relation_bytes{relation,part}`, `norastock_relation_tuples{relation,state}`, `norastock_retention_last_success_timestamp_seconds{job}`, `norastock_retention_failed_runs_24h{job}`, `norastock_retention_interrupted_runs_24h{job}`,
`norastock_retention_rows_deleted_1h{job}`, `norastock_retention_metrics_up`, plus in-process `norastock_service_token_exchanges_total{outcome=session_created|session_reused|session_fallback}` and service-request counters.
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

Local, disposable PostgreSQL 16, final coordinated cycle of 2026-12-05 on the tree that contains the restore fence, the cross-system verify gate and the review fixes (one run per step, never concurrent):
- typecheck clean; unit suite 69 files / 2,060 tests passed;
- full DB suite (`--project db`): 79 files = 78 passed + 1 skipped (`noramediMigration`, 33 tests, needs the NoraMedi checkout); 940 tests = 907 passed / 33 skipped / **0 failed**;
- `noramediMigration` (the 33 normally skipped tests): run separately with the NoraMedi consolidated worktree mounted as `NORAMEDI_REPO` and the export executed as the minimum-grant role `norastock_export_ro`: 33 passed / 0 failed (the test support now applies NoraMedi's `export-role.sql`, because the effective-privilege preflight correctly refuses a superuser source).
Earlier in the same phase one DB test failed (`serviceSessionLifecycle` expected two OK retention runs; a third job now records a run): the expectation was corrected and the file re-run (37/37) before the final full run.
New suites of this phase: absolute authorization 17, races 18, retention timeouts 6, retention modes 4, DELEGATED cleanup 6, restore fence 39 + hardening 22 + verify 18 (DB), recovery-fence unit 58.
Fresh and upgrade migration produce an identical schema (the migration did not change after the earlier comparison).
Measured: `/metrics` at 5,000 links (7.6), reuse-trace WAL at 5,000 links (7.7), real lock/statement timeouts (7.5b).

NOT done / limits: hosted CI; staging deployment (frozen); real-host reboot rehearsal (G8) and the firewall/docker-restart rehearsal on the real host; benchmarks are workstation-Docker and synthetic (not real exchanges); no multi-day soak; retention periods remain provisional and are not legally approved (section 5); fence limits are listed in `restore-fence.md` section 6.
