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
| A3 | the reconstructed baseline bundle (`manifest.baseline = {asOf, sourceKind: HISTORICAL_BACKUP, sourceEvidenceSha256, evidenceClass, gap}`, see section 7), exported from a backup / PITR restore, `SHA256SUMS` verified | what NoraMedi held at `asOf <= importedAt` |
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

Exit 1 (refusal): `REBASELINE_USAGE`, `_GAP_TABLE_NOT_ALLOWED`, `_GAP_TOO_LARGE`, `_GAP_INTERVAL_TOO_LONG`, `_BUNDLE_INVALID`, `_BUNDLE_CHECKSUM_MISMATCH` (exit 2), `_BUNDLE_NOT_BASELINE`, `_TARGET_NOT_READY` (cross-tenant / unlinked), `_NO_ORIGINAL_IMPORT`, `_BASELINE_AFTER_IMPORT`, `_NOT_NEEDED`, `_REASON_NOT_ALLOWED`, `_RUN_REVOKED`.
Exit 2 (verification failed): `_BASELINE_COUNT_MISMATCH`, `_BASELINE_DIGEST_MISMATCH`, `_BUNDLE_UNMAPPABLE`, `_MISSING_LEGACY_ROW`, `_IMMUTABLE_CHANGED`, `_UNEXPLAINED_CHANGE` (e.g. a direct SQL quantity update),
`_UNAUTHORIZED_ROW` (extra row with an old `createdAt`), `_UNEXPLAINED_EXTRA` (native row without audit), `_UNAUDITED_WRITE_PATH:<path>`, `_LEDGER_MISMATCH` (quantity or financial value), `_CONCURRENT_MUTATION`, and the gap checks of section 7: `_GAP_INTERVAL_END_MISMATCH`, `_GAP_ROW_OUT_OF_INTERVAL`, `_GAP_DUPLICATE`, `_GAP_DIGEST_MISMATCH`, `_GAP_NOT_IMPORTED`, `_GAP_ROW_MISMATCH`.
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
6. exact replay: baseline state plus all native ledger events in (createdAt, id) order reproduces item stock, batch quantity, custody quantity per (item, batch, location label) and, per custody record, location, custodian, quantity and isActive (lastEventAt within 5 s of the last event that updates the record; a RECALL event never does, the recall route writes the event only). Any difference is `REBASELINE_LEDGER_MISMATCH`.

Non-ledger mutations and new non-ledger rows (items, invoices, suppliers, prices, names, metadata) still require an audit row. The run record carries an UNSIGNED breakdown `current.explainedBreakdown = { audit, ledgerReplay, selfHeal }`; the signed `current.explainedChanges` total is unchanged.
`REBASELINE_UNAUDITED_WRITE_PATH:<path>` remains for any write path that is neither audited nor an append-only ledger (today: `excel_import`, reported when a site has an Excel-import summary audit after the import and a native item / batch / transaction lacks an audit).

### Follow-up finding (forward hardening, not a fix for history)
NoraStock write paths without an audit row: manual stock-in, lot receive, default-location self-heal, every non-override custody transition (including the split pair and custody consume) and the Excel import. They are verifiable only through replay (or not at all for the import); auditing them going forward would make future re-baselines audit-backed.

## 6. Limits

- Verification proves the data is consistent with the baseline plus audited activity. It does not prove who made an audited change.
- Custody ledger closure models the event types the code writes; an unmodelled event type fails closed.
- Retention: never delete a bundle referenced by an apply / rebaseline report or run record.
- The staging driver (`deploy/staging-rehearsal/migrate.sh`) writes run-specific bundle directories and never removes bundles.

## 7. Evidence classes and the corroborated gap (SPEC-011-CORROBORATED-GAP)

The class is kept distinct in the run record (`MigrationRebaselineRun.evidenceClass`, `gap`), the signed attestation payload (`evidenceClass`, `gap` directly after `baseline`), the NoraMedi evidence row, the CLI JSON (`evidenceClass`, `gap`) and the audit row.

| Class | Where it lives | Meaning |
| --- | --- | --- |
| `ORIGINAL_IMPORT` | `MigrationImportRun` / `MIGRATED_RECONCILED` | original bundle + import run (unchanged, not a re-baseline class) |
| `HISTORICAL_BACKUP` | `MigrationRebaselineRun.evidenceClass` | the baseline is fully reconstructed from ONE historical backup; `gap` is null |
| `HISTORICAL_BACKUP_CORROBORATED_GAP` | `MigrationRebaselineRun.evidenceClass` | historical backup + a bounded supplement of append-only ledger rows from the backup -> original-export interval, each corroborated by NoraStock's own copy of the original import |
| (refused) | no evidence row | insufficient evidence: the startup guard keeps refusing the clinic |

