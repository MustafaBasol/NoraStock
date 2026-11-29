/**
 * CustodyHub.tsx — EPIC-05-UX-002 "Zimmet ve Depo" consolidation. Reduces
 * the sidebar's two separate custody entries ("Zimmetlerim" / "Zimmet
 * Panosu") to one, as tabs over the SAME two existing, unmodified page
 * components (MyCustody, CustodyBoard) — no custody logic is duplicated or
 * re-implemented here.
 *
 * The old direct routes (/inventory/my-custody, /inventory/custody) stay
 * mounted exactly as before in App.tsx for bookmark/deep-link
 * compatibility; this hub is what the SIDEBAR now points at.
 *
 * The "Zimmetlerim" tab is gated on canViewMyCustody() (EPIC-05-UX-CONV-001
 * hotfix): every canViewInventoryCustody() role used to see both tabs, but
 * WAREHOUSE_STAFF/WAREHOUSE_MANAGER hold `inventory.location.read` and NOT
 * `inventory.assigned.read` — clicking "Zimmetlerim" 403'd on
 * GET /inventory/custody/mine.
 *
 * EPIC-05-UX-CONV-001 (custody-chain operational-flow correction) adds a
 * THIRD, mutually-exclusive tab — "Elimdekiler" — gated on
 * canViewWarehouseSelfCustody(), for exactly the roles canViewMyCustody()
 * excludes but who can legally hold STAFF custody today (WAREHOUSE_STAFF,
 * WAREHOUSE_MANAGER). It renders WarehouseCustodyMine.tsx, a SEPARATE,
 * minimal, permission-projected component — not MyCustody.tsx, which has no
 * per-action gating and would expose Consume/patient-search unconditionally.
 * canMine and canWarehouseMine are disjoint by construction (assigned.read
 * vs !assigned.read), so at most one of the two extra tabs ever renders.
 */

import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useSearchParams } from 'react-router-dom';
import { PackageCheck, MapPinned, Boxes } from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { canViewMyCustody, canViewWarehouseSelfCustody } from '../../utils/permissions';
import MyCustody from './MyCustody';
import CustodyBoard from './CustodyBoard';
import WarehouseCustodyMine from './WarehouseCustodyMine';

type Tab = 'mine' | 'warehouseMine' | 'board';

function isTab(value: string | null): value is Tab {
  return value === 'mine' || value === 'warehouseMine' || value === 'board';
}

export default function CustodyHub() {
  const { t } = useTranslation('inventory');
  const { user } = useAuth();
  const canMine = canViewMyCustody(user);
  const canWarehouseMine = canViewWarehouseSelfCustody(user);
  const [searchParams, setSearchParams] = useSearchParams();
  const initialTab = searchParams.get('tab');
  const initialTabAllowed =
    isTab(initialTab) &&
    (initialTab === 'board' || (initialTab === 'mine' && canMine) || (initialTab === 'warehouseMine' && canWarehouseMine));
  const [tab, setTab] = useState<Tab>(initialTabAllowed ? (initialTab as Tab) : 'board');

  const selectTab = (next: Tab) => {
    if (next === 'mine' && !canMine) return;
    if (next === 'warehouseMine' && !canWarehouseMine) return;
    setTab(next);
    setSearchParams(next === 'board' ? {} : { tab: next }, { replace: true });
  };

  const showBoard = tab === 'board' || (tab === 'mine' && !canMine) || (tab === 'warehouseMine' && !canWarehouseMine);

  return (
    <div className="space-y-4">
      {/* Horizontally scrollable for the same reason as Inventory.tsx's and
          LotAlerts.tsx's tab rows — a narrow viewport must never lose a tab
          to the shared <main> shell's overflow-x-hidden. At most 2 of these
          3 buttons ever render (canMine/canWarehouseMine are disjoint by
          construction — see the module doc comment above), but the row
          stays scrollable defensively rather than assuming label lengths. */}
      <div className="flex gap-2 overflow-x-auto">
        <button
          onClick={() => selectTab('board')}
          className={`shrink-0 whitespace-nowrap flex items-center gap-1.5 px-3 py-2 text-sm font-medium rounded-lg ${
            tab === 'board'
              ? 'bg-blue-600 text-white'
              : 'bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-600'
          }`}
        >
          <MapPinned size={14} />
          {t('custody.boardTitle')}
        </button>
        {canMine && (
          <button
            onClick={() => selectTab('mine')}
            className={`shrink-0 whitespace-nowrap flex items-center gap-1.5 px-3 py-2 text-sm font-medium rounded-lg ${
              tab === 'mine'
                ? 'bg-blue-600 text-white'
                : 'bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-600'
            }`}
          >
            <PackageCheck size={14} />
            {t('custody.mineTitle')}
          </button>
        )}
        {canWarehouseMine && (
          <button
            onClick={() => selectTab('warehouseMine')}
            className={`shrink-0 whitespace-nowrap flex items-center gap-1.5 px-3 py-2 text-sm font-medium rounded-lg ${
              tab === 'warehouseMine'
                ? 'bg-blue-600 text-white'
                : 'bg-gray-100 dark:bg-gray-700 text-gray-600 dark:text-gray-300 hover:bg-gray-200 dark:hover:bg-gray-600'
            }`}
          >
            <Boxes size={14} />
            {t('custody.warehouseMine.tabTitle')}
          </button>
        )}
      </div>

      {showBoard ? <CustodyBoard /> : tab === 'mine' ? <MyCustody /> : <WarehouseCustodyMine />}
    </div>
  );
}
