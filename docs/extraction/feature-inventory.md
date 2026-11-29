# NoraMedi Inventory — Feature Preservation Matrix

Source: `/home/user/DisKlinikCRM`, baseline commit `35fe2b53`. Read-only analysis; every statement below was taken from code (routes, services, schema, tests), not docs.
Paths are relative to the source repo root. `S/` = `server/src/`, `F/` = `src/`.
Extraction classes: **GEN** = GENERIC (move as-is), **GEN+A** = GENERIC-WITH-ADAPTATION, **HC-ADP** = HEALTHCARE-ADAPTER (stays in NoraMedi or behind a contract), **STAYS** = STAYS-IN-NORAMEDI.

## 0. Headline numbers

| Metric | Count |
|---|---|
| Inventory-owned HTTP endpoints (13 inventory routers + suppliers + purchaseInvoices) | **89** |
| Adjacent endpoints that are inventory-permission-gated or inventory-data-owning (treatmentCosting 6, service recipe 10, treatment-case materials 4) | 20 |
| Report-export definitions touching inventory | 4 (`inventory-consumption`, `inventory-abc`, `inventory-transaction-history`, `service-costing`) |
| Backend LOC (13 routers + suppliers + PI = 7,954; `services/inventory/*` + 4 sibling services + middleware + perms + report defs = 22,614) | ~30,250 |
| Frontend pages (`F/pages/Inventory.tsx` + `F/pages/inventory/*.tsx`) | 22 files (1 legacy hub + 21), 18 distinct routes |
| Frontend inventory components (`F/components/inventory/*.tsx`) | 36 `.tsx` + 13 helper `.ts` |
| Frontend LOC (pages + components, tsx only) | ~21,800 |
| Prisma models owned | 12 core + 2 recipe join models (see §6) |
| Inventory permissions (verbs) | 29 (`utils/inventoryPermissions.ts`) over 9 canonical roles |
| Background jobs touching inventory | **0** (see §7) |
| Server test files (name-matched inventory) | 47 unit/script + 34 DB (`dbVerification`) = 81; 115 server test files import an inventory module |
| Server test cases (`test()` calls, approximate) | ~1,920 unit + ~1,100 DB |
| Frontend test files | 98 (35 components, 43 pages/inventory, 11 pages, 7 utils, 1 layout, 1 nav) ≈ 830 `it()` cases |
| DB migrations mentioning inventory/epic05 | 20 |

Key fact for the port: **there are two entitlement tiers in one codebase.** "Legacy" stock (`routes/inventory.ts`, `routes/inventoryUnits.ts`, page `/inventory`) is entitlement-FREE and always on; "Pro"/EPIC-05 (everything else, module key `inventory`) is gated by `requireInventoryPermission` → `resolveModuleEntitlement(clinicId,'inventory')` (403 `MODULE_NOT_ENTITLED`). In UI the gate is `RequireInventoryModule` / `ModuleRouteGate` in `F/App.tsx:293`, `ModuleNotEntitled.tsx`, `ProUpsell.tsx`. There is no literal `stockPro` / `inventory.pro` string in `server/src`; the word "Pro" appears only in UI names (`ProDashboard`, `ProUpsell`, `mainLayoutStockProGate.test.ts`, `StockProNavItem` in `F/utils/stockNavigation.ts`).

## 1. Capability matrix

Legend for tests: `U` = server unit/script tests (tsx-run, custom `test()` harness, no DB), `DB` = `server/src/tests/dbVerification/*Db.test.ts` (need loopback Postgres), `FE` = vitest.