A reconstructed bundle is never represented as an original bundle: `manifest.baseline` is mandatory, `original.*` comes only from the A1 audit row, and a baseline without a closed `evidenceClass` (or with an inconsistent `gap`) is `REBASELINE_BUNDLE_NOT_BASELINE`.

### Why a gap exists
A pre-deploy backup is taken some minutes BEFORE the original export. Rows written in between (for example a write-probe IN/OUT pair) are in the original import but not in the backup, so counts and digests of the backup alone cannot match A1/A2. The supplement closes exactly that interval and nothing else.

### Hard bounds (code constants in `rebaselineSpec.ts`; not configurable; no CLI flag or environment override; pinned by unit tests in both repositories)

| Bound | Value | Justification |
| --- | --- | --- |
| `GAP_ALLOWED_TABLES` | `InventoryTransaction` only | the only legacy NoraMedi inventory table that is append-only (no `updatedAt`, no application update/delete path); a mutable table cannot be corroborated by an old copy |
| `GAP_MAX_ROWS_PER_ORG` | 20 | a gap this small can be reviewed row by row |
| `GAP_MAX_INTERVAL_MS` | 1 hour (backup `asOf` -> original export) | pre-deploy backups are taken minutes before a migration step; beyond 1 h / 20 rows the window is no longer small and fully cross-checkable: use a later backup or keep the organization refused |

A small gap alone is never sufficient: every other check (A1 counts, A2 digests, immutable columns, ledger closure, fingerprint) must also pass, on the union of historical and gap rows.

### Gap checks (all before the A1/A2 checks; first failure is reported; zero writes)
`GAP_TABLE_NOT_ALLOWED`, `GAP_TOO_LARGE`, `GAP_INTERVAL_TOO_LONG` (static); then, with A1 loaded: `GAP_INTERVAL_END_MISMATCH` (`gap.intervalEnd` must equal the A1 `exportedAt` exactly and `intervalStart` the baseline `asOf`), `GAP_ROW_OUT_OF_INTERVAL` (a row must satisfy `intervalStart < createdAt <= intervalEnd`), `GAP_DUPLICATE` (twice in the gap, or also a historical row), `GAP_DIGEST_MISMATCH` (row count, `rowIdsSha256`, `rowsCanonicalSha256` recomputed from `gap.InventoryTransaction.jsonl`), `GAP_NOT_IMPORTED` (no NoraStock row of this organization's mapped sites with `createdAt <= importedAt`: covers post-cutover, projection/native, cross-tenant and never-imported ids), `GAP_ROW_MISMATCH` (any immutable field differs from NoraStock's imported copy: field-level corroboration; the ids digest alone is not accepted as integrity proof).

Then `BASELINE_COUNT_MISMATCH` / `BASELINE_DIGEST_MISMATCH` run on historical + gap rows. Ledger replay: the baseline item stock / batch quantity is the historical snapshot PLUS the replayed gap deltas (the same `signedDeltaOfPlainMovement` as for native rows, in `(createdAt, id)` order, never relying on the pair netting to zero), then native post-import rows as before; a difference is `LEDGER_MISMATCH`. A stock change explained only by the gap replay is reported as `gap_replay` in the explained-change counters. A gap `adjustment` row (no signed delta, no audit) is refused with `LEDGER_MISMATCH`.

### Canonical gap digest (shared byte-for-byte with NoraMedi)
`rowsCanonicalSha256` = sha256 hex of the gap rows sorted by id (byte order), each serialised as JSON with keys sorted recursively and no whitespace, joined by LF, no trailing LF. `rowIdsSha256` = the existing ids digest. Pinned vector (`test/unit/migration/gapDigest.test.ts`):
rows `[{"id":"b","quantity":1,"type":"out"},{"id":"a","quantity":2,"type":"in"}]` -> `ddcdefd377d5a31d68de0b0a1ccb42215a93d9bce1896f2c829b834c0245ad2c`.

