/**
 * PhysicalCount.tsx — EPIC-05-INV-CYCLE-001 Physical Inventory Count &
 * Reconciliation: session list + start-count form.
 *
 * GET/POST /api/inventory/count/sessions. Modeled on WarehouseLocations.tsx
 * for the page shell (module-entitlement handling, the requestEpochRef-
 * guarded load() that discards a stale response from a previous clinic after
 * a switch).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router-dom';
import { ClipboardCheck, Loader2, Plus, ChevronRight } from 'lucide-react';
import { inventoryCountService, inventoryLocationService } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { useClinicPreferences } from '../../context/ClinicPreferencesContext';
import { useClinic } from '../../context/ClinicContext';
import { canCountInventory } from '../../utils/permissions';
import ModuleNotEntitled, { isModuleNotEntitledError } from '../../components/inventory/ModuleNotEntitled';
import type { InventoryCountSessionDto, InventoryLocationDto } from '../../components/inventory/inventoryApiTypes';

type Message = { type: 'success' | 'error'; text: string } | null;

const STATUS_BADGE_CLASS: Record<string, string> = {
  open: 'bg-blue-100 text-blue-700 dark:bg-blue-900 dark:text-blue-300',
  submitted: 'bg-amber-100 text-amber-700 dark:bg-amber-900 dark:text-amber-300',
  approved: 'bg-green-100 text-green-700 dark:bg-green-900 dark:text-green-300',
  cancelled: 'bg-gray-100 text-gray-500 dark:bg-gray-700 dark:text-gray-300',
};

export default function PhysicalCount() {
  const { t } = useTranslation(['inventory', 'common']);
  const { formatDate } = useClinicPreferences();
  const { user } = useAuth();
  const canCount = canCountInventory(user);
  const { selectedClinicId } = useClinic();
  const navigate = useNavigate();

  const [sessions, setSessions] = useState<InventoryCountSessionDto[]>([]);
  const [locations, setLocations] = useState<InventoryLocationDto[]>([]);
  const [loading, setLoading] = useState(false);
  const [moduleDisabled, setModuleDisabled] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<Message>(null);
  const [showStartForm, setShowStartForm] = useState(false);

  const [scopeType, setScopeType] = useState<'CLINIC' | 'LOCATION'>('CLINIC');
  const [locationId, setLocationId] = useState('');
  const [category, setCategory] = useState('');
  const [notes, setNotes] = useState('');

  // EPIC-05-UX-MOBILE-CLINIC-001-R2 pattern (see WarehouseLocations.tsx):
  // requestEpochRef guards against a slower clinic-A response landing after a
  // faster clinic-B one already rendered.
  const requestEpochRef = useRef(0);
  const load = useCallback(async () => {
    const epoch = ++requestEpochRef.current;
    setLoading(true);
    setMessage(null);
    try {
      const [sessionsRes, locationsRes] = await Promise.all([
        inventoryCountService.getSessions(),
        inventoryLocationService.getAll({ includeInactive: 'false' }),
      ]);
      if (epoch !== requestEpochRef.current) return;
      setSessions(Array.isArray(sessionsRes.data) ? sessionsRes.data : []);
      setLocations(Array.isArray(locationsRes.data) ? locationsRes.data : []);
      setModuleDisabled(false);
    } catch (err) {
      if (epoch !== requestEpochRef.current) return;
      if (isModuleNotEntitledError(err)) {
        setModuleDisabled(true);
      } else {
        setMessage({ type: 'error', text: t('inventory:physicalCount.loadError') });
      }
    } finally {
      if (epoch === requestEpochRef.current) setLoading(false);
    }
  }, [selectedClinicId, t]);

  useEffect(() => { load(); }, [load]);

  const handleStart = async (e: React.FormEvent) => {
    e.preventDefault();
    if (saving) return;
    if (scopeType === 'LOCATION' && !locationId) {
      setMessage({ type: 'error', text: t('inventory:physicalCount.startForm.errors.locationRequired') });
      return;
    }
    setSaving(true);
    setMessage(null);
    try {
      const res = await inventoryCountService.createSession({
        scopeType,
        locationId: scopeType === 'LOCATION' ? locationId : null,
        category: category.trim() || null,
        notes: notes.trim() || null,
      });
      navigate(`/inventory/count/${res.data.id}`);
    } catch (err: any) {
      const code = err?.response?.data?.code;
      setMessage({
        type: 'error',
        text:
          code === 'INVENTORY_COUNT_LOCATION_INACTIVE'
            ? t('inventory:physicalCount.startForm.errors.locationInactive')
            : t('inventory:physicalCount.startForm.errors.startError'),
      });
    } finally {
      setSaving(false);
    }
  };

  if (moduleDisabled) return <ModuleNotEntitled />;

  return (
    <div className="space-y-6" data-testid="physical-count-page">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 bg-blue-100 dark:bg-blue-900 rounded-xl flex items-center justify-center">
            <ClipboardCheck size={20} className="text-blue-600 dark:text-blue-400" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-gray-900 dark:text-white">{t('inventory:physicalCount.title')}</h1>
            <p className="text-sm text-gray-500 dark:text-gray-400">{t('inventory:physicalCount.subtitle')}</p>
          </div>
        </div>
        {canCount && !showStartForm && (
          <button type="button" data-testid="physical-count-start-toggle" onClick={() => setShowStartForm(true)} className="btn-primary inline-flex items-center gap-1.5">
            <Plus size={16} />
            {t('inventory:physicalCount.startButton')}
          </button>
        )}
      </div>

      {message && (
        <p className={`text-sm ${message.type === 'error' ? 'text-red-600' : 'text-green-600'}`} data-testid="physical-count-message">
          {message.text}
        </p>
      )}

      {canCount && showStartForm && (
        <form onSubmit={handleStart} className="card p-6 space-y-4" data-testid="physical-count-start-form">
          <h2 className="text-sm font-semibold text-gray-900 dark:text-white">{t('inventory:physicalCount.startForm.title')}</h2>
          {/* Non-goal reminder — opening a count session never mutates stock. */}
          <p className="text-xs text-gray-500 dark:text-gray-400" data-testid="physical-count-start-notice">
            {t('inventory:physicalCount.startForm.notice')}
          </p>

          <div className="flex flex-col gap-1.5">
            <span className="text-xs font-semibold text-gray-600 dark:text-gray-300">{t('inventory:physicalCount.startForm.scopeLabel')}</span>
            <div className="flex gap-4">
              <label className="flex items-center gap-1.5 text-sm">
                <input type="radio" name="scopeType" value="CLINIC" checked={scopeType === 'CLINIC'} onChange={() => setScopeType('CLINIC')} data-testid="physical-count-scope-clinic" />
                {t('inventory:physicalCount.startForm.scopeClinic')}
              </label>
              <label className="flex items-center gap-1.5 text-sm">
                <input type="radio" name="scopeType" value="LOCATION" checked={scopeType === 'LOCATION'} onChange={() => setScopeType('LOCATION')} data-testid="physical-count-scope-location" />
                {t('inventory:physicalCount.startForm.scopeLocation')}
              </label>
            </div>
          </div>

          {scopeType === 'LOCATION' && (
            <div className="space-y-1">
              <label htmlFor="physical-count-location-select" className="text-xs font-semibold text-gray-600 dark:text-gray-300">
                {t('inventory:physicalCount.startForm.locationLabel')}
              </label>
              <select
                id="physical-count-location-select"
                data-testid="physical-count-location-select"
                className="input-field"
                value={locationId}
                onChange={(e) => setLocationId(e.target.value)}
              >
                <option value="">{t('inventory:physicalCount.startForm.locationPlaceholder')}</option>
                {locations.map((loc) => (
                  <option key={loc.id} value={loc.id}>{loc.name}</option>
                ))}
              </select>
              <p className="text-xs text-amber-600 dark:text-amber-400" data-testid="physical-count-location-warning">
                {t('inventory:physicalCount.startForm.locationScopeWarning')}
              </p>
            </div>
          )}

          <div className="space-y-1">
            <label htmlFor="physical-count-category-input" className="text-xs font-semibold text-gray-600 dark:text-gray-300">
              {t('inventory:physicalCount.startForm.categoryLabel')}
            </label>
            <input
              id="physical-count-category-input"
              data-testid="physical-count-category-input"
              type="text"
              className="input-field"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              placeholder={t('inventory:physicalCount.startForm.categoryPlaceholder')}
            />
          </div>

          <div className="space-y-1">
            <label htmlFor="physical-count-notes-input" className="text-xs font-semibold text-gray-600 dark:text-gray-300">
              {t('inventory:physicalCount.startForm.notesLabel')}
            </label>
            <textarea
              id="physical-count-notes-input"
              data-testid="physical-count-notes-input"
              className="input-field"
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </div>

          <div className="flex gap-2">
            <button type="submit" data-testid="physical-count-start-submit" disabled={saving} className="btn-primary inline-flex items-center gap-1.5">
              {saving ? <Loader2 className="animate-spin" size={16} /> : <Plus size={16} />}
              {t('inventory:physicalCount.startForm.submitButton')}
            </button>
            <button
              type="button"
              data-testid="physical-count-start-cancel"
              onClick={() => setShowStartForm(false)}
              disabled={saving}
              className="rounded-lg border border-gray-200 px-3 py-1.5 text-sm font-semibold text-gray-600 hover:bg-gray-50"
            >
              {t('common:cancel')}
            </button>
          </div>
        </form>
      )}

      <div className="card p-6">
        <h2 className="mb-3 text-sm font-semibold text-gray-900 dark:text-white">{t('inventory:physicalCount.listTitle')}</h2>
        {loading && sessions.length === 0 ? (
          <div className="flex items-center gap-2 text-sm text-gray-500 dark:text-gray-400">
            <Loader2 className="animate-spin" size={16} />
            {t('common:loading')}
          </div>
        ) : sessions.length === 0 ? (
          <p className="text-sm text-gray-500 dark:text-gray-400" data-testid="physical-count-empty">
            {t('inventory:physicalCount.empty')}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y divide-gray-100 dark:divide-gray-700 text-sm">
              <thead>
                <tr className="text-left text-xs font-semibold uppercase text-gray-500 dark:text-gray-400">
                  <th className="py-2 pr-3">{t('inventory:physicalCount.columns.status')}</th>
                  <th className="py-2 pr-3">{t('inventory:physicalCount.columns.scope')}</th>
                  <th className="py-2 pr-3">{t('inventory:physicalCount.columns.creator')}</th>
                  <th className="py-2 pr-3">{t('inventory:physicalCount.columns.startedAt')}</th>
                  <th className="py-2 pr-3">{t('inventory:physicalCount.columns.variance')}</th>
                  <th className="py-2 pr-3" />
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100 dark:divide-gray-700">
                {sessions.map((session) => (
                  <tr key={session.id} data-testid={`physical-count-row-${session.id}`}>
                    <td className="py-2 pr-3">
                      <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${STATUS_BADGE_CLASS[session.status] ?? ''}`}>
                        {t(`inventory:physicalCount.status.${session.status}`)}
                      </span>
                    </td>
                    <td className="py-2 pr-3">
                      {session.scopeType === 'LOCATION'
                        ? (session.location?.name ?? t('inventory:physicalCount.scopeLocation'))
                        : t('inventory:physicalCount.scopeClinic')}
                    </td>
                    <td className="py-2 pr-3">{session.startedBy ? `${session.startedBy.firstName} ${session.startedBy.lastName}` : '—'}</td>
                    <td className="py-2 pr-3">{formatDate(session.createdAt)}</td>
                    <td className="py-2 pr-3">
                      {session.varianceSummary
                        ? t('inventory:physicalCount.varianceSummary', {
                            variant: session.varianceSummary.variantLines,
                            total: session.varianceSummary.totalLines,
                          })
                        : '—'}
                    </td>
                    <td className="py-2 pr-3 text-right">
                      <Link to={`/inventory/count/${session.id}`} className="inline-flex items-center gap-1 text-primary-600 hover:underline" data-testid={`physical-count-open-${session.id}`}>
                        {t('inventory:physicalCount.openButton')}
                        <ChevronRight size={14} />
                      </Link>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
