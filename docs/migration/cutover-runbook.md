# NoraMedi → NoraStock inventory cutover runbook

> **Status: nothing in this document has been run against production.** The tooling was built and verified only against
> disposable local databases with synthetic data. The complete chain (export → privacy validation → checksum validation → dry-run →
> failure drills → apply → reconciliation → activation → post-activation operations → projection sync → rollback) has been rehearsed
> end to end on a 3-organization / 6-clinic synthetic dataset (about 12.6 k migrated rows per run): see **section 13** for the verified
> procedure, the evidence table and the drill results, and for how to reproduce it (one driver command; a committed synthetic fixture
> re-runs the NoraStock part in NoraStock CI). Every step marked **[AUTH]** needs explicit production authorization from the people who
> own that system (see section 11).

Scope: moving a NoraMedi organization's inventory (items, units, locations, lots/serials, movement ledger, custody chain,
counts, suppliers, supplier ledger, purchase invoices) into an already provisioned NoraStock organization, per clinic →
site, **preserving every id 1:1** (DHBS 302, VEM and e-invoice source links reference movement ids).

## 1. Components

| Piece | Path | Runs against |
|---|---|---|
| Exporter (read-only) | `DisKlinikCRM/scripts/norastock-export/export.ts` | NoraMedi DB (read-only role) |
| Importer (dry-run default) | `norastock/apps/api/scripts/migration/import.ts` | NoraStock DB |
| Reconciler (also runs inside the import) | `norastock/apps/api/scripts/migration/reconcile.ts` | NoraStock DB (read-only) |
| Independent privacy scan (read-only) | `norastock/apps/api/scripts/migration/privacy-scan.ts` (+ `lib/privacy.ts`) | the bundle (+ optionally the NoraMedi source DB, read-only) |
| Libraries | `apps/api/scripts/migration/lib/{bundle,mapping,target,importer,reconciler,privacy,pgutil,args}.ts` | – |
| Cross-repo E2E driver | `apps/api/scripts/migration/e2e/runCrossRepoE2E.ts` (+ `e2e/lib/support.ts`); NoraMedi side: `scripts/norastock-export/synthetic/{generate,adapterSteps}.ts` | disposable DBs only |
| Tests | `apps/api/test/db/migration/` (incl. `syntheticExport.test.ts` on the committed fixture `apps/api/test/fixtures/migration/synthetic-export/`), `apps/api/test/unit/migration/` | disposable DBs only |

Safety properties (each covered by a test): the exporter refuses to start without `--i-understand-this-is-read-only`, uses one
`READ ONLY, REPEATABLE READ` transaction and never writes to NoraMedi; it refuses without `NORASTOCK_SUBJECT_REF_KEY`; no raw
patient id is ever written (leak guard aborts the export); the importer verifies every file checksum, refuses an unlinked
clinic/organization, never disables a trigger, only INSERTs (never UPDATE/DELETE/upsert), reports differing existing rows as
conflicts and never overwrites them, and commits only if the in-transaction reconciliation is clean.

## 2. Prerequisites

**NoraStock side**
1. Target database migrated to the release that contains the tooling (`prisma migrate deploy`), including
   `20261129080000_fix_tracking_type_check` (without it a `SERIALIZED` item cannot be inserted: the earlier CHECK allowed
   `SERIAL`/`LOT_SERIAL` only).
2. The organization is **provisioned and linked** to the NoraMedi integration: `IntegrationClient` (kind `NORAMEDI`, ACTIVE, with its
   registered `issuer`), `IntegrationTenantLink(externalOrganizationId = NoraMedi organizationId)` and one
   `IntegrationSiteLink(externalSiteId = NoraMedi clinicId)` per exported clinic. The importer refuses anything else and never
   creates organizations, sites or links.
3. The organization is `ACTIVE`, and its sites are empty (a first import into a site that already holds rows fails the pre-live
   reconciliation: extra rows).
4. A database role able to INSERT into the inventory tables (the migrator role), a fresh backup (`docs/operations/backup-restore.md`)
   and a rehearsal result (section 4).

**NoraMedi side**
1. A **read-only** database role for the export (SELECT on the 13 inventory tables listed in section 3 (items, units, locations, batches, movements, custody records/events, count sessions/lines, suppliers, supplier ledger, purchase invoices and lines), `AppointmentTypeMaterial`,
   `TreatmentPackageMaterial`, `User`, `UserClinic`, `Clinic`, `Organization`). Never the application role.
2. `NORASTOCK_SUBJECT_REF_KEY` — the **same value** the NoraMedi adapter uses (`server/src/services/norastock/config.ts`, min 16 chars).
   After the export compare the fingerprint: `manifest.privacy.subjectRefKeyCheck` must equal
   `node -e "console.log(require('crypto').createHmac('sha256',process.env.NORASTOCK_SUBJECT_REF_KEY).update('norastock-subject-ref-key-check').digest('hex').slice(0,16))"`
   run with the adapter's key. If they differ, existing `subjectRef` values will not match the ones the live adapter derives
   (patient traceability queries would silently miss migrated events): stop and fix the key.
3. NoraMedi schema at the migration head. `manifest.schemaCheck.unmappedSourceColumns` must be empty (or each column reviewed and
   accepted as "not carried"): it lists source columns the bundle format does not carry. The VEM stock-card columns were physically
   dropped by `20271212100000_vem_physical_schema_cleanup`; if a database still has them non-null, resolve that first.

**People/process**: a freeze window (section 5), a named operator on each side, the approvals listed in section 11, and an agreed
go/no-go owner. The bundle contains staff names/emails and supplier contact data: treat it as confidential, encrypt at rest, delete
it after the retention period you agree (the manifest and JSON reports contain no personal data and are the permanent evidence).

## 3. Bundle format (formatVersion 1)

`manifest.json` plus one NDJSON per entity: `clinics, users, userClinicRoles, units, locations, suppliers, items, batches,
purchaseInvoices, purchaseInvoiceItems, transactions, custodyRecords, custodyEvents, countSessions, countLines,
supplierTransactions, recipes`. Rows are ordered by id inside one consistent snapshot; timestamps are ISO-8601 UTC with
milliseconds. The manifest carries source database name **hash**, export time, per-file `rows/bytes/sha256`, and independent SQL
aggregates (per item: `currentStock`, Σ batch quantity, Σ custody quantity by location; per clinic: item/stock/batch/custody
totals and movement count/quantity by type). The exporter cross-checks its own files against those aggregates before finishing.

Personal data in the bundle: `users` = `{id, name, email}` of users referenced by an exported row only; custody events carry
`subjectRef = 'nm1_' + first 40 hex of HMAC-SHA256(NORASTOCK_SUBJECT_REF_KEY, "<organizationId>:<patientId>")` instead of
`patientId`. `appointmentId`, `treatmentCaseId`, `treatmentPlanProcedureId`, `serviceId`, `treatmentPackageId`, `packageApplicationId`
are opaque ids and stay.

## 4. Mapping (what the importer writes)

