/**
 * WarehouseCustodyMine.tsx — EPIC-05-UX-CONV-001 (custody-chain
 * operational-flow correction), Part B + C + D.
 *
 * A permission-projected "what am I holding" view for roles that legally
 * hold STAFF custody but do not hold `inventory.assigned.read`
 * (WAREHOUSE_STAFF, WAREHOUSE_MANAGER) — MyCustody.tsx is deliberately NOT
 * reused here: it renders Consume (patient search, treatment/procedure
 * linkage) and Return unconditionally, with no per-action permission
 * projection, and a warehouse role must never reach patient data. This is a
 * SEPARATE, minimal component reading the ownership-scoped
 * GET /inventory/custody/assigned-to-me (list) endpoint, which requires no
 * inventory.* permission at all.
 *
 * Every action below is rendered ONLY when the caller's own frontend
 * predicate says so — never a button that leads to a deterministic 403:
 *   - "Başka Personele Transfer Et" — canTransferInventoryCustody (holder ->
 *     another same-clinic staff member; supports an optional partial
 *     quantity for QUANTITY/LOT-tracked records).
 *   - "Hekime / Asistana Teslim Et" — canInitiateInventoryHandover (holder ->
 *     a practitioner/assistant who holds inventory.handover.receive; supports
 *     the same optional partial quantity as the transfer panel above —
 *     EPIC-05-UX-CONV-001 production follow-up, GAP 1).
 *   - "İade Başlat" — canReturnHeldCustody (holder -> RETURN_PENDING).
 * No Consume button, no patient selector, no treatment/procedure linkage,
 * no cost — none of that is fetched or rendered here, ever.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { PackageCheck, RefreshCcw, Users, Stethoscope, Undo2, X } from 'lucide-react';
import { inventoryCustodyService, userService } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { useClinic } from '../../context/ClinicContext';
import ModuleNotEntitled, { isModuleNotEntitledError } from '../../components/inventory/ModuleNotEntitled';
import { custodyErrorMessageKey, custodyLocationLabelKey, custodyLocationTone, parseCustodyQuantityInput } from '../../components/inventory/custodyLabels';
import { canTransferInventoryCustody, canInitiateInventoryHandover, canReturnHeldCustody } from '../../utils/permissions';
import type { AssignedCustodyRecordDto, CustodyMutationResult } from '../../components/inventory/inventoryApiTypes';
import { getLocalizedErrorMessage } from '../../utils/errors';

const TONE_CLASSES: Record<string, string> = {
  neutral: 'bg-gray-100 text-gray-700 dark:bg-gray-700 dark:text-gray-200',
  info: 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200',
  success: 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200',
  warning: 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200',
  danger: 'bg-red-100 text-red-800 dark:bg-red-900 dark:text-red-200',
};

interface NameEntry {
  id: string;
  firstName: string;
  lastName: string;
}

type ActivePanel = { recordId: string; kind: 'transfer' | 'handover' } | null;

function firstResult(results: CustodyMutationResult[]): CustodyMutationResult | undefined {
  return results[0];
}

export default function WarehouseCustodyMine() {
  const { t } = useTranslation(['inventory', 'common']);
  const { user } = useAuth();
  const { selectedClinicId } = useClinic();
  const [records, setRecords] = useState<AssignedCustodyRecordDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [moduleDisabled, setModuleDisabled] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [rowError, setRowError] = useState<Record<string, string>>({});
  const [busyRow, setBusyRow] = useState<string | null>(null);
  const [activePanel, setActivePanel] = useState<ActivePanel>(null);
  const [staffTargets, setStaffTargets] = useState<NameEntry[]>([]);
  const [handoverTargets, setHandoverTargets] = useState<NameEntry[]>([]);
  const [selectedTargetId, setSelectedTargetId] = useState('');
  const [panelQuantity, setPanelQuantity] = useState('');

  const canTransfer = canTransferInventoryCustody(user);
  const canHandover = canInitiateInventoryHandover(user);
  const canReturn = canReturnHeldCustody(user);

  // EPIC-05-UX-MOBILE-CLINIC-001-R2: `load` did not depend on
  // `selectedClinicId`, so this list kept showing the previous clinic's
  // assigned custody after a switch via the global ClinicSwitcher until a
  // full browser refresh — the axios interceptor already scopes the request
  // to the currently selected clinic, so nothing but a re-run of this fetch
  // was missing. `requestEpochRef` guards against a slower clinic-A response
  // landing after a faster clinic-B one already rendered.
  const requestEpochRef = useRef(0);
  const load = useCallback(async () => {
    const epoch = ++requestEpochRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await inventoryCustodyService.getAssignedToMeList();
      if (epoch !== requestEpochRef.current) return;
      setRecords(Array.isArray(res.data) ? res.data : []);
    } catch (err: any) {
      if (epoch !== requestEpochRef.current) return;
      if (isModuleNotEntitledError(err)) {
        setModuleDisabled(true);
      } else {
        setError(getLocalizedErrorMessage(err, t('inventory:custody.errors.generic')));
      }
    } finally {
      if (epoch === requestEpochRef.current) setLoading(false);
    }
  }, [t, selectedClinicId]);

  useEffect(() => {
    load();
  }, [load]);

  const openPanel = async (record: AssignedCustodyRecordDto, kind: 'transfer' | 'handover') => {
    setActivePanel({ recordId: record.id, kind });
    setSelectedTargetId('');
    setPanelQuantity(record.quantity ? String(record.quantity) : '');
    try {
      if (kind === 'transfer') {
        // EPIC-05-INV-CUSTODY-UX-RBAC-001 (Section D): this screen only ever
        // lists the CURRENT USER's own held custody (Zimmetlerim), so they
        // are always this record's current holder — excluding them keeps
        // "Başka Personele Transfer Et" from offering self-transfer.
        const res = await userService.getClinicStaff(record.clinicId, user?.id);
        setStaffTargets(res.data ?? []);
      } else {
        const res = await userService.getHandoverTargets(record.clinicId);
        setHandoverTargets(res.data ?? []);
      }
    } catch {
      if (kind === 'transfer') setStaffTargets([]);
      else setHandoverTargets([]);
    }
  };

  const closePanel = () => {
    setActivePanel(null);
    setSelectedTargetId('');
    setPanelQuantity('');
  };

  const runAction = async (recordId: string, fn: () => Promise<{ data: { results: CustodyMutationResult[] } }>) => {
    setBusyRow(recordId);
    setRowError((prev) => ({ ...prev, [recordId]: '' }));
    try {
      const res = await fn();
      const result = firstResult(res.data.results);
      if (result && !result.ok) {
        setRowError((prev) => ({ ...prev, [recordId]: t(custodyErrorMessageKey(result.code)) }));
        return;
      }
      closePanel();
      await load();
    } catch (err: any) {
      if (isModuleNotEntitledError(err)) {
        setModuleDisabled(true);
      } else {
        setRowError((prev) => ({ ...prev, [recordId]: t(custodyErrorMessageKey(err?.response?.data?.code)) }));
      }
    } finally {
      setBusyRow(null);
    }
  };

  /**
   * A non-blank, invalid panelQuantity must block submission — never be
   * silently treated as "no quantity supplied" (which would fall back to a
   * FULL transfer/handover). EPIC-05-UX-CONV-001 controller-review fix,
   * extended to the handover panel for the production follow-up's GAP 1
   * (the transfer and handover panels share one quantity field/validator —
   * only one panel is ever open at a time).
   */
  const panelQuantityInvalid = (record: AssignedCustodyRecordDto): boolean => {
    if (record.item.trackingType === 'SERIALIZED') return false;
    return parseCustodyQuantityInput(panelQuantity, record.quantity).kind === 'invalid';
  };

  const submitTransfer = (record: AssignedCustodyRecordDto) => {
    if (!selectedTargetId) return;
    const isSplittable = record.item.trackingType !== 'SERIALIZED';
    const parsedInput = isSplittable ? parseCustodyQuantityInput(panelQuantity, record.quantity) : { kind: 'blank' as const };
    if (parsedInput.kind === 'invalid') return;
    const quantities = parsedInput.kind === 'valid' && parsedInput.value < record.quantity ? { [record.id]: parsedInput.value } : undefined;
    runAction(record.id, () =>
      inventoryCustodyService.transfer({ custodyRecordIds: [record.id], toCustodianUserId: selectedTargetId, quantities }),
    );
  };

  const submitHandover = (record: AssignedCustodyRecordDto) => {
    if (!selectedTargetId) return;
    const isSplittable = record.item.trackingType !== 'SERIALIZED';
    const parsedInput = isSplittable ? parseCustodyQuantityInput(panelQuantity, record.quantity) : { kind: 'blank' as const };
    if (parsedInput.kind === 'invalid') return;
    const quantities = parsedInput.kind === 'valid' && parsedInput.value < record.quantity ? { [record.id]: parsedInput.value } : undefined;
    runAction(record.id, () =>
      inventoryCustodyService.handover({ custodyRecordIds: [record.id], toPractitionerUserId: selectedTargetId, quantities }),
    );
  };

  if (moduleDisabled) return <ModuleNotEntitled />;

  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 bg-blue-100 dark:bg-blue-900 rounded-xl flex items-center justify-center">
            <PackageCheck size={20} className="text-blue-600 dark:text-blue-400" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-gray-900 dark:text-white">{t('inventory:custody.warehouseMine.title')}</h1>
            <p className="text-sm text-gray-500 dark:text-gray-400">{t('inventory:custody.warehouseMine.subtitle')}</p>
          </div>
        </div>
        <button onClick={load} title={t('common:refresh')} className="p-2 rounded-lg text-gray-500 hover:bg-gray-100 dark:hover:bg-gray-700">
          <RefreshCcw size={18} className={loading ? 'animate-spin' : ''} />
        </button>
      </div>

      {error && <p className="text-sm text-red-600 dark:text-red-400">{error}</p>}

      {loading ? (
        <div className="text-center py-12 text-gray-500 dark:text-gray-400">{t('common:loading')}</div>
      ) : records.length === 0 ? (
        <div className="card p-6 text-center text-gray-500 dark:text-gray-400">
          <PackageCheck size={36} className="mx-auto mb-3 opacity-40" />
          <p>{t('inventory:custody.warehouseMine.empty')}</p>
        </div>
      ) : (
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {records.map((r) => {
            const panelOpen = activePanel?.recordId === r.id;
            const isSplittable = r.item.trackingType !== 'SERIALIZED';
            return (
              <div key={r.id} className="card p-4 space-y-3">
                <div className="flex items-start justify-between">
                  <div className="min-w-0">
                    <p className="font-semibold text-gray-900 dark:text-white text-sm truncate">{r.item.name}</p>
                    <p className="text-xs text-gray-400">{r.batch?.lotNo || r.batch?.serialNo || `${r.quantity} ${t('inventory:custody.fields.units')}`}</p>
                  </div>
                  <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium shrink-0 ${TONE_CLASSES[custodyLocationTone(r.location)]}`}>
                    {t(custodyLocationLabelKey(r.location))}
                  </span>
                </div>

                {rowError[r.id] && <p className="text-xs text-red-600 dark:text-red-400">{rowError[r.id]}</p>}

                {!panelOpen ? (
                  <div className="flex flex-wrap gap-2">
                    {canTransfer && (
                      <button
                        disabled={busyRow === r.id}
                        onClick={() => openPanel(r, 'transfer')}
                        className="flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50"
                      >
                        <Users size={14} /> {t('inventory:custody.warehouseMine.actions.transferToStaff')}
                      </button>
                    )}
                    {canHandover && (
                      <button
                        disabled={busyRow === r.id}
                        onClick={() => openPanel(r, 'handover')}
                        className="flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg bg-purple-600 text-white hover:bg-purple-700 disabled:opacity-50"
                      >
                        <Stethoscope size={14} /> {t('inventory:custody.warehouseMine.actions.handoverToPractitioner')}
                      </button>
                    )}
                    {canReturn && (
                      <button
                        disabled={busyRow === r.id}
                        onClick={() => runAction(r.id, () => inventoryCustodyService.initiateReturn({ custodyRecordIds: [r.id] }))}
                        className="flex items-center gap-1.5 px-3 py-2 text-xs font-semibold rounded-lg border border-gray-300 dark:border-gray-600 text-gray-700 dark:text-gray-200 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50"
                      >
                        <Undo2 size={14} /> {t('inventory:custody.actions.return')}
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="space-y-2 border-t border-gray-100 dark:border-gray-700 pt-2">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-medium text-gray-500 dark:text-gray-400">
                        {activePanel.kind === 'transfer'
                          ? t('inventory:custody.warehouseMine.actions.transferToStaff')
                          : t('inventory:custody.warehouseMine.actions.handoverToPractitioner')}
                      </span>
                      <button onClick={closePanel} className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200">
                        <X size={14} />
                      </button>
                    </div>
                    <select
                      value={selectedTargetId}
                      onChange={(e) => setSelectedTargetId(e.target.value)}
                      className="w-full text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                    >
                      <option value="">
                        {activePanel.kind === 'transfer' ? t('inventory:scan.actions.selectStaffTarget') : t('inventory:scan.actions.selectPractitioner')}
                      </option>
                      {(activePanel.kind === 'transfer' ? staffTargets : handoverTargets).map((s) => (
                        <option key={s.id} value={s.id}>{s.firstName} {s.lastName}</option>
                      ))}
                    </select>
                    {isSplittable && (
                      <div>
                        <label className="block text-xs text-gray-500 dark:text-gray-400 mb-1">
                          {t('inventory:custody.warehouseMine.fields.quantity', { max: r.quantity })}
                        </label>
                        <input
                          type="number"
                          min={1}
                          max={r.quantity}
                          step="any"
                          value={panelQuantity}
                          onChange={(e) => setPanelQuantity(e.target.value)}
                          aria-invalid={panelQuantityInvalid(r)}
                          className="w-full text-sm border border-gray-300 dark:border-gray-600 rounded-lg px-3 py-2 bg-white dark:bg-gray-700 text-gray-900 dark:text-white"
                        />
                        {panelQuantityInvalid(r) && (
                          <p className="text-xs text-red-600 dark:text-red-400 mt-1">
                            {t('inventory:custody.transferModal.quantityInvalid', { max: r.quantity })}
                          </p>
                        )}
                      </div>
                    )}
                    <button
                      disabled={!selectedTargetId || busyRow === r.id || panelQuantityInvalid(r)}
                      onClick={() => (activePanel.kind === 'transfer' ? submitTransfer(r) : submitHandover(r))}
                      className="w-full px-3 py-2 text-sm font-semibold rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50"
                    >
                      {busyRow === r.id ? t('common:loading') : t('inventory:custody.warehouseMine.actions.confirm')}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