### Bundle format
Gap rows are in `gap.InventoryTransaction.jsonl` (source row format, same redaction as transactions, scanned by the privacy check, covered by `SHA256SUMS`; it is accepted only when `manifest.baseline.gap` is set). `manifest.baseline.gap = { table, rows, rowIds (sorted), rowIdsSha256, rowsCanonicalSha256, intervalStart, intervalEnd, liveSnapshotAt }`.

### Operator commands
1. NoraMedi (baseline mode, historical DB + live source READ ONLY): `export.ts --baseline-as-of <backup archive time> --source-kind HISTORICAL_BACKUP --source-evidence-sha256 <dump sha256> --gap-source-url <live url> --gap-until <original exportedAt ISO> --out-root <dir>`. Without the two gap flags the class is `HISTORICAL_BACKUP`.
2. NoraStock dry run: `tsx scripts/migration/rebaseline.ts --bundle <run dir> --issuer <iss> --reason ORIGINAL_BUNDLE_LOST --operator <ref> --dry-run --json-out <new file>`; the JSON shows `evidenceClass` and `gap`.
3. Same with `--apply`; the migration `20261215100000_migration_rebaseline_gap` (additive: `evidenceClass`, `gap`) must be deployed first.
4. If any bound or check fails, do NOT widen it: use a later backup or keep the organization refused.
5. NoraMedi exporter database role (minimum privileges, preflight, verification SQL): NoraMedi repo `docs/integrations/norastock/export-role.md` and `scripts/norastock-export/export-role.sql` / `export-role-gap.sql`. The role `norastock_export_ro` gets column/table-level SELECT on exactly the tables the exporter reads (no write, no DDL, no default privileges; it still reads ALL organizations' rows of those tables - there is no RLS, so the mitigation is operational: operator-run, restored copy for historical mode, login only during the window). Before an export run `export.ts --preflight-only --i-understand-this-is-read-only [--gap-source-url <live url>]` (exit 1 + list of missing/excess privileges; the same check runs automatically before any data read). Granting on production requires explicit owner authorization.

### 7.x Why the gap values come from NoraStock's imported copy (REBASELINE_GAP_LEDGER_NOT_IMMUTABLE)
NoraMedi's projection sync may rewrite `type`, `quantity`, `unitCost` and `quantityInBaseUnit` of an already-present NoraMedi `InventoryTransaction`
row with the NoraStock feed values (it never touches `id`, `clinicId`, `itemId`, `createdAt`, `batchId`). The live NoraMedi copy of a gap row is
therefore NOT independent evidence for those four columns. The authoritative values are NoraStock's copy written by the ORIGINAL import (A1 audit,
`createdAt <= importedAt`), which the `ns_append_only_tx` trigger keeps immutable. The verifier therefore refuses the corroborated-gap class unless
that trigger exists and is enabled (`O`/`A`, not disabled or replica-only) and its migration `20261129070000_integrity_guards` finished BEFORE the
original import. Independent corroboration that remains: id / clinic / item / createdAt / batch from NoraMedi, the A1 counts, the A2 id digest, and
the stock replay against the independent historical backup. Residual trust assumption: no database superuser disabled the trigger temporarily
(same assumption as every other database-resident evidence).

## 8. Production execution of a re-baseline (NORASTOCK-011; NOT executed in production)

Production execution always requires separate explicit owner authorization. Commands marked READ-ONLY change nothing; commands marked MUTATING need the preceding gate to pass.
Reason for organizations whose original bundle is lost: `ORIGINAL_BUNDLE_LOST` (evidence classes `HISTORICAL_BACKUP` / `HISTORICAL_BACKUP_CORROBORATED_GAP`, section 7).

### 8.1 Staging result (2026-12-04; evidence log `staging-rebaseline-011.md`, outside the repository)
4 organizations COMPLETED in NoraStock: `255f495a`, `310fd766` (`HISTORICAL_BACKUP`) and `748229b5`, `021dbf46` (`HISTORICAL_BACKUP_CORROBORATED_GAP`, 2 gap rows each).
Business tables were byte-identical before and after (per-table count + md5 in one REPEATABLE READ snapshot); the only churn was `AuthSession`, `IntegrationReplayGuard` and token-exchange audit rows.
`021dbf46` was first refused (`REBASELINE_LEDGER_MISMATCH`, lastEventAt) until a verifier correction (section 5, "ledger rows are verified by replay", item 6; commit reference in cutover-runbook section 18). Not a data defect.
Staging finding: the hand-made exporter role was over-privileged and lacked `NorastockClinicLink`; production uses `export-role.sql` (item 5 of section 7), never a copy of the staging role.

