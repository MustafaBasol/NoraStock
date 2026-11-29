/**
 * ConsumptionKits.tsx — NoraStock-native consumption kits (bill of materials). GET/POST/PUT/DELETE /inventory/kits,
 * POST /inventory/kits/:id/consume (apps/api/src/routes/consumptionKits.ts).
 *
 * Reads need `inventory.read`; create / edit / deactivate need `inventory.product.manage`; consuming a kit needs
 * `inventory.consume` and is always confirmed first (it writes real CONSUME movements). A kit the ledger already
 * references is deactivated by the API instead of deleted — the response says which happened.
 * LOT / SERIAL tracked items cannot be part of a kit (the API answers 422 TRACKED_ITEM_NOT_AUTO_CONSUMABLE).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Boxes, Loader2, Plus, Trash2 } from 'lucide-react';
import { consumptionKitService, inventoryService, type ConsumptionKitInput } from '../../services/api';
import { useAuth } from '../../context/AuthContext';
import { useClinic } from '../../context/ClinicContext';
import { canConsumeKit, canManageConsumptionKits } from '../../utils/permissions';
import ModuleNotEntitled, { isModuleNotEntitledError } from '../../components/inventory/ModuleNotEntitled';
import { Badge, Button, Modal } from '../../components/platform/ui';

type KitLine = { itemId: string; quantity: number; itemName?: string; unit?: string };
type Kit = { id: string; name: string; externalKey: string | null; isActive: boolean; lines: KitLine[] };
type ItemOption = { id: string; name: string; unit?: string; trackingType?: string };
type Draft = { id?: string; name: string; externalKey: string; isActive: boolean; lines: Array<{ itemId: string; quantity: string }> };
type Message = { type: 'success' | 'error'; text: string } | null;

const ERROR_KEYS: Record<string, string> = {
  DUPLICATE_KIT_ITEM: 'inventory:kits.errors.duplicateItem',
  ITEM_NOT_FOUND: 'inventory:kits.errors.itemNotFound',
  TRACKED_ITEM_NOT_AUTO_CONSUMABLE: 'inventory:kits.errors.trackedItem',
  KIT_NOT_FOUND: 'inventory:kits.errors.notFound',
  INSUFFICIENT_STOCK: 'inventory:kits.errors.insufficientStock',
};
const errorKey = (code: unknown) => (typeof code === 'string' && ERROR_KEYS[code]) || 'inventory:kits.errors.generic';

const blankDraft = (): Draft => ({ name: '', externalKey: '', isActive: true, lines: [{ itemId: '', quantity: '1' }] });

export default function ConsumptionKits() {
  const { t } = useTranslation(['inventory', 'common']);
  const { user } = useAuth();
  const { selectedClinicId } = useClinic();
  const canManage = canManageConsumptionKits(user);
  const canConsume = canConsumeKit(user);

  const [kits, setKits] = useState<Kit[]>([]);
  const [items, setItems] = useState<ItemOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [moduleDisabled, setModuleDisabled] = useState(false);
  const [message, setMessage] = useState<Message>(null);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [consuming, setConsuming] = useState<{ kit: Kit; quantity: string; key: string } | null>(null);

  const epoch = useRef(0);
  const load = useCallback(async () => {
    const mine = ++epoch.current;
    setLoading(true);
    try {
      const res = await consumptionKitService.getAll();
      if (mine !== epoch.current) return;
      setKits(Array.isArray(res.data) ? res.data : []);
      setModuleDisabled(false);
    } catch (err) {
      if (mine !== epoch.current) return;
      if (isModuleNotEntitledError(err)) setModuleDisabled(true);
      else {
        setKits([]);
        setMessage({ type: 'error', text: t('inventory:kits.loadError') });
      }
    } finally {
      if (mine === epoch.current) setLoading(false);
    }
  }, [selectedClinicId, t]);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => { setDraft(null); setConsuming(null); }, [selectedClinicId]);

  // The item picker is only needed by the editor; fetched when it first opens.
  const openEditor = async (next: Draft) => {
    setMessage(null);
    setDraft(next);
    if (items.length === 0) {
      try {
        const res = await inventoryService.getAll({ limit: 500 });
        const rows = Array.isArray(res.data) ? (res.data as ItemOption[]) : [];
        setItems(rows.filter((i) => !i.trackingType || i.trackingType === 'QUANTITY'));
      } catch {
        setMessage({ type: 'error', text: t('inventory:kits.errors.itemsLoad') });
      }
    }
  };

  const editKit = (k: Kit) =>
    openEditor({ id: k.id, name: k.name, externalKey: k.externalKey ?? '', isActive: k.isActive, lines: k.lines.map((l) => ({ itemId: l.itemId, quantity: String(l.quantity) })) });

  const draftBody = (d: Draft): ConsumptionKitInput | null => {
    const lines = d.lines.map((l) => ({ itemId: l.itemId, quantity: Number(l.quantity) }));
    if (!d.name.trim() || lines.length === 0 || lines.some((l) => !l.itemId || !Number.isFinite(l.quantity) || l.quantity <= 0)) return null;
    return { name: d.name.trim(), externalKey: d.externalKey.trim() || null, isActive: d.isActive, lines };
  };

  const save = async () => {
    if (!draft || saving) return;
    const body = draftBody(draft);
    if (!body) {
      setMessage({ type: 'error', text: t('inventory:kits.errors.invalidForm') });
      return;
    }
    setSaving(true);
    setMessage(null);
    try {
      if (draft.id) await consumptionKitService.update(draft.id, body);
      else await consumptionKitService.create(body);
      setDraft(null);
      setMessage({ type: 'success', text: t('inventory:kits.saved') });
      await load();
    } catch (err: any) {
      setMessage({ type: 'error', text: t(errorKey(err?.response?.data?.code)) });
    } finally {
      setSaving(false);
    }
  };

  const deactivate = async (k: Kit) => {
    if (saving) return;
    setSaving(true);
    setMessage(null);
    try {
      const res = await consumptionKitService.remove(k.id);
      setMessage({ type: 'success', text: t(res.data?.deleted ? 'inventory:kits.deleted' : 'inventory:kits.deactivated') });
      await load();
    } catch (err: any) {
      setMessage({ type: 'error', text: t(errorKey(err?.response?.data?.code)) });
    } finally {
      setSaving(false);
    }
  };

  const consume = async () => {
    if (!consuming || saving) return;
    const quantity = Number(consuming.quantity);
    if (!Number.isFinite(quantity) || quantity <= 0) {
      setMessage({ type: 'error', text: t('inventory:kits.errors.invalidQuantity') });
      return;
    }
    setSaving(true);
    setMessage(null);
    try {
      await consumptionKitService.consume(consuming.kit.id, { kitQuantity: quantity, insufficientStockMode: 'block' }, consuming.key);
      setConsuming(null);
      setMessage({ type: 'success', text: t('inventory:kits.consumed', { name: consuming.kit.name, quantity }) });
    } catch (err: any) {
      setConsuming(null);
      setMessage({ type: 'error', text: t(errorKey(err?.response?.data?.code)) });
    } finally {
      setSaving(false);
    }
  };

  if (moduleDisabled) return <ModuleNotEntitled />;

  const setLine = (i: number, patch: Partial<Draft['lines'][number]>) =>
    setDraft((d) => (d ? { ...d, lines: d.lines.map((l, idx) => (idx === i ? { ...l, ...patch } : l)) } : d));

  return (
    <div className="space-y-6" data-testid="kits-page">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 bg-blue-100 dark:bg-blue-900 rounded-xl flex items-center justify-center">
            <Boxes size={20} className="text-blue-600 dark:text-blue-400" />
          </div>
          <div>
            <h1 className="text-xl font-bold text-gray-900 dark:text-white">{t('inventory:kits.title')}</h1>
            <p className="text-sm text-gray-500 dark:text-gray-400">{t('inventory:kits.subtitle')}</p>
          </div>
        </div>
        {canManage && (
          <button type="button" className="btn-primary inline-flex items-center gap-1.5" onClick={() => void openEditor(blankDraft())} data-testid="kit-add">
            <Plus size={16} />{t('inventory:kits.add')}
          </button>
        )}
      </div>

      {message && <p className={`text-sm ${message.type === 'error' ? 'text-red-600' : 'text-green-600'}`} data-testid="kits-message">{message.text}</p>}

      <div className="card p-6">
        {loading && kits.length === 0 ? (
          <div className="flex items-center gap-2 text-sm text-gray-500"><Loader2 className="animate-spin" size={16} />{t('common:loading')}</div>
        ) : kits.length === 0 ? (
          <p className="text-sm text-gray-500 dark:text-gray-400" data-testid="kits-empty">{t('inventory:kits.empty')}</p>
        ) : (
          <div className="divide-y divide-gray-100 dark:divide-gray-700 rounded-xl border border-gray-200 dark:border-gray-700">
            {kits.map((k) => (
              <div key={k.id} className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:justify-between" data-testid={`kit-row-${k.id}`}>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-gray-900 dark:text-white">{k.name}</span>
                    {!k.isActive && <Badge tone="gray">{t('inventory:kits.inactive')}</Badge>}
                    {k.externalKey && <span className="text-xs text-gray-400">{k.externalKey}</span>}
                  </div>
                  <p className="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
                    {k.lines.map((l) => `${l.itemName ?? l.itemId} × ${l.quantity}${l.unit ? ` ${l.unit}` : ''}`).join(' · ')}
                  </p>
                </div>
                <div className="flex shrink-0 gap-2">
                  {canConsume && k.isActive && (
                    <button type="button" className="rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-semibold text-gray-600 hover:bg-gray-50" disabled={saving}
                      onClick={() => setConsuming({ kit: k, quantity: '1', key: crypto.randomUUID() })} data-testid={`kit-consume-${k.id}`}>
                      {t('inventory:kits.consume')}
                    </button>
                  )}
                  {canManage && (
                    <>
                      <button type="button" className="rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-semibold text-gray-600 hover:bg-gray-50" disabled={saving}
                        onClick={() => void editKit(k)} data-testid={`kit-edit-${k.id}`}>{t('inventory:kits.edit')}</button>
                      {k.isActive && (
                        <button type="button" className="rounded-lg border border-gray-200 px-3 py-1.5 text-xs font-semibold text-gray-600 hover:bg-gray-50" disabled={saving}
                          onClick={() => void deactivate(k)} data-testid={`kit-deactivate-${k.id}`}>{t('inventory:kits.deactivate')}</button>
                      )}
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      <Modal open={!!draft} onClose={() => setDraft(null)} closeLabel={t('common:close')} title={draft?.id ? t('inventory:kits.editTitle') : t('inventory:kits.add')}
        footer={<><Button variant="secondary" onClick={() => setDraft(null)}>{t('inventory:kits.cancel')}</Button><Button loading={saving} onClick={() => void save()} data-testid="kit-save">{t('inventory:kits.save')}</Button></>}>
        {draft && (
          <div className="space-y-4">
            <div className="space-y-1">
              <label htmlFor="kit-name" className="text-xs font-semibold text-gray-600 dark:text-gray-300">{t('inventory:kits.nameLabel')}</label>
              <input id="kit-name" className="input-field" value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            </div>
            <div className="space-y-1">
              <label htmlFor="kit-key" className="text-xs font-semibold text-gray-600 dark:text-gray-300">{t('inventory:kits.externalKeyLabel')}</label>
              <input id="kit-key" className="input-field" value={draft.externalKey} onChange={(e) => setDraft({ ...draft, externalKey: e.target.value })} />
              <p className="text-xs text-gray-400">{t('inventory:kits.externalKeyHint')}</p>
            </div>
            <div className="space-y-2">
              <p className="text-xs font-semibold text-gray-600 dark:text-gray-300">{t('inventory:kits.linesLabel')}</p>
              {draft.lines.map((l, i) => (
                <div key={i} className="flex items-center gap-2">
                  <select aria-label={t('inventory:kits.itemLabel')} className="input-field flex-1" value={l.itemId} onChange={(e) => setLine(i, { itemId: e.target.value })}>
                    <option value="">{t('inventory:kits.selectItem')}</option>
                    {items.map((it) => <option key={it.id} value={it.id}>{it.name}{it.unit ? ` (${it.unit})` : ''}</option>)}
                  </select>
                  <input aria-label={t('inventory:kits.quantityLabel')} type="number" min="0" step="any" className="input-field w-28" value={l.quantity} onChange={(e) => setLine(i, { quantity: e.target.value })} />
                  <button type="button" aria-label={t('inventory:kits.removeLine')} className="p-2 text-gray-400 hover:text-red-600 disabled:opacity-40" disabled={draft.lines.length <= 1}
                    onClick={() => setDraft({ ...draft, lines: draft.lines.filter((_, idx) => idx !== i) })}><Trash2 size={16} /></button>
                </div>
              ))}
              <button type="button" className="text-xs font-semibold text-primary-600" onClick={() => setDraft({ ...draft, lines: [...draft.lines, { itemId: '', quantity: '1' }] })}>
                + {t('inventory:kits.addLine')}
              </button>
            </div>
            <label className="flex items-center gap-2 text-sm text-gray-700 dark:text-gray-200">
              <input type="checkbox" checked={draft.isActive} onChange={(e) => setDraft({ ...draft, isActive: e.target.checked })} className="h-4 w-4 rounded border-gray-300" />
              {t('inventory:kits.activeLabel')}
            </label>
          </div>
        )}
      </Modal>

      <Modal open={!!consuming} onClose={() => setConsuming(null)} closeLabel={t('common:close')} title={t('inventory:kits.consumeTitle')}
        footer={<><Button variant="secondary" onClick={() => setConsuming(null)}>{t('inventory:kits.cancel')}</Button><Button loading={saving} onClick={() => void consume()} data-testid="kit-consume-confirm">{t('inventory:kits.consumeConfirm')}</Button></>}>
        {consuming && (
          <div className="space-y-3 text-sm text-gray-700 dark:text-gray-200">
            <p>{t('inventory:kits.consumeBody', { name: consuming.kit.name })}</p>
            <ul className="list-disc pl-5 text-xs text-gray-500 dark:text-gray-400">
              {consuming.kit.lines.map((l) => <li key={l.itemId}>{l.itemName ?? l.itemId} × {l.quantity}{l.unit ? ` ${l.unit}` : ''}</li>)}
            </ul>
            <div className="space-y-1">
              <label htmlFor="kit-consume-qty" className="text-xs font-semibold text-gray-600 dark:text-gray-300">{t('inventory:kits.kitQuantityLabel')}</label>
              <input id="kit-consume-qty" type="number" min="0" step="any" className="input-field w-32" value={consuming.quantity} onChange={(e) => setConsuming({ ...consuming, quantity: e.target.value })} />
            </div>
            <p className="text-xs text-amber-600">{t('inventory:kits.consumeWarning')}</p>
          </div>
        )}
      </Modal>
    </div>
  );
}
