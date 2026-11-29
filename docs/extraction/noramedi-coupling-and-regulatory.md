# NoraMedi inventory extraction: coupling and regulatory analysis

Source: `/home/user/DisKlinikCRM` @ 35fe2b53 (read-only analysis, no code run, CI manifest counts are filename-token estimates).
Paths below are relative to `server/src/` unless they start with `src/` (frontend), `scripts/`, or `server/` (prisma, vem).
"Inventory module" = `routes/inventory*.ts`, `routes/suppliers.ts`, `routes/purchaseInvoices.ts`, `services/inventory/**`, `src/pages/inventory/**`, `src/components/inventory/**`.

## 0. Executive summary

1. The inventory ledger is read and WRITTEN from outside the module in five places: automatic recipe deduction at procedure completion, manual treatment-material usage and removal (treatment cases), service-correction stock restatement, recipe CRUD (services/packages), and sterilization package definitions. All of them mutate `InventoryItem.currentStock` and `InventoryTransaction` directly in the same DB transaction as a NoraMedi clinical write. Moving the balance owner means these become remote calls and the "same transaction" guarantee is lost (see section 1.8).
2. Recipe auto-deduction does NOT use batches, FEFO or custody. It is QUANTITY-tracked items only, decrements `InventoryItem.currentStock`, writes one `out` `InventoryTransaction` per item, and refuses LOT/SERIALIZED items outright. Patient traceability for tracked items exists only on the custody CONSUME path.
3. Reopening or cancelling a completed procedure does NOT reverse stock. Only (a) deleting a manual material row and (b) an approved service correction write compensating `in` rows (`referenceType = TREATMENT_MATERIAL_REVERSAL`).
4. Regulatory coupling is via direct SQL: the VEM views (`server/vem/views/VEM_STOK_*`, `VEM_DEPO`, `VEM_FIRMA`, `VEM_HASTA_MALZEME`, `VEM_REFERANS_KODLAR`, `VEM_STERILIZASYON_*`) select from `InventoryItem`, `InventoryTransaction`, `InventoryBatch`, `InventoryLocation`, `InventoryCustodyRecord`, `InventoryCountLine`, `Supplier`, `PurchaseInvoice(Item)` in the same Postgres. DHBS Package 102/302 read `InventoryTransaction` + `InventoryItem.gtin` + `InventoryBatch.lotNo/serialNo`. These break the moment tables leave NoraMedi's database.
5. `EInvoiceSourceLink.inventoryTransactionId` is a hard FK (and DB trigger) into `InventoryTransaction`: the invoicing of materials used. This is a NoraMedi-owned fact that points at a NoraStock-owned row.
6. `eInvoiceCreditPurchaseService` is NOT inventory (NoraMedi e-invoice credit packages sold to clinics). `services/privacy/deletionReviewInventory.ts` is NOT stock (it "inventories" patient attachments/imaging for KVKK deletion review). `patientSharing/transition/referenceInventory.ts` is a table registry for patient transfers; unrelated to stock EXCEPT one row for `InventoryCustodyEvent.patientId` (disposition MOVE).
7. Two entitlement regimes exist: legacy/core stock (always-on, plan-gated, includes the deduction and low-stock notification) and the advanced module key `inventory` (per-clinic Platform Admin entitlement only, "Stok Pro"). The deduction path is explicitly NOT behind the `inventory` module key.

## 1. Treatment consumption (the critical coupling)

### 1.1 Data model owned by NoraMedi today but inventory-referencing
- `AppointmentTypeMaterial` (`server/prisma/schema.prisma:2071`): per-service recipe: `serviceId` -> `AppointmentType`, `inventoryItemId`, `quantity` (Float), `unit`, `deductionTiming` (default `ON_TREATMENT_COMPLETED`), `isOptional`, `note`. Unique `(serviceId, inventoryItemId)`.
- `TreatmentPackageMaterial` (`schema.prisma:2093`): same shape keyed by `packageId` (package-level extra materials).
- `TreatmentPlanProcedure.stockDeductedAt / stockDeductionStatus / stockDeductionError` (`schema.prisma:3473-3475`), `TreatmentPackageApplication.extraMaterialsDeductedAt / extraMaterialsDeductionStatus / extraMaterialsDeductionError` (`schema.prisma:2131-2133`).
- `InventoryTransaction` carries the clinical links (`schema.prisma:3352+`): `treatmentCaseId`, `treatmentPlanProcedureId`, `serviceId`, `treatmentPackageId`, `packageApplicationId`, `performedById`, `locationId`, `referenceType/referenceId`, `idempotencyKey`, `unitId`, `quantityInBaseUnit`, `batchId`. It has NO `patientId`; the patient is reached via `treatmentCase.patientId`. (Only `InventoryCustodyEvent` has `patientId`.)

