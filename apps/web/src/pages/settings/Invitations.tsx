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

type Invitation = { id: string; email: string; role: StockRoleName; allSites?: boolean; siteIds?: string[]; expiresAt?: string | null; createdAt?: string; status?: string; acceptedAt?: string | null };

export const absoluteUrl = (u: string) => (u.startsWith('/') ? `${window.location.origin}${u}` : u);

function InvitationsInner() {
  const { t } = useTranslation(['settings', 'auth']);
  const { organization, membershipRole } = useSession();
  const orgId = organization!.id;
  const roles = grantableRoles(membershipRole);
  const list = useLoad(() => api.get(`/organizations/${orgId}/invitations`).then((r) => toList<Invitation>(r.data, 'invitations')), [orgId]);
  const sites = useLoad(() => api.get(`/organizations/${orgId}/sites`).then((r) => toList<SiteRow>(r.data, 'sites').filter((s) => s.isActive)), [orgId]);
  const [form, setForm] = useState<{ email: string; role: StockRoleName; allSites: boolean; siteIds: string[] } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ email: string; url: string | null } | null>(null);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    if (!form) return;
    setBusy(true); setError(null);
    const allSites = ORG_WIDE_ROLES.has(form.role) || form.allSites;
    try {
      const { data } = await api.post<{ invitation: Invitation; acceptUrl?: string }>(`/organizations/${orgId}/invitations`, { email: form.email.trim(), role: form.role, allSites, siteIds: allSites ? [] : form.siteIds });
      setCreated({ email: form.email.trim(), url: data.acceptUrl ? absoluteUrl(data.acceptUrl) : null });
      setForm(null);
      await list.reload();
    } catch (err) { setError(errorMessage(t, err)); } finally { setBusy(false); }
  };

  const revoke = async (id: string) => {
    try { await api.delete(`/organizations/${orgId}/invitations/${id}`); await list.reload(); } catch (err) { setError(errorMessage(t, err)); }
  };

  const orgWide = form ? ORG_WIDE_ROLES.has(form.role) : false;
  const rows = list.data ?? [];
  return (
    <>
      <PageHeader title={t('settings:invitations.title')} description={t('settings:invitations.description')}
        actions={<Button disabled={!roles.length} onClick={() => { setError(null); setForm({ email: '', role: roles.includes('VIEWER') ? 'VIEWER' : roles[0]!, allSites: true, siteIds: [] }); }}><Plus size={16} aria-hidden />{t('settings:invitations.invite')}</Button>} />
      {created && (
        <Alert kind="success" className="mb-6">
          <div className="space-y-3">
            <p className="font-medium">{t('settings:invitations.createdTitle', { email: created.email })}</p>
            {created.url ? (
              <>
                <p>{t('settings:invitations.createdHint')}</p>
                <CopyField label={t('settings:invitations.acceptLink')} value={created.url} copyLabel={t('settings:copy')} copiedLabel={t('settings:copied')} />
              </>
            ) : (
              <p>{t('settings:invitations.createdMailSent')}</p>
            )}
            <Button variant="secondary" onClick={() => setCreated(null)}>{t('settings:invitations.dismiss')}</Button>
          </div>
        </Alert>
      )}
      {error && !form && <Alert className="mb-4">{error}</Alert>}
      <Card flush>
        {list.loading ? <PageLoading label={t('settings:loading')} /> : list.error ? <div className="p-5"><Alert>{errorMessage(t, list.error)}</Alert></div> : !rows.length ? (
          <EmptyState title={t('settings:invitations.empty')} description={t('settings:invitations.emptyHint')} />
        ) : (
          <TableWrap>
            <thead><tr><th className={thCls}>{t('auth:fields.email')}</th><th className={thCls}>{t('settings:members.role')}</th><th className={thCls}>{t('settings:invitations.expires')}</th><th className={thCls}><span className="sr-only">{t('settings:actions')}</span></th></tr></thead>
            <tbody className="divide-y divide-gray-100">
              {rows.map((i) => (
                <tr key={i.id}>
                  <td className={`${tdCls} font-medium text-gray-900`}>{i.email}</td>
                  <td className={tdCls}>{t(`settings:roles.${i.role}`)}</td>
                  <td className={tdCls}>{i.acceptedAt ? <Badge tone="green">{t('settings:invitations.accepted')}</Badge> : i.expiresAt ? new Date(i.expiresAt).toLocaleDateString() : '—'}</td>
                  <td className={`${tdCls} text-right`}>{!i.acceptedAt && <Button variant="ghost" className="!text-red-600" onClick={() => void revoke(i.id)}>{t('settings:invitations.revoke')}</Button>}</td>
                </tr>
              ))}
            </tbody>
          </TableWrap>
        )}
      </Card>
      <Modal open={!!form} onClose={() => setForm(null)} closeLabel={t('settings:close')} title={t('settings:invitations.invite')}
        footer={<><Button variant="secondary" onClick={() => setForm(null)}>{t('settings:cancel')}</Button><Button type="submit" form="invite-form" loading={busy} disabled={!form?.email.trim() || (!orgWide && !form?.allSites && !form?.siteIds.length)}>{t('settings:invitations.create')}</Button></>}>
        {form && (
          <form id="invite-form" onSubmit={create} className="space-y-4" noValidate>
            {error && <Alert>{error}</Alert>}
            <Alert kind="info">{t('settings:invitations.noEmailNote')}</Alert>
            <TextField label={t('auth:fields.email')} type="email" required value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} />
            <SelectField label={t('settings:members.role')} value={form.role} onChange={(e) => setForm({ ...form, role: e.target.value as StockRoleName })}>
              {roles.map((r) => <option key={r} value={r}>{t(`settings:roles.${r}`)}</option>)}
            </SelectField>
            {!orgWide && (
              <>
                <label className="flex items-center gap-2 text-sm text-gray-700"><input type="checkbox" checked={form.allSites} onChange={(e) => setForm({ ...form, allSites: e.target.checked })} className="h-4 w-4 rounded border-gray-300 text-primary-600" />{t('settings:members.allSitesToggle')}</label>
                {!form.allSites && (
                  <fieldset className="space-y-1.5"><legend className="mb-1 text-sm font-medium text-gray-700">{t('settings:invitations.sites')}</legend>
                    {(sites.data ?? []).map((s) => (
                      <label key={s.id} className="flex items-center gap-2 text-sm text-gray-700">
                        <input type="checkbox" checked={form.siteIds.includes(s.id)} onChange={(e) => setForm({ ...form, siteIds: e.target.checked ? [...form.siteIds, s.id] : form.siteIds.filter((x) => x !== s.id) })} className="h-4 w-4 rounded border-gray-300 text-primary-600" />{s.name}
                      </label>
                    ))}
                  </fieldset>
                )}
              </>
            )}
          </form>
        )}
      </Modal>
    </>
  );
}

export default function Invitations() { return <AdminOnly><InvitationsInner /></AdminOnly>; }