| # | Capability | Status | Key files | Tests | NoraMedi coupling | Class |
|---|---|---|---|---|---|---|
| 1 | **Catalog / items** (CRUD, name, category(free text), barcode, GTIN, productIdScheme/Value, min stock, unitCost, supplier(free text), notes, isActive, trackingType QUANTITY/LOT/SERIALIZED) | full | `S/routes/inventory.ts` (2115 LOC), `S/services/inventory/trackingType.ts`, `listQuery.ts`; `F/pages/Inventory.tsx` (2282), `F/components/inventory/InventoryItemFormModal.tsx`, `ProductStatusSection.tsx` | U: inventoryTrackingTypeContract, inventoryListQueryContract, inventoryCoreSemanticErrorCodes, inventoryTenantIsolation; DB: inventoryProductLifecycleDb; FE: InventoryItemFormModal x6 files, Inventory.* x4 | Clinic/Organization tenancy (`clinicId`+`organizationId` on item); `treatmentCase` ref on POST txn; role via `utils/roles`; `Inventory.tsx` imports clinic-switch context | GEN+A |
| 2 | **Categories** | partial — only a free-text `InventoryItem.category` string (default `consumable`); no category model/endpoint; used for filters + ABC grouping | `prisma InventoryItem.category`; `routes/inventory.ts` list filter | covered inside list tests | none | GEN (promote to model later) |
| 3 | **Units & conversion** (purchase unit vs consumption unit, conversionFactor, fractional-allowed flag, per-clinic unit master) | full | `S/routes/inventoryUnits.ts`, `S/services/inventoryUnitConversion.ts`, `S/services/inventory/quantityPrecision.ts`; `F/pages/inventoryUnitHelpers.ts`, `F/components/inventory/quantityPrecision.ts`, `unitMaterialization.ts`; Units tab in `Inventory.tsx` | U: inventoryUnitConversion, inventoryUnitClinicScope, inventoryUnitsRbacRoute, inventoryQuantityPrecisionContract; DB: inventoryUnitConversionConcurrency, inventoryUnitFractionalQuantityContractDb, inventoryUnitMaterializationDb; FE: unitMaterialization, quantityPrecision, inventoryUnitHelpers, canManageInventoryUnits | `routes/clinicUnits.ts` is a modeled copy for clinics (non-inventory); entitlement-free | GEN |
| 4 | **Storage locations / warehouses** (flat `InventoryLocation`: name, normalizedName, isActive, isDefault; no hierarchy, no bins) | full | `S/routes/inventoryLocations.ts`, `S/services/inventory/locationService.ts`; `F/pages/inventory/WarehouseLocations.tsx` | DB: inventoryLocationWarehouseDb; FE: WarehouseLocations x2 | `routes/sterilization.ts` reads InventoryLocation as "depots" (cross-domain consumer) | GEN |
| 5 | **Quantity stock in / out / adjust** (legacy ledger `InventoryTransaction` type in/out/adjustment, FEFO-aware allocation, manual stock-out reconciliation vs custody, request-id idempotency) | full | `S/routes/inventory.ts` `POST /inventory/:id/transactions`; `S/services/inventory/stockAvailability.ts`, `manualStockOutReconciliation.ts`, `custodyService.ts#applyMovementOrSplit`; `utils/inventoryPermissions.ts#canRecordInventoryTransactionType`; `F/pages/Inventory.tsx` txn modal, `StockOutSourceSelector.tsx`, `stockOutSourceSelection.ts` | U: inventoryStockAvailability, inventoryManualStockOutReconciliation, inventoryManualOutQuantityAggregateContract; DB: inventoryStockAvailabilityDb, inventoryManualStockOutReconciliationDb, inventoryTransactionRoleMatrixDb, inventoryManualTransactionClinicalLinkDb; FE: StockOutSourceSelector x3, stockOutSourceSelection, inventoryTransactionRolePermissions | **High**: txn row carries `treatmentCaseId/treatmentPlanProcedureId/serviceId/treatmentPackageId/packageApplicationId`; POST validates treatment visibility (`permissions/treatmentVisibility`), patient linkage stripped for warehouse roles (`mayViewPatientLinkage`) | GEN+A (clinical refs → generic `referenceType/referenceId`) |
| 6 | **Lots/batches & expiry** (`InventoryBatch`: lotNo, manufactureDate, expiryDate, receivedQuantity, quantity, unitCost, supplierId, status; FEFO recommendation; expiring/expired/search/attention lists) | full | `S/routes/inventoryBatches.ts` (1011), `S/services/inventory/batchService.ts`, `stockAvailability.ts`; `F/pages/inventory/LotAlerts.tsx`, `ItemBatchesModal.tsx`, Batches tab of `Inventory.tsx` | U: inventoryBatchTraceability, inventoryTraceabilityInput; DB: inventoryBatchInvariantsDb, inventoryTraceabilityParityDb; FE: Inventory.lotsRbac, lotAlertsLifecycleActions, lotAlertsProductStatus, existingLotReceiptMode | none direct | GEN |
| 7 | **Serialized units** (trackingType SERIALIZED: one batch+custody record per serial; materialize units from quantity stock; serial required on receive) | full | `S/services/inventory/trackingType.ts`, `purchasing.ts` (serial plan), `custodyService.ts` (`materialize-units`), `scanResolver.ts` (ambiguous serial); `F/components/inventory/unitMaterialization.ts`, `ScanWorkspace.tsx` | U: inventoryScanResolverAmbiguousSerial, inventoryTrackingTypeContract; DB: inventoryUnitTraceabilityDb, inventoryUnitMaterializationDb; FE: unitTraceabilityUi, serializedMultiUnitReceiveQueue, unitMaterializationWorkflow | none | GEN |
| 8 | **Batch status: quarantine / release / recall** (status active/depleted/quarantined/recalled/expired; recall lookup→register→impact analysis with patient/practitioner exposure) | full | `S/routes/inventoryBatches.ts` (`quarantine`,`release`), `S/routes/inventoryRecall.ts`; `F/components/inventory/BatchLifecycleActionModal.tsx`, `ProductStatusSection.tsx` | DB: inventoryBatchInvariantsDb, inventoryProductLifecycleDb; FE: lotAlertsLifecycleActions | **Recall impact reads custody CONSUME events joined to Patient/Appointment/TreatmentCase** (`inventoryRecall.ts:249`, `custodyLinkageVisibility.ts`) | GEN core + HC-ADP (impact-by-patient) |
| 9 | **Custody chain** WAREHOUSE→STAFF→PRACTITIONER (`InventoryCustodyRecord` + append-only `InventoryCustodyEvent`; states WAREHOUSE/STAFF/PRACTITIONER/IN_TRANSIT/CONSUMED/RETURN_PENDING/LOST/DAMAGED/EXPIRED; events RECEIVE/TRANSFER/HANDOVER/RETURN/CONSUME/ADJUSTMENT/EXPIRED/DAMAGED/LOST/RECALL/COUNT/LOCATION_TRANSFER; handover+accept, return+receive, consume, loss+approve, assign-from-stock, quantity split, label groups, override audit) | full | `S/routes/inventoryCustody.ts` (1068), `S/services/inventory/custodyService.ts` (**5835 LOC**), `custodyStateMachine.ts`, `custodyHistoryVisibility.ts`, `custodyLinkageVisibility.ts`, `custodyClinicalReferences.ts`, `custodyNotifications.ts`; `F/pages/inventory/CustodyHub.tsx`, `CustodyBoard.tsx`, `MyCustody.tsx`, `CustodyAssignmentDetail.tsx`, `WarehouseCustodyMine.tsx`, `CustodyTransferModal.tsx`, `CustodyHistoryModal.tsx` | U: inventoryCustodyFlow, inventoryCustodyStateMachine, inventoryCustodyHistoryAuthorization, inventoryCustodySelfCustodyList, inventoryCustodyQuantitySplit, inventoryWarehouseStockAssignment, inventoryCustodyAnalytics; DB: inventoryCustodyChainDb, inventoryCustodyConsumeVisibilityDb, inventoryCustodyHistoryDb, inventoryCustodyQuantitySplitDb, inventoryStockAssignmentDb; FE: custodyBoard x3, custodyHubMyCustodyGate, custodyTransferEntryPoints, myCustody x2, canViewMyCustody, custodyHistoryUi, custodyLabels | **High**: `User` FKs (custodian, pendingAcceptanceFor, actor); CONSUME events link `patientId/appointmentId/treatmentCaseId/treatmentPlanProcedureId`; `AuditLog` writes (`writeAuditLogInTx`); `createTargetedNotification` | GEN+A (user + clinical refs behind adapter) |
| 10 | **Location transfer** (physical InventoryLocation→InventoryLocation, event LOCATION_TRANSFER) | full | `POST /inventory/custody/transfer-location`; `F/pages/inventory/LocationTransfer.tsx` | DB: inventoryLocationTransferDb; FE: LocationTransfer | none | GEN |
| 11 | **Physical counts & reconciliation** (sessions, lines incl. scan, eligible batches, submit, cancel, manager approve → generates adjustment txns; needs `count`+`count.approve`+`adjust`) | full | `S/routes/inventoryCount.ts`, `S/services/inventory/countService.ts` (1014); `F/pages/inventory/PhysicalCount.tsx`, `PhysicalCountWorkspace.tsx` | DB: inventoryCountReconciliationDb; FE: PhysicalCount, PhysicalCountWorkspace x2, physicalCountItemSearch | `User` FKs (startedBy, approvedBy) only | GEN |
| 12 | **Suppliers & supplier ledger** (`Supplier`, append-only `SupplierTransaction` payable ledger; payment terms) | full (no supplier payments UI; ledger is read-only, written by invoice approve/cancel) | `S/routes/suppliers.ts`, `S/services/inventory/purchasing.ts`; `F/pages/inventory/Suppliers.tsx`, `SupplierFormModal.tsx` | within purchaseInvoiceChain; FE: InventoryItemFormModal.supplierTypeahead | Ledger is inventory-private (not NoraMedi finance) | GEN |
| 13 | **Purchase invoices & receiving** (draft→approve→cancel; lines with VAT rate, purchase unit, lot/serial/expiry; approve = ONE tx creating stock txns + batches + custody RECEIVE + supplier ledger; cancel reverses with shortfall guard; scanned-invoice file key) | full | `S/routes/purchaseInvoices.ts` (789), `S/services/inventory/purchasing.ts` (781), `purchasePriceSource.ts`; `F/pages/inventory/PurchaseInvoices.tsx`, `PurchaseInvoiceDetail.tsx`, `PurchaseInvoiceFormModal.tsx`, `PurchaseInvoiceLineDialog.tsx`, `PurchaseLineFields.tsx`, `PurchaseReceiptLabelSelectionModal.tsx` | U: purchaseInvoiceChain, purchaseInvoiceVatCalculation, purchaseInvoiceSemanticErrorCodes; DB: purchaseInvoiceQuantityPrecisionDb, purchaseInvoiceTraceabilityDb; FE: PurchaseInvoiceDetail x3, PurchaseInvoices.loadErrors, purchaseInvoiceVatCalculation x2, PurchaseInvoiceFormModal x2, purchaseReceiptLabelSelection | `fileStorage` (invoice scan); **no link to NoraMedi finance/expense or e-invoice** (the "EInvoice" in the repo is sales-side and links to InventoryTransaction via `EInvoiceSourceLink`, see §9) | GEN |
| 14 | **Purchase suggestions / reorder** (critical-stock → suggested qty/supplier/last price) | full | `S/routes/inventoryPurchaseSuggestions.ts`, `S/services/inventory/purchaseSuggestion.ts`, `purchasePriceSource.ts`; `F/pages/inventory/PurchaseSuggestions.tsx` | U: inventoryPurchaseSuggestion; DB: inventoryPurchaseSuggestionDb; FE: purchaseSuggestionsHooksOrder, purchaseSuggestionsMobileCard | none | GEN |
| 15 | **GS1 / HIBC / AIDC scanning** (GS1 AI parser, GS1 Digital Link, GS1 healthcare/UDI profile, HIBC LIC decoder, linear barcode carrier, AIDC classifier; resolve + batch-resolve; GTIN & HIBC→item mappings; camera scanning via @zxing/library + jsqr, burst/stability filters) | full | `S/routes/inventoryScan.ts`, `S/services/inventory/{gs1,gs1DigitalLink,gs1HealthcareProfile,hibc,aidcClassifier,aidcCarrier,scanResolver,labelReconciliation}.ts` (≈4.6k LOC); `F/pages/inventory/ScanWorkspace.tsx` (1829), `F/components/inventory/{CameraScanner,ScanInput,Gs1*,Hibc*,frameDecoders,gs1Scan,gs1ScanDiagnostics,scanBurstDetector,scanStability,cameraCapability}` | U: inventoryGs1DigitalLink, inventoryGs1HealthcareProfile, inventoryGs1UdiParser, inventoryHibcDecoder, inventoryAidcClassifier, inventoryLinearBarcodeCarrier, gs1ScanDiagnosticsLogging, inventoryLabelReconciliation; DB: inventoryGs1UdiRecognitionDb, inventoryHibcHandoffDb, inventoryHibcIdentityMappingDb, inventoryLabelReconciliationDb; FE: CameraScanner, ScanInput x2, frameDecoders, gs1ScanDiagnostics, gs1UdiScanWorkspace, scanCustodyClinicContinuity, scanBurstDetector, scanStability, gs1TraceabilityI18nParity | `services/govIntegration/package102SourceMapping/*` reads GS1/UDI-identified stock (Turkish DHBS/ÜTS reporting) | GEN (strongest generic asset) |
| 16 | **Label printing (QR/PDF)** (per-custody-record QR code, grouped label sheets, one-click label identity, reprint) | full | `POST /inventory/custody/labels`, `/labels/group`, `GET /custody/label-groups`; `S/services/inventory/custodyLabelPdf.ts` (pdfkit + qrcode-generator, filename `noramedi-inventory-labels.pdf` — **brand string**); `F/components/inventory/CustodyLabelPrintModal.tsx`, `labelPrinting.ts` | FE: overviewLabelPrintWorkflow, purchaseReceiptLabelSelection; DB: inventoryOneClickLabelIdentityDb | brand in filename/header | GEN+A (re-brand) |
| 17 | **Import (Excel)** (template download, preview, confirm; template v2; tenant scope) | full | `S/routes/inventoryImport.ts`, `S/services/inventory/inventoryImport.ts` (1300; ExcelJS), `utils/excelImport`; `F/components/inventory/InventoryImportModal.tsx` | U: inventoryImportTemplateV2, inventoryImportTenantScope, inventoryImportValidation; FE: InventoryImportModal.preview | `utils/excelImport` is a shared NoraMedi util | GEN+A |
| 18 | **Dashboard / Pro dashboard** (KPI + attention batches + quick actions) | full | `S/routes/inventoryDashboard.ts`; `F/pages/inventory/ProDashboard.tsx`, `proQuickActions.ts` | DB: inventoryDashboardDb; FE: proDashboardClinicRefresh, proDashboardQuickActionRouting, inventoryProDashboardI18nParity, inventoryProDashboardQuickActions | none | GEN |
| 19 | **Analytics** — ABC (value-based), risk (dead stock/expiry), custody analytics (composition, custodians), consumption reports (by patient / practitioner / procedure / detail) | full | `S/routes/inventoryAnalytics.ts`, `inventoryConsumptionReports.ts`, `inventoryCustody.ts` (analytics routes); `S/services/inventory/{abcClassification,riskAnalytics,custodyAnalytics,consumptionCostReport,consumptionGroupView}.ts`; `F/pages/inventory/{AbcClassification,RiskAnalysis,ConsumptionReport}.tsx`, `reportCharts.tsx` | U: inventoryAbcClassification, inventoryRiskAnalytics, inventoryConsumptionCostReport, inventoryCustodyAnalytics; DB: inventoryAbcClassificationDb, inventoryRiskAnalyticsDb, inventoryConsumptionCostReportDb; FE: AbcClassification, RiskAnalysis, ConsumptionReport.filtersSortExport, custodyBoardManagerAnalytics | **by-patient / by-practitioner / by-procedure are inherently clinical** (join Patient/User/TreatmentPlanProcedure; `consumptionCostReportPatientVisibilityDb`); `routes/payments.ts` imports `nextCalendarDay` from consumptionCostReport.ts (reverse dep) | GEN (ABC, risk, custody) + HC-ADP (by-patient/by-procedure) |
| 20 | **Transaction history & export** (paged, sortable, filtered; export via generic report-export) | full | `GET /inventory/transactions`, `GET /inventory/:id/transactions`; `S/services/inventory/transactionHistoryQuery.ts`, `transactionHistoryExport.ts`, `S/services/reportExport/transactionHistoryDefinition.ts`; `F/components/inventory/TransactionHistoryTab.tsx` | U: inventoryReportExportAndHistory; DB: inventoryTransactionHistoryDb; FE: TransactionHistoryTab x2 | `reportExport` framework (NoraMedi-wide: `routes/reportExport.ts`, perm `resolvePerClinicInventoryAccess`); patient identity masked unless allowed | GEN+A (needs own export framework) |
| 21 | **Notifications / alerts** (low-stock alert endpoint + `Notification` upsert `low_stock`; custody-assigned targeted notification; lot expiry = pull-only page, no push) | partial (no scheduled expiry/low-stock job) | `S/services/inventoryAlerts.ts` (`checkAndNotifyLowStock`), `S/services/inventory/custodyNotifications.ts`, `GET /inventory/alerts`, `GET /inventory/batches/attention`; `F/pages/inventory/LotAlerts.tsx`, Alerts tab | covered in custody/DB tests; no dedicated test for inventoryAlerts | **Direct write to `prisma.notification`** (`inventoryAlerts.ts`); `createTargetedNotification` from `services/notifications/notificationService`; link `/inventory`. NB `routes/treatmentCases.ts:1873` has a **duplicate local copy** of checkAndNotifyLowStock | GEN+A (notification port) |
| 22 | **Recipes / materials per service** (`AppointmentTypeMaterial`, `TreatmentPackageMaterial`: qty, unit, deductionTiming ON_TREATMENT_COMPLETED, isOptional) | backend+UI, but owned by services/packages routers, not inventory | `S/routes/services.ts` (10 routes), `S/routes/treatmentPackages.ts`, `S/services/inventory/recipeTrackedItems.ts`; `F/components/services/ServiceFormModal.tsx` | `inventoryCoreSemanticErrorCodes`; recipe-tracked guard in treatmentStockDeduction tests | `AppointmentType`, `TreatmentPackage` FKs (cascade) | HC-ADP |
| 23 | **Treatment-linked consumption** (auto deduction on procedure completion; package-extra deduction; failed-deduction marker; corrected-procedure stock reversal; manual case-material usage) | full | `S/services/treatmentStockDeduction.ts` (472), `S/services/treatmentCorrections/correctedProcedureStock.ts`, `S/routes/treatmentPlanProcedures.ts` (caller), `S/routes/treatmentCases.ts` (`/treatment-cases/:id/materials*`), custody CONSUME with clinical linkage (`ConsumeLinkageFields.tsx`, `consumeLinkage.ts`) | DB: treatmentCaseMaterialStockAtomicityDb; tests `treatmentMaterialReversal`, `treatmentMaterialLedgerViewUnit`, `patientMaterialsUsedRoute`; FE: consumeLinkage, myCustodyConsumeLinkage | **Entirely clinical** (TreatmentPlanProcedure, TreatmentCase, packages, patient) | HC-ADP / STAYS |
| 24 | **Treatment cost & profitability** (service costing, hourly/overhead rates, per-service recipe cost, profitability, settings) | full | `S/routes/treatmentCosting.ts`, `S/services/inventory/treatmentCost.ts`, `treatmentProfitability.ts`, `S/services/reportExport/serviceCostingDefinition.ts`; `F/pages/inventory/ServiceCosting.tsx` | U: treatmentCostCalculation; FE: ServiceCosting.export | **Entirely clinical**: price lists (`pricing/priceListService`), `labOrders/labCostContract`, `AppointmentType`, `Setting` | STAYS (HC-ADP) |
| 25 | **Role/permission model & clinic scoping** (29 verbs × 9 roles, record-scoped gate, aggregate-read gate for All-Clinics, legacy effective-role resolution, cost-field projection, patient-linkage visibility) | full | `S/middleware/inventoryAuth.ts` (585), `S/utils/inventoryPermissions.ts` (321), `S/services/inventory/perClinicAccess.ts`; `F/utils/stockNavigation.ts`, `F/utils/routeAccess.ts`, `F/utils/permissions.ts` (`canManageInventory`) | U: inventoryPermissionMatrix, inventoryAuthAggregateWrite, inventoryRecordScopedGate, warehouseInventoryEffectiveAccessRoute, inventoryRouteMountOrder, inventoryTenantIsolation; DB: inventoryLegacyModuleIsolation; FE: stockNavigation, mainLayoutStockProGate, warehouseInventoryNav, inventoryDiscoverability | Wired to NoraMedi `UserClinic`, `utils/roles` (CanonicalRole incl. DENTIST/RECEPTIONIST/BILLING), `ClinicModuleEntitlement`, org/branch model | GEN+A (core rewrite of auth adapter) |
| 26 | **Report export hooks** (consumption, ABC, transaction history, service costing) | backend | `S/services/reportExport/inventoryDefinitions.ts`, `transactionHistoryDefinition.ts`, `serviceCostingDefinition.ts` | inventoryReportExportAndHistory | depends on NoraMedi generic `reportExport` framework | GEN+A |

