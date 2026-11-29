import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Search } from 'lucide-react';
import { api } from '../../lib/api';
import { AdminOnly } from '../../components/platform/AdminOnly';
import { Alert, Badge, Button, Card, EmptyState, Modal, PageHeader, PageLoading, SelectField, TableWrap, TextField, tdCls, thCls, toList, useLoad } from '../../components/platform/ui';
import { errorMessage } from '../../components/platform/errors';
import { FEATURE_KEYS } from '../settings/Organization';

export const PLAN_STATUSES = ['TRIALING', 'ACTIVE', 'PAST_DUE', 'CANCELED'] as const;
export const ORG_STATUSES = ['ACTIVE', 'SUSPENDED', 'CLOSED'] as const;

export type PlatformOrg = {
  id: string; name: string; slug?: string; status: string; industry?: string; createdAt?: string; memberCount?: number;
  subscription?: { planCode: string; status: string } | null;
  entitlements?: Array<{ featureKey: string; enabled: boolean }> | Record<string, boolean>;
};

/** Normalize the entitlement payload (array of rows or a feature→boolean map). */
export function entitlementMap(e: PlatformOrg['entitlements']): Record<string, boolean> {
  if (!e) return {};
  if (Array.isArray(e)) return Object.fromEntries(e.map((x) => [x.featureKey, x.enabled]));
  return e;
}