| NoraMedi | NoraStock |
|---|---|
| `clinicId` | `siteId` (via `IntegrationSiteLink`) |
| every inventory/ledger id | same id |
| `User` (actors/custodians) | `ExternalIdentity(externalSubject = NoraMedi user id)` → `User` with email `${sha256(issuer|userId).slice(0,24)}@${integrationId.slice(0,8)}.federated.invalid` (identical to `src/integration/federation.ts`), `Membership` role `VIEWER`, `allSites=false`, **no SiteAccess**. Existing identities/memberships are reused and never changed; real roles arrive on first federated login. New users reuse the NoraMedi id when free. |
| `InventoryItem.organizationId` | target organization; `maximumStock` = NULL (NoraStock-only column) |
| transaction `treatmentPlanProcedureId` | `externalRefType='treatment_procedure'`, `externalRefId` |
| transaction `packageApplicationId` | `externalRefType='package_application'`, `externalRefId` (for `package_completed` movements the procedure link stays in `referenceType='PROCEDURE'/referenceId`) |
| `treatmentCaseId` / `serviceId`∥`treatmentPackageId` | `externalGroupRef` / `externalServiceRef` |
| any clinical link | `externalSource='noramedi'` |
| custody event `subjectRef`, `appointmentId`, case, procedure | `subjectRef` (validated `nm1_` token), `externalVisitRef`, `externalGroupRef`, `externalRefType/Id` |
| `InventoryCountSession.scopeType='CLINIC'` | `'SITE'` |
| `PurchaseInvoice.documentKey` | **NULL** (the scanned file lives in NoraMedi object storage and is not copied) |
| recipes (`AppointmentTypeMaterial`/`TreatmentPackageMaterial`) | not imported (NoraMedi keeps clinical config). Optional `--recipes-as-kits` seeds non-optional `ON_TREATMENT_COMPLETED` lines as `ConsumptionKit(externalKey = serviceId | package:<id>)`. |

`currentStock`, batch and custody quantities are copied **as they are in the source**; they are never recomputed from the ledger and
the ledger inserts do not touch them. Source inconsistencies (e.g. active custody exceeding stock, duplicate serials, a secondary
clinical link that cannot be represented) are listed as **source anomalies / mapping anomalies** and do not fail the migration.

Not migrated: `StockRequest`, `InventoryTransactionBillingFact` (no application writers; confirm with the VEM-008 owner),
`EInvoiceSourceLink` (stays in NoraMedi and keeps pointing at the preserved movement ids; the local movement rows must therefore remain
available to NoraMedi — they do, as a projection), activity logs, notifications, sterilization data.

## 5. Rehearsal (mandatory before any production attempt)

1. Restore a recent NoraMedi backup to a **staging** database; provision a staging NoraStock organization linked to a staging issuer.
2. Run sections 6.1–6.6 exactly as written against staging. Keep the JSON reports. Time every step to size the freeze window.
3. Re-run `import.ts --apply` once more: every entity must report `inserted 0` (idempotency proof).
4. Run the NoraMedi projection sync and the verification queries (section 8). Rehearse the rollback in section 9B on staging.

## 6. Cutover steps (per organization; all clinics of the organization together)

Replace `<…>` values. All commands print no secrets; DSNs come from the environment.

**6.0 Freeze [AUTH]** — schedule outside clinic hours. No procedure completions, manual material usage, stock movements, custody
operations, counts or purchase-invoice approvals in NoraMedi for the organization until step 6.8. Record
`SELECT "clinicId", count(*), max("createdAt") FROM "InventoryTransaction" WHERE "clinicId" = ANY(<clinic ids>) GROUP BY 1` (and the same for `InventoryCustodyEvent`) as the freeze marker. If NoraMedi
has an organization-level maintenance switch use it; otherwise the freeze is operational.

**6.1 Export [AUTH — reads production]**
```bash
cd <DisKlinikCRM checkout>
export NORAMEDI_EXPORT_DATABASE_URL='postgresql://<ro_role>:<password>@<host>:5432/<db>?sslmode=require'
export NORASTOCK_SUBJECT_REF_KEY='<same key as the adapter>'
server/node_modules/.bin/tsx scripts/norastock-export/export.ts \
  --organization-id <noramedi-organization-uuid> [--clinic-ids <id1,id2>] \
  --out /secure/bundles/<org>-<yyyymmdd> --i-understand-this-is-read-only
```
Record the printed `manifestSha256` and the `rowCounts`. Check `manifest.warnings` is empty and the key fingerprint (section 2).

**6.1b Independent privacy validation** (read-only; the exporter's own leak guard only knows patient ids, this scan works from the other
direction and also needs no trust in the exporter's redaction):
```bash
cd <norastock>/apps/api
NORASTOCK_SUBJECT_REF_KEY='<same key>' NORAMEDI_SCAN_SOURCE_DATABASE_URL='<read-only DSN of the NoraMedi DB>' \
../../node_modules/.bin/tsx scripts/migration/privacy-scan.ts --bundle /secure/bundles/<org>-<yyyymmdd> --source-from-database \
  --json-out /secure/reports/<org>-privacy.json
```
It loads the organization's patient ids / names / phones / e-mails, appointment ids and password hashes from the source DB (read-only
transaction) and scans every byte of every bundle file for them, plus shape detectors (11-digit identity numbers, phones, e-mails, JWT, PEM,
Bearer tokens outside the intentionally exported staff/supplier contact fields), plus structural rules (redacted free-text columns are null,
no `patientId`/name/hash keys, every `subjectRef` is an `nm1_` token derivable from a real patient with the HMAC key, distinct subject count
equals the manifest). Exit 0 = `PRIVACY: CLEAN`; findings never print the matched value (entity, line, 10-hex fingerprint only). Do not
proceed to 6.3 on anything but CLEAN.
To prove nothing was written during the freeze, export a second time into another directory just before step 6.8 and compare
`jq .files <dirA>/manifest.json` with `jq .files <dirB>/manifest.json`: identical hashes = identical data.

**6.2 Provision/link the NoraStock organization [AUTH]** — the importer needs `IntegrationTenantLink` + one `IntegrationSiteLink` per
clinic. Two routes:
* *Simple*: `POST /api/norastock/provision` from NoraMedi (OWNER/ORG_ADMIN; optional `{ "clinicIds": [...], "linkCode": "…" }` to
  adopt an existing NoraStock organization). **Caution:** this route also upserts `NorastockClinicLink(status='active')`, i.e. it *is* the
  switch to managed mode (section 7) — from this moment local writes are refused and consumption goes to the still-empty NoraStock.
  Only do it inside the freeze and do not unfreeze before 6.6 is clean.
* *Safer*: NoraStock platform operators create the links on the NoraStock side only (signed provision assertion against
  `/api/integration/v1/provision`, or an integration link code), and the NoraMedi provision call is made in step 7.

**6.3 Dry-run import** (default mode; rolls back everything)
```bash
cd <norastock>/apps/api
export NORASTOCK_IMPORT_DATABASE_URL='postgresql://<migrator>:<password>@<host>:5432/<norastock-db>?sslmode=require'
../../node_modules/.bin/tsx scripts/migration/import.ts \
  --bundle /secure/bundles/<org>-<yyyymmdd> --integration-issuer <issuer> \
  --expect-manifest-sha256 <manifestSha256> --allow-remote-target --json-out /secure/reports/<org>-plan.json
```
Read: per-entity `bundle / inserted / identical / conflicts / failed`, `PROBLEMS`, `mapping anomalies`, the user line, and
`RECONCILIATION: CLEAN`. Exit code 0 only when everything is clean. A non-zero exit never wrote anything.

**6.4 Apply [AUTH — writes production NoraStock]**
```bash
../../node_modules/.bin/tsx scripts/migration/import.ts \
  --bundle <dir> --integration-issuer <issuer> --expect-manifest-sha256 <sha> \
  --apply --confirm-database <norastock-db-name> --allow-remote-target --json-out /secure/reports/<org>-apply.json
```
One transaction: users → units → locations → suppliers → items → batches → invoices → movements → counts → custody → supplier ledger → in-transaction
reconciliation → `AuditLog` row `migration.noramedi.import` → COMMIT (only if clean). Any failure rolls the whole import back.

