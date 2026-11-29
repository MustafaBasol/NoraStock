import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus } from 'lucide-react';
import type { StockRoleName } from '@norastock/contracts';
import { api } from '../../lib/api';
import { useSession } from '../../context/SessionContext';
import { AdminOnly } from '../../components/platform/AdminOnly';
import { Alert, Badge, Button, Card, CopyField, EmptyState, Modal, PageHeader, PageLoading, SelectField, TableWrap, TextField, tdCls, thCls, toList, useLoad } from '../../components/platform/ui';
import { errorMessage } from '../../components/platform/errors';
import { ORG_WIDE_ROLES, grantableRoles } from '../../components/platform/roles';
import type { SiteRow } from './Sites';

type ApiKeyRow = { id: string; name: string; role: StockRoleName; keyPrefix?: string; prefix?: string; siteIds?: string[]; expiresAt?: string | null; lastUsedAt?: string | null; revokedAt?: string | null; createdAt?: string };

function ApiKeysInner() {
  const { t } = useTranslation(['settings']);
  const { organization, membershipRole, hasFeature } = useSession();
  const orgId = organization!.id;
  const enabled = hasFeature('api.access');
  const roles = grantableRoles(membershipRole).filter((r) => !ORG_WIDE_ROLES.has(r));
  const list = useLoad(() => (enabled ? api.get(`/organizations/${orgId}/api-keys`).then((r) => toList<ApiKeyRow>(r.data, 'apiKeys')) : Promise.resolve([] as ApiKeyRow[])), [orgId, enabled]);
  const sites = useLoad(() => api.get(`/organizations/${orgId}/sites`).then((r) => toList<SiteRow>(r.data, 'sites').filter((s) => s.isActive)), [orgId]);
  const [form, setForm] = useState<{ name: string; role: StockRoleName; siteIds: string[]; expiresAt: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [secret, setSecret] = useState<{ name: string; key: string } | null>(null);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    if (!form) return;
    setBusy(true); setError(null);
    try {
      const { data } = await api.post<{ apiKey: ApiKeyRow; plaintextKey: string }>(`/organizations/${orgId}/api-keys`, {
        name: form.name.trim(), role: form.role, siteIds: form.siteIds, ...(form.expiresAt ? { expiresAt: new Date(`${form.expiresAt}T23:59:59`).toISOString() } : {}),
      });
      setSecret({ name: form.name.trim(), key: data.plaintextKey });
      setForm(null);
      await list.reload();
    } catch (err) { setError(errorMessage(t, err)); } finally { setBusy(false); }
  };

  const revoke = async (id: string) => {
    try { await api.delete(`/organizations/${orgId}/api-keys/${id}`); await list.reload(); } catch (err) { setError(errorMessage(t, err)); }
  };

  const rows = list.data ?? [];
  return (
    <>
      <PageHeader title={t('settings:apiKeys.title')} description={t('settings:apiKeys.description')}
        actions={<Button disabled={!enabled || !roles.length} onClick={() => { setError(null); setForm({ name: '', role: roles.includes('VIEWER') ? 'VIEWER' : roles[0]!, siteIds: [], expiresAt: '' }); }}><Plus size={16} aria-hidden />{t('settings:apiKeys.create')}</Button>} />
      {!enabled && <Alert kind="warning" className="mb-6">{t('settings:apiKeys.disabled')}</Alert>}
      {secret && (
        <Alert kind="success" className="mb-6">
          <div className="space-y-3">
            <p className="font-medium">{t('settings:apiKeys.createdTitle', { name: secret.name })}</p>
            <p>{t('settings:apiKeys.createdHint')}</p>
            <CopyField label={t('settings:apiKeys.secret')} value={secret.key} copyLabel={t('settings:copy')} copiedLabel={t('settings:copied')} />
            <Button variant="secondary" onClick={() => setSecret(null)}>{t('settings:apiKeys.savedIt')}</Button>
          </div>
        </Alert>
      )}
      {error && !form && <Alert className="mb-4">{error}</Alert>}
      <Card flush>
        {!enabled ? <EmptyState title={t('settings:apiKeys.disabledTitle')} description={t('settings:apiKeys.disabled')} /> : list.loading ? <PageLoading label={t('settings:loading')} /> : list.error ? <div className="p-5"><Alert>{errorMessage(t, list.error)}</Alert></div> : !rows.length ? (
          <EmptyState title={t('settings:apiKeys.empty')} description={t('settings:apiKeys.emptyHint')} />
        ) : (
          <TableWrap>
            <thead><tr><th className={thCls}>{t('settings:apiKeys.name')}</th><th className={thCls}>{t('settings:members.role')}</th><th className={thCls}>{t('settings:apiKeys.lastUsed')}</th><th className={thCls}>{t('settings:status')}</th><th className={thCls}><span className="sr-only">{t('settings:actions')}</span></th></tr></thead>
            <tbody className="divide-y divide-gray-100">
              {rows.map((k) => (
                <tr key={k.id}>
                  <td className={tdCls}><div className="font-medium text-gray-900">{k.name}</div>{(k.keyPrefix ?? k.prefix) && <div className="font-mono text-xs text-gray-500">{k.keyPrefix ?? k.prefix}…</div>}</td>
                  <td className={tdCls}>{t(`settings:roles.${k.role}`)}</td>
                  <td className={tdCls}>{k.lastUsedAt ? new Date(k.lastUsedAt).toLocaleString() : t('settings:apiKeys.never')}</td>
                  <td className={tdCls}>{k.revokedAt ? <Badge tone="gray">{t('settings:apiKeys.revoked')}</Badge> : k.expiresAt && new Date(k.expiresAt) < new Date() ? <Badge tone="red">{t('settings:apiKeys.expired')}</Badge> : <Badge tone="green">{t('settings:sites.active')}</Badge>}</td>
                  <td className={`${tdCls} text-right`}>{!k.revokedAt && <Button variant="ghost" className="!text-red-600" onClick={() => void revoke(k.id)}>{t('settings:apiKeys.revoke')}</Button>}</td>
                </tr>
              ))}
            </tbody>
          </TableWrap>
        )}
      </Card>
      <Modal open={!!form} onClose={() => setForm(null)} closeLabel={t('settings:close')} title={t('settings:apiKeys.create')}
        footer={<><Button variant="secondary" onClick={() => setForm(null)}>{t('settings:cancel')}</Button><Button type="submit" form="apikey-form" loading={busy} disabled={!form?.name.trim() || !form?.siteIds.length}>{t('settings:apiKeys.createAction')}</Button></>}>
        {form && (
          <form id="apikey-form" onSubmit={create} className="space-y-4" noValidate>
            {error && <Alert>{error}</Alert>}
            <TextField label={t('settings:apiKeys.name')} required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            <SelectField label={t('settings:members.role')} value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as StockRoleName })}>
              {roles.map((r) => <option key={r} value={r}>{t(`settings:roles.${r}`)}</option>)}
            </SelectField>
            <fieldset className="space-y-1.5"><legend className="mb-1 text-sm font-medium text-gray-700">{t('settings:invitations.sites')}</legend>
              {(sites.data ?? []).map((s) => (
                <label key={s.id} className="flex items-center gap-2 text-sm text-gray-700">
                  <input type="checkbox" checked={form.siteIds.includes(s.id)} onChange={(e) => setForm({ ...form, siteIds: e.target.checked ? [...form.siteIds, s.id] : form.siteIds.filter((x) => x !== s.id) })} className="h-4 w-4 rounded border-gray-300 text-primary-600" />{s.name}
                </label>
              ))}
            </fieldset>
            <TextField label={t('settings:apiKeys.expiresAt')} type="date" value={form.expiresAt} onChange={(e) => setForm({ ...form, expiresAt: e.target.value })} hint={t('settings:apiKeys.expiresHint')} />
          </form>
        )}
      </Modal>
    </>
  );
}

export default function ApiKeys() { return <AdminOnly><ApiKeysInner /></AdminOnly>; }
