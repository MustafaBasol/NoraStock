# Changelog

Format: [Keep a Changelog](https://keepachangelog.com/). Versioning and contract policy: `docs/operations/release-management.md`.
Each entry for a migration states `expand` or `contract`.

## [Unreleased]

### Added
- NORASTOCK-003 (contract 1.3.0, additive): `GET /api/integration/v1/procurement?siteRef&entity=suppliers|locations|purchaseInvoices|units|countSessions|custodyRecords&cursor&limit&overlapSeconds` — keyset projection feed for NoraMedi's regulatory (VEM) projection; no free text, money cost-gated, approved count sessions and non-draft invoices only. `GET /items` additionally returns `purchaseUnitId`, `consumptionUnitId`, `conversionFactor`, `minimumStock`, `maximumStock`, `barcode`, `productIdScheme`, `productIdValue`.
- NORASTOCK-003 privacy: `FreeTextOwnership` markers (trigger on UPDATE of free-text columns, append-only) and `POST /api/v1/inventory/free-text-ownership` so NoraMedi never resurrects deleted free text.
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
- `20261211100000_free_text_ownership` (expand): FreeTextOwnership table + triggers.
- `20261212140000_procurement_feed_indexes`, `20261212150000_procurement_feed_stock_indexes` (expand): additive indexes only.

### Contract
- `INTEGRATION_CONTRACT_VERSION` 1.3.0 (additive: procurement feed, item lookup structural fields).