### 8.2 Gate A - read-only preconditions on the NoraStock database (all must hold, per organization)
```sql
-- READ-ONLY. (AuditLog.action / createdAt, AuthSession.kind / expiresAt as in apps/api/prisma/schema.prisma)
SELECT tgname, tgenabled FROM pg_trigger WHERE tgrelid = '"InventoryTransaction"'::regclass AND tgname = 'ns_append_only_tx';  -- tgenabled must be 'O' (or 'A')
SELECT migration_name, finished_at FROM _prisma_migrations WHERE migration_name = '20261129070000_integrity_guards';          -- finished_at must be earlier than every A1 createdAt below
SELECT "createdAt", metadata FROM "AuditLog" WHERE action = 'migration.noramedi.import' ORDER BY "createdAt";                  -- A1 rows: one per original import
```
If the trigger is missing/disabled or the migration finished after the original import, the corroborated-gap class is refused: use `HISTORICAL_BACKUP` only (gap must then be empty) or keep the organization refused.
Also confirm the migration `20261215100000_migration_rebaseline_gap` is applied (NoraStock deploy comes first).

### 8.3 Gate B - read-only checks before any mutating step
```bash
# NoraMedi exporter privileges (fail-closed preflight; exit 1 lists missing/excess privileges)
tsx scripts/norastock-export/export.ts --preflight-only --i-understand-this-is-read-only [--gap-source-url <live url>]
# restored historical copy must be a restored backup, never the live database (the exporter refuses a live DB)
sha256sum <dump>                                   # record as --source-evidence-sha256
```
The exporter role needs the production grant first (`export-role.sql`, plus `export-role-gap.sql` for the gap path); granting is itself a MUTATING step on the NoraMedi production database [AUTH],
with the role login enabled only inside the window and disabled afterwards.

### 8.4 Mutating sequence (per organization, one at a time)
1. Backups, both sides, same window (cutover-runbook section 16.2): NoraStock `deploy/backup.sh`-equivalent / pgBackRest label + `pg_restore --list` verification; NoraMedi backup + verification. GATE: both backups verified and their ids recorded.
2. Export on the NoraMedi side (READ ONLY sources; writes only to a new `--out-root`):
   ```bash
   tsx scripts/norastock-export/export.ts --baseline-as-of <backup archive time> --source-kind HISTORICAL_BACKUP --source-evidence-sha256 <dump sha256> \
     [--gap-source-url <live url> --gap-until <original exportedAt ISO>] --out-root <new dir>
   ```
   GATE: `SHA256SUMS` verifies; manifest `baseline.evidenceClass` is the expected class; for gap orgs `gap.rows` is as expected (<= 20) and `gap.intervalEnd` equals the A1 `exportedAt`.
3. Per-organization fingerprint BEFORE (READ-ONLY, one REPEATABLE READ snapshot; per-table count + md5 of the 13 imported tables, excluding `_prisma_migrations`, `MigrationRebaselineRun`, `AuditLog`). Store it.
4. Dry run (READ-ONLY, writes only the new JSON file):
   ```bash
   NORASTOCK_IMPORT_DATABASE_URL=... tsx scripts/migration/rebaseline.ts --bundle <run dir> --issuer <iss> --reason ORIGINAL_BUNDLE_LOST --operator <ref> --dry-run --json-out <new file>
   ```
   GATE: exit 0 and `ok: true`. A refused organization stops here: do not widen a bound, do not retry with altered inputs.
5. MUTATING apply (records one `MigrationRebaselineRun` + one audit row; never writes a business table):
   ```bash
   NORASTOCK_IMPORT_DATABASE_URL=... tsx scripts/migration/rebaseline.ts --bundle <run dir> --issuer <iss> --reason ORIGINAL_BUNDLE_LOST --operator <ref> --apply --json-out <new file> [--allow-remote-target]
   ```
6. GATE after apply: fingerprint AFTER equals fingerprint BEFORE for the business tables (only `AuthSession` / `IntegrationReplayGuard` / token-exchange audit churn is acceptable); the NoraMedi side then records evidence (cutover-runbook section 18).
Wrong run: `revoke-run.ts --kind rebaseline --run <id> --reason ...` (section 2, step 7) is MUTATING and needs its own authorization.