## 2. Endpoint list per router (all mounted under `/api`)

Mount order matters (`S/index.ts:828-847`): batches, recall, custody, locations, scan, dashboard, count, purchaseSuggestions, import, **inventory** (owns `GET /inventory/:id` catch-all), units, suppliers, purchaseInvoices, treatmentCosting, consumptionReports, analytics. Guarded by `inventoryRouteMountOrder.test.ts`. Permissions are enforced by `requireInventoryPermission(...)` which composes tenant resolution + module entitlement + effective-role check. `requireInventoryPermissionAggregateRead` allows the explicit All-Clinics aggregate. "legacy" = entitlement-free route that does its own effective-role check inline.

### 2.1 `routes/inventory.ts` (9) — legacy, entitlement-free
| Method | Path | Gate |
|---|---|---|
| GET | `/inventory` | `authorize` roles OWNER/ORG_ADMIN/CLINIC_MANAGER/BILLING/DENTIST/RECEPTIONIST/WAREHOUSE_MANAGER/WAREHOUSE_STAFF/ASSISTANT; cost via `inventory.cost.read` projection |
| GET | `/inventory/supplier-names` | legacy (role resolved inline) |
| GET | `/inventory/alerts` | legacy; cost projected |
| GET | `/inventory/transactions` | legacy; needs `inventory.movement.read` per clinic; patient linkage stripped by `mayViewPatientLinkage` |
| GET | `/inventory/:id` | same `authorize` list as list |
| POST | `/inventory` | legacy inline role check (create item; accepts opening stock/batch, GTIN/HIBC) |
| PUT | `/inventory/:id` | inline `hasInventoryPermission(effectiveRole,'inventory.product.manage')` |
| POST | `/inventory/:id/transactions` | inline `canRecordInventoryTransactionType`: in/out = OWNER/ORG_ADMIN/CLINIC_MANAGER/RECEPTIONIST/WAREHOUSE_MANAGER; adjustment = OWNER/ORG_ADMIN/CLINIC_MANAGER; plus treatment/patient visibility checks |
| GET | `/inventory/:id/transactions` | inline `inventory.movement.read` |