**6.5 Independent reconciliation**
```bash
../../node_modules/.bin/tsx scripts/migration/reconcile.ts --bundle <dir> --integration-issuer <issuer> \
  --allow-remote-target --json-out /secure/reports/<org>-reconcile.json
```
Must end `RECONCILIATION: CLEAN` (exit 0). It checks: row counts per entity vs manifest and target; per-item `currentStock`; per-batch quantity;
per-custody-record quantity/location/active flag; per-site totals vs the manifest's independent aggregates; serial uniqueness; lot/serial set
equality per item; active/terminal custody consistency (source anomalies reported separately); same-site referential integrity; every movement
present by id with identical quantity/type/createdAt (+ all other columns); custody-event and supplier-ledger content; `subjectRef` shape
(no raw patient id); user → federated identity → membership. Exit 1 = migration error; exit 2 = unusable bundle/arguments.

**6.6 Review source anomalies** — listed under `SOURCE ANOMALIES`. They already exist in NoraMedi and were copied faithfully; file them as
data-quality follow-ups. They do not block.

**6.7 Switch the clinics to managed mode** — section 7.

**6.8 Unfreeze** after sections 7 and 8 pass. Keep a heightened watch (section 10).

Flags to know: `--post-live` (target already took live writes: balances are not compared, mutable rows are compared on identity fields,
ledgers on every column), `--strict` (compare every column of mutable rows when deciding identical vs conflict), `--recipes-as-kits`.

## 7. Switching a clinic to managed mode (NoraMedi side) [AUTH]

1. Deploy a NoraMedi build that contains the adapter (`server/src/services/norastock/**`, migrations `20271218091000_norastock_integration` … `20271218096000_norastock_vem_scope_projection_gate`).
2. Configure (names from `server/.env.example`): `NORASTOCK_INTEGRATION_ENABLED=true`, `NORASTOCK_BASE_URL`, `NORASTOCK_PUBLIC_URL`,
   `NORASTOCK_ISSUER` (= the issuer used in `--integration-issuer`), `NORASTOCK_KEY_ID`, `NORASTOCK_SIGNING_KEY_PEM|_FILE`,
   `NORASTOCK_WEBHOOK_SECRET`, `NORASTOCK_SUBJECT_REF_KEY` (same as the export), and `OUTBOX_DISPATCH_ENABLED=true`.
3. Create the per-clinic link. Normal path: `POST /api/norastock/provision` (OWNER/ORG_ADMIN), which upserts `NorastockClinicLink` with
   `status='active'` for every clinic NoraStock confirmed. `NorastockClinicLink.organizationExternalId` = NoraMedi organization id and the
   external site id = clinic id — the same pair the importer resolved.
4. From this point the legacy inventory write paths of an `active` **or** `suspended` clinic answer 409
   `LOCAL_INVENTORY_READ_ONLY_NORASTOCK_MANAGED`; clinical consumption goes through the reserve/commit saga; the local inventory tables
   become a read-only projection.
5. Start the projection sync: `cd server && npx tsx src/scripts/norastockProjectionSync.ts` (all active clinics) or `--clinic <clinicId>`;
   schedule it (cron/job). It upserts movements **by id**: the migrated rows already exist locally with the same ids, so the first run changes
   nothing for them and then follows the NoraStock movement feed.
6. Smoke on one clinic: open "Stok" (launch into NoraStock), complete a test procedure with a recipe in `block` mode, confirm a movement id
   appears in both systems.

## 8. Verification queries

NoraMedi (source of truth until the switch), per clinic:
```sql
SELECT "clinicId", count(*) AS items, sum("currentStock") AS stock FROM "InventoryItem" WHERE "clinicId" = ANY($1) GROUP BY 1;
SELECT "clinicId", type, count(*), sum(quantity) FROM "InventoryTransaction" WHERE "clinicId" = ANY($1) GROUP BY 1,2 ORDER BY 1,2;
SELECT "clinicId", location, sum(quantity) FROM "InventoryCustodyRecord" WHERE "clinicId" = ANY($1) GROUP BY 1,2 ORDER BY 1,2;
```
NoraStock, same shape (map `siteId` back to the clinic through the link):
```sql
WITH m AS (SELECT l."externalSiteId" AS clinic, l."siteId" FROM "IntegrationSiteLink" l JOIN "IntegrationClient" c ON c.id = l."integrationId" WHERE c.issuer = '<issuer>')
SELECT m.clinic, count(*) AS items, sum(i."currentStock") AS stock FROM "InventoryItem" i JOIN m ON m."siteId" = i."siteId" GROUP BY 1;
-- movements: replace the select list with   t.type, count(*), sum(t.quantity)   FROM "InventoryTransaction" t JOIN m ON m."siteId" = t."siteId" GROUP BY 1,2
```
Regulatory spot checks (ids must exist unchanged): take 20 movement ids that NoraMedi already reported (DHBS 102/302 sources, VEM
`VEM_HASTA_MALZEME`, `EInvoiceSourceLink.inventoryTransactionId`) and run
`SELECT id, type, quantity, "createdAt", "externalRefType", "externalRefId" FROM "InventoryTransaction" WHERE id = ANY('{…}')` in NoraStock;
compare quantity/type/createdAt with NoraMedi.
Privacy: `SELECT count(*) FROM "InventoryCustodyEvent" WHERE "subjectRef" IS NOT NULL AND "subjectRef" !~ '^nm1_[0-9a-f]{40}$'` must be 0, and
the NoraMedi adapter must derive the same token for a known patient (compare one `subjectRef` for a patient you can resolve in NoraMedi).
Users: `SELECT count(*) FROM "ExternalIdentity" e JOIN "IntegrationClient" c ON c.id = e."integrationId" WHERE c.issuer = '<issuer>'` equals
`manifest.rowCounts.users`.

## 9. Rollback

NoraMedi's inventory tables are **never modified by the migration** (export is read-only) and stay in place until a separate, later cleanup.

**A — before any clinic is linked/switched in NoraMedi.** Nothing changed in NoraMedi. A dry-run or a failed/aborted apply left NoraStock untouched
(single transaction). An *applied but abandoned* import is removed by restoring the pre-import NoraStock backup, or with the tenant purge CLI
(`apps/api/scripts/tenant`, dry-run first; ledger deletion goes through its audited `norastock.ledger_purge` path) [AUTH]. Do not hand-delete ledger rows.

**B — after the switch, before the first live write in NoraStock** (cleanest revert window). With writes stopped on both sides:
1. run one more projection sync so the local tables equal NoraStock (`norastockProjectionSync.ts --clinic <id>`);
2. per clinic set `NorastockClinicLink.status = 'unlinked'` (a database update on NoraMedi [AUTH]; `suspended` is **not** a revert — it keeps legacy writes blocked) and/or set
   `NORASTOCK_INTEGRATION_ENABLED` back to anything but `true` (every legacy path then behaves byte-for-byte as before);
3. verify with the section 8 queries and a test movement in NoraMedi; keep the NoraStock tenant (do not purge) until the post-mortem is done.

**C — after live writes in NoraStock.** The local projection only mirrors **items and movements**; lots/serials, custody, counts,
suppliers and purchase invoices created in NoraStock after the switch do not exist in NoraMedi. A revert would lose them, so after the first
such write the plan is **fix forward** (NoraStock backup/restore for data issues; disable only the failing path). If a revert is nevertheless
required it needs a NoraStock → NoraMedi data export that this tooling does not provide: escalate before attempting.

Cleanup of the NoraMedi tables (forward-only drop migration, `EInvoiceSourceLink` FK conversion, VEM projection tables) is a separate change that
needs its own authorization and must only happen after at least one full regulatory cycle (VEM/DHBS) has been verified on the projection; take a final
export and `pg_dump` first.

## 10. After the cutover

Watch: NoraStock `/readyz`, outbox `DEAD` events, NoraMedi `NorastockOutboundOperation.status='failed'`, `NorastockWebhookInbox.status='failed'`, projection
sync lag, low-stock notifications, `INSUFFICIENT_STOCK_FOR_TREATMENT` rates. Re-run `reconcile.ts --post-live` after the first day: ledger rows must still
match by id (balances are expected to move). Keep the bundle, the manifest hash, the three JSON reports and this checklist as migration evidence.

