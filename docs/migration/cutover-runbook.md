# NoraMedi → NoraStock inventory cutover runbook

> **Status: nothing in this document has been run against production.** The tooling was built and verified only against
> disposable local databases with synthetic data (`noramedi_fixture_test` → `norastock_test_i`). Every step marked
> **[AUTH]** needs explicit production authorization from the people who own that system (see section 11).

Scope: moving a NoraMedi organization's inventory (items, units, locations, lots/serials, movement ledger, custody chain,
counts, suppliers, supplier ledger, purchase invoices) into an already provisioned NoraStock organization, per clinic →
site, **preserving every id 1:1** (DHBS 302, VEM and e-invoice source links reference movement ids).

## 1. Components

| Piece | Path | Runs against |
|---|---|---|
| Exporter (read-only) | `DisKlinikCRM/scripts/norastock-export/export.ts` | NoraMedi DB (read-only role) |
| Importer (dry-run default) | `norastock/apps/api/scripts/migration/import.ts` | NoraStock DB |
| Reconciler (also runs inside the import) | `norastock/apps/api/scripts/migration/reconcile.ts` | NoraStock DB (read-only) |
| Libraries | `apps/api/scripts/migration/lib/{bundle,mapping,target,importer,reconciler,pgutil,args}.ts` | – |
| Tests | `apps/api/test/db/migration/`, `apps/api/test/unit/migration/` | disposable DBs only |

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

1. Deploy a NoraMedi build that contains the adapter (`server/src/services/norastock/**`, migration `20271214090000_norastock_integration`).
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

* One organization = one transaction. Very large ledgers (millions of rows) need a measured rehearsal (memory/time); there is no resume — a failed apply restarts from zero.
* Float quantities are copied bit-for-bit (`double precision`); comparisons use the same values (reconcile tolerance 1e-6 only for aggregate sums).
* Balances equal the source snapshot at export time: any NoraMedi write after the export is not in NoraStock. The freeze (and the two-export hash comparison) guards that.
* `--clinic-ids` exports a subset; rows referencing an item/batch of a non-exported clinic are impossible in NoraMedi (clinic-scoped FKs), but users are exported by reference and mapped across the whole organization.
* A user referenced by an export row but outside the organization aborts the export (cross-tenant staff data is never exported).
* Federated users start as `VIEWER`; operational custody/purchasing roles appear only after their first launch from NoraMedi. Pending custody handovers refer to the user, not to a role, so they survive.
* Re-running after go-live requires `--post-live`; it can still add missing historical rows but it never touches balances.
