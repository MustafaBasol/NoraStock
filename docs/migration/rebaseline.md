# Verified re-baseline of an already-migrated organization (NORASTOCK-011, contract 1.5.0)

Applies to an organization whose NoraMedi data was imported into NoraStock **before** the import run record existed (`MigrationImportRun`)
or whose run record or original bundle is lost. NoraStock is already authoritative for that organization and has legitimate native activity.
A fresh import cannot be re-run (it would conflict with live data), so the state is **verified** against a reconstructed historical baseline
and a durable, signed `MigrationRebaselineRun` is recorded. The tool never writes to a business table.

## 1. Trust anchors

| Anchor | Source | What it proves |
| --- | --- | --- |
| A1 | `AuditLog` row `migration.noramedi.import` written by the importer inside the import transaction (`manifestSha256`, `exportedAt`, `clinics`, `inserted{entity:n}`) | an import really happened, when (`importedAt` = its `createdAt`), and how many rows per entity it inserted |
| A2 | NoraStock's own rows with `createdAt <= importedAt` | the imported set as it is now |
| A3 | the reconstructed baseline bundle (`manifest.baseline = {asOf, sourceKind: HISTORICAL_BACKUP, sourceEvidenceSha256}`), exported from a backup / PITR restore, `SHA256SUMS` verified | what NoraMedi held at `asOf <= importedAt` |
| A4 | NoraMedi-side verification (cutover evidence `MIGRATED_REBASELINED`) | the NoraMedi side agrees; done by NoraMedi at record time |

## 2. Operator procedure

1. NoraMedi: export the historical baseline (`--baseline-as-of`, `--out-root`) from a restored backup. The exporter refuses a live database.
2. Copy the run directory to the NoraStock host. Never delete it afterwards (it is referenced by the report and the run record).
3. Dry run (writes nothing):
   `NORASTOCK_IMPORT_DATABASE_URL=... tsx scripts/migration/rebaseline.ts --bundle <dir> --issuer <iss> --reason PRE_ATTESTATION_IMPORT --operator <ref> --dry-run --json-out <new file>`
4. Read the JSON. `ok: true` and exit 0 mean the state is verified. Otherwise act on the code (section 4).
5. Same command with `--apply`: records one `MigrationRebaselineRun` and one audit row `migration.noramedi.rebaseline_recorded`. Re-running the identical verified state is idempotent (`recorded: false`).
6. NoraMedi reads `GET /api/integration/v1/migrations/rebaseline-attestation?externalOrganizationId&externalSiteId[&runId]` (provision assertion, signed with the integration webhook secret) and records `MIGRATED_REBASELINED`.
7. Revoke a wrong run: `revoke-run.ts --kind rebaseline --run <id> --reason DATA_ERROR|RE_MIGRATION_REQUIRED|OPERATOR_REQUEST|SUPERSEDED` (same closed reasons and audit as import runs).

Flags: `--bundle`, `--issuer`, `--reason PRE_ATTESTATION_IMPORT|ORIGINAL_BUNDLE_LOST|RUN_RECORD_MISSING`, `--operator [A-Za-z0-9._:-]{1,200}`, exactly one of `--dry-run` / `--apply`;
optional `--sensitive-values`, `--expect-manifest-sha256`, `--json-out` (exclusive create, never overwrites), `--allow-remote-target`.
Exit codes: 0 ok / recorded, 1 refused or usage error, 2 verification failed. After a revoked import run only `RUN_RECORD_MISSING` / `ORIGINAL_BUNDLE_LOST` are accepted.

## 3. Algorithm (all reads in ONE `REPEATABLE READ READ ONLY` transaction)

1. Bundle: `loadBundle` (file hashes, `SHA256SUMS` when present) and the privacy scan; `manifest.baseline` required.
2. A1: earliest import audit covering all clinics; `asOf <= importedAt`.
3. Run status: a valid import run exists -> `NOT_NEEDED`; a revoked one restricts the reason.
4. Counts: sum of A1 `inserted` equals the baseline row counts per entity.
5. Digests: per site and table, the baseline id set equals the A2 set (diagnosed: only missing, only extra, both).
6. Row integrity: every baseline row exists; its **immutable** columns are unchanged; every changed **mutable** column is explained by an audited write path.
7. Native extras (`createdAt > importedAt`): each must be explained by an audit row (section 5) or fails closed.
8. Ledger closure: item stock, batch quantity, custody quantity per location label, invoice totals and the supplier ledger equal baseline + explained native activity.
9. Fingerprint: sha256 over every row of the 13 imported tables for the organization's sites, plus an audit/ledger watermark.
10. Apply: session advisory lock on the importer's key (`norastock-import:<externalOrgId>`), `REPEATABLE READ`, fingerprint and watermark re-read; any difference -> `CONCURRENT_MUTATION`; then an idempotent insert (unique on integration, organization, baseline manifest, fingerprint) and the audit row.

The immutable / mutable column sets per entity are defined in `scripts/migration/lib/rebaselineSpec.ts` (`ENTITY_COLUMN_SPECS`) and pinned by `test/unit/migration/rebaselineSpec.test.ts`;
the ledger sign conventions (in +, out -, adjustment = absolute set whose delta comes from audit evidence) come from NoraStock's own code.

## 4. Codes

