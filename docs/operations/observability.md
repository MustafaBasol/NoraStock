# Observability

- **Logs**: JSON (pino) to stdout, one line per request (`requestId`, method, route template, status, ms) plus errors.
  `x-request-id` is accepted/propagated. Authorization headers, cookies, passwords, tokens and assertions are
  redacted. Never log patient/subject data; `subjectRef` is opaque but still not logged.
- **Health**: `GET /healthz` = liveness (process serves HTTP; touches no dependency; returns `version`).
  `GET /readyz` = readiness: database reachable **and** every migration directory bundled in the image is present as a
  finished row in `_prisma_migrations` (`503 {status:"unavailable", reason: migrations_pending | migration_failed |
  migrations_table_missing | database_unreachable, pendingMigrations}` otherwise). A database *ahead* of the image
  (rollback after a newer migration) is still ready. Worker: no HTTP port; it touches `/tmp/norastock-worker.heartbeat`
  every 15 s and the container healthcheck fails if the file is older than 90 s.
  Container probes: api = `/readyz`, web = `/nginx-health`, proxy = `/proxy-health`.
- **Metrics** (API port 4100 on the private network only; the web and TLS proxies return 404 for `/metrics`; production refuses to boot without `METRICS_TOKEN`): `GET /metrics` (Prometheus text; `Authorization: Bearer $METRICS_TOKEN` when set):
  `norastock_http_requests_total{method,route,status}`, `norastock_http_request_duration_seconds_{sum,count}`,
  `norastock_outbox_events{status}`, `norastock_active_reservations`, `norastock_db_up`, `norastock_process_uptime_seconds`.
  NORASTOCK-012 lifecycle / growth gauges (service sessions, cleanup backlog, operational audit, relation sizes, retention runs, exchange outcomes) and their suggested alerts: `norastock-012-lifecycle.md` section 8.
- **Alerts (suggested)**: readyz failing > 2 min; 5xx ratio > 2 % over 10 min; `norastock_outbox_events{status="DEAD"}` > 0;
  `PENDING` growing for > 15 min; p95 latency > 1.5 s.
- **Error monitoring**: unhandled errors are logged with name/code only; plug a Sentry-compatible transport into
  `src/logger.ts` when a provider is approved (no provider is configured by default).
- **Audit**: `AuditLog` (append-only) — security events (login, invitation, role change, API key, integration
  exchange), high-risk inventory operations (adjustments, overrides, loss approvals, recalls, approvals), platform admin actions.