## 11. What requires production authorization

* Granting/using a read-only DB role on the **NoraMedi production** database and running the export (it reads patient-adjacent data; the key
  `NORASTOCK_SUBJECT_REF_KEY` is a production secret).
* Moving the bundle (staff names/emails, supplier contacts) between environments and its retention/deletion.
* Provisioning/linking the NoraStock organization and sites, registering the NoraMedi issuer key (`IntegrationClient`/`IntegrationKey`).
* `import.ts --apply` against the **production NoraStock** database (and `--allow-remote-target`).
* Setting `NORASTOCK_*` variables, `OUTBOX_DISPATCH_ENABLED`, calling `/api/norastock/provision`, any `NorastockClinicLink` change, scheduling the projection sync.
* The freeze window itself (clinical impact: procedure completion in `block` mode depends on NoraStock stock after the switch).
* Any rollback step in section 9, tenant purge, and the later NoraMedi table cleanup.

## 12. Known limitations and risks

* One organization = one transaction. Very large ledgers (millions of rows) need a measured rehearsal (memory/time); there is no resume — a failed or killed apply leaves nothing behind (verified, section 13.3) and is simply re-run from zero.
* Float quantities are copied bit-for-bit (`double precision`); comparisons use the same values (reconcile tolerance 1e-6 only for aggregate sums).
* Balances equal the source snapshot at export time: any NoraMedi write after the export is not in NoraStock. The freeze (and the two-export hash comparison) guards that.
* `--clinic-ids` exports a subset; rows referencing an item/batch of a non-exported clinic are impossible in NoraMedi (clinic-scoped FKs), but users are exported by reference and mapped across the whole organization.
* A user referenced by an export row but outside the organization aborts the export (cross-tenant staff data is never exported).
* Federated users start as `VIEWER`; operational custody/purchasing roles appear only after their first launch from NoraMedi. Pending custody handovers refer to the user, not to a role, so they survive.
* Re-running after go-live requires `--post-live`; it can still add missing historical rows but it never touches balances.

## 13. Verified rehearsal on synthetic data (evidence)

Everything below ran against disposable loopback databases (`noramedi_migration_src`: the NoraMedi schema at its migration head, 436
migrations, filled by the deterministic generator; `norastock_test_migration`: NoraStock at its migration head) with **fake data only**.
Nothing was run against production, a Ministry endpoint or a real mailbox.

### 13.1 Reproduce

```bash
# NoraMedi checkout: disposable DB with the NoraMedi schema (prisma migrate deploy); NoraStock: disposable DB with its migrations.
cd <norastock>/apps/api
NORASTOCK_SUBJECT_REF_KEY=synthetic-e2e-subject-ref-key-0123456789 \
../../node_modules/.bin/tsx scripts/migration/e2e/runCrossRepoE2E.ts \
  --noramedi-repo <DisKlinikCRM checkout> \
  --noramedi-db-url postgresql://<user>:<pw>@127.0.0.1:5432/noramedi_migration_src \
  --norastock-db-url postgresql://<user>:<pw>@127.0.0.1:5432/norastock_test_migration \
  --api-port 4430 --evidence-out evidence.json          # add --skip-adapter for the NoraStock-only phases
```
33 recorded phases, about 2.5 minutes, exit code 1 if any phase fails; the evidence JSON holds counts/timings only (no connection strings, no
personal data). The hosted variant is `.github/workflows/norastock-integration-validation.yml` in the (private) NoraMedi repository; the
NoraStock repository itself is public and cannot check NoraMedi out, so its CI instead runs `test/db/migration/syntheticExport.test.ts` on a
**committed synthetic export** (`test/fixtures/migration/synthetic-export/`: 3 bundles + the fake "must never appear" list, produced by the
generator and the exporter; see its README). That test (19 cases, about 11 s) covers privacy (+ negative controls), checksum/tamper refusal,
dry-run purity, interrupted-import and per-organization isolation drills, apply, full reconciliation, idempotent re-run and reconciler
negative controls. The older `noramediMigration.test.ts` (32 cases) needs a NoraMedi checkout and is skipped without one.

### 13.2 Evidence (one run; counts are exact, timings are on a shared 4-CPU machine)

| | org 1 (2 clinics) | org 2 (3 clinics) | org 3 (1 clinic) |
|---|---|---|---|
| Items (QUANTITY/LOT/SERIALIZED, conversions, fractional units) | 72 | 108 | 36 |
| Batches (lots/serials, expiry, GS1/HIBC) | 237 | 283 | 108 |
| Movements (4 years of history; in/out/adjustment, reversals, count corrections) | 2 292 | 2 799 | 1 476 |
| Custody records / events (warehouse → staff → practitioner → consumed, returns, in transit, splits) | 338 / 846 | 393 / 1 004 | 150 / 373 |
| Purchase invoices (draft, approved, cancelled) / lines | 52 / 322 | 63 / 426 | 31 / 177 |
| Supplier ledger rows, count sessions / lines | 89, 16 / 192 | 96, 24 / 288 | 46, 8 / 96 |
| Distinct pseudonymous subjects (`subjectRef`) | 57 | 74 | 34 |
| Rows inserted by the import (the 13 inventory entities; users / identities / memberships are counted separately) | 4 484 | 5 526 | 2 515 |
| Export time | 0.39 s | 0.53 s | 0.42 s |
| Privacy scan (3.4 / 4.1 / 1.9 MB scanned, 11 081 known values, 0 findings) | 8.0 s | 9.9 s | 5.0 s |
| Dry-run import incl. in-transaction reconciliation (58 checks) | 1.2 s | 1.6 s | 1.1 s |
| Standalone reconciliation: checks passed / failed, missing / extra / differing rows | 58 / 0, 0 / 0 / 0 | 58 / 0, 0 / 0 / 0 | 58 / 0, 0 / 0 / 0 |
| Source anomalies / mapping anomalies | 0 / 0 | 0 / 0 | 0 / 0 |
| Users → federated identities + VIEWER memberships | 11 | 16 | 6 |

Whole dataset: 6 567 movements, 2 223 custody events, 881 custody records, 628 batches, 216 items, 146 invoices, 231 supplier ledger rows;
about 12.6 k migrated rows (excluding recipes and clinics). Reconciliation checks that must pass (zero tolerance, all pre-live): per-item
`currentStock`, per-batch quantity, per-custody-record quantity/location/active flag, per-site totals vs the exporter's independent SQL
aggregates, no negative balance, supplier ledger debit/credit/net per supplier, invoice count and subtotal/VAT/total per clinic and status,
active custody per holder and location, movement count and quantity per clinic and type, lot/serial set equality, serial uniqueness, same-site
referential integrity, users → identity → membership, `subjectRef` shape, **no unexpected duplicates** (unique ids in the bundle, no extra
duplicate movement postings in the target) and **no cross-tenant association** (every migrated row sits in a site of the target organization;
no bundle id exists in a site outside it; no imported user is mapped into another organization).

### 13.3 Drills (all passed; each asserts the exact row counts of 24 tables before and after)

