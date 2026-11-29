# NoraStock porting guide (NoraMedi → NoraStock)

Source: `/home/user/DisKlinikCRM` (NoraMedi, baseline `35fe2b53`). Read-only — never modify it from a NoraStock workstream.
Target: `/home/user/norastock` (this repo). Discovery docs: `docs/extraction/feature-inventory.md`,
`docs/extraction/noramedi-coupling-and-regulatory.md`. Contracts: `packages/contracts/src/*.ts`.

## Principles

1. **Port, don't rewrite.** Copy the NoraMedi file, keep its logic, invariants, comments and error codes; adapt only
   what the mapping rules below require. Add a provenance line at the top of each ported file:
   `// Ported from NoraMedi server/src/<path> @35fe2b53 — <one-line summary of adaptations>.`
2. **Preserve accounting semantics.** `currentStock` is written only by canonical movements (CONSUME, approved loss,
   in/out/adjustment, purchase approval/cancel, count approval, treatment/kit consumption). Custody movement never
   changes it. Guarded `updateMany` (`currentStock: { gte }`), `SELECT … FOR UPDATE` row locks and idempotency keys
   stay exactly as in NoraMedi. Do not "simplify" a lock or a guard.
3. **Tenant isolation.** Every query on an inventory model is scoped with the server-resolved `siteId` from
   `inventoryContext(req)`. Never trust a `siteId`/id from the body for scoping without re-checking it belongs to the
   resolved site. DB triggers reject cross-site references (error → 400 `CROSS_SITE_REFERENCE`), but code must not rely
   on them.
4. **Data minimisation.** NoraStock never stores patient identity. Clinical links are opaque strings.

## Mapping rules

| NoraMedi | NoraStock |
|---|---|
| `clinicId` (column/param/var) | `siteId` |
| `clinic` relation | `site` |
| `req.query.clinicId` / `body.clinicId` selector | `siteId` (resolved by middleware; handlers read `inventoryContext(req).siteId`) |
| `CanonicalRole` | `StockRole` (import from `../utils/roles.js` compat path works) |
| `CLINIC_MANAGER` / `DENTIST` / `RECEPTIONIST` / `BILLING` | `SITE_MANAGER` / `PRACTITIONER` / `FRONT_DESK` / `FINANCE` (+ new `VIEWER`) |
| `mayViewPatientLinkage` | `mayViewSubjectLinkage` (alias kept) |
| `InventoryCustodyEvent.patientId` | `subjectRef` (opaque) |
| `appointmentId` | `externalVisitRef` |
| `treatmentCaseId` | `externalGroupRef` |
| `treatmentPlanProcedureId` | `externalRefType='treatment_procedure'`, `externalRefId` |
| `serviceId` / `treatmentPackageId` | `externalServiceRef` |
| `packageApplicationId` | `externalRefType='package_application'`, `externalRefId` |
| any `externalSource` | `'noramedi'` when written by the NoraMedi integration, `null` for native use |
| `authenticate` / `authorize([...])` / inline effective-role | `requireInventoryPermission(...)` family (below) |
| `resolveModuleEntitlement(clinicId,'inventory')` | feature gates: `inventory` (core), `inventory.pro`, `procurement` |
| `logActivity(...)`, `writeAuditLog*` | `writeAuditLogInTx(tx, {...})` / `writeAuditLog({...})` from `src/audit/auditLog.ts` |
| `notificationService` / `prisma.notification` | `createNotification` / `notifySiteRoles` from `src/services/notifications.ts` |
| `Clinic.timezone` / operating preferences | `Site.timezone ?? Organization.timezone` |
| Clinical-reference validation (`custodyClinicalReferences`, `assertConsumeLinkageInTx`) | **Removed** from NoraStock. The integrated product validates its own references before calling; NoraStock stores them opaquely and validates only shape (non-empty, ≤ 200 chars). |
| Treatment costing / profitability (`treatmentCost.ts`, `treatmentProfitability.ts`) | **Stays in NoraMedi** (needs revenue). NoraStock exposes cost data (consumption cost report, unit costs). |
| Brand strings (`noramedi-…`) | `norastock-…` |

Route guards (`src/middleware/inventoryAuth.ts`):

- `requireInventoryPermission(...perms)` — core feature `inventory` (NoraMedi `routes/inventory.ts`, `inventoryUnits.ts`).
- `requireInventoryProPermission(...perms)` — feature `inventory.pro` (batches, recall, custody, locations, scan,
  dashboard, count, purchase suggestions, import, consumption reports, analytics — everything NoraMedi gated by the
  `inventory` module entitlement).
- `requireProcurementPermission(...perms)` — feature `procurement` (suppliers, purchase invoices).
- `inventoryContext(req)` → `{ organizationId, siteId, role, permissions, userId }`; `assertInventoryPermission`,
  `checkInventoryAccessForSite`, `sitesWithInventoryPermission`, `inventorySiteWhere`.

NoraMedi's ad-hoc role arrays (e.g. `canRecordInventoryTransactionType`) stay as-is in the permission module.

Events: after a committed change that integrated products care about, call
`enqueueOutboxEvent(tx, { organizationId, siteId, eventType, aggregateType, aggregateId, payload })` **inside the same
transaction** (`src/integration/outbox.ts`). Event types: `stock.movement.recorded` (every InventoryTransaction:
payload `{ movementId, itemId, type, quantity }`), `stock.low`, `batch.status_changed`, `batch.recalled`,
`custody.consumed`. Payloads carry ids only.

