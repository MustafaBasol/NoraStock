import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link2 } from 'lucide-react';
import { api } from '../../lib/api';
import { useSession } from '../../context/SessionContext';
import { AdminOnly } from '../../components/platform/AdminOnly';
import { Alert, Badge, Button, Card, CopyField, EmptyState, PageHeader, PageLoading, TableWrap, tdCls, thCls, toList, useLoad } from '../../components/platform/ui';
import { errorMessage } from '../../components/platform/errors';

type IntegrationRow = { id: string; name?: string; kind?: string; status: string; issuer?: string; linkedAt?: string | null; createdAt?: string; lastSeenAt?: string | null };

function IntegrationsInner() {
  const { t } = useTranslation(['settings']);
  const { organization } = useSession();
  const orgId = organization!.id;
  const list = useLoad(() => api.get(`/organizations/${orgId}/integrations`).then((r) => toList<IntegrationRow>(r.data, 'integrations')), [orgId]);
  const [code, setCode] = useState<{ code: string; expiresAt: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const generate = async () => {
    setBusy(true); setError(null);
    try { const { data } = await api.post<{ code: string; expiresAt: string }>(`/organizations/${orgId}/integration-link-codes`, {}); setCode(data); } catch (err) { setError(errorMessage(t, err)); } finally { setBusy(false); }
  };
  const suspend = async (id: string) => {
    try { await api.post(`/organizations/${orgId}/integrations/${id}/suspend`, {}); await list.reload(); } catch (err) { setError(errorMessage(t, err)); }
  };

  const rows = list.data ?? [];
  return (
    <>
      <PageHeader title={t('settings:integrations.title')} description={t('settings:integrations.description')} />
      {error && <Alert className="mb-4">{error}</Alert>}
      <div className="space-y-6">
        <Card title={t('settings:integrations.linkTitle')} description={t('settings:integrations.linkDescription')}
          actions={<Button onClick={generate} loading={busy}><Link2 size={16} aria-hidden />{t('settings:integrations.generate')}</Button>}>
          <ol className="list-decimal space-y-1 pl-5 text-sm text-gray-600">
            <li>{t('settings:integrations.step1')}</li>
            <li>{t('settings:integrations.step2')}</li>
            <li>{t('settings:integrations.step3')}</li>
          </ol>
          {code && (
            <div className="mt-5 space-y-2">
              <CopyField label={t('settings:integrations.code')} value={code.code} copyLabel={t('settings:copy')} copiedLabel={t('settings:copied')} />
              <p className="text-xs text-gray-500">{t('settings:integrations.codeExpires', { time: new Date(code.expiresAt).toLocaleString() })}</p>
            </div>
          )}
        </Card>
        <Card title={t('settings:integrations.linked')} className="overflow-hidden">
          {list.loading ? <PageLoading label={t('settings:loading')} /> : list.error ? <Alert>{errorMessage(t, list.error)}</Alert> : !rows.length ? (
            <EmptyState title={t('settings:integrations.empty')} description={t('settings:integrations.emptyHint')} />
          ) : (
            <TableWrap>
              <thead><tr><th className={thCls}>{t('settings:integrations.product')}</th><th className={thCls}>{t('settings:status')}</th><th className={thCls}>{t('settings:integrations.linkedAt')}</th><th className={thCls}><span className="sr-only">{t('settings:actions')}</span></th></tr></thead>
              <tbody className="divide-y divide-gray-100">
                {rows.map((i) => (
                  <tr key={i.id}>
                    <td className={`${tdCls} font-medium text-gray-900`}>{i.name ?? i.kind ?? i.issuer ?? i.id}</td>
                    <td className={tdCls}><Badge tone={i.status === 'ACTIVE' ? 'green' : 'amber'}>{t(`settings:integrations.status.${i.status}`, { defaultValue: i.status })}</Badge></td>
                    <td className={tdCls}>{(i.linkedAt ?? i.createdAt) ? new Date((i.linkedAt ?? i.createdAt)!).toLocaleDateString() : '—'}</td>
                    <td className={`${tdCls} text-right`}>{i.status === 'ACTIVE' && <Button variant="ghost" className="!text-red-600" onClick={() => void suspend(i.id)}>{t('settings:integrations.suspend')}</Button>}</td>
                  </tr>
                ))}
              </tbody>
            </TableWrap>
          )}
        </Card>
      </div>
    </>
  );
}

export default function Integrations() { return <AdminOnly><IntegrationsInner /></AdminOnly>; }
