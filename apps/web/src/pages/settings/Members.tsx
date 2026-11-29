import { useMemo, useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { StockRoleName } from '@norastock/contracts';
import { api } from '../../lib/api';
import { useSession } from '../../context/SessionContext';
import { AdminOnly } from '../../components/platform/AdminOnly';
import { Alert, Badge, Button, Card, EmptyState, Modal, PageHeader, PageLoading, SelectField, TableWrap, tdCls, thCls, toList, useLoad } from '../../components/platform/ui';
import { errorMessage } from '../../components/platform/errors';
import { ORG_WIDE_ROLES, canManageMember, grantableRoles } from '../../components/platform/roles';
import type { SiteRow } from './Sites';

export type Member = {
  membershipId: string; userId: string; name: string; email: string; role: StockRoleName; allSites: boolean;
  status: string; sites: Array<{ siteId: string; role: StockRoleName }>; federated: boolean;
};

type Draft = { member: Member; role: StockRoleName; allSites: boolean; status: string; siteRoles: Record<string, StockRoleName | ''> };

function MembersInner() {
  const { t } = useTranslation(['settings']);
  const { organization, membershipRole, user } = useSession();
  const orgId = organization!.id;
  const members = useLoad(() => api.get(`/organizations/${orgId}/members`).then((r) => toList<Member>(r.data, 'members')), [orgId]);
  const sites = useLoad(() => api.get(`/organizations/${orgId}/sites`).then((r) => toList<SiteRow>(r.data, 'sites').filter((s) => s.isActive)), [orgId]);
  const roles = useMemo(() => grantableRoles(membershipRole), [membershipRole]);
  const siteRoleOptions = roles.filter((r) => !ORG_WIDE_ROLES.has(r));
  const [draft, setDraft] = useState<Draft | null>(null);
  const [removing, setRemoving] = useState<Member | null>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const open = (m: Member) => {
    setFormError(null);
    setDraft({ member: m, role: m.role, allSites: m.allSites, status: m.status, siteRoles: Object.fromEntries(m.sites.map((s) => [s.siteId, s.role])) });
  };

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!draft) return;
    setBusy(true); setFormError(null);
    const orgWide = ORG_WIDE_ROLES.has(draft.role);
    const allSites = orgWide || draft.allSites;
    const body: Record<string, unknown> = { role: draft.role, allSites, status: draft.status };
    if (!allSites) body.sites = Object.entries(draft.siteRoles).filter(([, r]) => r).map(([siteId, role]) => ({ siteId, role }));
    try {
      await api.patch(`/organizations/${orgId}/members/${draft.member.membershipId}`, body);
      setDraft(null);
      await members.reload();
    } catch (err) { setFormError(errorMessage(t, err)); } finally { setBusy(false); }
  };

  const remove = async () => {
    if (!removing) return;
    setBusy(true); setFormError(null);
    try {
      await api.delete(`/organizations/${orgId}/members/${removing.membershipId}`);
      setRemoving(null);
      await members.reload();
    } catch (err) { setFormError(errorMessage(t, err)); } finally { setBusy(false); }
  };

  const list = members.data ?? [];
  const orgWide = draft ? ORG_WIDE_ROLES.has(draft.role) : false;
  const editorRoles = draft && !roles.includes(draft.role) ? [draft.role, ...roles] : roles;

  return (
    <>
      <PageHeader title={t('settings:members.title')} description={t('settings:members.description')} />
      <Card flush>
        {members.loading ? <PageLoading label={t('settings:loading')} /> : members.error ? <div className="p-5"><Alert>{errorMessage(t, members.error)}</Alert></div> : !list.length ? (
          <EmptyState title={t('settings:members.empty')} />
        ) : (
          <TableWrap>
            <thead><tr>
              <th className={thCls}>{t('settings:members.member')}</th><th className={thCls}>{t('settings:members.role')}</th>
              <th className={thCls}>{t('settings:members.access')}</th><th className={thCls}>{t('settings:status')}</th>
              <th className={thCls}><span className="sr-only">{t('settings:actions')}</span></th>
            </tr></thead>
            <tbody className="divide-y divide-gray-100">
              {list.map((m) => {
                const manageable = canManageMember(membershipRole, m.role, m.federated) && m.userId !== user?.id;
                return (
                  <tr key={m.membershipId}>
                    <td className={tdCls}>
                      <div className="font-medium text-gray-900">{m.name} {m.userId === user?.id && <span className="font-normal text-gray-400">({t('settings:members.you')})</span>}</div>
                      <div className="text-xs text-gray-500">{m.email}</div>
                    </td>
                    <td className={tdCls}>
                      <span>{t(`settings:roles.${m.role}`)}</span>{' '}
                      {m.federated && <Badge tone="teal">{t('settings:members.federated')}</Badge>}
                    </td>
                    <td className={tdCls}>{m.allSites ? t('settings:members.allSites') : t('settings:members.siteCount', { count: m.sites.length })}</td>
                    <td className={tdCls}><Badge tone={m.status === 'ACTIVE' ? 'green' : 'amber'}>{t(`settings:memberStatus.${m.status}`, { defaultValue: m.status })}</Badge></td>
                    <td className={`${tdCls} text-right`}>
                      {m.federated ? <span className="text-xs text-gray-400">{t('settings:members.federatedReadOnly')}</span> : manageable ? (
                        <span className="inline-flex gap-1">
                          <Button variant="ghost" onClick={() => open(m)}>{t('settings:edit')}</Button>
                          <Button variant="ghost" className="!text-red-600" onClick={() => { setFormError(null); setRemoving(m); }}>{t('settings:remove')}</Button>
                        </span>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </TableWrap>
        )}
      </Card>

      <Modal open={!!draft} onClose={() => setDraft(null)} closeLabel={t('settings:close')} title={t('settings:members.editTitle', { name: draft?.member.name ?? '' })}
        footer={<><Button variant="secondary" onClick={() => setDraft(null)}>{t('settings:cancel')}</Button><Button type="submit" form="member-form" loading={busy}>{t('settings:save')}</Button></>}>
        {draft && (
          <form id="member-form" onSubmit={save} className="space-y-4" noValidate>
            {formError && <Alert>{formError}</Alert>}
            <SelectField label={t('settings:members.role')} value={draft.role} onChange={(e) => setDraft({ ...draft, role: e.target.value as StockRoleName })}>
              {editorRoles.map((r) => <option key={r} value={r}>{t(`settings:roles.${r}`)}</option>)}
            </SelectField>
            <SelectField label={t('settings:status')} value={draft.status} onChange={(e) => setDraft({ ...draft, status: e.target.value })}>
              <option value="ACTIVE">{t('settings:memberStatus.ACTIVE')}</option>
              <option value="SUSPENDED">{t('settings:memberStatus.SUSPENDED')}</option>
            </SelectField>
            {orgWide ? (
              <p className="text-sm text-gray-500">{t('settings:members.orgWideNote')}</p>
            ) : (
              <>
                <label className="flex items-center gap-2 text-sm text-gray-700">
                  <input type="checkbox" checked={draft.allSites} onChange={(e) => setDraft({ ...draft, allSites: e.target.checked })} className="h-4 w-4 rounded border-gray-300 text-primary-600" />
                  {t('settings:members.allSitesToggle')}
                </label>
                {!draft.allSites && (
                  <fieldset className="space-y-2">
                    <legend className="mb-1 text-sm font-medium text-gray-700">{t('settings:members.siteRoles')}</legend>
                    {sites.loading ? <PageLoading label={t('settings:loading')} /> : (sites.data ?? []).map((s) => (
                      <div key={s.id} className="flex items-center justify-between gap-3">
                        <label htmlFor={`sr-${s.id}`} className="min-w-0 truncate text-sm text-gray-700">{s.name}</label>
                        <select id={`sr-${s.id}`} value={draft.siteRoles[s.id] ?? ''} onChange={(e) => setDraft({ ...draft, siteRoles: { ...draft.siteRoles, [s.id]: e.target.value as StockRoleName | '' } })}
                          className="rounded-xl border border-gray-200 bg-white px-3 py-2 text-sm focus:border-primary-500 focus:outline-none focus:ring-2 focus:ring-primary-500/30">
                          <option value="">{t('settings:members.noAccess')}</option>
                          {siteRoleOptions.map((r) => <option key={r} value={r}>{t(`settings:roles.${r}`)}</option>)}
                        </select>
                      </div>
                    ))}
                  </fieldset>
                )}
              </>
            )}
          </form>
        )}
      </Modal>

      <Modal open={!!removing} onClose={() => setRemoving(null)} closeLabel={t('settings:close')} title={t('settings:members.removeTitle')}
        footer={<><Button variant="secondary" onClick={() => setRemoving(null)}>{t('settings:cancel')}</Button><Button variant="danger" loading={busy} onClick={remove}>{t('settings:remove')}</Button></>}>
        {formError && <Alert>{formError}</Alert>}
        <p className="text-sm text-gray-600">{t('settings:members.removeConfirm', { name: removing?.name ?? '' })}</p>
      </Modal>
    </>
  );
}

export default function Members() { return <AdminOnly><MembersInner /></AdminOnly>; }