### 2.2 `routes/inventoryUnits.ts` (3) — legacy
`GET /inventory-units` (READ_ROLES: OWNER, ORG_ADMIN, CLINIC_MANAGER, BILLING, DENTIST, RECEPTIONIST, WAREHOUSE_MANAGER) · `POST /inventory-units` · `PUT /inventory-units/:id` (MANAGE_ROLES: OWNER, ORG_ADMIN, CLINIC_MANAGER, WAREHOUSE_MANAGER). Effective-role per clinic, entitlement-free.

### 2.3 `routes/inventoryBatches.ts` (8)
| Method | Path | Permission |
|---|---|---|
| GET | `/inventory/items/:itemId/batches` | `inventory.read` |
| GET | `/inventory/items/:itemId/fefo-recommendation` | `inventory.read` |
| POST | `/inventory/items/:itemId/batches` (receive lot) | `inventory.receive` |
| GET | `/inventory/batches/expiring` | `inventory.expiry.read` (aggregate-read) |
| GET | `/inventory/batches/expired` | `inventory.expiry.read` (aggregate-read) |
| GET | `/inventory/batches/search` | `inventory.expiry.read` |
| PATCH | `/inventory/batches/:id/quarantine` | `inventory.product.manage` |
| PATCH | `/inventory/batches/:id/release` | `inventory.product.manage` |

### 2.4 `routes/inventoryRecall.ts` (3)
`POST /inventory/recall/lookup` (`inventory.read`) · `POST /inventory/recall/register` (`inventory.product.manage`) · `GET /inventory/recall/:batchId/impact` (`inventory.report.read`).