## Layout and file ownership

Mirrors NoraMedi: `apps/api/src/routes/*.ts` (routers declaring full paths like `/inventory/...`, mounted at
`/api/v1` in `src/routes/index.ts` — order is load-bearing, do not change it) and `apps/api/src/services/inventory/*.ts`.
Compat paths exist for `../utils/inventoryPermissions.js`, `../utils/roles.js`, `../utils/safeError.js`,
`../utils/helpers.js` (`getParam`, `getDateRange`), `../db.js` (default export `prisma`, type `Tx`).

**Only edit files you own.** Shared files (`schema.prisma`, migrations, `app.ts`, `routes/index.ts`, `middleware/*`,
`tenancy/*`, `auth/*`, `permissions/*`, `package.json`) are owned by the orchestrator. If you need a schema change,
a new dependency or a shared-file change, do NOT make it — finish everything else and list the exact change in your
final report.

| Workstream | Owns |
|---|---|
| A — stock core | `routes/inventory.ts`, `routes/inventoryUnits.ts`; services `inventoryUnitConversion`, `quantityPrecision`, `trackingType`, `listQuery`, `stockAvailability`, `inventoryAlerts`, `transactionHistoryQuery`, `transactionHistoryExport`, `recipeTrackedItems`; `test/**/stock-core/**` |
| B1 — custody & lots | `routes/inventoryCustody.ts`, `inventoryBatches.ts`, `inventoryRecall.ts`, `inventoryLocations.ts`; services `custody*`, `batchService`, `locationService`, `perClinicAccess`→`perSiteAccess`, `manualStockOutReconciliation`, `labelReconciliation`; `test/**/custody/**` |
| B2 — counts, scanning, import | `routes/inventoryCount.ts`, `inventoryScan.ts`, `inventoryImport.ts`; services `countService`, `scanResolver`, `gs1*`, `hibc`, `aidc*`, `traceabilityInput`, `inventoryImport`; `test/**/scan/**`, `test/**/count/**` |
| C — procurement & analytics | `routes/suppliers.ts`, `purchaseInvoices.ts`, `inventoryPurchaseSuggestions.ts`, `inventoryDashboard.ts`, `inventoryAnalytics.ts`, `inventoryConsumptionReports.ts`; services `purchasing`, `purchasePriceSource`, `purchaseSuggestion`, `abcClassification`, `riskAnalytics`, `consumptionCostReport`, `consumptionGroupView`, `reportExport/*`; `test/**/procurement/**`, `test/**/analytics/**` |
| D — SaaS platform | `src/platform/*`, `prisma/seed.ts`, `scripts/tenant/*`; `test/**/platform/**` |
| E — integration | `src/integration/*` (except the existing `outbox.ts` API, which may be extended compatibly), `routes/consumptionKits.ts`, `routes/reservations.ts`, services `consumption/*`; `packages/contracts` (additive only); `src/worker.ts`; `test/**/integration/**` |

If a ported file you own imports a service owned by another workstream, import it by its final path; the owner ports
it. If you need a function that does not exist yet in another workstream's file, write a minimal local helper in your
own file and note it in the report.

## Tests

- Unit (pure, no DB): `apps/api/test/unit/<area>/*.test.ts` (vitest). Port NoraMedi's pure tests for your modules.
  Many NoraMedi tests are `tsx` scripts using `node:assert` — convert them to vitest `describe/it/expect` keeping every
  assertion. Source-grep tests (`readFileSync` of route files asserting text) should be converted to behavioural tests
  where practical; otherwise drop them and say so in the report.
- DB (real PostgreSQL): `apps/api/test/db/<area>/*.test.ts`, using `test/support/db.ts` (`resetDatabase`),
  `test/support/factories.ts` (`createTenantWithRoles`, `createMember`, …) and `test/support/http.ts` (`api(token)`).
  Each workstream uses its OWN database `norastock_test_<ws>` (already-created role `norastock`/`norastock_local`):
  ```bash
  sudo -u postgres createdb -O norastock norastock_test_<ws>
  export DATABASE_URL=postgresql://norastock:norastock_local@127.0.0.1:5432/norastock_test_<ws>
  cd apps/api && ../../node_modules/.bin/prisma migrate deploy
  ../../node_modules/.bin/vitest run --project db --maxWorkers=1 test/db/<area>
  ```
- Required DB coverage for every mutating route you port: happy path, wrong role (403
  `INVENTORY_PERMISSION_DENIED`), cross-tenant / cross-site id (404 or 403, never data), feature not entitled
  (403 `MODULE_NOT_ENTITLED`), and the concurrency/idempotency guard where the original had one (e.g. two parallel
  consumes of the last unit: exactly one succeeds).
- Run only your own tests. `vitest run --project unit` (all unit tests) is cheap and allowed. Never run another
  workstream's DB tests against your DB concurrently with them.
- Typecheck only your files' errors (others are mid-port):
  `cd apps/api && ../../node_modules/.bin/tsc --noEmit -p tsconfig.json 2>&1 | grep -E 'src/(routes|services)/(<your files>)'`.

## Do not

Commit, push, create branches, run `prisma migrate dev`, edit shared files, touch `/home/user/DisKlinikCRM`, add
dependencies, weaken or delete assertions, or report a test as passing that you did not run.
