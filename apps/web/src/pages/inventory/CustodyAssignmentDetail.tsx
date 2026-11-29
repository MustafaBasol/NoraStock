/**
 * CustodyAssignmentDetail.tsx — EPIC-05-UX-CONV-001 (PR #555 controller
 * review). The custody-assignment notification's destination for a recipient
 * holding NEITHER `inventory.assigned.read` NOR `inventory.location.read`
 * (RECEPTIONIST/BILLING today — see custodyNotifications.ts's
 * custodyNotificationLinkForRole()). A generic custody TRANSFER/HANDOVER
 * recipient is not role-restricted, so those roles can legally be handed
 * custody while holding no other permission that opens "My Custody" or the
 * Custody Board.
 *
 * GET /api/inventory/custody/assigned-to-me/:id (routes/inventoryCustody.ts)
 * authorizes purely on `custodianUserId === caller` — no inventory.*
 * permission check — so this page needs no permission gate beyond the
 * pre-existing module-entitlement wrapper (RequireInventoryModule in
 * App.tsx). It shows exactly one record: no list, no other custodians, no
 * patient linkage, no cost.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useParams, useNavigate } from 'react-router-dom';
import { ArrowLeft, PackageCheck } from 'lucide-react';
import { inventoryCustodyService } from '../../services/api';
import ModuleNotEntitled, { isModuleNotEntitledError } from '../../components/inventory/ModuleNotEntitled';
import { custodyLocationLabelKey, custodyLocationTone } from '../../components/inventory/custodyLabels';
import { useClinicPreferences } from '../../context/ClinicPreferencesContext';
import { useClinic } from '../../context/ClinicContext';
import type { AssignedCustodyRecordDto } from '../../components/inventory/inventoryApiTypes';
import { getLocalizedErrorMessage } from '../../utils/errors';

const TONE_CLASSES: Record<string, string> = {
  neutral: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-200',
  info: 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200',
  success: 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200',
  warning: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200',
  danger: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
};

export default function CustodyAssignmentDetail() {
  const { t } = useTranslation(['inventory', 'common']);
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { formatDate, formatCalendarDate } = useClinicPreferences();
  const { selectedClinicId } = useClinic();

  const [record, setRecord] = useState<AssignedCustodyRecordDto | null>(null);
  const [loading, setLoading] = useState(false);
  const [moduleDisabled, setModuleDisabled] = useState(false);
  const [notFound, setNotFound] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // G1-PRELAUNCH-AUDIT-002-R1: `record` cleared before fetch, and
  // selectedClinicId added below so a clinic switch (same URL, since
  // ClinicSwitcher never navigates) re-fetches instead of leaving a
  // previous-clinic custody record on screen indefinitely.
  //
  // R2 (controller review): `requestEpochRef` closes the remaining gap — a
  // slower OLD-clinic fetch can still resolve after a faster NEW-clinic one
  // and overwrite it. Same house pattern as ProDashboard.tsx/CustodyBoard.tsx.
  const requestEpochRef = useRef(0);
  const load = useCallback(async () => {
    if (!id) return;
    const epoch = ++requestEpochRef.current;
    setLoading(true);
    setError(null);
    setNotFound(false);
    setRecord(null);
    try {
      const res = await inventoryCustodyService.getAssignedToMe(id);
      if (epoch !== requestEpochRef.current) return;
      setRecord(res.data);
    } catch (err: any) {
      if (epoch !== requestEpochRef.current) return;
      if (isModuleNotEntitledError(err)) {
        setModuleDisabled(true);
      } else if (err?.response?.status === 404 || err?.response?.status === 403) {
        setNotFound(true);
      } else {
        setError(getLocalizedErrorMessage(err, t('inventory:custody.errors.generic')));
      }
    } finally {
      if (epoch === requestEpochRef.current) setLoading(false);
    }
  }, [id, t, selectedClinicId]);

  useEffect(() => {
    load();
  }, [load]);

  if (moduleDisabled) return <ModuleNotEntitled />;

  return (
    <div className="space-y-6">
      <div className="flex items-center gap-3">
        <button
          onClick={() => navigate(-1)}
          className="p-2 rounded-lg text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-700"
        >
          <ArrowLeft size={18} />
        </button>
        <div className="w-10 h-10 bg-blue-100 dark:bg-blue-900 rounded-xl flex items-center justify-center">
          <PackageCheck size={20} className="text-blue-600 dark:text-blue-400" />
        </div>
        <div>
          <h1 className="text-xl font-bold text-gray-900 dark:text-white">{t('inventory:custody.assignedDetail.title')}</h1>
          <p className="text-sm text-gray-500 dark:text-gray-400">{t('inventory:custody.assignedDetail.subtitle')}</p>
        </div>
      </div>

      {loading ? (
        <div className="text-center py-12 text-gray-500 dark:text-gray-400">{t('common:loading')}</div>
      ) : notFound ? (
        <div className="card p-6 text-center text-gray-500 dark:text-gray-400">
          <PackageCheck size={36} className="mx-auto mb-3 opacity-40" />
          <p>{t('inventory:custody.errors.parcelNotFound')}</p>
        </div>
      ) : error ? (
        <p className="text-sm text-red-600 dark:text-red-400">{error}</p>
      ) : record ? (
        <div className="card p-4 space-y-3 max-w-md">
          <div className="flex items-start justify-between">
            <div className="min-w-0">
              <p className="font-semibold text-gray-900 dark:text-white text-sm truncate">{record.item.name}</p>
              <p className="text-xs text-gray-400">
                {record.batch?.lotNo || record.batch?.serialNo || `${record.quantity} ${t('inventory:custody.fields.units')}`}
              </p>
            </div>
            <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium shrink-0 ${TONE_CLASSES[custodyLocationTone(record.location)]}`}>
              {t(custodyLocationLabelKey(record.location))}
            </span>
          </div>

          <dl className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
            <dt className="text-gray-500 dark:text-gray-400">{t('inventory:transaction.fields.quantity')}</dt>
            <dd className="text-gray-900 dark:text-white">{record.quantity} {record.item.unit}</dd>

            {record.batch?.lotNo && (
              <>
                <dt className="text-gray-500 dark:text-gray-400">{t('inventory:batches.fields.lotNo')}</dt>
                <dd className="text-gray-900 dark:text-white">{record.batch.lotNo}</dd>
              </>
            )}
            {record.batch?.serialNo && (
              <>
                <dt className="text-gray-500 dark:text-gray-400">{t('inventory:batches.fields.serialNo')}</dt>
                <dd className="text-gray-900 dark:text-white">{record.batch.serialNo}</dd>
              </>
            )}
            {record.batch?.expiryDate && (
              <>
                <dt className="text-gray-500 dark:text-gray-400">{t('inventory:batches.fields.expiryDate')}</dt>
                <dd className="text-gray-900 dark:text-white">{formatCalendarDate(record.batch.expiryDate)}</dd>
              </>
            )}
          </dl>
        </div>
      ) : null}
    </div>
  );
}