### 2.5 `routes/inventoryCustody.ts` (25)
| Method | Path | Permission |
|---|---|---|
| GET | `/inventory/custody` | `inventory.location.read` |
| GET | `/inventory/custody/summary` | `inventory.location.read` |
| GET | `/inventory/custody/analytics/composition` | `inventory.product.manage` |
| GET | `/inventory/custody/analytics/custodians` | `inventory.product.manage` |
| GET | `/inventory/custody/label-groups` | `inventory.location.read` |
| GET | `/inventory/custody/mine` | `inventory.assigned.read` |
| GET | `/inventory/custody/assigned-to-me` | none (self-scoped by `custodianUserId`; per-clinic `checkInventoryAccessForClinic`) |
| GET | `/inventory/custody/assigned-to-me/:id` | none (self-scoped) |
| GET | `/inventory/custody/out-sources/:itemId` | `inventory.location.read` |
| GET | `/inventory/custody/assignable-stock/:itemId` | `inventory.transfer.create` |
| GET | `/inventory/custody/by-purchase-invoice/:invoiceId` | `inventory.location.read` |
| GET | `/inventory/custody/:id` | `inventory.location.read` |
| POST | `/inventory/custody/transfer` | `inventory.transfer.create` |
| POST | `/inventory/custody/transfer-location` | `inventory.transfer.create` |
| POST | `/inventory/custody/assign-from-stock` | `inventory.transfer.create` |
| POST | `/inventory/custody/:id/materialize-units` | `inventory.transfer.create` |
| POST | `/inventory/custody/labels` | `inventory.location.read` (returns PDF) |
| POST | `/inventory/custody/labels/group` | `inventory.location.read` (returns PDF) |
| POST | `/inventory/custody/handover` | `inventory.handover.create` |
| POST | `/inventory/custody/accept` | `inventory.handover.receive` |
| POST | `/inventory/custody/return` | `inventory.return.create` |
| POST | `/inventory/custody/return/receive` | `inventory.return.receive` |
| POST | `/inventory/custody/consume` | `inventory.consume` |
| POST | `/inventory/custody/loss` | `inventory.loss.write` |
| POST | `/inventory/custody/loss/approve` | `inventory.loss.approve` |

### 2.6 `routes/inventoryLocations.ts` (4)
`GET /inventory/locations` (`inventory.location.read`) · `POST /inventory/locations` · `PATCH /inventory/locations/:id` · `POST /inventory/locations/:id/default` (all three `inventory.location.manage`).

### 2.7 `routes/inventoryScan.ts` (4)
`POST /inventory/scan/resolve` (`inventory.scan`) · `POST /inventory/scan/batch-resolve` (`inventory.scan`) · `POST /inventory/scan/gtin-mappings` (`inventory.product.manage`) · `POST /inventory/scan/hibc-mappings` (`inventory.product.manage`).

### 2.8 `routes/inventoryCount.ts` (9)
| Method | Path | Permission |
|---|---|---|
| GET | `/inventory/count/sessions` | `inventory.count` |
| POST | `/inventory/count/sessions` | `inventory.count` |
| GET | `/inventory/count/sessions/:sessionId` | `inventory.count` |
| GET | `/inventory/count/sessions/:sessionId/eligible-batches` | `inventory.count` |
| POST | `/inventory/count/sessions/:sessionId/lines` | `inventory.count` |
| POST | `/inventory/count/sessions/:sessionId/scan` | `inventory.count` + `inventory.scan` |
| POST | `/inventory/count/sessions/:sessionId/submit` | `inventory.count` |
| POST | `/inventory/count/sessions/:sessionId/cancel` | `inventory.count` |
| POST | `/inventory/count/sessions/:sessionId/approve` | `inventory.count` + `inventory.count.approve` + `inventory.adjust` |

### 2.9 `routes/inventoryDashboard.ts` (2)
`GET /inventory/dashboard` (`inventory.read`) · `GET /inventory/batches/attention` (`inventory.expiry.read`).

### 2.10 `routes/inventoryImport.ts` (3)
`GET /inventory/import/template` · `POST /inventory/import/preview` · `POST /inventory/import/confirm` — all `inventory.product.manage`.

### 2.11 `routes/inventoryPurchaseSuggestions.ts` (1)
`GET /inventory/purchase-suggestions` (`inventory.purchase.manage`).

### 2.12 `routes/inventoryAnalytics.ts` (2)
`GET /inventory-analytics/abc` · `GET /inventory-analytics/risk` — `inventory.report.read`.

### 2.13 `routes/inventoryConsumptionReports.ts` (4)
`GET /inventory-reports/consumption/by-patient` · `/by-practitioner` · `/by-procedure` · `/detail` — all `inventory.report.read` (plus cost/patient projections).

### 2.14 `routes/suppliers.ts` (5)
`GET /suppliers` · `GET /suppliers/:id` (`inventory.read`) · `POST /suppliers` · `PUT /suppliers/:id` (`inventory.supplier.manage`) · `GET /suppliers/:id/ledger` (`inventory.cost.read`).

### 2.15 `routes/purchaseInvoices.ts` (7)
`GET /purchase-invoices` · `GET /purchase-invoices/:id` (`inventory.read`) · `GET /purchase-invoices/last-prices` (`inventory.cost.read`) · `POST /purchase-invoices` · `PUT /purchase-invoices/:id` · `POST /purchase-invoices/:id/approve` · `POST /purchase-invoices/:id/cancel` (`inventory.purchase.manage`).

### 2.16 Adjacent routes NOT in the inventory routers (decide ownership at port time)
- `routes/treatmentCosting.ts` (6): `GET /treatment-costing/services` (`inventory.cost.read`), `GET /treatment-costing/services/:serviceId` (`inventory.cost.read`), `PUT /treatment-costing/services/:serviceId/rates`, `GET|PUT /treatment-costing/settings` (`inventory.product.manage`), `GET /treatment-costing/profitability` (`inventory.report.read`).
- `routes/services.ts` recipes (10, each pair aliased `/appointment-types/:id/materials` and `/services/:id/materials`): GET list, POST add, PUT replace-all, PUT `/:materialId`, DELETE `/:materialId` (service-record gates, not inventory perms).
- `routes/treatmentCases.ts` (4): `GET /treatment-cases/:id/materials`, `GET .../materials/linkable-procedures`, `POST .../materials`, `DELETE .../materials/:txId` (imports `acquireManualStockMovementRequestLock` from custodyService).
- `routes/treatmentPackages.ts`: package CRUD embeds `materials[]` (TreatmentPackageMaterial).
- `routes/reportExport.ts`: generic export endpoint consuming inventory definitions via `checkInventoryAccessForClinic`.
- `routes/sterilization.ts` (consumer): reads `InventoryLocation` (depots) and `InventoryItem` (instrument cards).
- `routes/auth.ts`: `/auth/me` returns `modules.inventory` map + `canManageInventory`; `routes/users.ts`, `routes/platformAdmin.ts` (per-clinic module toggle at ~L3063) and `clinicStaffDirectory` use inventory role helpers.

## 3. Frontend routes and pages (`F/App.tsx:114-141, 595-640`)

Legacy page `/inventory` is outside the entitlement gate; `/inventory/pro-upsell` is a static page shown when not entitled; everything else sits inside `RequireInventoryModule` → `RequireConcreteClinic`.

