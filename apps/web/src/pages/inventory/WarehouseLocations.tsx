/**
 * WarehouseLocations.tsx — EPIC-05-INV-WAREHOUSE-001 standalone clinic-scoped
 * physical warehouse/location management page. GET/POST/PATCH
 * /api/inventory/locations, POST /api/inventory/locations/:id/default.
 *
 * There is NO delete route — routes/inventoryLocations.ts only ever
 * deactivates (isActive:false), and the backend refuses to deactivate the
 * clinic's current default location (a different one must be made default
 * first). This page mirrors that refusal client-side (disabling the
 * Deactivate button on the default row) purely for UX — the server is the
 * real gate and would 409 with LOCATION_CANNOT_DEACTIVATE_DEFAULT anyway.
 *
 * Modeled on Suppliers.tsx for the page shell (module-entitlement handling,
 * the requestEpochRef-guarded load() that discards a stale response from a
 * previous clinic after a switch) and on ClinicUnitPanel.tsx for the actual
 * list / inline-edit / create UI shape.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Warehouse, Loader2, Plus } from 'lucide-react';
import { inventoryLocationService } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { useClinic } from '../../context/ClinicContext';
import { canManageInventoryLocations } from '../../utils/permissions';
import ModuleNotEntitled, { isModuleNotEntitledError } from '../../components/inventory/ModuleNotEntitled';
import type { InventoryLocationDto } from '../../components/inventory/inventoryApiTypes';

type Message = { type: 'success' | 'error'; text: string } | null;

// F3-I18N-ERR-MSG-007 — the LocationServiceError codes the routes pass through
// verbatim (server/src/services/inventory/locationService.ts). A code with no
// entry (or none at all, e.g. an unexpected 500) reads the generic save error;
// the backend sentence is never shown.
const LOCATION_ERROR_KEYS: Record<string, string> = {
  LOCATION_NAME_REQUIRED: 'inventory:warehouseLocations.errors.nameRequired',
  LOCATION_NAME_DUPLICATE: 'inventory:warehouseLocations.errors.nameDuplicate',
  LOCATION_CANNOT_DEACTIVATE_DEFAULT: 'inventory:warehouseLocations.errors.cannotDeactivateDefault',
  LOCATION_INACTIVE: 'inventory:warehouseLocations.errors.locationInactive',
  LOCATION_NOT_FOUND: 'inventory:warehouseLocations.errors.locationNotFound',
  LOCATION_DEFAULT_CONFLICT: 'inventory:warehouseLocations.errors.defaultConflict',
};

function locationErrorKey(code: unknown): string {
  return typeof code === 'string' && LOCATION_ERROR_KEYS[code]
    ? LOCATION_ERROR_KEYS[code]
    : 'inventory:warehouseLocations.saveError';
}

export default function WarehouseLocations() {
  const { t } = useTranslation(['inventory', 'common']);
  const { user } = useAuth();
  const canManage = canManageInventoryLocations(user);
  const { selectedClinicId } = useClinic();

  const [locations, setLocations] = useState<InventoryLocationDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [moduleDisabled, setModuleDisabled] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<Message>(null);

  const [newName, setNewName] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');

  // EPIC-05-UX-MOBILE-CLINIC-001-R2 pattern (see Suppliers.tsx): the axios
  // interceptor already scopes the request to the currently selected clinic,
  // so a clinic switch just needs this fetch re-run. requestEpochRef guards
  // against a slower clinic-A response landing after a faster clinic-B one
  // already rendered.
  const requestEpochRef = useRef(0);
  const load = useCallback(async () => {
    const epoch = ++requestEpochRef.current;
    setLoading(true);
    setMessage(null);
    try {
      const res = await inventoryLocationService.getAll({ includeInactive: 'true' });
      if (epoch !== requestEpochRef.current) return;
      setLocations(Array.isArray(res.data) ? res.data : []);
      setModuleDisabled(false);
    } catch (err) {
      if (epoch !== requestEpochRef.current) return;
      if (isModuleNotEntitledError(err)) {
        setModuleDisabled(true);
      } else {
        // a failed load must not leave the previous clinic's depots on screen
        setLocations([]);
        setMessage({ type: 'error', text: t('inventory:warehouseLocations.loadError') });
      }
    } finally {
      if (epoch === requestEpochRef.current) setLoading(false);
    }
  }, [selectedClinicId, t]);

  useEffect(() => { load(); }, [load]);

  // NORA-VEM-UX-AUDIT-001: a write belongs to the clinic it started in. On a clinic change the half-typed new / edited depot is dropped at once, and a create / edit /
  // toggle / default request of the previous clinic that answers late changes nothing on the new clinic's screen (its form, its message, its busy state).
  const clinicRef = useRef(selectedClinicId);
  useEffect(() => {
    clinicRef.current = selectedClinicId;
    setNewName(''); setEditingId(null); setEditName(''); setSaving(false);
  }, [selectedClinicId]);

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    const name = newName.trim();
    if (!name) {
      setMessage({ type: 'error', text: t('inventory:warehouseLocations.errors.nameRequired') });
      return;
    }
    setSaving(true);
    setMessage(null);
    const startedIn = clinicRef.current;
    try {
      await inventoryLocationService.create({ name });
      if (clinicRef.current !== startedIn) return;
      setNewName('');
      setMessage({ type: 'success', text: t('inventory:warehouseLocations.saveSuccess') });
      load();
    } catch (err: any) {
      if (clinicRef.current === startedIn) setMessage({ type: 'error', text: t(locationErrorKey(err?.response?.data?.code)) });
    } finally {
      if (clinicRef.current === startedIn) setSaving(false);
    }
  };

  const startEdit = (location: InventoryLocationDto) => {
    setEditingId(location.id);
    setEditName(location.name);
    setMessage(null);
  };

  const cancelEdit = () => {
    setEditingId(null);
    setEditName('');
  };

  const handleSaveEdit = async (location: InventoryLocationDto) => {
    if (saving) return;
    const name = editName.trim();
    if (!name) {
      setMessage({ type: 'error', text: t('inventory:warehouseLocations.errors.nameRequired') });
      return;
    }
    setSaving(true);
    setMessage(null);
    const startedIn = clinicRef.current;
    try {
      await inventoryLocationService.update(location.id, { name });
      if (clinicRef.current !== startedIn) return;
      setEditingId(null);
      setMessage({ type: 'success', text: t('inventory:warehouseLocations.saveSuccess') });
      load();
    } catch (err: any) {
      if (clinicRef.current === startedIn) setMessage({ type: 'error', text: t(locationErrorKey(err?.response?.data?.code)) });
    } finally {
      if (clinicRef.current === startedIn) setSaving(false);
    }
  };

  const handleToggleActive = async (location: InventoryLocationDto) => {
    // Client-side mirror of the backend's own refusal — the Deactivate
    // button is already disabled for the default location, but a stray
    // call here would otherwise 409 with no explanation.
    if (saving || (location.isActive && location.isDefault)) return;
    setSaving(true);
    setMessage(null);
    const startedIn = clinicRef.current;
    try {
      await inventoryLocationService.update(location.id, { isActive: !location.isActive });
      if (clinicRef.current !== startedIn) return;
      setMessage({ type: 'success', text: t('inventory:warehouseLocations.saveSuccess') });
      load();
    } catch (err: any) {
      if (clinicRef.current === startedIn) setMessage({ type: 'error', text: t(locationErrorKey(err?.response?.data?.code)) });
    } finally {
      if (clinicRef.current === startedIn) setSaving(false);
    }
  };

  const handleSetDefault = async (location: InventoryLocationDto) => {
    if (saving || location.isDefault || !location.isActive) return;
    setSaving(true);
    setMessage(null);
    const startedIn = clinicRef.current;
    try {
      await inventoryLocationService.setDefault(location.id);
      if (clinicRef.current !== startedIn) return;
      setMessage({ type: 'success', text: t('inventory:warehouseLocations.saveSuccess') });
      load();
    } catch (err: any) {
      if (clinicRef.current === startedIn) setMessage({ type: 'error', text: t(locationErrorKey(err?.response?.data?.code)) });
    } finally {
      if (clinicRef.current === startedIn) setSaving(false);
    }
  };

  if (moduleDisabled) return <ModuleNotEntitled />;

  return (
    <div className="space-y-6" data-testid="warehouse-location-page">
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 bg-blue-100 dark:bg-blue-900 rounded-xl flex items-center justify-center">
          <Warehouse size={20} className="text-blue-600 dark:text-blue-400" />
        </div>
        <div>
          <h1 className="text-xl font-bold text-gray-900 dark:text-white">{t('inventory:warehouseLocations.title')}</h1>
          <p className="text-sm text-gray-500 dark:text-gray-400">{t('inventory:warehouseLocations.subtitle')}</p>
        </div>
      </div>

      <div className="card p-6">
        {message && (
          <p
            className={`mb-3 text-sm ${message.type === 'error' ? 'text-red-600' : 'text-green-600'}`}
            data-testid="warehouse-location-message"
          >
            {message.text}
          </p>
        )}

        {loading && locations.length === 0 ? (
          <div className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400">
            <Loader2 className="animate-spin" size={16} />
            {t('common:loading')}
          </div>
        ) : (
          <>
            <div className="divide-y divide-gray-100 dark:divide-gray-700 rounded-xl border border-gray-200 dark:border-gray-700">
              {locations.length === 0 ? (
                <p className="px-4 py-3 text-sm text-gray-500 dark:text-gray-400" data-testid="warehouse-location-empty">
                  {t('inventory:warehouseLocations.empty')}
                </p>
              ) : (
                locations.map((location) =>
                  editingId === location.id ? (
                    <div
                      key={location.id}
                      className="flex flex-col gap-2 px-4 py-2.5 sm:flex-row sm:items-end"
                      data-testid={`warehouse-location-row-${location.id}`}
                    >
                      <div className="flex-1 space-y-1">
                        <label htmlFor={`warehouse-location-edit-name-${location.id}`} className="sr-only">
                          {t('inventory:warehouseLocations.nameLabel')}
                        </label>
                        <input
                          id={`warehouse-location-edit-name-${location.id}`}
                          data-testid={`warehouse-location-edit-name-${location.id}`}
                          type="text"
                          className="input-field"
                          value={editName}
                          onChange={(e) => setEditName(e.target.value)}
                          placeholder={t('inventory:warehouseLocations.namePlaceholder')}
                        />
                      </div>
                      <div className="flex shrink-0 gap-2">
                        <button
                          type="button"
                          data-testid={`warehouse-location-save-edit-${location.id}`}
                          onClick={() => handleSaveEdit(location)}
                          disabled={saving}
                          className="rounded-lg bg-primary-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-primary-700"
                        >
                          {t('inventory:warehouseLocations.saveButton')}
                        </button>
                        <button
                          type="button"
                          data-testid={`warehouse-location-cancel-edit-${location.id}`}
                          onClick={cancelEdit}
                          disabled={saving}
                          className="rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-semibold text-gray-600 hover:bg-gray-50"
                        >
                          {t('inventory:warehouseLocations.cancelButton')}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div
                      key={location.id}
                      className="flex items-center justify-between gap-3 px-4 py-2.5"
                      data-testid={`warehouse-location-row-${location.id}`}
                    >
                      <div className="min-w-0">
                        <span className="text-sm font-medium text-gray-900 dark:text-white">{location.name}</span>
                        {location.isDefault && (
                          <span
                            className="ml-2 rounded-full bg-blue-100 px-2 py-0.5 text-[11px] font-semibold text-blue-700 dark:bg-blue-900 dark:text-blue-300"
                            data-testid="warehouse-location-default-badge"
                          >
                            {t('inventory:warehouseLocations.defaultBadge')}
                          </span>
                        )}
                        {!location.isActive && (
                          <span
                            className="ml-2 rounded-full bg-gray-100 px-2 py-0.5 text-[11px] font-semibold text-gray-500 dark:bg-gray-700 dark:text-gray-300"
                            data-testid="warehouse-location-inactive-badge"
                          >
                            {t('inventory:warehouseLocations.inactiveBadge')}
                          </span>
                        )}
                      </div>
                      {canManage && (
                        <div className="flex shrink-0 gap-2">
                          <button
                            type="button"
                            data-testid={`warehouse-location-edit-${location.id}`}
                            onClick={() => startEdit(location)}
                            disabled={saving}
                            className="rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-semibold text-gray-600 hover:bg-gray-50"
                          >
                            {t('inventory:warehouseLocations.editButton')}
                          </button>
                          <button
                            type="button"
                            data-testid={`warehouse-location-toggle-active-${location.id}`}
                            onClick={() => handleToggleActive(location)}
                            disabled={saving || (location.isActive && location.isDefault)}
                            title={
                              location.isActive && location.isDefault
                                ? t('inventory:warehouseLocations.deactivateDefaultTooltip')
                                : undefined
                            }
                            className="rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-semibold text-gray-600 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            {location.isActive ? t('inventory:warehouseLocations.deactivate') : t('inventory:warehouseLocations.activate')}
                          </button>
                          <button
                            type="button"
                            data-testid={`warehouse-location-set-default-${location.id}`}
                            onClick={() => handleSetDefault(location)}
                            disabled={saving || location.isDefault || !location.isActive}
                            title={
                              !location.isActive && !location.isDefault
                                ? t('inventory:warehouseLocations.setDefaultInactiveTooltip')
                                : undefined
                            }
                            className="rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-semibold text-gray-600 hover:bg-gray-50 disabled:cursor-not-allowed disabled:opacity-50"
                          >
                            {t('inventory:warehouseLocations.setDefault')}
                          </button>
                        </div>
                      )}
                    </div>
                  ),
                )
              )}
            </div>

            {canManage && (
              <form onSubmit={handleCreate} className="mt-4 flex flex-col gap-2 sm:flex-row sm:items-end">
                <div className="flex-1 space-y-1">
                  <label htmlFor="warehouse-location-name-input" className="text-xs font-semibold text-gray-600 dark:text-gray-300">
                    {t('inventory:warehouseLocations.nameLabel')}
                  </label>
                  <input
                    id="warehouse-location-name-input"
                    data-testid="warehouse-location-name-input"
                    type="text"
                    className="input-field"
                    value={newName}
                    onChange={(e) => setNewName(e.target.value)}
                    placeholder={t('inventory:warehouseLocations.namePlaceholder')}
                  />
                </div>
                <button
                  type="submit"
                  data-testid="warehouse-location-create-button"
                  disabled={saving}
                  className="btn-primary inline-flex items-center justify-center gap-1.5"
                >
                  {saving ? <Loader2 className="animate-spin" size={16} /> : <Plus size={16} />}
                  {t('inventory:warehouseLocations.addButton')}
                </button>
              </form>
            )}
          </>
        )}
      </div>
    </div>
  );
}