| Drill | Result |
|---|---|
| Dry-run of all 3 organizations | exit 0, plan + 58 reconciliation checks printed, **0 rows written** |
| Privacy negative controls (10 injected leaks: patient id, name, phone, identity number, appointment id, free-text marker, password hash, raw `patientId` key, unlisted 11-digit number, unlisted e-mail) | every injection detected (exit 1) |
| Checksum tamper (flipped byte, deleted line, appended line, removed file, extra file, edited manifest, wrong pinned `--expect-manifest-sha256`) | importer refuses (exit 2) with the specific reason; `reconcile.ts` refuses too; nothing written |
| Interrupted import (`--inject-failure-after-chunks 1 / 5 / 14`, a hook that is only honoured for loopback targets) | exit 2 `INJECTED_FAILURE`, **0 rows left behind** each time |
| Import killed with `SIGKILL` while its transaction is open | PostgreSQL rolls back, 0 backends left, **0 rows left behind**; re-running succeeds |
| Partial failure in one organization (org 2 aborts mid-way while org 1 is applied) | org 2 has 0 rows, org 1's 4 506 rows unchanged and its reconciliation still clean; org 2 then applies normally |
| Repeating a completed apply | every entity `inserted 0`, 0 conflicts, note `NO-OP: ... already imported`, row counts identical |
| NoraMedi source untouched | md5 of movements / balances / custody records identical before the export and after import + reconciliation |
| Reconciler negative controls (DB test) | +5 on an item balance, +3 on a batch, +2 on a custody record, +10 on an invoice total, an extra supplier ledger row: each makes the reconciliation FAIL with the expected check, and reverting restores CLEAN |

### 13.4 Activation and post-activation (real NoraMedi adapter modules against the running NoraStock API)

1. The NoraMedi issuer key is registered (`IntegrationClient` + `IntegrationKey`; production: a NoraStock platform operator) and every
   organization is **provisioned through the signed provision API** (tenant link + one site link per clinic; replay is idempotent); the
   importer then ran against exactly those links.
2. Activation = `NorastockClinicLink(active)` + inventory module entitlement per clinic in NoraMedi.
3. Per organization, on **migrated** data: the API lookup returns the migrated balance; a consume (−3) decreases stock by exactly 3 and its
   replay does nothing; a reversal restores the balance and its replay is a no-op; a reversal of a **migrated movement id** restores that
   movement's quantity and a second reversal is refused (`ALREADY_REVERSED`); a custody **handover (manager override) + acceptance** moves a
   migrated STAFF parcel to IN_TRANSIT and then PRACTITIONER with exactly two new custody events and the migrated history untouched; the
   movement feed serves migrated and new movements without duplicates.
4. Projection sync (`norastockProjectionSync.ts`, unchanged): first run projected 6 576 feed rows (6 567 migrated + 9 new), the second run only the
   overlap (9 movements, 6 items): no duplicates. Verified: all pre-sync NoraMedi movements still exist with identical item/type/quantity/
   timestamp/batch/reason/procedure link, the 9 new movement ids are projected under their NoraStock ids, the regulatory references
   (e-invoice source links → movement ids, 12 per clinic) still resolve identically in NoraMedi and exist in NoraStock, and every
   projected item balance equals NoraStock.
5. **FINDING (not fixed here; the projection is being hardened elsewhere):** the first sync rewrites `referenceType`/`referenceId` of
   already-present migrated movements that have a procedure link (`CUSTODY_EVENT` + custody-event id → `PROCEDURE` + procedure id): 155 / 189 / 89
   movements in the three organizations. Quantities, types, timestamps and clinical links are unaffected, but the local reference to the custody
   event is lost. The driver prints it as a FINDING (`verify-sync --strict-projection` turns it into a failure).

### 13.5 Recovery / rollback behaviour (section 9) as exercised

* **9A** — a `pg_dump` taken after provisioning and before the first apply was restored into a scratch database: its footprint equals the
  pre-import state (24 rows of provisioning), `reconcile.ts` reports every bundle row missing (exit 1), and `import.ts --apply` into the restored
  database succeeds again (rollback → re-import works); the live database holds 12 699 rows. Cost here: pg_dump 0.2 s; restore, reconcile and re-import together 2.6 s.
* **9B** — with the real NoraMedi guard (`assertLocalInventoryWritable`) active links refuse legacy local inventory writes; setting
  `NorastockClinicLink.status='unlinked'` allows them again; re-linking refuses them again.
* Not exercised (needs a deployed NoraMedi server / production-like operations): `POST /api/norastock/provision` itself, the outbox consumer
  `norastock-operation`, the webhook worker, and the tenant purge CLI.

## 14. End-to-end release and cutover sequence (NORASTOCK-003, final implementation)

Candidates (exact commits are in the NoraMedi final report `docs/integrations/norastock/final-report-003-tr.md`): NoraStock `main`;
NoraMedi `claude/norastock-security-hotfix` (H3/M4 + L8, independent of NoraStock); NoraMedi `claude/inspiring-newton-vi59tv`
(integration: adapter, BFF, projection, lifecycle, privacy ownership, export freshness guard; legacy inventory still present for
unmanaged clinics); NoraMedi `claude/norastock-legacy-cleanup` (post-cutover build: legacy inventory removed, start-up cutover gate).
Ancestry: hotfix ⊂ integration ⊂ cleanup (each later candidate merges the earlier one); NoraStock is a separate repository pinned by
`norastock-integration-validation.yml`.

The order is dictated by three facts of the implementation: (1) the integration build is inert until a clinic is linked (no
`NorastockClinicLink` = byte-for-byte legacy behaviour, `norastockUnmanagedPathUnchanged` suite), so it can ship before NoraStock serves
production; (2) the BFF overlay **fails closed** without NoraStock's `POST /api/v1/inventory/free-text-ownership`, so NoraStock must run a
build that has `FreeTextOwnership` (migration `20261211100000`) before the first clinic is linked; (3) the cleanup build **refuses to start**
while any clinic with local inventory is unlinked (`cutoverGuard.ts`), so it can only be deployed after every inventory clinic is migrated
and linked.