Exit 1 (refusal): `REBASELINE_USAGE`, `_BUNDLE_INVALID`, `_BUNDLE_CHECKSUM_MISMATCH` (exit 2), `_BUNDLE_NOT_BASELINE`, `_TARGET_NOT_READY` (cross-tenant / unlinked), `_NO_ORIGINAL_IMPORT`, `_BASELINE_AFTER_IMPORT`, `_NOT_NEEDED`, `_REASON_NOT_ALLOWED`, `_RUN_REVOKED`.
Exit 2 (verification failed): `_BASELINE_COUNT_MISMATCH`, `_BASELINE_DIGEST_MISMATCH`, `_BUNDLE_UNMAPPABLE`, `_MISSING_LEGACY_ROW`, `_IMMUTABLE_CHANGED`, `_UNEXPLAINED_CHANGE` (e.g. a direct SQL quantity update),
`_UNAUTHORIZED_ROW` (extra row with an old `createdAt`), `_UNEXPLAINED_EXTRA` (native row without audit), `_UNAUDITED_WRITE_PATH:<path>`, `_LEDGER_MISMATCH` (quantity or financial value), `_CONCURRENT_MUTATION`.
Reports carry codes, entity names, ids and counters only, never row values.

## 5. Write-path / audit table (built from the code; pinned by the unit test)

A native row or change is explained only by an `AuditLog` row of the same organization written after the original import, referencing the row (entityId, a metadata key, or an explained parent).

| Path id | Source | Audit action(s) | Status |
| --- | --- | --- | --- |
| item_create | routes/inventory.ts POST | inventory_item_created | audited |
| item_update | routes/inventory.ts PUT | inventory_item_updated / _deactivated / _reactivated | audited |
| item_identity_map | routes/inventoryScan.ts | inventory_item_identity_mapped | audited |
| manual_stock_movement | routes/inventory.ts POST transactions (out / adjustment) | inventory_manual_stock_movement | audited |
| manual_adjustment | same (adjustment) | inventory_adjustment | audited |
| batch_status / recall | inventoryBatches / inventoryRecall | inventory_batch_quarantined / _released, inventory_recall_registered | audited |
| integration_consume / reservation_commit / integration_reversal | services/consumption | stock.consumed, stock.reservation.committed, stock.movement.reversed | audited |
| count_session / count_approval | countService | inventory_count_started / _submitted / _approved / _cancelled | audited |
| purchase_invoice_draft / approve / cancel | purchaseInvoices, purchasing | purchase_invoice.create / .update / .approve / .cancel | audited |
| supplier, unit, location | routes | supplier.*, inventory_unit_*, inventory_location_* | audited |
| custody_override, custody_materialize | custodyService (isOverride, unit materialization) | inventory_custody_override, inventory_custody_units_materialized | audited |
| **manual_stock_in** | POST transactions (type in) | none (append-only ledger row) | ledger replay |
| **lot_receive** | POST batches (receive) | none (append-only ledger rows) | ledger replay |
| **custody_transition** | transfer / handover / accept / return / lost / damaged / expired / location transfer / partial split (not override) | none (append-only custody events) | ledger replay |
| **custody_consume** | consumeCustody / approveLossReport | none (ledger row references the custody event) | ledger replay |
| **location_default_selfheal** | ensureDefaultLocationInTx (runs on reads) | none | accepted only for the exact deterministic shape (name "Main Warehouse", normalized "main warehouse", active, default, created after the import, no other default in the site) |
| **excel_import** | inventoryImport | per-run summary only, names no row | **UNAUDITED: fails closed** |

### Ledger rows are verified by replay, not by audit

For the append-only ledger rows of the paths marked "ledger replay" the ledger row itself is the provenance record. A native ledger row is accepted ONLY when ALL hold:
1. `createdAt` is after the original import; 2. it belongs to a site of the organization;
3. the actor is valid: `performedById` / `actorUserId` is a user with a membership in the organization, or `writtenByIntegrationId` equals this integration;
4. referential integrity: the item / batch / custody record / referenced custody event exist in the same site (and agree on item);
5. the row has a shape the path produces (pinned in `rebaselineSpec.ts`: stock-in without reference or STOCK_MOVEMENT_REQUEST, lot receive into a native batch, consume referencing a custody event, custody event types in `LEDGER_CUSTODY_EVENT_TYPES` with a modelled effect);
6. exact replay: baseline state plus all native ledger events in (createdAt, id) order reproduces item stock, batch quantity, custody quantity per (item, batch, location label) and, per custody record, location, custodian, quantity and isActive (lastEventAt within 5 s). Any difference is `REBASELINE_LEDGER_MISMATCH`.

Non-ledger mutations and new non-ledger rows (items, invoices, suppliers, prices, names, metadata) still require an audit row. The run record carries an UNSIGNED breakdown `current.explainedBreakdown = { audit, ledgerReplay, selfHeal }`; the signed `current.explainedChanges` total is unchanged.
`REBASELINE_UNAUDITED_WRITE_PATH:<path>` remains for any write path that is neither audited nor an append-only ledger (today: `excel_import`, reported when a site has an Excel-import summary audit after the import and a native item / batch / transaction lacks an audit).

### Follow-up finding (forward hardening, not a fix for history)
NoraStock write paths without an audit row: manual stock-in, lot receive, default-location self-heal, every non-override custody transition (including the split pair and custody consume) and the Excel import. They are verifiable only through replay (or not at all for the import); auditing them going forward would make future re-baselines audit-backed.

## 6. Limits

- Verification proves the data is consistent with the baseline plus audited activity. It does not prove who made an audited change.
- Custody ledger closure models the event types the code writes; an unmodelled event type fails closed.
- Retention: never delete a bundle referenced by an apply / rebaseline report or run record.
- The staging driver (`deploy/staging-rehearsal/migrate.sh`) writes run-specific bundle directories and never removes bundles.
