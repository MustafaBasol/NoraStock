# NORASTOCK-012: seven-day production dry-run observation procedure

Status: PREPARED, NOT EXECUTED. Run it only after the owner separately authorizes the production deployment of the NORASTOCK-012 release. Nothing in this document deletes data: in this phase
`OPERATIONAL_AUDIT_RETENTION_MODE` and `DELEGATED_SESSION_CLEANUP_MODE` are `dry-run` (the production defaults); only the mandatory expired SERVICE session cleanup (`SERVICE_SESSION_CLEANUP_MODE=on`, default) deletes rows, and only rows that expired more than 24 h ago.

## 0. Preconditions

- Release deployed with the production defaults: leave `OPERATIONAL_AUDIT_RETENTION_MODE`, `OPERATIONAL_AUDIT_RETENTION_DAYS`, `DELEGATED_SESSION_CLEANUP_MODE` EMPTY in `prod.env`. The worker logs a one-time warning that retention is not fully enabled: expected during the observation.
- A fresh `pg_dump` / base backup exists and the restore drill of the same release passed (`docs/operations/backup-restore.md`).
- `/metrics` is scraped (private network, Bearer token) or the commands below are run by an operator on the host.
- Record the start time and the baseline row counts (section 1).

## 1. Baseline (day 0), read-only SQL against the NoraStock database

```sql
SELECT 'AuthSession SERVICE'   AS rel, count(*) FROM "AuthSession" WHERE kind = 'SERVICE'
UNION ALL SELECT 'AuthSession DELEGATED', count(*) FROM "AuthSession" WHERE kind = 'DELEGATED'
UNION ALL SELECT 'OperationalAuditEvent', count(*) FROM "OperationalAuditEvent"
UNION ALL SELECT 'OperationalAuditRollup', count(*) FROM "OperationalAuditRollup"
UNION ALL SELECT 'AuditLog (protected)', count(*) FROM "AuditLog";
SELECT relname, pg_size_pretty(pg_total_relation_size(oid)) FROM pg_class
 WHERE relname IN ('AuthSession','AuditLog','OperationalAuditEvent','OperationalAuditRollup','RetentionJobRun') AND relkind = 'r';
```

## 2. Daily checks (day 1 to day 7)

| Check | Command / metric | Expected |
|---|---|---|
| Both jobs ran | `SELECT job, mode, status, startedAt, rowsAffected, backlogAfter, error FROM "RetentionJobRun" WHERE "startedAt" > now() - interval '1 day' ORDER BY "startedAt" DESC LIMIT 20;` | `service-session-cleanup` mode `on` OK every ~5 min; `operational-audit-retention` and `delegated-session-cleanup` mode `dry-run` OK; no `FAILED` / `INTERRUPTED` |
| Session cleanup keeps up | `norastock_service_session_cleanup_backlog`, `norastock_retention_backlog_capped{queue="service_session"}` | backlog near 0 after each run; never `capped = 1` |
| Expired session age | `norastock_service_sessions_oldest_expired_age_seconds` | below grace (24 h) + 2 h |
| Dry-run counts (would-delete) | `SELECT startedAt, rowsAffected FROM "RetentionJobRun" WHERE job = 'operational-audit-retention' ORDER BY "startedAt" DESC LIMIT 3;` | after day 14 of data, a steady daily number equal to one day of sessions created; days before: 0 |
| Dry-run deletes nothing | `SELECT count(*) FROM "OperationalAuditEvent";` day over day | monotonically non-decreasing (growth only); `OperationalAuditRollup` count unchanged except for today's `...reused` counter |
| Reuse works | `norastock_service_token_exchanges_total{outcome}` rates; `SELECT sum("eventCount") FROM "OperationalAuditRollup" WHERE action = 'integration.service.session.reused' AND day = current_date;` | reuse ratio about 2/3 at the 5-minute sync cadence; `session_fallback` approximately 0 |
| Growth | `norastock_relation_bytes{relation,part="total"}` for `AuthSession`, `OperationalAuditEvent` | AuthSession flat after day 2; events grow linearly (about 580 bytes per event incl. indexes at the measured scales) |
| Dead tuples | `norastock_relation_tuples{relation="AuthSession",state="dead"}` / live | below 20 % (autovacuum follows the daily deletes) |
| Protected evidence untouched | `SELECT count(*) FROM "AuditLog";` | non-decreasing; no `integration.service.token.exchange` rows are being added (the legacy rows are history) |
| Disk / WAL | host disk and WAL archive size | consistent with `docs/operations/norastock-012-lifecycle.md` section 7 (about 130-160 MB WAL per day of cleanup at 1,000 links, plus about 0.5 GB per day of reuse-trace updates at 1,000 links: lifecycle section 7.7) |
| Worker log | `docker logs` of the worker | no `retention job failed`; the not-fully-enabled warning only at start |

## 3. Stop conditions (act at once)

- Any `FAILED` / `INTERRUPTED` run twice in a row, or `retention_metrics_up == 0` for 15 min: investigate (`error` holds only `Class:code`); the mandatory cleanup can be paused with `SERVICE_SESSION_CLEANUP_MODE=dry-run` and the worker restarted. Do not delete anything by hand.
- Backlog `capped = 1`, or oldest expired age above 28 h: cleanup is not keeping up. Do not raise batch sizes without a measurement (section 7.2 shows 12x headroom at 5,000 links).
- `session_fallback` exchanges above 1 % of exchanges: the advisory lock is contended; check database latency.
- Unexpected growth of `AuditLog`.

## 4. Exit criteria and owner decisions (end of day 7)

Collect: the RetentionJobRun ledger for the week, the dry-run counts, relation sizes at day 0 / 3 / 7, the reuse ratio. The owner then decides, separately and in writing:
1. the raw operational-event period (14 days is the provisional technical default; 7 days halves the largest table at 5,000 links), the rollup period (730 days provisional), and whether any customer contract or DPA requires a longer evidence period;
2. whether to enable `DELEGATED_SESSION_CLEANUP_MODE=on`;
3. the API container log retention policy (Docker json-file rotation is about 50 MB per container and is NOT durable evidence; the durable per-session trace is the `OperationalAuditEvent` row).
Enabling deletion afterwards = setting `OPERATIONAL_AUDIT_RETENTION_MODE=on` AND `OPERATIONAL_AUDIT_RETENTION_DAYS=<approved days>` (both required; the API refuses to start otherwise) and restarting the worker. The first real run is bounded (20,000 rows per run), so a backlog drains over several 5-minute runs. Rollback of the switch: set the mode back to `dry-run`; deleted rows are restorable only from backup.
