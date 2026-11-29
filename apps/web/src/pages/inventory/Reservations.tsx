/**
 * Reservations.tsx — NoraStock-native view of stock reservations. GET /inventory/reservations,
 * POST /inventory/reservations/:groupId/release (apps/api/src/routes/reservations.ts).
 *
 * Reservations are created and committed by integrations; here a user with `inventory.read` inspects the ACTIVE ones of
 * the selected site, and one holding `inventory.adjust` may release a stuck group (frees the stock someone promised, so
 * it is confirmed first). A group is a set of rows sharing `groupId`; the API releases the whole group.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Bookmark, Loader2 } from 'lucide-react';
import { reservationService } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { useClinic } from '../../context/ClinicContext';
import { canReleaseReservations } from '../../utils/permissions';
import { useClinicPreferences } from '../../context/ClinicPreferencesContext';
import ModuleNotEntitled, { isModuleNotEntitledError } from '../../components/inventory/ModuleNotEntitled';
import { Button, Modal } from '../../components/platform/ui';

type Row = {
  id: string; groupId: string; itemId: string; itemName: string; unit: string; quantity: number; status: string;
  externalSource: string | null; externalRefType: string | null; externalRefId: string | null; expiresAt: string | null; createdAt: string;
};
type Group = { groupId: string; rows: Row[]; createdAt: string; expiresAt: string | null; externalRef: string | null };
type Message = { type: 'success' | 'error'; text: string } | null;

const ERROR_KEYS: Record<string, string> = {
  RESERVATION_NOT_FOUND: 'inventory:reservations.errors.notFound',
  RESERVATION_ALREADY_FULFILLED: 'inventory:reservations.errors.alreadyFulfilled',
};

export default function Reservations() {
  const { t } = useTranslation(['inventory', 'common']);
  const { user } = useAuth();
  const { selectedClinicId } = useClinic();
  const { formatDate } = useClinicPreferences();
  const canRelease = canReleaseReservations(user);

  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(false);
  const [moduleDisabled, setModuleDisabled] = useState(false);
  const [message, setMessage] = useState<Message>(null);
  const [busy, setBusy] = useState(false);
  const [releasing, setReleasing] = useState<Group | null>(null);

  const epoch = useRef(0);
  const load = useCallback(async () => {
    const mine = ++epoch.current;
    setLoading(true);
    try {
      const res = await reservationService.getAll({ status: 'ACTIVE', limit: 500 });
      if (mine !== epoch.current) return;
      setRows(Array.isArray(res.data) ? res.data : []);
      setModuleDisabled(false);
    } catch (err) {
      if (mine !== epoch.current) return;
      if (isModuleNotEntitledError(err)) setModuleDisabled(true);
      else {
        setRows([]);
        setMessage({ type: 'error', text: t('inventory:reservations.loadError') });
      }
    } finally {
      if (mine === epoch.current) setLoading(false);
    }
  }, [selectedClinicId, t]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { setReleasing(null); }, [selectedClinicId]);

  const groups = useMemo<Group[]>(() => {
    const map = new Map<string, Group>();
    for (const r of rows) {
      const g = map.get(r.groupId) ?? { groupId: r.groupId, rows: [], createdAt: r.createdAt, expiresAt: r.expiresAt, externalRef: null };
      g.rows.push(r);
      if (!g.externalRef && r.externalRefId) g.externalRef = [r.externalSource, r.externalRefType, r.externalRefId].filter(Boolean).join(' · ');
      map.set(r.groupId, g);
    }
    return [...map.values()];
  }, [rows]);

  const release = async () => {
    if (!releasing || busy) return;
    setBusy(true);
    setMessage(null);
    try {
      await reservationService.release(releasing.groupId);
      setReleasing(null);
      setMessage({ type: 'success', text: t('inventory:reservations.released') });
      await load();
    } catch (err: any) {
      setReleasing(null);
      const key = ERROR_KEYS[err?.response?.data?.code as string] ?? 'inventory:reservations.errors.generic';
      setMessage({ type: 'error', text: t(key) });
    } finally {
      setBusy(false);
    }
  };

  if (moduleDisabled) return <ModuleNotEntitled />;

  return (
    <div className="space-y-6" data-testid="reservations-page">
      <div className="flex items-center gap-3">
        <div className="w-10 h-10 bg-blue-100 dark:bg-blue-900 rounded-xl flex items-center justify-center">
          <Bookmark size={20} className="text-blue-600 dark:text-blue-400" />
        </div>
        <div>
          <h1 className="text-xl font-bold text-gray-900 dark:text-white">{t('inventory:reservations.title')}</h1>
          <p className="text-sm text-gray-500 dark:text-gray-400">{t('inventory:reservations.subtitle')}</p>
        </div>
      </div>

      {message && <p className={`text-sm ${message.type === 'error' ? 'text-red-600' : 'text-green-600'}`} data-testid="reservations-message">{message.text}</p>}

      <div className="card p-6">
        {loading && rows.length === 0 ? (
          <div className="flex items-center gap-2 text-sm text-gray-500"><Loader2 className="animate-spin" size={16} />{t('common:loading')}</div>
        ) : groups.length === 0 ? (
          <p className="text-sm text-gray-500 dark:text-gray-400" data-testid="reservations-empty">{t('inventory:reservations.empty')}</p>
        ) : (
          <div className="divide-y divide-gray-100 dark:divide-gray-700 rounded-xl border border-gray-200 dark:border-gray-700">
            {groups.map((g) => (
              <div key={g.groupId} className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between" data-testid={`reservation-row-${g.groupId}`}>
                <div className="min-w-0">
                  <p className="text-sm font-medium text-gray-900 dark:text-white">
                    {g.rows.map((r) => `${r.itemName} × ${r.quantity}${r.unit ? ` ${r.unit}` : ''}`).join(' · ')}
                  </p>
                  <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                    {t('inventory:reservations.createdAt', { date: formatDate(g.createdAt) })}
                    {g.expiresAt ? ` · ${t('inventory:reservations.expiresAt', { date: formatDate(g.expiresAt) })}` : ''}
                    {g.externalRef ? ` · ${g.externalRef}` : ''}
                  </p>
                </div>
                {canRelease && (
                  <button type="button" className="shrink-0 rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-semibold text-gray-600 hover:bg-gray-50" disabled={busy}
                    onClick={() => setReleasing(g)} data-testid={`reservation-release-${g.groupId}`}>
                    {t('inventory:reservations.release')}
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      <Modal open={!!releasing} onClose={() => setReleasing(null)} closeLabel={t('common:close')} title={t('inventory:reservations.releaseTitle')}
        footer={<><Button variant="secondary" onClick={() => setReleasing(null)}>{t('inventory:reservations.cancel')}</Button><Button loading={busy} onClick={() => void release()} data-testid="reservation-release-confirm">{t('inventory:reservations.releaseConfirm')}</Button></>}>
        <p className="text-sm text-gray-700 dark:text-gray-200">{t('inventory:reservations.releaseBody')}</p>
      </Modal>
    </div>
  );
}
