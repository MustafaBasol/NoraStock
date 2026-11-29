# Changelog

Format: [Keep a Changelog](https://keepachangelog.com/). Versioning and contract policy: `docs/operations/release-management.md`.
Each entry for a migration states `expand` or `contract`.

## [Unreleased]

### Added
- Operational readiness: `GET /readyz` now also verifies that every migration bundled in the image is applied (database ahead of the image is allowed for rollback); `GET /healthz` and `/readyz` report `version`.
- Production-like deployment artifacts: `deploy/compose.staging.yml`, TLS proxy, `deploy/smoke.sh`, backup/restore scripts, `deploy/staging.env.example`.
- `scripts/bootstrap/createPlatformAdmin.ts` (`npm run bootstrap:admin -w apps/api`): production-safe first platform admin / organization from explicit environment input.
- `NORASTOCK_JWT_SECRET_PREVIOUS`: verify-only previous JWT secret for zero-downtime rotation.
- `POST /api/v1/platform/integrations/:id/webhook-secret/rotate`.
- `BUILD_VERSION` configuration; empty-string environment values (compose `${VAR:-}`) are treated as unset.
- `deploy/compose.mailpit.yml` rehearsal/CI overlay (Mailpit with STARTTLS) and an e-mail check in `deploy/smoke.sh`; `createPlatformAdmin` creates a verified e-mail.

### Changed
- Images: multi-stage, non-root, read-only-root-friendly, unprivileged nginx for the web image, `/metrics` is never served by the web or TLS proxy.
- CI: concurrency per branch (main never cancelled), buildx layer cache, compose smoke job.

### Migrations
- none (no schema change).

### Contract
- `INTEGRATION_CONTRACT_VERSION` unchanged (1.0.0).