| Route | Component | LOC | Backs capability |
|---|---|---|---|
| `/inventory` | `pages/Inventory.tsx` (tabs: list, alerts, history, units, batches) | 2282 | 1,2,3,5,6,20,21 |
| `/inventory/pro-upsell` | `inventory/ProUpsell.tsx` | 45 | entitlement UX |
| `/inventory/pro` | `ProDashboard.tsx` | 779 | 18 |
| `/inventory/scan` | `ScanWorkspace.tsx` | 1829 | 15,16,7 |
| `/inventory/custody` | `CustodyHub.tsx` (hosts `CustodyBoard.tsx`, `WarehouseCustodyMine.tsx`) | 117/1063/338 | 9 |
| `/inventory/my-custody` | `MyCustody.tsx` | 387 | 9 |
| `/inventory/custody/assigned-to-me/:id` | `CustodyAssignmentDetail.tsx` | 160 | 9 |
| `/inventory/suppliers` | `Suppliers.tsx` | 299 | 12 |
| `/inventory/locations` | `WarehouseLocations.tsx` | 383 | 4 |
| `/inventory/location-transfer` | `LocationTransfer.tsx` | 453 | 10 |
| `/inventory/count`, `/inventory/count/:sessionId` | `PhysicalCount.tsx`, `PhysicalCountWorkspace.tsx` | 297/589 | 11 |
| `/inventory/purchase-invoices`, `/:id` | `PurchaseInvoices.tsx`, `PurchaseInvoiceDetail.tsx` | 466/699 | 13 |
| `/inventory/purchase-suggestions` | `PurchaseSuggestions.tsx` | 536 | 14 |
| `/inventory/lot-alerts` | `LotAlerts.tsx` | 491 | 6,8,21 |
| `/inventory/service-costing` | `ServiceCosting.tsx` | 461 | 24 (STAYS) |
| `/inventory/consumption-report` | `ConsumptionReport.tsx` | 790 | 19 |
| `/inventory/abc-classification` | `AbcClassification.tsx` | 386 | 19 |
| `/inventory/risk-analysis` | `RiskAnalysis.tsx` | 414 | 19 |

Navigation: `F/utils/stockNavigation.ts` (pure role→nav-item decision, 12 item keys), `F/navigation/buildNavGroups.tsx` (group `stok-pro-upsell` ~L438), `F/navigation/navStructure.ts`, `F/utils/routeAccess.ts` (`['/inventory/pro-upsell', canManageInventory]` L279), `F/utils/permissions.ts` (`canViewInventory`, `canManageInventory`), `F/layouts/MainLayout.tsx`. Warehouse roles have `/inventory` as role home (`getRoleLandingRoute`). API client: ~195 inventory-related references in `F/services/api.ts`; response types in `F/components/inventory/inventoryApiTypes.ts`. i18n namespace sits in `F/locales/{en,tr,de,fr}/operations.json` (+ common/platform); parity tests: `inventoryI18nParity`, `inventoryProDashboardI18nParity`, `gs1TraceabilityI18nParity`.

Key components (36 tsx): CameraScanner, ScanInput, SearchableSelect, ListControls, DateRangeFilter, ConsumeLinkageFields, CustodyTransferModal (1006), CustodyHistoryModal, CustodyLabelPrintModal, Gs1MappingModal/Gs1ReceiveModal/Gs1PackageDetails, HibcMappingModal/HibcPackageDetails, InventoryImportModal, InventoryItemFormModal (882), ItemBatchesModal, BatchLifecycleActionModal, ProductStatusSection, PurchaseInvoice* (4), PurchaseLineFields (575), PurchaseReceiptLabelSelectionModal, StockOutSourceSelector (533), SupplierFormModal, TransactionHistoryTab, reportCharts, ModuleNotEntitled.

## 4. Permission model (`S/utils/inventoryPermissions.ts`)

29 verbs: `read`, `location.read`, `expiry.read`, `location.manage`, `movement.read`, `assigned.read`, `report.read`, `cost.read`, `scan`, `receive`, `transfer.create`, `transfer.receive`, `return.receive`, `count`, `handover.create`, `handover.receive`, `return.create`, `return.transport`, `consume`, `adjust`, `count.approve`, `loss.write`, `loss.approve`, `expiry.override`, `product.manage`, `supplier.manage`, `purchase.manage` (all prefixed `inventory.`).

Roles → verbs (derived, no per-user grants): FULL (OWNER, ORG_ADMIN, CLINIC_MANAGER) = all; WAREHOUSE_MANAGER = staff + product.manage, adjust, loss.approve, expiry.override, report.read, count.approve, supplier.manage, purchase.manage, cost.read, location.manage; WAREHOUSE_STAFF = read, scan, receive, transfer.create/receive, return.receive/create, handover.create, count, location.read, expiry.read, movement.read, loss.write; DENTIST = read, scan, assigned.read, handover.receive, consume, return.create, location.read, expiry.read, movement.read; ASSISTANT = read, assigned.read, scan, handover.receive/create, return.transport, location.read; RECEPTIONIST = read, movement.read, scan, receive; BILLING = read, movement.read, cost.read, report.read. NoraMedi-specific roles (DENTIST, RECEPTIONIST, BILLING, ASSISTANT) need mapping to NoraStock roles. Also: `projectInventoryCost` strips `unitCost` without `cost.read`; `mayViewPatientLinkage` false for WAREHOUSE_*/ASSISTANT.

## 5. Backend module map

`S/services/inventory/` (35 files, ~17.4k LOC): abcClassification, aidcCarrier, aidcClassifier, batchService, consumptionCostReport (885), consumptionGroupView, countService (1014), custodyAnalytics, custodyClinicalReferences, custodyHistoryVisibility, custodyLabelPdf, custodyLinkageVisibility, custodyNotifications, custodyService (**5835**), custodyStateMachine, gs1, gs1DigitalLink, gs1HealthcareProfile, hibc (1272), inventoryImport (1300), labelReconciliation, listQuery, locationService, manualStockOutReconciliation, perClinicAccess, purchasePriceSource, purchaseSuggestion, purchasing (781), quantityPrecision, recipeTrackedItems, riskAnalytics, scanResolver (908), stockAvailability, traceabilityInput, trackingType, transactionHistoryExport, transactionHistoryQuery, treatmentCost, treatmentProfitability.
Siblings: `S/services/inventoryUnitConversion.ts`, `inventoryAlerts.ts`, `treatmentStockDeduction.ts`, `S/services/reportExport/{inventoryDefinitions,transactionHistoryDefinition,serviceCostingDefinition}.ts`, `S/middleware/inventoryAuth.ts`, `S/utils/inventoryPermissions.ts`.
External libs: `exceljs` (import), `pdfkit` + `qrcode-generator` (labels), `@zxing/library` + `jsqr` (FE camera decode).

## 6. Prisma models

