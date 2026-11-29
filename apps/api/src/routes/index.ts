/**
 * Inventory route registry. ORDER IS LOAD-BEARING (same as NoraMedi
 * server/src/index.ts:828-847): `inventory.ts` owns `GET /inventory/:id`,
 * which would swallow single-segment siblings (`/inventory/custody`, …) if
 * it were mounted first. Every router declares full paths (`/inventory/...`).
 */
import type { Router } from 'express';
import inventoryBatchesRoutes from './inventoryBatches.js';
import inventoryRecallRoutes from './inventoryRecall.js';
import inventoryCustodyRoutes from './inventoryCustody.js';
import inventoryLocationsRoutes from './inventoryLocations.js';
import inventoryScanRoutes from './inventoryScan.js';
import inventoryDashboardRoutes from './inventoryDashboard.js';
import inventoryCountRoutes from './inventoryCount.js';
import inventoryPurchaseSuggestionsRoutes from './inventoryPurchaseSuggestions.js';
import inventoryImportRoutes from './inventoryImport.js';
import consumptionKitsRoutes from './consumptionKits.js';
import reservationsRoutes from './reservations.js';
import inventoryFreeTextOwnershipRoutes from './inventoryFreeTextOwnership.js';
import inventoryRoutes from './inventory.js';
import inventoryUnitsRoutes from './inventoryUnits.js';
import suppliersRoutes from './suppliers.js';
import purchaseInvoicesRoutes from './purchaseInvoices.js';
import inventoryConsumptionReportsRoutes from './inventoryConsumptionReports.js';
import inventoryAnalyticsRoutes from './inventoryAnalytics.js';
import siteDirectoryRoutes from './siteDirectory.js';

export const INVENTORY_ROUTERS_IN_MOUNT_ORDER: ReadonlyArray<[name: string, router: Router]> = [
  ['inventoryBatches', inventoryBatchesRoutes],
  ['inventoryRecall', inventoryRecallRoutes],
  ['inventoryCustody', inventoryCustodyRoutes],
  ['inventoryLocations', inventoryLocationsRoutes],
  ['inventoryScan', inventoryScanRoutes],
  ['inventoryDashboard', inventoryDashboardRoutes],
  ['inventoryCount', inventoryCountRoutes],
  ['inventoryPurchaseSuggestions', inventoryPurchaseSuggestionsRoutes],
  ['inventoryImport', inventoryImportRoutes],
  ['consumptionKits', consumptionKitsRoutes],
  ['reservations', reservationsRoutes],
  ['inventoryFreeTextOwnership', inventoryFreeTextOwnershipRoutes],
  ['inventory', inventoryRoutes],
  ['inventoryUnits', inventoryUnitsRoutes],
  ['suppliers', suppliersRoutes],
  ['purchaseInvoices', purchaseInvoicesRoutes],
  ['inventoryConsumptionReports', inventoryConsumptionReportsRoutes],
  ['inventoryAnalytics', inventoryAnalyticsRoutes],
  ['siteDirectory', siteDirectoryRoutes],
];
