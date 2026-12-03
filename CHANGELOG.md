# Changelog

Format: [Keep a Changelog](https://keepachangelog.com/). Versioning and contract policy: `docs/operations/release-management.md`.
Each entry for a migration states `expand` or `contract`.

## [Unreleased]

### Added
- NORASTOCK-011 verified re-baseline (contract 1.5.0, additive): `apps/api/scripts/migration/rebaseline.ts` verifies an organization already authoritative in NoraStock that has no `MigrationImportRun` against a reconstructed HISTORICAL baseline bundle (trust anchors, write-path/audit provenance, ledger closure; writes nothing to business tables) and records a `MigrationRebaselineRun` + one `migration.noramedi.rebaseline_recorded` audit row. `GET /api/integration/v1/migrations/rebaseline-attestation` returns the signed statement. `revoke-run.ts --kind rebaseline`. Bundles with `SHA256SUMS` are verified (BUNDLE_CHECKSUM_MISMATCH). Staging driver `deploy/staging-rehearsal/migrate.sh` no longer deletes bundles. See `docs/migration/rebaseline.md`.
- `20261214100000_migration_rebaseline_run` (expand): MigrationRebaselineRun table (additive).
- NORASTOCK-011 (contract 1.4.0, additive): NoraMedi-managed access state. `POST /api/integration/v1/state` records, per integration, whether a NoraMedi clinic (site) is `ACTIVE`/`SUSPENDED` and a NoraMedi user is `ACTIVE`/`DISABLED` (versioned CAS: stale, duplicate and conflicting versions are answered explicitly); `GET /api/integration/v1/state?externalOrganizationId` lists it. Enforced on EVERY request (assertion exchange, launch, service/delegated site resolution, feeds, tenancy, authenticate, refresh), so previously issued SERVICE/DELEGATED/FEDERATED sessions lose a suspended site / disabled user immediately; SERVICE sessions of a suspended site and human sessions of a disabled user are also revoked. Never changes the owner's link suspension, organization status, subscriptions, native memberships/sessions or API keys. See `docs/architecture/integration-remote-state-and-migration-attestation.md`.
- NORASTOCK-011 migration attestation: the importer records a durable `MigrationImportRun` (per clinic and probe table: row count + sorted-id sha256) inside the import transaction for every clean `--apply` (also a clean no-op re-import); `GET /api/integration/v1/migrations/attestation` returns it signed with the integration's webhook secret; `scripts/migration/revoke-run.ts` revokes a run.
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
- `20261213100000_integration_remote_state` (expand): `IntegrationRemoteState` table, index `ExternalIdentity(integrationId, userId)`.
- `20261213110000_migration_import_run` (expand): `MigrationImportRun` table.
- `20261211100000_free_text_ownership` (expand): FreeTextOwnership table + triggers.
- `20261212140000_procurement_feed_indexes`, `20261212150000_procurement_feed_stock_indexes` (expand): additive indexes only.

### Contract
- `INTEGRATION_CONTRACT_VERSION` 1.5.0 (additive: `/migrations/rebaseline-attestation`; 1.4.0 added `/state`, `/migrations/attestation`; 1.3.0 added the procurement feed and item lookup structural fields).