### 1.2 Auto-deduction: `services/treatmentStockDeduction.ts` (472 lines)
Entry points (all take the caller's `tx`):
- `deductServiceMaterialsForCompletedProcedure(tx, procedure, userId)` (`:316-362`): loads `AppointmentTypeMaterial` where `clinicId, serviceId, deductionTiming = 'ON_TREATMENT_COMPLETED', isOptional = false` (optional components are never auto-deducted, but do count in cost reports). reason `treatment_completed`.
- `deductPackageExtraMaterialsIfReady(tx, procedure, userId, now)` (`:364-441`): runs only when the procedure has `packageApplicationId`, `application.extraMaterialsDeductedAt` is null and no procedure of that package application remains `status != 'completed'`. Loads `TreatmentPackageMaterial` (same two filters), reason `package_completed`; then stamps `extraMaterialsDeductedAt/Status/Error` on the application. Movement is linked to the LAST completed procedure (`treatmentPlanProcedureId = procedure.id`) plus `packageApplicationId`.
- `markProcedureStockDeductionFailed`, `markPackageExtraStockDeductionFailed` (`:444-472`): write `failed` markers after the failing transaction rolled back.

Core `deductInventoryRequirements` (`:124-309`):
1. Aggregates requirements per item (sums quantity, drops `qty <= 0`).
2. Reads `InventoryItem` rows `{clinicId, isActive: true}`; any item whose `trackingType` is not QUANTITY (`supportsRecipeAutoConsumption`, `services/inventory/trackingType.ts`) throws `TreatmentRecipeTrackedItemError` (code `TREATMENT_RECIPE_TRACKED_ITEM_UNSUPPORTED`) BEFORE any write, in both `block` and `warn` mode.
3. Shortage evaluation: `currentStock < required` or item missing/inactive.
4. Clinic setting `insufficientStockMode` from `Setting` key `inventory.treatmentCosting.settings` (`services/inventory/treatmentCost.ts:149-201`; values `block` default | `warn`):
   - `block`: throw `TreatmentStockDeductionError` (HTTP 409, code `INSUFFICIENT_STOCK_FOR_TREATMENT`, body `shortages[]` with `inventoryItemId,name,required,available,unit`).
   - `warn`: proceed; the guard `currentStock >= qty` is dropped for known-short items so stock may go negative; the shortage text is appended to `InventoryTransaction.notes`; return value `deducted_with_shortage`. Missing/inactive items are skipped silently in `warn`.
5. Per item: atomic `updateMany({id, clinicId, trackingType: QUANTITY, currentStock >= qty})` decrement (concurrency guard is the guarded UPDATE, no row lock), then `inventoryTransaction.create` with `type 'out'`, `reason`, `unitCost = item.unitCost` snapshot, `treatmentCaseId`, `treatmentPlanProcedureId`, `serviceId`, `treatmentPackageId`, `packageApplicationId`, `referenceType 'PROCEDURE'`/`referenceId procedureId`, `performedById`, `notes`, `unitId = item.consumptionUnitId`, `quantityInBaseUnit = qty`. No `batchId`, no `locationId`, no `idempotencyKey`.
6. `checkAndNotifyLowStock` per item (`services/inventoryAlerts.ts`), inside the tx.
7. Returns `deducted | not_required | deducted_with_shortage`.

Batch / FEFO / custody: NOT involved. FEFO exists only as a recommendation endpoint (`routes/inventoryBatches.ts:277-337` `fefo-recommendation`, `orderBatchesFefo`). Custody-source consumption is a separate manual path (`POST /inventory/custody/consume`, section 2). The DHBS source dependency register states this explicitly: "Recipe auto-deduction decrements InventoryItem.currentStock only and writes NO batch for a LOT or SERIALIZED item" (`services/govIntegration/package102SourceMapping/package102SourceDependencies.ts` D102-TRACK-01).

### 1.3 When it fires (call sites in `routes/treatmentPlanProcedures.ts`)
- `POST /treatment-cases/:caseId/procedures` created already `completed` (`:521-536`): deduct, then write `stockDeductedAt = now`, `stockDeductionStatus`, `stockDeductionError = null`.
- `PUT /treatment-cases/:caseId/procedures/:id` (`:912-926`): `if (completingNow && !existing.stockDeductedAt)` deduct (using the TARGET `serviceId`), set `stockDeductedAt = now`; `else if (completingNow)` keep prior status (`?? 'deducted'`). Package extras: `if (completingNow && procedure.packageApplicationId)` -> `deductPackageExtraMaterialsIfReady` (`:980-992`).
- Both run inside the same `prisma.$transaction` as the status write, chart realization (`realizeCompletedProcedureInChart`), role-earning accrual and clinical audit. A deduction error rolls the whole completion back: the route replies 409 with `{error, code, shortages}` (`:599`, `:1212`), and AFTER rollback writes the `failed` marker via `markProcedureStockDeductionFailed` (`:1213-1219`).
- Historical imports do NOT deduct: `services/treatmentHistoricalImport.ts` (header lines 23-32) and `routes/treatmentCases.ts:2227`-area guard (`tc.historicalImport` -> 409 `historicalCaseReadOnlyBody`).

### 1.4 Idempotency guard
- Per procedure: `TreatmentPlanProcedure.stockDeductedAt` (non-null = already deducted; re-completion after reopen skips). Per package: `TreatmentPackageApplication.extraMaterialsDeductedAt`.
- There is NO movement-level idempotency key on the auto path (unlike manual usage which has `idempotencyKey` + advisory lock). The guard is entirely NoraMedi-side procedure state. A remote NoraStock must therefore receive an idempotency key per (procedure, deduction kind) and NoraMedi must keep the `stockDeductedAt` semantics.

### 1.5 Reversal and correction semantics (what exists, what does not)
| Event | Stock effect | Evidence |
|---|---|---|
| Procedure reopened / status moved away from `completed` | NONE. Chart realization reversed (`reverseProcedureChartRealization`) and role earnings withdrawn; `stockDeductedAt` retained, so re-completing does not deduct again | `routes/treatmentPlanProcedures.ts:962-974`, `:908-926` |
| Procedure cancelled | NONE | same file; no other writer of `treatment_use_reversal` exists (only the two below) |
| Procedure deleted | Blocked if chart/appointment/earning history exists; no stock restore | `:1231-1290` |
| Manual material removed (`DELETE /treatment-cases/:id/materials/:txId`) | Compensating `in` row, `reason 'treatment_use_reversal'`, `referenceType 'TREATMENT_MATERIAL_REVERSAL'`, `referenceId = original id`, `currentStock +qty`; original row never edited; `FOR UPDATE` lock on original; double-reversal -> 409 `TREATMENT_MATERIAL_ALREADY_REVERSED`; only `type out, reason treatment_use` rows (NOT recipe rows, NOT custody consumes) | `routes/treatmentCases.ts:2408-2530` |
| Approved service correction of a completed procedure (`TREATMENT_PROCEDURE_CORRECTION`) | `reconcileCorrectedProcedureStock` (`services/treatmentCorrections/correctedProcedureStock.ts:43-112`): every live `out/treatment_completed` movement of the old `serviceId` on that procedure gets one compensating `in` (same referenceType, reason `treatment_use_reversal`), `currentStock +qty`; then `deductServiceMaterialsForCompletedProcedure` for the corrected service (block/warn applies). Refused with `STOCK_TRACKED_MATERIAL_REVIEW_REQUIRED` if any live original has `batchId`, or if the corrected recipe has tracked items; `STOCK_INSUFFICIENT_FOR_CORRECTED_SERVICE` when stock short. Runs in the correction's tx; a refusal rolls the correction back (`CorrectionBlockedError`). Only when `p.stockDeductedAt` | `services/treatmentCorrections/treatmentCorrectionService.ts:476-492` (import `:62`) |
| `package_completed` movements | Never reversed or restated by corrections (original lookup is `reason = 'treatment_completed'` only) | `correctedProcedureStock.ts:49` |

Consequences for NoraStock: a reversal must be addressable by "the original movement id" (consumers key on `referenceType/referenceId`), original rows are append-only, and "reversed" is derived (existence of a reversal row), not a status column. VEM, DHBS 102, e-invoice linking and the material ledger view all derive "cancelled" from that existence check (sections 3.1, 3.2, 3.3).

### 1.6 Manual usage (the second writer, `routes/treatmentCases.ts`)
- `POST /treatment-cases/:id/materials` (`:2169-2400+`): permission `treatment.edit` (NOT inventory permissions, NOT the module entitlement); QUANTITY items only (`TreatmentMaterialTrackedItemError` for LOT/SERIALIZED); optional `locationId` validated active in clinic (`:2228`); optional `requestId` -> `acquireManualStockMovementRequestLock` (imported from `services/inventory/custodyService.ts:147`) + replay detection `findReplayedTreatmentMaterial` (`services/treatmentMaterials/treatmentMaterialProcedureLink.ts:125-170`) keyed on `InventoryTransaction.idempotencyKey`; optional `procedureId` validated by `assertMaterialProcedureLinkInTx` under `lockTreatmentCaseForCollection` (lock order case -> item). Writes `reason 'treatment_use'`, `treatmentCaseId`, and when a procedure is named `treatmentPlanProcedureId` + `referenceType 'PROCEDURE'/referenceId`. Calls a LOCAL duplicate `checkAndNotifyLowStock` (`:1873`, used `:2347`).
- Reads: `GET /treatment-cases/:id/materials` and `/materials/linkable-procedures` (`:2021`, `:2073`) read `InventoryTransaction` joined with items; classify via `services/treatmentMaterials/treatmentMaterialLedgerView.ts` (`AUTOMATIC_RECIPE` = `treatment_completed`, `AUTOMATIC_PACKAGE` = `package_completed`, manual = `treatment_use`, reversal rows hidden/derived).
- `routes/treatmentCases.ts:1875, 1933, 1957, 2117, 2132, 2228, 2278-2514`: all direct `prisma.inventory*` / `t.inventory*` access.

### 1.7 Recipe CRUD (NoraMedi-owned configuration that references NoraStock item ids)
- `routes/services.ts`: validates items with `prisma.inventoryItem.count` (`:35`), recipe CRUD on `appointmentTypeMaterial` (`:218-393`); `findRecipeTrackedItemRefusal` from `services/inventory/recipeTrackedItems.ts` (`:13`) refuses LOT/SERIAL items in a recipe.
- `routes/treatmentPackages.ts`: `inventoryItem.count` (`:86`), `treatmentPackageMaterial.createMany/deleteMany` (`:329, :408-410`), same refusal helper (`:33`).
- `routes/treatmentCosting.ts:139-152`: reads `appointmentTypeMaterial` with item `name`, `unitCost`.
- `src/components/services/ServiceFormModal.tsx` (recipe editor UI, 25 refs to `materials`/`inventoryItem`), `src/components/treatment/TreatmentMaterialsPanel.tsx`, `src/pages/TreatmentCaseDetail.tsx` (12 refs), `src/utils/treatmentMaterialErrors.ts`.

### 1.8 What breaks on extraction (transactionality)
Today, deduction + completion + chart + earnings + audit are ONE DB transaction: a stock refusal aborts the completion atomically. With NoraStock owning balances this requires either (a) a two-phase protocol (reserve before the tx commit, confirm/consume after, release on rollback), or (b) completion proceeds and consumption is async with a `PENDING`/`failed` marker. Both change the user-visible contract (`block` mode today is a hard, synchronous refusal with a `shortages[]` body). The idempotency key must be derivable from NoraMedi state (`procedureId + 'treatment_completed' + serviceId` and `packageApplicationId + 'package_completed'`). The correction flow needs `reverse(originalMovementRef)` + `consume(...)` to be atomic on the NoraStock side or compensatable.

## 2. Patient-linked traceability

### 2.1 Writers
- `InventoryCustodyEvent` (`schema.prisma:10178-10266`) has `patientId`, `appointmentId`, `treatmentCaseId`, `treatmentPlanProcedureId` (all nullable, populated "only for CONSUME"). Indexed `(clinicId, patientId)`.
- Writer: `services/inventory/custodyService.ts` `consumeCustody` (`:3711-3908`), plus the split path (`:748-755`, patient/appointment/case/procedure on the DESTINATION event only). Route `POST /inventory/custody/consume` (`routes/inventoryCustody.ts:976`, permission `inventory.consume`).
- Linkage validation: `resolveTreatmentCaseLinkage` (`:3558`), `assertConsumeLinkageInTx` (`:3637-3708`): every reference must name ONE patient, same clinic, no soft-deleted/historical-import records; a missing `patientId` is filled from the validated case/procedure/appointment. These validations read NoraMedi tables (`TreatmentCase`, `TreatmentPlanProcedure`, `Appointment`) from inside the inventory code: a NoraStock service cannot do these checks itself.
- The consume also writes an `InventoryTransaction` (`reason treatment_use`, `referenceType CUSTODY_EVENT`, procedure-linked when named) so the ledger and custody agree (`package102SourceTypes.ts:43-50`).

### 2.2 Readers outside the module
- `routes/patients.ts:1192-1260` `GET /patients/:id/materials-used`: reads `inventoryCustodyEvent` `{clinicId, patientId, type 'CONSUME'}` with item, batch `lotNo/serialNo`, case/procedure joins; RBAC is the patient-record domain (OWNER, ORG_ADMIN, CLINIC_MANAGER, DENTIST, RECEPTIONIST; NOT assistant, NOT warehouse), no cost fields, KVKK access audit `patient_materials_used_viewed` via `recordStandaloneAuditEvidence`; references sanitized by `sanitizeClinicalReferences` (`services/inventory/custodyClinicalReferences.js`, imported `routes/patients.ts:46`). Frontend: `src/components/PatientMaterialsUsedPanel.tsx`, `src/pages/PatientDetail.tsx`.
- `services/patientSharing/transition/referenceInventory.ts:168` (`InventoryCustodyEvent`, `patientColumn patientId`, disposition `MOVE`, "no trigger") and `separationReconcile.ts:189-191` (child `InventoryCustodyEvent.appointmentId/treatmentCaseId/treatmentPlanProcedureId` reconciled against parents): patient transfer between clinics moves/reconciles this column.
- `services/migration/historical/historicalCaseCandidates.ts:191`: a historical-import case is ineligible if any `inventoryTransaction` exists for it.

### 2.3 Permission `mayViewPatientLinkage` (`utils/inventoryPermissions.ts`)
Role-derived (no per-user grants). Definition `utils/inventoryPermissions.ts:288-290`: `role !== WAREHOUSE_STAFF && role !== WAREHOUSE_MANAGER && role !== ASSISTANT`, i.e. false for the two warehouse roles and ASSISTANT, true for everyone else. Gates patient identity in: `routes/inventoryRecall.ts:50`, `routes/inventory.ts:616, :683, :2103`, `routes/inventoryConsumptionReports.ts:103`, `routes/reportExport.ts:130`, `services/inventory/custodyHistoryVisibility.ts`, `transactionHistoryExport.ts`, `consumptionCostReport.ts`, `custodyLabelPdf.ts`. Patient names are therefore JOINED at read time from NoraMedi's `Patient` inside inventory routes.

Implication: NoraStock should store only opaque ids (`patientRef`, `appointmentRef`, `caseRef`, `procedureRef`) and never patient identity. NoraMedi resolves names and applies `mayViewPatientLinkage`-equivalent logic; recall ("which patients received lot X") becomes a NoraStock query returning refs, resolved by NoraMedi with KVKK audit.

### 2.4 Implant / serial traceability views
In-module: `routes/inventoryRecall.ts` (recall lookup by lot/serial -> patients), `routes/inventoryBatches.ts`, `routes/inventoryScan.ts`, `inventoryUnits.ts`. Outside: only `GET /patients/:id/materials-used` above and DHBS 102 (lot/serial in the mapper). `PACKAGE102_*` mapper refuses movements without batch for tracked items (`TRACKED_BATCH_MISSING`, `LOT_NUMBER_MISSING`, `SERIAL_NUMBER_MISSING`).

## 3. Regulatory

### 3.1 VEM exports (SQL views over the shared database)
Views are `vem.vem_*` in schema `vem` (`server/vem/pending-indexes/README.md` note), source files `server/vem/views/*.sql`, constrained by migrations `20271210085201..85203`, `85901`, `85902`, `85931`, `85933`. All inventory-bearing views are status `PARTIAL` except where noted.

| View | Inventory tables read | Key facts | Migration |
|---|---|---|---|
| `VEM_STOK_KART` | `InventoryItem`, `ActivityLog` (entityType `inventory`) | `MKYS_MALZEME_KODU`, `TASINIR_KODU`, `MALZEME_SUT_KODU`, `MEDULA_CARPANI`, `EHU_ILAC_GUN_MIKTARI`, `EHU_ILAC_MAKSIMUM_ADET`, `prescriptionType` all manual columns on `InventoryItem` (`mkysMaterialCode`, `movableCode`, `sutCode`, `medulaMultiplier`, `ehuDayAmount`, `ehuMaxQuantity`, `prescriptionType`); created-by/updated-by from `ActivityLog` | `85202`, `85933` |
| `VEM_STOK_DURUM` | `InventoryItem`, `InventoryTransaction`, `InventoryCustodyRecord`, `InventoryUnit` | `MAKSIMUM_STOK/KRITIK_STOK` (`maximumStock/criticalStock`), physical location from custody records, computed stock status | `85202` |
| `VEM_STOK_HAREKET` | `InventoryTransaction`, `InventoryBatch`, `InventoryCountLine`, `PurchaseInvoice`, `PurchaseInvoiceItem`, `InventoryUnit` | signed qty (in +, out -), adjustment = count diff from `InventoryCountLine.adjustmentTransactionId`, manual adjustments excluded, `IPTAL_DURUMU` via `TREATMENT_MATERIAL_REVERSAL` existence, VAT rate from invoice lines, batch first-receipt | `85901` |
| `VEM_STOK_FIS` | `PurchaseInvoice` (+ fields added by `85901`: `patientId`, `encounterId`, `linkedInvoiceId`, `mkysReceiptCode`, `tenderNo/Date/Type`, `inspectionNo/Date`, `deliveredByName/Title`, `budgetType`...) | approved/cancelled purchase invoice = stock slip, TRY only | `85901` |
| `VEM_DEPO` | `InventoryLocation` (`locationType`, `mkysCode`, `mkysUserCode`) | depot = location | `85201` |
| `VEM_FIRMA` | `Supplier` (`iban`), plus `Laboratory` | supplier/firm | `85201` |
| `VEM_CIHAZ` | `ImagingDevice`, `ClinicUnit`, `SterilizationAutoclave` (device MKYS number) | NOT inventory (device registry) | `85201` |
| `VEM_HASTA_MALZEME` | `InventoryTransaction` (out, procedure-linked + `TREATMENT_MATERIAL_REVERSAL`), `EInvoiceSourceLink`, `EInvoice`, `TreatmentPlanProcedure`, `EncounterProcedure`, `Patient` | patient material use; `DEPO_KODU = InventoryTransaction.locationId`; `IPTAL_DURUMU = 1` if procedure state <> PERFORMED or reversal exists; `MALZEME_FATURA_DURUMU` from `EInvoiceSourceLink` | `85901` etc. |
| `VEM_STERILIZASYON_PAKET_DETAY`, `VEM_STERILIZASYON_SET_DETAY`, `VEM_STERILIZASYON_STOK_DURUM` | `InventoryItem`, `InventoryUnit`, `InventoryLocation` | instrument lines/depot state derived from sterilization compositions (`SterilizationPackageItem.inventoryItemId`) | `85931` |
| `VEM_REFERANS_KODLAR` | `InventoryItem`, `InventoryUnit` (lines 580-593) | unit/category reference rows, plus `InventoryTransaction` for fatura status codes (`:1321-1324`) | various |
| `VEM_STERILIZASYON_GIRIS/CIKIS/YIKAMA/PAKET/SET` | `InventoryLocation` (one ref each) | depot references | `85931` |

Tables added by VEM-008 that belong to the stock domain: `StockRequest` (`20271210085902`, FKs to `Patient`, `Encounter`, depot `InventoryLocation`, surgery), `InventoryTransactionBillingFact` (`85931`, FK to `InventoryTransaction` and surgery record, guard trigger `inventory_tx_billing_fact_guard`). No `src/**` reader/writer for `StockRequest` or `InventoryTransactionBillingFact` exists outside tests (`tests/dbVerification/vemViewsTreatmentFinance.test.ts`, `vemDemoSeedDb.test.ts`, `migrationSafetyVemPhysicalCleanupDb.test.ts`): they are populated by demo seed/external tooling; confirm with the VEM owner before dropping.
Indexes: `server/vem/pending-indexes/vem-perf-indexes.sql` does not target inventory tables (PI-1 `ActivityLog`, PI-2 `Encounter`, PI-3 `PatientPrivacyRequest`, PI-4 `PatientClinic`, PI-5 `EncounterProcedure`). Rollback script `server/vem/rollback/vem-rollback.sql` and `scripts/vem/physical-cleanup/preflight.sql` also reference inventory tables (7 refs in `VEM_REFERANS_KODLAR`, 10 in `VEM_STOK_HAREKET`, 4 in `VEM_STOK_DURUM`).
CI: `scripts/ci-domains/inventory.ts` builds `vemTables` from VEM migrations so any schema change to a table a VEM migration names reaches every VEM suite family (fail-closed). Deleting these tables from NoraMedi's schema triggers the full VEM suite.

Verdict: INVENTORY-DEPENDENT. After extraction these views cannot SELECT NoraStock tables unless NoraStock stays in the same Postgres cluster. Owner of the VEM contract = NoraMedi (VEM is a regulatory export of the clinic). NoraStock must supply the data, and NoraMedi must either (a) keep a read-model/replica table (`vem_stock_*` projections fed by NoraStock webhooks), or (b) call NoraStock at export time. Recommend (a): VEM views are SQL, row-scoped by `vem_scope_clinic_ids()` and run in bulk; a synchronous API fan-out per view is not viable.

### 3.2 DHBS (Package 102 / 302 / 268) and USS/ÜTS
- Package 102 (encounter service/material reporting): `services/govIntegration/package102SourceMapping/package102SourceReader.ts:150-215` reads `inventoryTransaction` rows `{type out, reason in [treatment_completed, package_completed, treatment_use], treatmentPlanProcedureId in attached procedures OR (null + treatmentCaseId + createdAt in admission window, diagnostic)}` with `item {id, clinicId, organizationId, category, trackingType, gtin}` and `batch {lotNo, serialNo}`, plus the compensating reversal rows (`referenceType TREATMENT_MATERIAL_REVERSAL`), cap `PACKAGE102_SOURCE_READ_MAX_MOVEMENTS`. Mapper `package102SourceMapper.ts` (reversal cancels exactly the named row `:526`, `package_completed` refused `MATERIAL_PACKAGE_LEVEL_ALLOCATION` `:565-570`, ambiguity refusals `MATERIAL_CONSUMPTION_AMBIGUOUS`/`CUSTODY_EVENT_DOUBLE_ACCOUNTED`). Contract types in `package102SourceTypes.ts` (stable input contract, plain structural types, no Prisma import; this is the best existing seam).
  Required product fact: canonical GTIN-14 as the only product barcode (`PRODUCT_BARCODE_MISSING` refusal, `package102SourceDependencies.ts` D102-BARCODE).
- Reporting obligations: `services/govIntegration/notifications/dhbsReportingService.ts:205-216` and `reportingWorkbench/reportingWorkbenchService.ts:292` read only the EXISTENCE of consumption movements per procedure (`distinct treatmentPlanProcedureId`) to set `procedureInventoryLinked` (`notifications/dhbsReportingObligations.ts:253, 332, 380`): inventory-bearing messages are `UNVERIFIABLE`.
- Package 302 (deletion of reported items): `package302/runtime/package302TargetEvidence.ts:387-395` and `package302Matrix.ts:114` (`PACKAGE302_SOURCE_KINDS = ['TREATMENT_PLAN_PROCEDURE','INVENTORY_TRANSACTION']`): a reported material is addressed by `InventoryTransaction.id`. `package302TargetReader.ts` reads it. The reported ministry item is therefore bound to the local movement id: NoraStock must preserve ids and never rewrite them.
- ÜTS / "product tracking": there is NO direct ÜTS client in the repo (no `uts` module under `services/govIntegration`); the only ÜTS-relevant data is `gtin`/`hibcLicPcn`/lot/serial identifiers on `InventoryItem`/`InventoryBatch` used in Package 102 and the GS1/HIBC parsing (`services/inventory/gs1.ts`, `hibc.ts`, `gs1HealthcareProfile.ts`). `catalogDependencyMatrix.ts`/`govCodeFamilies.ts` hits for "inventory" are the SKRS-INVENTORY.csv catalogue index, not stock.
- SKRS: `services/govIntegration/referenceCodes/skrsReferenceFamilies.ts` mentions "SKRS-INVENTORY.csv" (a table-of-tables list). Not stock-related. The only SKRS-adjacent stock coupling is `VEM_REFERANS_KODLAR` reading `InventoryItem`/`InventoryUnit` for local codes.
- Verdict: DHBS 102/302 are INVENTORY-DEPENDENT, NoraMedi-owned (clinical regulatory message). Needs from NoraStock: immutable movement ids, `gtin`, `trackingType`, `category` (equipment excluded `package302TargetEvidence.ts:394`), lot/serial per movement, reversal linkage, quantity in base unit with <= 4 fraction digits (`QUANTITY_PRECISION_EXCEEDED`).

### 3.3 e-Invoice links and purchases
- `EInvoiceSourceLink` (FK `inventoryTransactionId`, `schema` model, `utils/tenantModelClassification.ts:5742`, `tenantRelationGraph.ts:1219`; DB trigger enforces source/invoice/patient scope): `services/eInvoice/invoice/eInvoiceSourceLinkService.ts` (kinds `LINKED`, `EXTERNAL`, `NOT_INVOICED`; source = `TreatmentPlanProcedure` "PROCEDURE" or an out `InventoryTransaction` of a procedure "MATERIAL"). It reads `inventoryTransaction` (`:57-63`) to resolve a material source and its reversal (`referenceType TREATMENT_MATERIAL_REVERSAL`) and writes only `EInvoiceSourceLink`. Routes `routes/eInvoice.ts:264-288` (`/einvoice/source-links*`). Consumed by `VEM_HASTA_MALZEME.MALZEME_FATURA_DURUMU`. Owner after extraction: NoraMedi (invoicing fact). The FK must become a soft reference (`stockMovementRef`) plus a snapshot of what's needed to validate (patient via procedure, out/procedure-linked/not reversed), which then needs a NoraStock lookup operation or a local movement projection.
- `services/eInvoice/eInvoiceCreditPurchaseService.ts`: CONFIRMED NOT inventory: clinic-to-NoraMedi e-invoice credit package sales ("NEVER reads or writes Payment or any patient balance"), no `inventory`/`supplier`/`purchaseInvoice` references.
- `PurchaseInvoice` (supplier purchase) is separate from `EInvoice` (clinic-issued sales invoice). `finance` CI domain tokens include `purchase` only because of the name; `routes/purchaseInvoices.ts` does not use `EInvoice`.

### 3.4 Privacy / KVKK
- `services/privacy/deletionReviewInventory.ts`: CONFIRMED UNRELATED to stock. It is the "dry-run deletion-review inventory" of a patient's attachments/imaging (`PatientAttachment`, imaging lifecycle); no inventory model references.
- `services/patientSharing/transition/referenceInventory.ts`: a registry of patient-linked tables for patient transfer; unrelated except the single `InventoryCustodyEvent.patientId` entry (MOVE, line 168) and `separationReconcile.ts:189-191`. `services/privacy/patientLinkedPrivacyCoverage.ts:13-15` states legacy patient-linked models are not retro-registered.
- `services/privacy/clinicBulkExportPackage.ts:1363-1371` exports `inventory-items.ndjson` via `prisma.inventoryItem.findMany` with allowlist `INVENTORY_ITEM_SELECT` (`clinicBulkExportFieldAllowlists.ts:401-415`). Clinic data portability: NoraStock must offer an export (or NoraMedi keeps calling a NoraStock export endpoint).
- `services/operations/auditActivityReadModel.ts:202`: activity feed resolves `inventoryItem` display names (`prisma.inventoryItem.findMany` by id) -> needs a batch name lookup.
- Patient anonymization/erasure: `InventoryCustodyEvent.patientId` is a patient pointer in a table NoraMedi will not own. NoraStock needs a `patient-ref.anonymized` / purge webhook consumer or NoraMedi must stop sending raw patient ids (use per-clinic opaque refs it can tombstone).

## 4. Financial

- Cost / profitability code lives in the module (`services/inventory/treatmentCost.ts`, `treatmentProfitability.ts`, `consumptionCostReport.ts`) but is MOUNTED and CONSUMED outside: `routes/treatmentCosting.ts` (routes `:88, :121, :165, :248, :278, :293`: service cost, profitability, rates, settings), `routes/payments.ts:50` and `utils/paymentDateRange.ts:2` (import `nextCalendarDay` from `consumptionCostReport.ts`: pure date utility to relocate), `services/reportExport/serviceCostingDefinition.ts` (`computeProfitabilityReport`), `routes/reportExport.ts:25`.
- Cost inputs from stock: `InventoryItem.unitCost`, costing method (`weighted_average | last_purchase | fifo`) via `resolveItemAverageCost` (`treatmentCost.ts:264`), recipe materials (`AppointmentTypeMaterial` + labor/overhead rates on the service), movement `unitCost` snapshot (`InventoryTransaction.unitCost` copied at deduction time, `treatmentStockDeduction.ts:280`). Revenue side: `loadCurrentTariffs` reads price lists (`treatmentProfitability.ts:104`, `Clinic.currency`), `TreatmentPlanProcedure` rows. Setting `inventory.treatmentCosting.settings` lives in NoraMedi's `Setting` table and holds BOTH `costingMethod` (stock concern) and `insufficientStockMode` (clinical-completion policy).
- Lab cost: `services/labOrders/labCostContract.ts` is owned by laboratory (NoraMedi), published as a narrow read contract (`LabCostDbClient`, `receivedFromLabAt IS NOT NULL` recognition rule, per-currency, never summed). Profitability CONSUMES it. Not inventory; stays in NoraMedi; profitability orchestrator stays in NoraMedi and consumes NoraStock "average cost" for materials.
- Supplier ledger vs NoraMedi finance: `SupplierTransaction` (`schema.prisma:9883`; `debit|credit`, `referenceType purchase_invoice|purchase_invoice_cancellation|manual`, `currency` default TRY) is written ONLY by `services/inventory/purchasing.ts:407, :615` on purchase invoice approve/cancel and by `routes/suppliers.ts`. `routes/suppliers.ts:5-8` states it is deliberately NOT the expense-management surface (EPIC-04 US-04.6). No `Expense` model reads it; `routes/inventoryDashboard.ts` reads it for payables. `services/paymentReversalService.ts:15-20` only cites `cancelPurchaseInvoice` as a structural precedent. => The supplier payable ledger and purchase invoices are fully inventory-owned; no NoraMedi finance coupling to cut, except that `PurchaseInvoice` (with VEM columns `patientId`, `encounterId`) is a VEM stock slip.
- Price lists (`routes/priceLists.ts`) have no inventory coupling (hit is a role comment about WAREHOUSE_MANAGER). `src/components/pricing/PriceListDetailModal.tsx:26` only imports a UI helper (`../inventory/ListControls`) (frontend sharing, section 7).

## 5. Entitlements, navigation, permissions

- Module catalog: `services/entitlements/moduleCatalog.ts:15` `MODULE_KEYS` includes `inventory` ("Stok ve Tedarik"). `services/entitlements/moduleEntitlement.ts:23-36, :146` `CLINIC_ENTITLEMENT_ONLY_MODULES = {inventory, growth_crm, dhbs_uss, encounters, sterilization}`: `inventory` is per-clinic Platform Admin only, never plan-granted ("Plan can never grant inventory", `pricingCatalog.ts:438`). Platform Admin toggle: `routes/platformAdmin.ts:3063`. The doc states "the legacy/core stock feature (routes/inventory.ts base CRUD, /inventory-units, treatment-stock deduction, low-stock notifications) stays plan-gated and is not behind this module key".
- Backend gating: `middleware/inventoryAuth.ts` (`requireInventoryPermission`, `resolveModuleEntitlement(clinicId,'inventory')` `:206, :371`, `resolveEnabledModulesForClinics` `:552`, `resolveLegacyInventoryRolesForClinics` for the entitlement-free legacy collection routes). `services/inventory/perClinicAccess.ts` re-uses it for org-wide report export (`routes/reportExport.ts:25`).
- `/auth/me` surfaces `modules` for the ACTIVE clinic (`routes/auth.ts:946-975`) feeding frontend nav.
- Role/permission matrix: `utils/inventoryPermissions.ts` (27 permissions, `INVENTORY_PERMISSIONS` `:25-66`; derived from the role, no per-user grants; includes `inventory.supplier.manage` `:65, :142`). Roles `WAREHOUSE_STAFF`, `WAREHOUSE_MANAGER` live in core `utils/roles.ts:41-42, :80-82, :605-647`, referenced by 19+ route files (`notifications.ts:163, 519, 550`, `patientIdentity.ts:123-124`, `patients.ts`, `users.ts`, `priceLists.ts`, `financeDashboard.ts`). Branch-level effective role (a user can be DENTIST in one clinic and WAREHOUSE_STAFF in another) is resolved by NoraMedi (`resolveClinicEffectiveRole`), and `scripts/rbacPermissionMatrix.ts` + `tests/inventoryPermissionMatrix.test.ts` + `tests/warehouseRoleProvisioning.test.ts` pin it. Role cache: no inventory-specific role cache found (`practitionerFinanceAccess.ts` and `routes/inventory.ts` use the shared effective-role resolution); NoraStock needs the resolved role/permissions passed as claims (JWT/introspection), because it cannot see `UserClinic.role`.
- Frontend: `src/navigation/navStructure.ts:25-51` (groups `stok`, `stok-pro`, `stok-pro-upsell`; subgroups inventory/custody/procurement/analytics; item ids `inventory.stock|lots|scan|custody|suppliers|purchaseInvoices|purchaseSuggestions|serviceCosting|consumptionReport|abcClassification|riskAnalysis`), `buildNavGroups.tsx:189` (`moduleOn(view,'inventory')`), `src/utils/moduleDiscovery.ts:16` (ModuleKey), `src/utils/routeAccess.ts:88-95, 247-275` (per-route predicates `canViewInventory...`), `src/utils/permissions.ts`, `src/utils/stockNavigation.ts`, `src/App.tsx:299, 604` (`ModuleRouteGate`, `RequireConcreteClinic moduleKey="inventory"`), `src/pages/Inventory.tsx`, `src/pages/inventoryUnitHelpers.ts`, `src/pages/Dashboard.tsx:41-42, 386-387` (restricted landing links to `/inventory/custody`, `/inventory/scan`), `src/pages/platform/PlatformPlans.tsx:41` (legacy decorative key), `OrganizationSubscriptionPanel.tsx`.
- i18n: namespace `inventory` in `src/i18n/namespaces.ts` and bundles `tr/en/de/fr`.

## 6. Demo/seed and CI

- Demo seeds writing inventory: `scripts/demoGebzeEnrichmentLib/applyInventory.ts` (342 lines; the contract: items/suppliers plain creates, invoices as drafts, approval via `services/inventory/purchasing.ts#approvePurchaseInvoice`, custody via `custodyService` exports, never raw writes), `inventoryPlan.ts` (177), `syntheticData.ts`, `config.ts`, `cleanupPreview.ts`, `demoGebzeEnrichmentCleanupPreview.ts`; `scripts/vem/seed-demo-clinic-modules.ts`, `seed-demo-clinic-run.ts`, `seed-demo-clinic-finance.ts`, `demo-clinic-profile.ts` (VEM demo clinic: stock cards, depots, `StockRequest`, billing facts); `server/prisma/seedTreatmentComponents.ts` (recipes: writes `appointmentTypeMaterial`), `server/prisma/seed.e2e-org-all-clinics.ts`; `scripts/migrate-to-multibranch.ts:175` (`inventoryItem.updateMany` organization backfill; legacy one-off); `scripts/rbacPermissionMatrix.ts`.
- Governance files naming inventory models (must be edited at cutover): `utils/tenantModelClassification.ts:681, 694, 3204-3327, 5742`, `utils/tenantRelationGraph.ts` (many), `tenancy/rawSqlAuditRegistry.ts:181-184, 284-287, 1973, 1989, 2033-2044, 3031-3039` (registry keys `services/inventoryAbcClassification`, `services/inventoryCustody`, `services/inventoryPurchasing`, `services/treatmentCorrections/correctedProcedureStock`).
- CI domain `inventory` (`scripts/ci-domains/manifest.ts:88-91`): title "Inventory, suppliers, purchase, sterilization", tokens `inventory, supplier, sterilization, warehouse, gs1, consumption, purchase, treatmentmaterial, treatmentcosting`. Also invariant suites by suffix (`...-isolation`, `...-integrity`, `...-concurrency`). By filename token under `server/src/tests` (incl. `dbVerification`): about 107 test files match those tokens, of which about 41 are DB-verification. Total repo: 1064 root test files, 943 under `dbVerification`. `scripts/ci-domains/inventory.ts` is NOT an inventory-module list: it is the CI test inventory builder (it also computes `vemTables` and schema types). Exact membership and layer counts need `npx tsx scripts/ci-domains/cli.ts explain` (not run). Selected examples with cross-domain impact: `treatmentMaterialReversal.test.ts`, `treatmentCostCalculation.test.ts`, `serviceCostingExport.test.ts`, `dhbsPackage102SourceMappingUnit.test.ts`, `dhbsPackage102SourceMappingFence.test.ts`, `vemCompatSafetyDb.test.ts`, `consumptionCostReportPatientVisibilityDb.test.ts`, `treatmentCaseAssignedScopeConsistencyHttpDb.test.ts`, `historicalTreatmentImportDb.test.ts`, `migrationTreatmentUpdateUpsertDb.test.ts`, `kvkkHigh006DbTargetClinicCreation.test.ts`, `encounterClinicalFactsUnit.test.ts`, `notificationRecipientIsolation.test.ts`.
- Hosted CI workflows mentioning inventory: `.github/workflows/ci-layers.yml`, `ci-domain-selection-proof.yml`, `ci-affected-select-proof.yml`, `windows-bridge-pr.yml`.

## 7. Background jobs, outbox, notifications

- No scheduled job touches inventory: `jobs/*` and `outbox/*` have no inventory/stock/custody logic (hits are the tenant-system-context "inventory" meaning an exemption list: `tests/tenantSystemContextInventory.test.ts`, and the word "custody" in outbox idempotency comments). There is NO expiry-alert cron: expiry is surfaced on read (`inventory.expiry.read`, `routes/inventoryDashboard.ts`, lot-alerts page `/inventory/lot-alerts`).
- Low stock: `services/inventoryAlerts.ts` `checkAndNotifyLowStock` writes/refreshes `Notification` `{type 'low_stock', externalId lowstock-<itemId>, link '/inventory'}` when `minimumStock > 0 && currentStock <= minimumStock`; called from `treatmentStockDeduction.ts:306` (in the deduction tx), a local copy in `routes/treatmentCases.ts:1873/2347`, and the legacy movement routes. It writes `prisma.notification` directly (NoraMedi table) and is deliberately not behind the `inventory` entitlement.
- Custody notifications: `services/inventory/custodyNotifications.ts` -> `services/notifications/notificationService.ts` (`TARGETED_NOTIFICATION_TYPES` includes `inventory_custody_assigned`, `:55`; payload via `composeCustodyAssignmentBody`; no patient identity, treatment detail or money); visibility rules in `services/notifications/notificationVisibility.ts`; `routes/notifications.ts:163, 519, 550` role lists include WAREHOUSE roles. Only TRANSFER and HANDOVER notify.
- Purchase suggestions (`services/inventory/purchaseSuggestion.ts`) read `isLowStock`; module-internal.
- Post-extraction: stock events (low stock, expiry, custody assigned) become NoraStock webhooks; NoraMedi creates `Notification` rows from them (it owns recipients and visibility).

## 8. Complete list of external coupling points (outside the module)

Legend: W = writes inventory data, R = reads, I = imports inventory service, F = FK/schema, G = governance meta.

| File (server/src) | Kind | What |
|---|---|---|
| `services/treatmentStockDeduction.ts` | W | recipe deduction (lines 124-309, 316-441) |
| `services/treatmentCorrections/correctedProcedureStock.ts` | W | reversal + rededuct (43-112) |
| `services/treatmentCorrections/treatmentCorrectionService.ts:62, :476-492` | I | invokes reconcile |
| `routes/treatmentPlanProcedures.ts:9-14, 521, 599, 912-926, 980-992, 1212-1219` | I | completion call sites + failed markers |
| `routes/treatmentCases.ts:147-148, 1873-2530` | W/R/I | manual usage/removal/ledger reads; imports `acquireManualStockMovementRequestLock`, `STOCK_MOVEMENT_REQUEST_ID_PATTERN` |
| `services/treatmentMaterials/treatmentMaterialLedgerView.ts`, `treatmentMaterialProcedureLink.ts` | R | ledger projection, replay, link validation (`:135, :158`) |
| `routes/services.ts:13, 30-35, 218-393` | W/I | recipe CRUD, `inventoryItem.count` |
| `routes/treatmentPackages.ts:33, 82-86, 329, 408-410` | W/I | package recipe CRUD |
| `routes/treatmentCosting.ts:22-44, 139-152` | R/I | cost API consuming `services/inventory/*` |
| `routes/payments.ts:50`, `utils/paymentDateRange.ts:2` | I | `nextCalendarDay` from `consumptionCostReport.ts` (relocate utility) |
| `routes/reportExport.ts:25, 130`; `services/reportExport/{inventoryDefinitions,transactionHistoryDefinition,serviceCostingDefinition,registry,types}.ts` | I/R | central export of inventory reports |
| `routes/patients.ts:46, 1192-1260` | R/I | `/patients/:id/materials-used`, `sanitizeClinicalReferences` |
| `services/inventoryAlerts.ts` | W | low-stock notification (writes `Notification`) |
| `services/inventoryUnitConversion.ts` | I | used by `routes/inventory.ts` and `services/inventory/purchasing.ts` (module-adjacent, sits outside the folder) |
| `services/eInvoice/invoice/eInvoiceSourceLinkService.ts:57-69`; `routes/eInvoice.ts:34, 264-288`; `services/eInvoice/eInvoiceErrors.ts:106` | R/F | material invoice linking |
| `services/govIntegration/package102SourceMapping/*` (Reader, Mapper, Types, Dependencies) | R | DHBS 102 source facts |
| `services/govIntegration/package302/package302Matrix.ts:114`, `runtime/package302TargetEvidence.ts:387-395`, `package302TargetReader.ts` | R | DHBS 302 |
| `services/govIntegration/notifications/dhbsReportingService.ts:88, 205-216`, `dhbsReportingObligations.ts`, `reportingWorkbench/reportingWorkbenchService.ts:292` | R | reporting obligations |
| `services/sterilization/f1/sterilizationPackages.ts:44-136, 188` | R/F | picks `InventoryLocation` depots and `InventoryItem` instruments, `SterilizationPackageItem.inventoryItemId` |
| `services/privacy/clinicBulkExportPackage.ts:1363-1371`, `clinicBulkExportFieldAllowlists.ts:401-415` | R | clinic export |
| `services/operations/auditActivityReadModel.ts:202` | R | item name lookup |
| `services/migration/historical/historicalCaseCandidates.ts:45, 191` | R | eligibility guard |
| `services/treatmentHistoricalImport.ts` (header) | policy | must NOT deduct |
| `services/patientSharing/transition/referenceInventory.ts:168`, `separationReconcile.ts:189-191` | F | `InventoryCustodyEvent` patient move |
| `services/users/clinicStaffDirectory.ts:31` | I | reuses `custodyHistoryVisibility` WHERE shape |
| `services/notifications/notificationService.ts` | I | custody notification type |
| `utils/inventoryPermissions.ts`, `middleware/inventoryAuth.ts`, `services/entitlements/*`, `routes/auth.ts:946`, `routes/platformAdmin.ts:3063` | auth | entitlement + RBAC |
| `utils/tenantModelClassification.ts`, `utils/tenantRelationGraph.ts`, `tenancy/rawSqlAuditRegistry.ts` | G | model governance |
| `index.ts:128-156, 819-840` | wiring | route mounts; order matters (`/inventory/custody` before `/inventory/:id`) |
| `server/prisma/schema.prisma` (Patient, Clinic, User, TreatmentCase, TreatmentPlanProcedure, AppointmentType, TreatmentPackage(+Application), Appointment, Encounter relations) | F | inbound FKs from inventory tables |
| `server/vem/**`, `server/prisma/migrations/20271210085*` | R | VEM views |
| Frontend (non-module): `src/App.tsx`, `src/navigation/*`, `src/utils/{routeAccess,permissions,moduleDiscovery,stockNavigation,treatmentMaterialErrors,consumptionGroupView,dateRangePresets,listQueryState,navActiveMatch}.ts`, `src/services/{api,sterilizationApi}.ts`, `src/context/{AuthContext,ClinicContext}.tsx`, `src/pages/{Inventory,PatientDetail,TreatmentCaseDetail,Dashboard,Settings}.tsx`, `src/components/{PatientMaterialsUsedPanel,treatment/TreatmentMaterialsPanel,services/ServiceFormModal,sterilization/SterilizationDepotPackages,pricing/PriceListDetailModal,reports/ReportExportControls}.tsx`, `src/hooks/useCreationClinicTarget.tsx` | UI | consumers |

## 9. Proposed ownership

### (a) Data categories

| Data category | Authoritative owner after cutover | Other side's access path |
|---|---|---|
| Item catalog (`InventoryItem` core: name, category, unit, trackingType, gtin/hibc, min/max/critical, prices) | NoraStock | NoraMedi: `lookupItems` API + item webhooks cache (name, unit, trackingType, category, gtin, unitCost) for recipe UI, VEM, DHBS |
| VEM stock-card attributes (`mkysMaterialCode`, `movableCode`, `sutCode`, `medulaMultiplier`, `ehu*`, `prescriptionType`) | NoraStock stores (item attributes); NoraMedi owns the regulatory meaning | webhook -> NoraMedi `vem` projection |
| Balances (`currentStock`, batch/custody quantities, locations/depots, units, counts) | NoraStock (sole writer) | NoraMedi: `availability` read + reserve/consume; webhook on low stock |
| Movement ledger (`InventoryTransaction`) incl. treatment consumption and reversals | NoraStock (append-only, immutable ids) | NoraMedi stores `stockMovementRef` + `idempotencyKey` and needed snapshot; DHBS/VEM read a projection |
| Batches/lots/serials, recall | NoraStock | NoraMedi: `traceability` query by lot/serial returns patient/procedure refs |
| Custody chain (`InventoryCustodyRecord/Event`) | NoraStock | CONSUME event carries opaque `patientRef/appointmentRef/caseRef/procedureRef`; NoraMedi resolves identity under `mayViewPatientLinkage` |
| Recipes (`AppointmentTypeMaterial`, `TreatmentPackageMaterial`) | NoraMedi (clinical config; keyed by service/package) | references NoraStock `itemRef`; NoraStock validates item existence/trackingType on read-through or webhook |
| Deduction state (`stockDeductedAt/Status/Error`, `extraMaterials*`), insufficient-stock mode, completion-time policy | NoraMedi | passes `mode` per request or NoraStock stores the policy per clinic |
| Treatment/clinical linkage of a movement (case/procedure/appointment/patient) | NoraMedi owns the entities; NoraStock holds opaque refs only | refs never carry names |
| Purchase invoices, suppliers, supplier ledger | NoraStock | NoraMedi VEM projection (`VEM_FIRMA`, `VEM_STOK_FIS`) via webhook; no finance coupling |
| Treatment cost / profitability (computation) | NoraMedi (finance/clinical consumer) | NoraStock exposes `itemCost(itemRef, method)` and `movementCost` |
| Lab cost | NoraMedi (laboratory) | n/a |
| Costing settings (`costingMethod`) | NoraStock (stock concern); `insufficientStockMode` stays NoraMedi | split `Setting` key |
| VEM stock/depot/firm/device views | NoraMedi (regulatory export) | NoraStock feeds projection; sterilization/device views stay NoraMedi except `InventoryItem`/`InventoryLocation` refs |
| DHBS 102/302 reporting and obligations | NoraMedi | consumes NoraStock movement facts via contract (section 3.2) |
| e-Invoice material source links | NoraMedi | `stockMovementRef`; validation via `getMovement` |
| Module entitlement `inventory`, subscription | NoraMedi (billing/entitlement of the NoraMedi plan) AND NoraStock (its own tenant licence) | entitlement claim in token; NoraStock rejects unlicensed tenants |
| Roles/permissions/branch-effective role | NoraMedi (identity) | claims at call time (or SCIM-like sync); `mayViewPatientLinkage` stays NoraMedi |
| Notifications (low stock, custody assigned) | NoraMedi creates/targets; NoraStock emits events | webhook -> `notificationService` |
| KVKK: patient export/anonymization/erasure of refs | NoraMedi orchestrates | NoraStock `purgePatientRef` / tombstone endpoint + `deletion-review` hook |
| Clinic bulk export of stock items | NoraStock (data) | NoraMedi export package calls NoraStock export or embeds it |
| Audit log of stock actions | NoraStock for stock; NoraMedi for clinical access views (`patient_materials_used_viewed`) | correlation id |

### (b) Minimal integration API contract (versioned, `/v1`, tenant = `organizationId + clinicId` from token; every mutating call requires `Idempotency-Key`)

1. `POST /v1/consumptions` (consume recipe/manual): `{clinicId, idempotencyKey, kind: 'RECIPE_PROCEDURE'|'RECIPE_PACKAGE'|'MANUAL', lines: [{itemRef, quantity, unitRef?}], origin: {procedureRef?, caseRef, serviceRef?, packageRef?, packageApplicationRef?, patientRef?}, locationRef?, actorRef, occurredAt, insufficientStockMode: 'block'|'warn', notes?}` -> `{movementRefs[], outcome: deducted|deducted_with_shortage, shortages[]}`; 409 `INSUFFICIENT_STOCK` with `shortages[{itemRef,name,required,available,unit}]`, 422 `TRACKED_ITEM_UNSUPPORTED` (LOT/SERIAL recipe lines; all-or-nothing, refuse before any write).
2. `POST /v1/consumptions/{movementRef}/reversals`: `{idempotencyKey, reason: 'MATERIAL_REMOVED'|'SERVICE_CORRECTION', actorRef, correctionRef?}` -> `{reversalRef}`; idempotent (second call returns the first), refuses batch-bearing originals unless explicit (`TRACKED_REVIEW_REQUIRED`). Bulk form `POST /v1/consumptions:reverseByOrigin {procedureRef, kind, serviceRef}` for the correction flow (reverse all live `treatment_completed` rows of the old service atomically) plus a combined `POST /v1/consumptions:replace` (reverse + consume) so that the correction stays atomic.
3. `POST /v1/reservations` (+ `/commit`, `/release`): `{idempotencyKey, lines, origin, ttl}` for the two-phase option so completion can still be synchronous-refusing; auto-release on TTL.
4. `POST /v1/custody/consumptions` (traceable consume of a lot/serial unit): `{custodyRecordRef|unitRef/serial/lot, quantity, patientRef, appointmentRef?, caseRef?, procedureRef?, actorRef, override?: {reason}}`; NoraMedi performs linkage validation (`assertConsumeLinkageInTx` equivalent) BEFORE calling and sends `linkageVerifiedBy: <token>` or NoraStock calls a NoraMedi validation callback (`GET /noramedi/v1/linkage/validate`).
5. `GET /v1/items:lookup?ids=..|q=|gtin=` -> `{itemRef, name, unit, consumptionUnit, category, trackingType, gtin, hibcLicPcn, isActive, unitCost, minimumStock, criticalStock, vemAttrs{...}}` (batch up to 200).
6. `GET /v1/availability?itemRefs=&locationRef=` -> `{itemRef, onHand, reserved, available, unit}` for UI/pre-checks.
7. `GET /v1/items/{ref}/cost?method=weighted_average|last_purchase|fifo` and `GET /v1/movements/{ref}` / `GET /v1/movements:query {originRefs[], referenceType, from, to, type, reasons[]}` -> `{movementRef, itemRef, type, reason, quantity, quantityInBaseUnit, unitCost, createdAt, origin{...}, batch{lotNo, serialNo, expiry}|null, locationRef, reversalOf|reversedBy, idempotencyKey}` (needed by DHBS 102/302, material ledger view, e-invoice link validation).
8. `GET /v1/traceability?lot=|serial=|itemRef=` -> `{custodyEventRef, patientRef, appointmentRef, caseRef, procedureRef, quantity, at}` (recall + `materials-used`); `GET /v1/patient-refs/{patientRef}/consumptions` for `materials-used`.
9. `POST /v1/privacy/patient-refs/{patientRef}:tombstone` and `:transfer {fromClinic,toClinic}`.
10. `GET /v1/export/clinic-items` (cursor/NDJSON) and `GET /v1/projections/vem/{stock-cards|stock-movements|depots|firms|stock-slips|stock-status}?cursor=` (full-sync for the VEM projection).
11. Signed webhooks NoraStock -> NoraMedi (HMAC, key id + timestamp, replay window, at-least-once, ordered per `clinicId+itemRef`; event id = idempotency): `stock.movement.recorded`, `stock.movement.reversed`, `stock.item.created|updated|deactivated` (VEM attrs), `stock.level.low` (replaces `checkAndNotifyLowStock`), `stock.lot.expiring|expired`, `stock.custody.assigned`, `stock.location.changed`, `purchase.invoice.approved|cancelled`, `supplier.upserted`, `stock.count.approved`.
12. NoraMedi -> NoraStock webhooks/sync: `clinic.provisioned/entitlement.changed`, `user.role.changed` (or token claims), `patient.erasure` / `patient.transferred`, `procedure.completed` (optional trigger mode), `service/package.deleted` (recipe orphan cleanup).
13. Auth: service-to-service JWT with `org`, `clinic`, `effectiveRole`, `permissions[]` (derived from `utils/inventoryPermissions.ts`), `canViewPatientLinkage`, `actor`, `requestId` for audit correlation.

### (c) NoraMedi files by fate after cutover

Become thin adapters (call NoraStock client, keep behavior/contract):
- `services/treatmentStockDeduction.ts` (keeps `stockDeductedAt` idempotency, error classes, block/warn mapping; remote consume/reserve)
- `services/treatmentCorrections/correctedProcedureStock.ts`, call site in `treatmentCorrectionService.ts:476-492`
- `routes/treatmentCases.ts` materials block (`:1873-2530`) -> proxy to NoraStock consume/reverse plus the NoraMedi-side permission/linkage/historical checks
- `services/treatmentMaterials/treatmentMaterialLedgerView.ts`, `treatmentMaterialProcedureLink.ts` (replay via NoraStock idempotency)
- `routes/services.ts`, `routes/treatmentPackages.ts` (item validation via `items:lookup`; recipe tables stay)
- `routes/treatmentCosting.ts` (consumes `cost` API; settings split)
- `routes/patients.ts` `materials-used` (calls traceability API, keeps RBAC and KVKK audit)
- `services/inventoryAlerts.ts` -> webhook handler creating `Notification` (low stock) and `custodyNotifications` equivalent
- `services/eInvoice/invoice/eInvoiceSourceLinkService.ts` (+ migrate FK to `stockMovementRef`)
- `services/govIntegration/package102SourceMapping/package102SourceReader.ts` (and the reporting-service/workbench/302 readers): source fact adapter implementing the already-defined `Package102SourceFacts` contract from NoraStock movement query or local projection
- `services/sterilization/f1/sterilizationPackages.ts` (item/depot lookups)
- `services/privacy/clinicBulkExportPackage.ts` (+ allowlists), `services/operations/auditActivityReadModel.ts` (item names lookup)
- `services/migration/historical/historicalCaseCandidates.ts` (movement existence check via `movements:query`)
- `server/vem/views/VEM_STOK_*`, `VEM_DEPO`, `VEM_FIRMA`, `VEM_HASTA_MALZEME`, `VEM_REFERANS_KODLAR`, sterilization stock views: rewrite to read NoraMedi-local projection tables (`vem_src_*`) fed by NoraStock; the `vem` views and migrations `20271210085201/202/901/902/931/933` columns have to move (item attributes, depot `mkysCode`, supplier `iban`, `PurchaseInvoice` slip columns, `StockRequest`, `InventoryTransactionBillingFact`) into NoraStock schema or the projection.
- `middleware/inventoryAuth.ts`, `utils/inventoryPermissions.ts`, `services/entitlements/*` (keep as claim producer and entitlement authority)
- `src/` navigation/routeAccess/App gating: keep, repoint to NoraStock web (micro-frontend or deep link) with SSO.

Removable after cutover (module + dead glue), once data is migrated and VEM/DHBS adapters verified:
- `routes/inventory*.ts` (all 12), `routes/suppliers.ts`, `routes/purchaseInvoices.ts`, `services/inventory/**`, `services/inventoryUnitConversion.ts`, `src/pages/inventory/**`, `src/components/inventory/**`, `src/pages/Inventory.tsx`, `src/pages/inventoryUnitHelpers.ts`, `src/devHarness/stockOutSourceSelectorHarness.tsx`
- Prisma models `InventoryItem, InventoryTransaction, InventoryBatch, InventoryCustodyRecord, InventoryCustodyEvent, InventoryUnit, InventoryLocation, InventoryCount*, Supplier, SupplierTransaction, PurchaseInvoice(+Item), StockRequest, InventoryTransactionBillingFact` and inbound relations on Patient/Clinic/User/TreatmentCase/TreatmentPlanProcedure/AppointmentType/TreatmentPackage/Appointment (needs a forward-only drop migration after export; `InventoryTransaction` FK from `EInvoiceSourceLink` must be converted first; `SterilizationPackageItem.inventoryItemId` becomes a soft ref).
- Scripts: `scripts/demoGebzeEnrichmentLib/{applyInventory,inventoryPlan}.ts` (+ config/cleanup/synthetic refs), `scripts/vem/seed-demo-clinic-*` stock parts, `scripts/migrate-to-multibranch.ts:175` block.
- Governance entries in `tenantModelClassification.ts`, `tenantRelationGraph.ts`, `rawSqlAuditRegistry.ts` for removed models/keys; CI `inventory` domain tokens and ~107 matching test files (migrate the invariant tests to NoraStock: isolation, concurrency, quantity precision, custody state machine, purchase chain).
- `/api` route mounts in `index.ts:128-156, 819-840`; `inventory` namespace in i18n bundles (move to NoraStock web).

## 10. Open risks / decisions needed
1. Synchronous refusal semantics: choose reserve-then-commit vs async consumption (section 1.8); `block` mode is a clinical-workflow gate today.
2. Cutover consistency: the `treatment_completed`/`package_completed` movements already exist in NoraMedi DB; NoraStock must import them with original ids (DHBS 302 and e-invoice links bind to them) or NoraMedi must keep a `legacyMovementRef` map.
3. VEM projection freshness: VEM reads are SQL views; decide staleness bound for the projection tables and a reconciliation job.
4. No ÜTS client exists; regulatory ownership of future ÜTS/product-tracking reporting should be decided (it needs batch, GTIN and custody data, i.e. NoraStock) before building.
5. `StockRequest` / `InventoryTransactionBillingFact` have no application writers in this repo: confirm with the VEM-008 owner which system fills them.
6. `inventory.treatmentCosting.settings` mixes two owners (costing method vs insufficient-stock policy).
7. Role resolution: NoraStock needs claims; branch-effective roles (`resolveClinicEffectiveRole`) cannot be recomputed there.
8. Patient privacy: sending `patientRef` to NoraStock makes it a KVKK data processor for a pointer; decide whether refs are salted/per-clinic opaque and how erasure/transfer propagate.
