# Observability

- **Logs**: JSON (pino) to stdout, one line per request (`requestId`, method, route template, status, ms) plus errors.
  `x-request-id` is accepted/propagated. Authorization headers, cookies, passwords, tokens and assertions are
  redacted. Never log patient/subject data; `subjectRef` is opaque but still not logged.
- **Health**: `GET /healthz` (process), `GET /readyz` (database).
- **Metrics**: `GET /metrics` (Prometheus text; `Authorization: Bearer $METRICS_TOKEN` when set):
  `norastock_http_requests_total{method,route,status}`, `norastock_http_request_duration_seconds_{sum,count}`,
  `norastock_outbox_events{status}`, `norastock_active_reservations`, `norastock_db_up`, `norastock_process_uptime_seconds`.
- **Alerts (suggested)**: readyz failing > 2 min; 5xx ratio > 2 % over 10 min; `norastock_outbox_events{status="DEAD"}` > 0;
  `PENDING` growing for > 15 min; p95 latency > 1.5 s.
- **Error monitoring**: unhandled errors are logged with name/code only; plug a Sentry-compatible transport into
  `src/logger.ts` when a provider is approved (no provider is configured by default).
- **Audit**: `AuditLog` (append-only) — security events (login, invitation, role change, API key, integration
  exchange), high-risk inventory operations (adjustments, overrides, loss approvals, recalls, approvals), platform admin actions.