function Inner() {
  const { t } = useTranslation(['platform', 'settings']);
  const [q, setQ] = useState('');
  const [query, setQuery] = useState('');
  const { data, loading, error, reload } = useLoad(() => api.get('/platform/organizations', { params: query ? { q: query } : undefined }).then((r) => toList<PlatformOrg>(r.data, 'organizations')), [query]);
  const [sel, setSel] = useState<PlatformOrg | null>(null);
  const [plan, setPlan] = useState({ planCode: '', status: 'ACTIVE' });
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const open = (o: PlatformOrg) => { setErr(null); setSel(o); setPlan({ planCode: o.subscription?.planCode ?? '', status: o.subscription?.status ?? 'ACTIVE' }); };
  const run = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key); setErr(null);
    try { await fn(); await reload(); } catch (e) { setErr(errorMessage(t, e)); } finally { setBusy(null); }
  };
  // keep the open modal in sync with refreshed data
  const current = sel ? (data ?? []).find((o) => o.id === sel.id) ?? sel : null;
  const ent = current ? entitlementMap(current.entitlements) : {};

  const search = (e: FormEvent) => { e.preventDefault(); setQuery(q.trim()); };
  const rows = data ?? [];
  return (
    <div className="mx-auto w-full max-w-6xl p-4 sm:p-6">
      <PageHeader title={t('platform:orgs.title')} description={t('platform:orgs.description')} actions={<Link to="/platform/integrations" className="text-sm font-semibold text-primary-600 hover:underline">{t('platform:integrations.title')}</Link>} />
      <form onSubmit={search} role="search" className="mb-4 flex gap-2">
        <div className="flex-1"><TextField label={t('platform:orgs.search')} type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('platform:orgs.searchPlaceholder')} /></div>
        <div className="self-end"><Button type="submit" variant="secondary"><Search size={16} aria-hidden />{t('platform:orgs.searchAction')}</Button></div>
      </form>
      {error != null && <Alert className="mb-4">{errorMessage(t, error)}</Alert>}
      <Card flush>
        {loading && !data ? <PageLoading label={t('settings:loading')} /> : !rows.length ? <EmptyState title={t('platform:orgs.empty')} /> : (
          <TableWrap>
            <thead><tr><th className={thCls}>{t('platform:orgs.organization')}</th><th className={thCls}>{t('settings:status')}</th><th className={thCls}>{t('platform:orgs.plan')}</th><th className={thCls}>{t('platform:orgs.created')}</th><th className={thCls}><span className="sr-only">{t('settings:actions')}</span></th></tr></thead>
            <tbody className="divide-y divide-gray-100">
              {rows.map((o) => (
                <tr key={o.id}>
                  <td className={tdCls}><div className="font-medium text-gray-900">{o.name}</div><div className="text-xs text-gray-500">{o.slug ?? o.id}</div></td>
                  <td className={tdCls}><Badge tone={o.status === 'ACTIVE' ? 'green' : o.status === 'SUSPENDED' ? 'amber' : 'gray'}>{t(`platform:orgStatus.${o.status}`, { defaultValue: o.status })}</Badge></td>
                  <td className={tdCls}>{o.subscription ? `${o.subscription.planCode} · ${t(`platform:planStatus.${o.subscription.status}`, { defaultValue: o.subscription.status })}` : '—'}</td>
                  <td className={tdCls}>{o.createdAt ? new Date(o.createdAt).toLocaleDateString() : '—'}</td>
                  <td className={`${tdCls} text-right`}><Button variant="ghost" onClick={() => open(o)}>{t('platform:orgs.manage')}</Button></td>
                </tr>
              ))}
            </tbody>
          </TableWrap>
        )}
      </Card>

      <Modal open={!!current} onClose={() => setSel(null)} closeLabel={t('settings:close')} title={current?.name ?? ''}>
        {current && (
          <div className="space-y-6">
            {err && <Alert>{err}</Alert>}
            <section aria-labelledby="po-status" className="space-y-2">
              <h3 id="po-status" className="text-sm font-semibold text-gray-900">{t('platform:orgs.statusSection')}</h3>
              <div className="flex flex-wrap gap-2">
                {ORG_STATUSES.filter((s) => s !== 'CLOSED').map((s) => (
                  <Button key={s} variant={current.status === s ? 'primary' : 'secondary'} aria-pressed={current.status === s} loading={busy === `st-${s}`} disabled={current.status === s || current.status === 'CLOSED'}
                    onClick={() => void run(`st-${s}`, () => api.patch(`/platform/organizations/${current.id}/status`, { status: s }))}>{t(`platform:orgStatus.${s}`)}</Button>
                ))}
              </div>
            </section>
            <section aria-labelledby="po-plan" className="space-y-3">
              <h3 id="po-plan" className="text-sm font-semibold text-gray-900">{t('platform:orgs.planSection')}</h3>
              <div className="grid gap-3 sm:grid-cols-2">
                <TextField label={t('platform:orgs.planCode')} value={plan.planCode} onChange={(e) => setPlan({ ...plan, planCode: e.target.value })} />
                <SelectField label={t('settings:status')} value={plan.status} onChange={(e) => setPlan({ ...plan, status: e.target.value })}>
                  {PLAN_STATUSES.map((s) => <option key={s} value={s}>{t(`platform:planStatus.${s}`)}</option>)}
                </SelectField>
              </div>
              <Button loading={busy === 'plan'} disabled={!plan.planCode.trim()} onClick={() => void run('plan', () => api.put(`/platform/organizations/${current.id}/subscription`, { planCode: plan.planCode.trim(), status: plan.status }))}>{t('settings:save')}</Button>
            </section>
            <section aria-labelledby="po-ent" className="space-y-2">
              <h3 id="po-ent" className="text-sm font-semibold text-gray-900">{t('platform:orgs.entitlements')}</h3>
              <ul className="divide-y divide-gray-100">
                {FEATURE_KEYS.map((f) => (
                  <li key={f} className="flex items-center justify-between gap-3 py-2 text-sm">
                    <label htmlFor={`ent-${f}`} className="text-gray-700">{t(`settings:features.${f}.name`)}</label>
                    <input id={`ent-${f}`} type="checkbox" role="switch" checked={ent[f] === true} disabled={busy === `ent-${f}`} className="h-4 w-4 rounded border-gray-300 text-primary-600"
                      onChange={(e) => void run(`ent-${f}`, () => api.put(`/platform/organizations/${current.id}/entitlements/${encodeURIComponent(f)}`, { enabled: e.target.checked }))} />
                  </li>
                ))}
              </ul>
            </section>
          </div>
        )}
      </Modal>
    </div>
  );
}

export default function PlatformOrganizations() { return <AdminOnly platform><Inner /></AdminOnly>; }