| # | Step | Where | Reversible? | Gate / evidence |
|---|---|---|---|---|
| 1 | Merge + deploy the NoraMedi **security hotfix** (H3 custody return/handover authorization, M4 cost/expiry projection, L8 data fix migration `20271218090000_inventory_custody_terminal_split_inactive`; NORASTOCK-005 H3 follow-up: no handover out of RETURN_PENDING, no return of un-held warehouse stock) | NoraMedi production | Code: yes (redeploy previous). L8 migration: forward-only flag fix (`isActive` of terminal split parcels), no information lost; affected ids recoverable from the pre-deploy backup | Full hosted CI of the hotfix head; `pg_dump` before the migration [AUTH] |
| 2 | **NoraStock staging**: deploy NoraStock `main` to an isolated staging (own DB, own secrets, `docs/operations/*`), run migrations, smoke (`/readyz`, CI smoke), restore drill | NoraStock staging | Yes (disposable) | NoraStock CI green at the exact commit |
| 3 | Merge + deploy the NoraMedi **integration** build with `NORASTOCK_INTEGRATION_ENABLED` unset/false | NoraMedi production | Yes (redeploy; integration migrations are additive: `20271218091000`, `20271218092000`, `20271218093000`, `20271218094000`, `20271218095000`, `20271218096000` (VEM scope gate: one nullable column + `CREATE OR REPLACE vem.vem_scope_clinic_ids()`, same signature / grants)) | Full hosted CI of the integration head; behaviour identical for every clinic (no links exist) |
| 4 | **Isolated staging integration**: staging NoraMedi (synthetic data) ↔ staging NoraStock; run `norastock-integration-validation` equivalent (synthetic chain 35/35 incl. privacy), adapter E2E, UX-parity harness (`npm run parity:*`), VEM/DHBS regression on the projection | Staging only | Yes | All green; no Ministry endpoint configured in staging |
| 5 | **Production readiness**: NoraStock production deployed (empty tenant), backups + PITR verified on both DBs, key ceremony (issuer key, `NORASTOCK_SUBJECT_REF_KEY`), read-only export role, freeze window agreed with the clinics | Both productions | Yes until 6.4 | Section 2 prerequisites; [AUTH] |
| 6 | **Controlled migration** per organization: freeze (6.0) → export (6.1) → privacy scan CLEAN (6.1b) → provision NoraStock side only (6.2 *safer*) → dry-run (6.3) → apply (6.4) | NoraStock production | 6.3: nothing written. 6.4: reversible by restoring the pre-import NoraStock backup or tenant purge (section 9A) while no clinic is linked | Manifest hash pinned; dry-run CLEAN |
| 7 | **Reconciliation** (6.5) + source anomalies review (6.6); second export hash equality proves the freeze held | NoraStock production (read-only) | — | `RECONCILIATION: CLEAN` |
| 8 | **Activation**: section 7 — set `NORASTOCK_*` on NoraMedi, link clinics (`NorastockClinicLink` active), first projection sync, section 8 queries, unfreeze | NoraMedi production | Reversible by section 9B **only until the first live NoraStock write**; afterwards fix forward (9C). Note: a BFF write that carries a free-text field erases NoraMedi's retained copy of that field (privacy contract) — after such writes a 9B revert cannot restore that text from NoraMedi | Projection `completeness=OK`; VEM/DHBS readers not blocked; low-stock alerts flowing. **VEM is gated by the database**: a newly managed clinic returns 0 rows to the Ministry role until its first OK sync sets `NorastockSyncCursor.vemProjectionInitializedAt` (check below) |
| 9 | Observe at least one full regulatory cycle (VEM export + DHBS reporting) on the projection | Production | — | Reports equal NoraStock; no `NORASTOCK_PROJECTION_NOT_CURRENT` refusals outstanding |
| 10 | Merge + deploy the NoraMedi **legacy cleanup** build with `NORASTOCK_POST_CUTOVER=true` | NoraMedi production | Code: yes (redeploy the integration build — it still contains the legacy code and the data tables are untouched; the cleanup build drops no table) | Full hosted CI of the cleanup head; the start-up gate itself verifies every inventory clinic is linked (fails closed, lists clinic ids) |
| 11 | **Post-cutover verification**: section 10 watch list, `reconcile.ts --post-live` after day 1, UX smoke of inventory screens per role, VEM/DHBS export dry-runs | Production | — | All green |
| 12 | Later, separately authorized: NoraMedi table cleanup (forward-only drop migration), only after step 9 evidence and a final export + `pg_dump` | NoraMedi production | **Irreversible** (data drop) | [AUTH], own change |

Rollback / recovery if a step fails: steps 1–3 redeploy the previous build; step 4 is staging only; steps 6–7 restore the pre-import
NoraStock backup / tenant purge (9A) and repeat; step 8 → 9B (unlink) before the first live write, 9C (fix forward) after; step 10 →
redeploy the integration build (the gate never needs to be disabled); never set `NORASTOCK_POST_CUTOVER=true` to get past a refusal —
link or migrate the listed clinics instead. Irreversible operations: production writes after step 8 (live NoraStock data that NoraMedi does
not hold), free-text erasure on BFF writes (by design, privacy), the step-12 table drop.

## 15. NORASTOCK-005 final sequence and commands (supersedes the candidate list of section 14)

NoraMedi `main` now contains PR #1622 (VEM/DHBS SQL simplification, LOCAL dictionaries); every NoraStock candidate is aligned with it and
its NoraMedi migrations sort after `20271217090000_vem_dhbs_sql_simplification_views`:
`20271218090000` (L8, hotfix) · `20271218091000` integration · `20271218092000` clinic lifecycle · `20271218093000` projection state ·
`20271218094000` procurement projection · `20271218095000` transaction projection origin · `20271218096000` VEM scope gate. None of them
was ever applied anywhere; the renames are content-free. Exact candidate commits and CI runs: NoraMedi `docs/integrations/norastock/final-report-005-tr.md`.

What changed in the sequence of section 14:
- **Step 1** (hotfix) also carries the H3 follow-up (`RETURN_REQUIRES_HELD_SOURCE`, `HANDOVER_REQUIRES_CUSTODIED_SOURCE` for RETURN_PENDING).
- **Step 2** NoraStock `main` must contain `23cf54e` or later (same custody rule, demo tenant script, audit actor names; contract 1.3.0).
- **Step 8 (activation)**: the operational rule "add a managed clinic to `vem.clinic_ids` only after its projection is OK" is now
  enforced by `vem.vem_scope_clinic_ids()`; the Ministry login may keep the clinic id in its role setting, it simply sees 0 rows for that
  clinic until the first OK sync of the management period. A later lag / re-bootstrap / suspension does NOT remove access (DHBS readers and
  exports refuse with `INVENTORY_PROJECTION_NOT_CURRENT` instead). Verify per clinic:
  ```sql
  SELECT l."clinicId", l.status, c.completeness, c."lastCompleteSyncAt", c."vemProjectionInitializedAt"
    FROM "NorastockClinicLink" l LEFT JOIN "NorastockSyncCursor" c ON c."clinicId" = l."clinicId" ORDER BY 1;
  ```
- **Audit visibility**: inventory actions through the BFF write the legacy NoraMedi `AuditLog` / `ActivityLog` rows again (best effort
  mirror, `docs/integrations/norastock/audit-visibility.md`); the authoritative audit trail is NoraStock's append-only `AuditLog`.
- **Production demo account** (optional, separately authorized): a NoraStock demo tenant is provisioned with
  `npm run tenant:demo -w apps/api -- --integration-issuer <iss> --noramedi-organization-id <id> --noramedi-site-id <clinicId> --operator "<name>"`
  (dry run; add `--confirm`), see `docs/operations/demo-tenant.md`; NoraMedi's production demo provisioning refuses local inventory for an
  unlinked demo clinic.

Merge order (each step needs its own authorization; none is executed by this runbook):
1. NoraMedi `main` ← PR #1622 (done in NORASTOCK-005).
2. NoraMedi `main` ← `claude/norastock-security-hotfix` (independent; deploy; `pg_dump` before `20271218090000`).
3. NoraStock `main` (≥ `23cf54e`) → isolated staging, then production (empty), backups / PITR verified.
4. NoraMedi `main` ← `claude/inspiring-newton-vi59tv` with `NORASTOCK_INTEGRATION_ENABLED` unset (inert, additive migrations).
5. Staging integration verification (`norastock-integration-validation` equivalent, parity harness, VEM/DHBS on the projection).
6. Per organization: section 6 (freeze → export → privacy scan → dry-run → apply) → reconciliation CLEAN → section 7 activation →
   projection OK (VEM gate opens by itself) → one full VEM + DHBS cycle observed.
7. NoraMedi `main` ← `claude/norastock-legacy-cleanup`, deploy with `NORASTOCK_POST_CUTOVER=true` (start-up gate refuses while any
   inventory clinic is unlinked).
8. Later, separately: NoraMedi inventory table drop (`docs/integrations/norastock/post-cutover-schema-removal.*`, irreversible).

Command batches (safe, read-only or local; production variants need [AUTH]):
```bash
# candidate verification (any machine with a disposable PostgreSQL)
git fetch origin claude/norastock-security-hotfix claude/inspiring-newton-vi59tv claude/norastock-legacy-cleanup
cd server && DATABASE_URL=postgresql://localhost:5432/nm_disposable_test npx prisma migrate deploy
npx tsx src/tests/dbVerification/norastockProjectionFakeFeed-integrity.test.ts      # incl. §11 VEM scope gate
npx tsx src/tests/dbVerification/norastockBffAuditMirror-integrity.test.ts
```
```bash
# projection status of every managed clinic (NoraMedi production, read-only) [AUTH]
psql "$NORAMEDI_READONLY_URL" -c 'SELECT l."clinicId", l.status, c.completeness, c."vemProjectionInitializedAt" FROM "NorastockClinicLink" l LEFT JOIN "NorastockSyncCursor" c USING ("clinicId")'
```
Rollback additions: the VEM gate migration is reversible by redeploying the previous build only together with a forward migration that
restores the previous `vem.vem_scope_clinic_ids()` body (the added column is harmless); never clear `vemProjectionInitializedAt` by hand to
"hide" a clinic, use the Ministry role setting.

