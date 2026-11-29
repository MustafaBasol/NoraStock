import { lazy, Suspense, type ComponentType } from 'react';
import type { RouteObject } from 'react-router-dom';
import FeatureGate from '../components/common/FeatureGate';
import Spinner from '../components/common/Spinner';

// Same paths as NoraMedi.
const lz = (loader: () => Promise<{ default: ComponentType<any> }>) => {
  const C = lazy(loader);
  return <Suspense fallback={<Spinner />}><C /></Suspense>;
};

/**
 * Stock routes (children of the authenticated shell).
 *  - `/inventory` and `/inventory/pro-upsell` are always reachable (base module).
 *  - everything else needs the `inventory.pro` feature; purchasing/supplier pages also `procurement`.
 * UX gating only: the API re-authorizes every request.
 */
export const inventoryRoutes: RouteObject[] = [
  { path: '/inventory', element: lz(() => import('../pages/Inventory')) },
  { path: '/inventory/pro-upsell', element: lz(() => import('../pages/inventory/ProUpsell')) },
  {
    element: <FeatureGate feature="inventory.pro" />,
    children: [
      { path: '/inventory/pro', element: lz(() => import('../pages/inventory/ProDashboard')) },
      { path: '/inventory/scan', element: lz(() => import('../pages/inventory/ScanWorkspace')) },
      { path: '/inventory/custody', element: lz(() => import('../pages/inventory/CustodyHub')) },
      { path: '/inventory/my-custody', element: lz(() => import('../pages/inventory/MyCustody')) },
      { path: '/inventory/custody/assigned-to-me/:id', element: lz(() => import('../pages/inventory/CustodyAssignmentDetail')) },
      { path: '/inventory/locations', element: lz(() => import('../pages/inventory/WarehouseLocations')) },
      { path: '/inventory/location-transfer', element: lz(() => import('../pages/inventory/LocationTransfer')) },
      { path: '/inventory/count', element: lz(() => import('../pages/inventory/PhysicalCount')) },
      { path: '/inventory/count/:sessionId', element: lz(() => import('../pages/inventory/PhysicalCountWorkspace')) },
      { path: '/inventory/kits', element: lz(() => import('../pages/inventory/ConsumptionKits')) },
      { path: '/inventory/reservations', element: lz(() => import('../pages/inventory/Reservations')) },
      { path: '/inventory/lot-alerts', element: lz(() => import('../pages/inventory/LotAlerts')) },
      { path: '/inventory/consumption-report', element: lz(() => import('../pages/inventory/ConsumptionReport')) },
      { path: '/inventory/abc-classification', element: lz(() => import('../pages/inventory/AbcClassification')) },
      { path: '/inventory/risk-analysis', element: lz(() => import('../pages/inventory/RiskAnalysis')) },
      {
        element: <FeatureGate feature="procurement" />,
        children: [
          { path: '/inventory/suppliers', element: lz(() => import('../pages/inventory/Suppliers')) },
          { path: '/inventory/purchase-invoices', element: lz(() => import('../pages/inventory/PurchaseInvoices')) },
          { path: '/inventory/purchase-invoices/:id', element: lz(() => import('../pages/inventory/PurchaseInvoiceDetail')) },
          { path: '/inventory/purchase-suggestions', element: lz(() => import('../pages/inventory/PurchaseSuggestions')) },
        ],
      },
    ],
  },
];