Core (all in `server/prisma/schema.prisma`): `InventoryItem` (L3214), `InventoryUnit` (L3320), `InventoryTransaction` (L3352), `Supplier` (L9852), `SupplierTransaction` (L9883), `PurchaseInvoice` (L9909), `PurchaseInvoiceItem` (L9959), `InventoryBatch` (L10012), `InventoryLocation` (L10072), `InventoryCustodyRecord` (L10124), `InventoryCustodyEvent` (L10178), `InventoryCountSession` (L10268), `InventoryCountLine` (L10311). Recipe joins: `AppointmentTypeMaterial` (L2071), `TreatmentPackageMaterial` (L2093).
Field highlights: Item(`currentStock`, `minimumStock`, `unitCost`, `gtin`, `productIdScheme/Value`, `purchaseUnitId`, `consumptionUnitId`, `conversionFactor`, `trackingType`, `organizationId`; unique `(clinicId,gtin)` and `(clinicId,productIdScheme,productIdValue)`); Batch(`lotNo`, `serialNo`, `manufacturerBarcode`, `manufactureDate`, `expiryDate`, `receivedQuantity`, `quantity`, `status`, `recalledAt`, `recallReference`); CustodyRecord(`qrCode`, `location`(state), `physicalLocationId`, `custodianUserId`, `pendingAcceptanceForUserId`, `quantity`); Txn(`batchId`, `locationId`, `referenceType/referenceId` e.g. PURCHASE_INVOICE, PROCEDURE).
Non-inventory models touched by inventory code (prisma call counts in inventory files): `Clinic`(6), `User`(4), `UserClinic`(3), `Setting`(3), `AuditLog`(1), `Patient`(4), `Appointment`(3), `AppointmentType`(1), `TreatmentCase`(7), `TreatmentPlanProcedure`(6), `TreatmentPackageApplication`(3), plus `Notification` (via alerts service) and `EInvoiceSourceLink` (relation back-reference on InventoryTransaction, L3398). Schema-level FKs from InventoryTransaction/CustodyEvent to Patient, Appointment, TreatmentCase, TreatmentPlanProcedure, AppointmentType, TreatmentPackage, TreatmentPackageApplication, User.
Multi-tenancy: every table carries `clinicId` (and often `organizationId`); some composite FKs `(clinicId, locationId)` are hand-authored in migrations; RLS/raw-SQL guard via `tenancy/auditedRawSql` (`runWithAuditedRawSql`, 6 call sites). Entitlement model `ClinicModuleEntitlement` (L9799) — stays NoraMedi/platform side.

## 7. Background jobs

None. `grep -i inventory|stock|expiry|custody` over `S/jobs/*` and `S/worker.ts` hits only incidental words ("batch" in retention/outbox; `tenantSystemContextInventory.test.ts` is a lock inventory of jobs, unrelated). Consequences: no scheduled low-stock scan, no expiry sweep, no scheduled lot-expiry notification, no automatic custody `EXPIRED` transition — alerts are computed on read (`/inventory/alerts`, `/inventory/batches/attention`, `/inventory/batches/expiring`), and `checkAndNotifyLowStock` fires only inline after a deduction. NoraStock needs new jobs if push alerts are expected (expiry sweep, low-stock digest, stale pending-handover reminder, pending-acceptance timeout).

## 8. Test inventory by capability

Server unit/script (`server/src/tests/*.test.ts`, run via `tsx`, ~1,920 `test()` calls; many are source-grep contract tests that `readFileSync` routes — they will need path rewrites): 
- Permissions/tenancy: inventoryPermissionMatrix, inventoryAuthAggregateWrite, inventoryRecordScopedGate, inventoryTenantIsolation, inventoryRouteMountOrder, warehouseInventoryEffectiveAccessRoute, inventoryUnitsRbacRoute, inventoryUnitClinicScope, inventoryAiBoundaryGuard, inventoryCoreSemanticErrorCodes.
- Custody: inventoryCustodyFlow, StateMachine, HistoryAuthorization, SelfCustodyList, QuantitySplit, Analytics, inventoryWarehouseStockAssignment.
- Scanning/AIDC: Gs1DigitalLink, Gs1HealthcareProfile, Gs1UdiParser, HibcDecoder, AidcClassifier, LinearBarcodeCarrier, ScanResolverAmbiguousSerial, LabelReconciliation, gs1ScanDiagnosticsLogging.
- Stock/units: StockAvailability, ManualStockOutReconciliation, ManualOutQuantityAggregateContract, QuantityPrecisionContract, UnitConversion, TrackingTypeContract, TraceabilityInput, BatchTraceability, ListQueryContract.
- Procurement: purchaseInvoiceChain, VatCalculation, SemanticErrorCodes, inventoryPurchaseSuggestion.
- Analytics/import/export: AbcClassification, RiskAnalytics, ConsumptionCostReport, ReportExportAndHistory, ImportTemplateV2, ImportTenantScope, ImportValidation, treatmentCostCalculation.
- Cross-domain (stay behind): appointmentLeaveWriterInventoryFence, auditLogTestDeletionInventory, patientSeparationInventoryDrift, tenantSystemContextInventory, treatmentMaterialReversal, treatmentMaterialLedgerViewUnit, patientMaterialsUsedRoute.
Server DB (34 files, ~1,100 `test()` calls, need disposable Postgres): Abc, BatchInvariants, ConsumptionCostReport, CountReconciliation, CustodyChain/ConsumeVisibility/History/QuantitySplit, Dashboard, Gs1UdiRecognition, HibcHandoff/IdentityMapping, LabelReconciliation, LegacyModuleIsolation, LocationTransfer, LocationWarehouse, ManualStockOutReconciliation, ManualTransactionClinicalLink, OneClickLabelIdentity, ProductLifecycle, PurchaseSuggestion, RiskAnalytics, StockAssignment, StockAvailability, TraceabilityParity, TransactionHistory, TransactionRoleMatrix, UnitConversionConcurrency, UnitFractionalQuantityContract, UnitMaterialization, UnitTraceability, purchaseInvoiceQuantityPrecision, purchaseInvoiceTraceability, treatmentCaseMaterialStockAtomicity. Plus non-name-matched `consumptionCostReportPatientVisibilityDb`, `demoGebzeEnrichmentCustodyIdempotencyScopeDb`. Tests are registered as individual `test:*` scripts in `server/package.json` (85 entries match inventory/purchase/gs1/custody).
Frontend (98 files, ≈830 `it()`): components/__tests__ 35 (scan/camera 6, item form 6, purchase 3, stock-out selector 4, history 2, units/precision 3, custody 3, misc); pages/inventory/__tests__ 43 (scan/GS1 4, custody 9, count 4, purchase 6, lots 3, dashboard 2, analytics 3, locations 2, transfer 1, serialized/unit 4, misc); pages/__tests__ 11 (Inventory.* 4, discoverability, i18n parity 2, mobile responsive, selected-clinic propagation, unit helpers, quick actions); utils/__tests__ 7; layouts 1; navigation 1. A few use hard-coded NoraMedi strings.

## 9. Coupling to non-inventory NoraMedi domains (extraction seams)

