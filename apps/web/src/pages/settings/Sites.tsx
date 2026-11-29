import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Plus } from 'lucide-react';
import { api } from '../../lib/api';
import { useSession } from '../../context/SessionContext';
import { AdminOnly } from '../../components/platform/AdminOnly';
import { Alert, Badge, Button, Card, EmptyState, Modal, PageHeader, PageLoading, TableWrap, TextField, tdCls, thCls, toList, useLoad } from '../../components/platform/ui';
import { errorMessage } from '../../components/platform/errors';

export type SiteRow = { id: string; name: string; code: string | null; address?: string | null; timezone?: string | null; isActive: boolean };
type Draft = { id?: string; name: string; code: string; address: string; timezone: string; isActive: boolean; wasActive?: boolean };
const blank: Draft = { name: '', code: '', address: '', timezone: '', isActive: true };

function SitesInner() {
  const { t } = useTranslation(['settings']);
  const { organization, reload } = useSession();
  const orgId = organization!.id;
  const { data, loading, error, reload: refetch } = useLoad(() => api.get(`/organizations/${orgId}/sites`).then((r) => toList<SiteRow>(r.data, 'sites')), [orgId]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    if (!draft) return;
    setBusy(true); setFormError(null);
    const body = { name: draft.name.trim(), code: draft.code.trim() || null, address: draft.address.trim() || null, timezone: draft.timezone.trim() || undefined };
    try {
      if (draft.id) {
        await api.patch(`/organizations/${orgId}/sites/${draft.id}`, body);
        // Activation is a separate backend action, not a field of the update.
        if (draft.isActive && !draft.wasActive) await api.post(`/organizations/${orgId}/sites/${draft.id}/activate`);
        else if (!draft.isActive && draft.wasActive) await api.post(`/organizations/${orgId}/sites/${draft.id}/deactivate`);
      } else {
        const res = await api.post(`/organizations/${orgId}/sites`, body);
        const createdId = (res.data as { id?: string } | undefined)?.id;
        if (!draft.isActive && createdId) await api.post(`/organizations/${orgId}/sites/${createdId}/deactivate`);
      }
      setDraft(null);
      await refetch();
      await reload();
    } catch (err) { setFormError(errorMessage(t, err)); } finally { setBusy(false); }
  };

  return (
    <>
      <PageHeader title={t('settings:sites.title')} description={t('settings:sites.description')}
        actions={<Button onClick={() => { setFormError(null); setDraft({ ...blank }); }}><Plus size={16} aria-hidden />{t('settings:sites.add')}</Button>} />
      <Card flush>
        {loading ? <PageLoading label={t('settings:loading')} /> : error ? <div className="p-5"><Alert>{errorMessage(t, error)}</Alert></div> : !data?.length ? (
          <EmptyState title={t('settings:sites.empty')} description={t('settings:sites.emptyHint')} />
        ) : (
          <TableWrap>
            <thead><tr><th className={thCls}>{t('settings:sites.name')}</th><th className={thCls}>{t('settings:sites.code')}</th><th className={thCls}>{t('settings:sites.timezone')}</th><th className={thCls}>{t('settings:status')}</th><th className={thCls}><span className="sr-only">{t('settings:actions')}</span></th></tr></thead>
            <tbody className="divide-y divide-gray-100">
              {data.map((s) => (
                <tr key={s.id}>
                  <td className={`${tdCls} font-medium text-gray-900`}>{s.name}</td>
                  <td className={tdCls}>{s.code ?? '—'}</td>
                  <td className={tdCls}>{s.timezone ?? '—'}</td>
                  <td className={tdCls}><Badge tone={s.isActive ? 'green' : 'gray'}>{s.isActive ? t('settings:sites.active') : t('settings:sites.inactive')}</Badge></td>
                  <td className={`${tdCls} text-right`}><Button variant="ghost" onClick={() => { setFormError(null); setDraft({ id: s.id, name: s.name, code: s.code ?? '', address: s.address ?? '', timezone: s.timezone ?? '', isActive: s.isActive, wasActive: s.isActive }); }}>{t('settings:edit')}</Button></td>
                </tr>
              ))}
            </tbody>
          </TableWrap>
        )}
      </Card>
      <Modal open={!!draft} onClose={() => setDraft(null)} closeLabel={t('settings:close')} title={draft?.id ? t('settings:sites.edit') : t('settings:sites.add')}
        footer={<><Button variant="secondary" onClick={() => setDraft(null)}>{t('settings:cancel')}</Button><Button type="submit" form="site-form" loading={busy} disabled={!draft?.name.trim()}>{t('settings:save')}</Button></>}>
        {draft && (
          <form id="site-form" onSubmit={save} className="space-y-4" noValidate>
            {formError && <Alert>{formError}</Alert>}
            <TextField label={t('settings:sites.name')} required value={draft.name} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
            <TextField label={t('settings:sites.code')} value={draft.code} onChange={(e) => setDraft({ ...draft, code: e.target.value })} />
            <TextField label={t('settings:sites.address')} value={draft.address} onChange={(e) => setDraft({ ...draft, address: e.target.value })} />
            <TextField label={t('settings:sites.timezone')} value={draft.timezone} onChange={(e) => setDraft({ ...draft, timezone: e.target.value })} hint={t('settings:organization.timezoneHint')} />
            <label className="flex items-center gap-2 text-sm text-gray-700"><input type="checkbox" checked={draft.isActive} onChange={(e) => setDraft({ ...draft, isActive: e.target.checked })} className="h-4 w-4 rounded border-gray-300 text-primary-600" />{t('settings:sites.active')}</label>
          </form>
        )}
      </Modal>
    </>
  );
}

export default function Sites() { return <AdminOnly><SitesInner /></AdminOnly>; }