## 16. Bulk activation, pacing, user communication and backup pairing (NORASTOCK-007, learned at staging)

Staging cutover of 174 organizations (NORASTOCK-006) showed that the data phases scale, but the **activation step does not tolerate being
driven back-to-back**. Activation = `POST /api/norastock/provision` on NoraMedi **as the organization OWNER**, so every organization needs an
owner login first. NoraMedi's auth login rate limit answered `429` for 74 of the 174 organizations when the activations were fired in a tight
loop. Rules for any bulk run (staging rehearsal and production):

1. **The auth rate limit is not a knob.** Never raise, disable, allow-list or bypass it (not for the cutover window either), and never reuse
   one owner session across organizations. If it blocks the run, the run is too fast.
2. **Serialize.** One organization at a time, one phase at a time (freeze -> export -> privacy scan -> dry-run -> apply -> reconcile ->
   activation -> projection OK). No parallel owner logins.
3. **Pace.** A fixed delay between organizations (start with 5-10 s; derive it from the configured login limit so that the sustained rate stays
   below it with headroom), plus **exponential backoff with full jitter on `429`** (e.g. 2 s, 4 s, 8 s ... capped at 5 min, `sleep = rand(0, cap)`),
   always **honouring `Retry-After`** when present (use `max(Retry-After, backoff)`). A bounded retry count per organization; after that the organization
   is recorded as failed and the run continues with the next one (or stops, operator's choice) - it never retries forever.
4. **Checkpoint per organization and phase.** One state file per (organization, phase), written only after the phase's own verification passed
   (e.g. `<work>/<orgId>/activate.done`). A failure writes `<orgId>/<phase>.fail` with the error code / HTTP status and timestamp (no secrets, no
   patient data). Failures are **never silently skipped**: the end-of-run summary lists every `.fail` and the run exits non-zero if any exists.
5. **Resumable reruns.** A rerun only processes organizations whose previous phase completed (`.done` present) and whose current phase is not
   `.done`; a `.fail` is retried only by an explicit operator decision (remove the `.fail` after reading it). Phases are never reordered or skipped
   for an organization (activation requires reconciliation CLEAN; section 15 gate).
6. **Idempotency.** Re-applying an import is a NO-OP (existing ids skipped, nothing overwritten, no new audit row - exercised in section 13 and
   section 16.3); activation is idempotent (`{created:false, clinicsLinked:n}` on a repeat), so a rerun after a `429` or a lost response is
   safe. After an ambiguous failure, verify with the read-only queries of section 8 / 15 before retrying.
7. **Do not widen blast radius to hurry.** If the pacing makes the window too long, split the organizations into waves (pilot wave first), not
   into parallel workers.

### 16.1 Dashboard / analytics during the bulk window (U-9) and user communication

While a clinic's projection is not fresh (before its first OK sync, after a re-bootstrap, lag or suspension) NoraMedi's dashboard and analytics
that depend on inventory projections answer **`409` fail-closed** (`INVENTORY_PROJECTION_NOT_CURRENT` for DHBS/VEM readers and exports) instead of
showing numbers that might be stale. This is intended, not an incident. Plan for it:
- Announce a **maintenance window per wave** in advance (Turkish and English): inventory screens are read-only from the freeze until the
  organization is activated; inventory dashboards/analytics and DHBS/VEM exports can show an "updating" state until the first complete sync.
- Tell clinic owners not to retry in a loop and not to enter stock movements in the old and the new system during the freeze.
- Keep the support script ready: a `409` with the projection code during the window = wait for the next sync (run
  `npx tsx src/scripts/norastockProjectionSync.ts --clinic <id>` on NoraMedi to speed it up); persistent `INCOMPLETE` = section 12 / the
  `--rebootstrap` procedure, not a reason to bypass the gate.
- Close the window only after the per-clinic status query of section 15 shows OK and one full VEM + DHBS cycle was observed.

### 16.2 Backup pairing and restore reconciliation

NoraMedi and NoraStock hold two halves of one inventory truth (NoraStock = authoritative ledger, NoraMedi = projection plus pending operations).
- **Take the NoraMedi and the NoraStock backup in the same window** (consecutive, same maintenance slot, record both timestamps / PITR targets
  together); a pre-import `pg_dump` / PITR point for the target database is mandatory before every apply (section 2.4 / 9A).
- **After any restore of either side** (or of both to different points), run the reconciliation in **both directions** before reopening writes:
  - NoraStock: `cd apps/api && npx tsx scripts/migration/reconcile.ts --bundle <bundleDir> --integration-issuer <iss> --post-live` (live writes after the
    import are expected; the ledger is still verified; exit 0 clean, 1 error, 2 unusable arguments).
  - NoraMedi: `cd server && npx tsx src/scripts/norastockReconcile.ts [--clinic <clinicId>] [--sync]` (read-only; exit 0 = nothing owed or inconsistent,
    2 = findings, 1 = failure; `--redrive` replays stranded PENDING operations idempotently, parked operations are never touched), preceded by
    `norastockProjectionSync.ts --clinic <id> [--rebootstrap]` when the projection is INCOMPLETE.
  Findings are resolved before users are let back in; never "fix" by editing the append-only ledger.
  **Mandatory production recovery gate (NORASTOCK-011; enforced by code on the NoraStock side).** Both reconciliations above are the investigation tools; the GATE is `recovery:fence verify`:
  stop writers on both sides -> `export-manifest` -> restore -> NoraStock `ack` -> start NoraStock (reads only, writes 423) -> NoraMedi start-up guard -> generate the NoraMedi peer report
  (`npm run norastock:recovery-peer-report -- --out <file>` in `server/`) -> `recovery:fence verify --peer-report <file> --peer-report-sha256 <sha256> --reason "<text>"` -> writes reopen -> re-drive the worklist
  (operations NoraMedi holds as done that the restored NoraStock lacks: reset to pending, same key, regenerate the report, verify again). Details, checks, what is code vs operator procedure and the limits:
  `docs/operations/restore-fence.md` section 7 and NoraMedi `docs/integrations/norastock/recovery-gate-011.md`. NoraStock stays PENDING_VERIFICATION (423 on every mutation) until `verify` passes.

### 16.3 Local verification of the importer failure drills (NORASTOCK-007)

Run on loopback disposable PostgreSQL 16 (synthetic data, 3 organizations; importer `--inject-failure-after-chunks` only accepts loopback targets).
For one organization: provisioned baseline = 6 rows; `--apply --inject-failure-after-chunks 1|3|8` -> exit 2, `INJECTED_FAILURE`, footprint diff of the 24
tracked tables = `{}` (zero rows left behind); the clean rerun applied (exit 0, +4518 rows); a second rerun was a NO-OP (exit 0, footprint diff `{}`,
"NO-OP: every bundle row is already present and identical"). The cross-repo E2E additionally covers the pre-import backup restore + re-apply, the
tamper drills, and privacy-deletion replay after a projection re-sync. Note: the E2E driver spawns `node_modules/.bin/tsx` directly and uses
process-group SIGKILL, so on Windows hosts run it on Linux/CI (the SIGKILL drill and the API/provision phases are not meaningful there).

## 17. Import run record, signed attestation and revoke (NORASTOCK-011, contract 1.4.0)

Cutover evidence is machine-verifiable. Design and trust model: `docs/architecture/integration-remote-state-and-migration-attestation.md`.

**17.1 The run record.** `import.ts --apply` writes one `MigrationImportRun` row inside the import transaction (same COMMIT as the data) when, and only when, the
import is clean (no conflicts/failures and the reconciliation passed). It stores the manifest sha256, exporter/format version, `exportedAt`, the latest applied
NoraStock migration, the reconciliation mode (`pre-live` / `post-live`) and, per clinic and probe table (items, movements, batches, locations, custody records,
count sessions, suppliers, purchase invoices), the row count and the sha256 of the sorted ids. Dry-runs and failed runs record nothing.
The importer prints `MigrationImportRun <id> recorded` in its notes.

**17.2 Organizations migrated before 1.4.0.** Re-run the SAME bundle: `import.ts --bundle <dir> --integration-issuer <iss> --apply --confirm-database <name> [--post-live]`.
It is a clean no-op on the data and inserts the run when absent (idempotent; a second re-run adds nothing). Use `--post-live` if NoraStock already took live writes
(the mode is recorded and NoraMedi sees it). Verify: `SELECT id, "manifestSha256", status, "reconcileMode", "importedAt" FROM "MigrationImportRun" ORDER BY "importedAt"`.

**17.3 The signed attestation.** NoraMedi calls `GET /api/integration/v1/migrations/attestation?externalOrganizationId=<noramedi org>&externalSiteId=<clinic>[&runId=<id>]`
with a provision assertion, verifies `signature` (HMAC with the integration's webhook secret) over `payload`, then compares counts and id digests with its own rows
and refuses a revoked or superseded run or a mismatching site link. An integration without a webhook secret gets `409 ATTESTATION_KEY_MISSING`: set the secret first.

**17.4 Revoke a run [AUTH].** If a recorded run turns out to be wrong (bad data, re-migration required) revoke it so every attestation reports `REVOKED`:
```bash
cd <norastock>/apps/api
NORASTOCK_IMPORT_DATABASE_URL='<dsn>' ../../node_modules/.bin/tsx scripts/migration/revoke-run.ts \
  --run <runId> --reason DATA_ERROR|RE_MIGRATION_REQUIRED|OPERATOR_REQUEST|SUPERSEDED [--allow-remote-target]
```
Idempotent (an already revoked run keeps its first reason); one audit row `migration.noramedi.run_revoked`. After a revoke, import the corrected bundle (a new manifest
creates a new run; the older run then reports `supersededByLaterRun`) and re-record NoraMedi's evidence.

**17.5 Access state at cutover.** Managed clinics are suspended/resumed in NoraStock through `POST /api/integration/v1/state` (NoraMedi delivers it). Before the cutover
window check `GET /api/integration/v1/state?externalOrganizationId=<org>`: every clinic that NoraMedi has not suspended must read `ACTIVE`.

**17.6 Recovering a poisoned state row [AUTH].** A leaked provision key can post an absurdly high `version` for a site or subject; because a lower version never overrides a
higher one, that target is then stuck at the posted state. Rows are confined to the key's own integration. Recovery: (1) rotate the integration key; (2) correct the row with
operator SQL on the NoraStock database, audited by a ticket, e.g.
`UPDATE "IntegrationRemoteState" SET "version" = <NoraMedi's current lifecycleVersion>, "state" = '<ACTIVE|SUSPENDED>', "reasonCode" = 'operator' WHERE "integrationId" = '<id>' AND "kind" = 'SITE' AND "externalRef" = '<clinic id>';`
(3) let NoraMedi's reconciliation (`GET /state` compare) confirm. Never lower a version without rotating the key first.

## 18. NORASTOCK-011 production release sequence (staging-proven order; NOT executed in production)

Production execution always requires separate explicit owner authorization, with a verified backup before every mutating step. Infra prerequisites (gates G1-G9, G8 real reboot rehearsal,
firewall on the real host, certificate rotation) are listed in `docs/operations/production-cohosting-feasibility-tr.md` section 12.3 and the infrastructure report; not repeated here.
**NORASTOCK-012 (service-session lifecycle and audit retention) is a mandatory production blocker**: see that document section 12.7. Implemented locally (hosted CI pending): `docs/operations/norastock-012-lifecycle.md`; production keeps operational audit deletion in `dry-run` until the owner approves a retention period.

| # | Step | Mutating? | Verification gate before the next step |
|---|---|---|---|
| 1 | NoraStock deploy (migrations include `20261214100000_migration_rebaseline_run`, `20261215100000_migration_rebaseline_gap`) | yes | `/readyz` 200 through the mTLS proxy; migrations at head; slice limits intact |
| 2 | Per organization: import (`import.ts --apply`) or re-baseline (`rebaseline.md` section 8) | yes | run record / `MigrationRebaselineRun` present; reconciliation CLEAN or `ok: true`; business-table fingerprint unchanged for re-baseline |
| 3 | NoraMedi **integration** release (legacy inventory code still present) | yes | health; no startup refusal |
| 4 | `norastockCutoverEvidence record` per clinic (+ `--rebaseline` for re-baselined organizations) | yes | `show --clinic <id>` reports VALID evidence |
| 5 | `norastockCutoverEvidence verify --all --dry-run`, then `--apply` only if the dry run shows no unexpected revocation | `--apply` yes | every managed link VALID, `refused` = 0 |
| 6 | Consolidated NoraMedi release (startup guard) | yes | starts; guard lists no clinic; a refusal is never bypassed |
| 7 | Browser acceptance through NoraMedi (browsers never call NoraStock directly) | no | per-role UX smoke, section 10 watch list |

Commands (NoraMedi checkout, `server/`):
```bash
# READ-ONLY gate before step 4/5
npx tsx src/scripts/norastockCutoverEvidence.ts show --clinic <clinicId>
npx tsx src/scripts/norastockCutoverEvidence.ts verify --all --operator <name> --dry-run
```
```bash
# MUTATING (step 4, per clinic; add --rebaseline for re-baselined organizations; refusal exits 1 with a typed code, there is no force flag)
npx tsx src/scripts/norastockCutoverEvidence.ts record --clinic <clinicId> --operator <name> [--run <runId>]
npx tsx src/scripts/norastockCutoverEvidence.ts record --rebaseline --clinic <clinicId> --operator <name> [--run <rebaselineRunId>]
# MUTATING (step 5, only after the dry run above is reviewed)
npx tsx src/scripts/norastockCutoverEvidence.ts verify --all --operator <name> --apply
```
NoraMedi records `MIGRATED_RECONCILED` / `MIGRATED_REBASELINED` only from a NoraStock-signed attestation (`GET /api/integration/v1/migrations/attestation` and `.../rebaseline-attestation`).

**Startup guard.** The consolidated NoraMedi refuses to start when a managed clinic with local legacy inventory has no valid cutover evidence. Never bypass it (no flag, no `NORASTOCK_POST_CUTOVER` workaround);
recovery = return to the verified integration release, then fix the evidence.

**Fix-forward limitation.** After the consolidated release removes the legacy inventory code, section 9 rollback B/C no longer applies as written: rollback = previous release + database restore, only with explicit owner approval
(backup pairing, section 16.2).

**Re-baselined organizations, one fact for operators.** If a re-baseline dry run is refused with `REBASELINE_LEDGER_MISMATCH` on `lastEventAt` for a custody record that has a RECALL event, check that the NoraStock build contains the verifier fix `d0ff2b1`
(the recall route writes only the RECALL event and never updates the custody record). Details: `rebaseline.md` section 5.

**Sizing during the sync/import phases.** `NORASTOCK_SYNC_CONCURRENCY=2` (not 8); one-shot NoraStock imports run inside `norastock.slice` limits (`--cgroup-parent norastock.slice --memory ...`); see the co-hosting document section 12.2/12.5.