| Domain | Where | Nature | Seam proposal |
|---|---|---|---|
| Auth/roles/tenancy | `middleware/auth` (`authorize`, `AuthRequest`), `utils/roles` (`CanonicalRole`, `getEffectiveRoleForClinic`), `utils/clinicScope`, `utils/clinicStatus`, `UserClinic` | Pervasive (17+17+9 imports) | Replace with NoraStock auth adapter; keep permission matrix |
| Entitlements | `services/entitlements/moduleEntitlement` (`resolveModuleEntitlement`, `resolveEnabledModulesForClinics`), `ClinicModuleEntitlement` | Gate in `requireInventoryPermission` + aggregate-read + `/auth/me` modules map | Becomes plan/licence service in NoraStock |
| Patient | `InventoryCustodyEvent.patientId`, recall impact, consumption by-patient, `permissions/patientViewScope`, `patientSharing/accessSharingContext`, `routes/patients.ts` (reads custody events for patient "materials used", `sanitizeClinicalReferences`), `patientPrivacy` | Clinical linkage on consume | `ConsumptionContext` port: opaque `subjectRef`, `encounterRef`, `serviceRef` |
| Appointment / treatment | `treatmentCaseId`, `treatmentPlanProcedureId`, `appointmentId`, `serviceId`, `packageApplicationId` on Txn/CustodyEvent; `treatmentVisibility`, `appointmentActionAccess`; recipes; `treatmentStockDeduction`; `correctedProcedureStock`; `treatmentCases` materials; `treatmentPlanProcedures` caller | Heavy on the NoraMedi side; inventory-side surface is the txn reference columns + `deductInventoryRequirements` | NoraMedi calls NoraStock API "consume against recipe/reference"; NoraStock stores generic `referenceType/referenceId` |
| Finance | `routes/payments.ts` imports `nextCalendarDay` from consumptionCostReport; `paymentReversalService` mirrors `cancelPurchaseInvoice` pattern only; `compensationContract/periodSource` explicitly does NOT use inventory cost | Minimal; purchase invoices are NOT wired to NoraMedi accounting; supplier ledger is inventory-private | Move helper; no finance port needed |
| E-invoice | `EInvoiceSourceLink.inventoryTransactionId` → InventoryTransaction (sales invoice lines that bill consumed materials, VEM/DHBS) | Back-reference from e-invoice domain INTO inventory table | STAYS; NoraMedi keeps a foreign-ref table keyed on NoraStock txn id |
| Notifications | `inventoryAlerts.ts` writes `prisma.notification` directly; `custodyNotifications.ts` uses `createTargetedNotification`; `routes/notifications.ts` | Direct DB write + app-service call | Notification port (webhook/email/in-app) |
| Audit/activity | `utils/auditLog`, `utils/activity` (`logActivity`), `patientTimeline` vocabulary lists inventory entity types | Writes | Audit port |
| Report export framework | `routes/reportExport.ts`, `services/reportExport/*` | 4 inventory definitions plug in | Port or rebuild generic export |
| File storage | `services/fileStorage` (invoice scan key) | Light | Storage port |
| Settings/pricing/labs | `Setting` (treatment costing settings), `pricing/priceListService`, `labOrders/labCostContract`, `clinicOperatingPreferences` (3 imports) | Costing + prefs (clinic timezone/etc.) | Costing stays NoraMedi; prefs → NoraStock tenant config |
| Gov integration (DHBS) | `services/govIntegration/package102SourceMapping/*`, `package102Preparation`, `dhbsPackageApplicabilityRegistry`, `reportingWorkbench`, `skrsReferenceFamilies` read inventory/GS1/consumption | Read-only consumer (Turkish medical-device reporting) | STAYS in NoraMedi; reads via NoraStock read API |
| Sterilization module | `routes/sterilization.ts`, `services/sterilization/authorizationContract.ts` use InventoryLocation + InventoryItem | Consumer of inventory tables | Consume NoraStock locations/items API |
| Imaging, perio | `perioChartLock` only mentions inventory in a comment | None | n/a |
| Platform admin / billing | `routes/platformAdmin.ts` module toggle; `routes/auth.ts` `/auth/me.modules`; billing add-on source `addon` on entitlement | Licensing | Replace with NoraStock subscription |
| Frontend shell | `MainLayout`, `routeAccess`, `permissions`, `useClinic/useAuth`, `ClinicContext` (selected clinic / All Clinics), `moduleDiscovery`, `getRoleLandingRoute`, locales | Pervasive | Rebuild shell, keep pages |

## 10. Risks / gaps noticed

1. **Monolith services.** `custodyService.ts` is 5,835 LOC with embedded concerns (movement/split, label state, audit, linkage, idempotency locks used by `treatmentCases`). Splitting it is the biggest refactor risk; many source-grep tests assert strings inside it.
2. **Source-grep tests.** Many server tests `readFileSync` route/service files and assert text (e.g. `inventoryCustodyFlow` counts `router.post(` lines). They break on any file move/rename; plan path-parametrised rewrites. Also, the custody flow test re-implements persistence in-memory ("no live Postgres") — real behaviour is only covered by DB tests.
3. **Two-tier gating & legacy exemptions.** `inventory.ts` and `inventoryUnits.ts` are entitlement-free by design and use inline effective-role checks; the other 13 routers use `requireInventoryPermission`. NoraStock must pick ONE model (recommend: everything entitled, one middleware) — verify `inventoryLegacyModuleIsolation` expectations first.
4. **Route shadowing.** `GET /inventory/:id` catch-all swallows single-segment sibling routes; mount order is load-bearing (`inventoryRouteMountOrder.test.ts`).
5. **Duplicate code.** `checkAndNotifyLowStock` duplicated in `routes/treatmentCases.ts:1873`; `clinicUnits.ts` is a deliberate copy of `inventoryUnits.ts`.
6. **No jobs** — expiry/low-stock/pending-handover are all pull-only; custody `EXPIRED` state exists but nothing transitions to it automatically (verify). 
7. **Categories are free text; locations flat** (no hierarchy/bins, no per-location stock quantity — location lives on custody record and txn; item `currentStock` is clinic-wide denormalised counter). Multi-warehouse stock-by-location is derived via custody records, not first-class.
8. **Brand strings** in output: `noramedi-inventory-labels.pdf` (inventoryCustody.ts:769), Turkish UI copy and notification titles (`Dusuk stok:` ASCII-folded Turkish in `inventoryAlerts.ts`), locale files only en/tr/de/fr.
9. **Turkish-regulatory specifics** in inventory-adjacent code: DHBS/package102 mapping, VEM invoice links, KVKK patient-linkage masking. Keep out of NoraStock core.
10. **Consumption reports are clinical** (by-patient/by-practitioner/by-procedure) and `RecipeTracked` items block auto-consumption for LOT/SERIALIZED (`supportsRecipeAutoConsumption` only QUANTITY) — a documented limitation of treatment-linked consumption.
11. **Reverse dependencies into inventory** from core NoraMedi: `payments.ts` → `nextCalendarDay`; `patients.ts` → `sanitizeClinicalReferences` and custody events; `treatmentCases.ts` → custody lock + manualStockOutReconciliation constant; `users.ts`/`auth.ts`/`reportExport.ts` → inventoryAuth; `treatmentPackages.ts` + `services.ts` → `recipeTrackedItems`. These must be re-pointed to a NoraStock client after extraction.
12. **Supplier payments** are not modelled (ledger is payable-only, written by invoice approve/cancel); no returns-to-supplier, no purchase orders (only suggestions → manual invoice), no stock valuation method (FIFO/avg) beyond batch unitCost.
13. **ASSISTANT/DENTIST/RECEPTIONIST/BILLING** role semantics are dental-clinic specific and baked into the matrix and tests (`inventoryPermissionMatrix`, `inventoryTransactionRoleMatrixDb`).
14. Test counts are by name match plus import grep and may under-count tests that exercise inventory indirectly (115 server test files import an inventory module).
