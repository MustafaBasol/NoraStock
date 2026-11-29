import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../lib/api';
import { useSession } from '../../context/SessionContext';
import { AdminOnly } from '../../components/platform/AdminOnly';
import { Alert, Button, Card, EmptyState, PageHeader, PageLoading, TableWrap, tdCls, thCls } from '../../components/platform/ui';
import { errorMessage } from '../../components/platform/errors';

type AuditEntry = { id: string; action: string; actorName?: string | null; actorEmail?: string | null; entityType?: string | null; entityId?: string | null; createdAt: string };
type Page = { items: AuditEntry[]; nextCursor?: string | null };

function AuditLogInner() {
  const { t } = useTranslation(['settings']);
  const { organization } = useSession();
  const orgId = organization!.id;
  const [rows, setRows] = useState<AuditEntry[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = async (c: string | null, replace: boolean) => {
    setLoading(true); setError(null);
    try {
      const { data } = await api.get<Page | AuditEntry[]>(`/organizations/${orgId}/audit-logs`, { params: c ? { cursor: c } : undefined });
      const page = Array.isArray(data) ? { items: data, nextCursor: null } : data;
      setRows((prev) => (replace ? page.items : [...prev, ...page.items]));
      setCursor(page.nextCursor ?? null);
    } catch (err) { setError(errorMessage(t, err)); } finally { setLoading(false); }
  };
  useEffect(() => { void load(null, true); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [orgId]);

  return (
    <>
      <PageHeader title={t('settings:audit.title')} description={t('settings:audit.description')} />
      {error && <Alert className="mb-4">{error}</Alert>}
      <Card flush>
        {loading && !rows.length ? <PageLoading label={t('settings:loading')} /> : !rows.length && !error ? <EmptyState title={t('settings:audit.empty')} /> : (
          <TableWrap>
            <thead><tr><th className={thCls}>{t('settings:audit.when')}</th><th className={thCls}>{t('settings:audit.actor')}</th><th className={thCls}>{t('settings:audit.action')}</th><th className={thCls}>{t('settings:audit.target')}</th></tr></thead>
            <tbody className="divide-y divide-gray-100">
              {rows.map((r) => (
                <tr key={r.id}>
                  <td className={`${tdCls} whitespace-nowrap`}>{new Date(r.createdAt).toLocaleString()}</td>
                  <td className={tdCls}>{r.actorName ?? r.actorEmail ?? t('settings:audit.system')}</td>
                  <td className={`${tdCls} font-mono text-xs`}>{r.action}</td>
                  <td className={tdCls}>{r.entityType ? `${r.entityType}${r.entityId ? ` · ${r.entityId.slice(0, 8)}` : ''}` : '—'}</td>
                </tr>
              ))}
            </tbody>
          </TableWrap>
        )}
        {cursor && <div className="border-t border-gray-100 p-4 text-center"><Button variant="secondary" loading={loading} onClick={() => void load(cursor, false)}>{t('settings:audit.more')}</Button></div>}
      </Card>
    </>
  );
}

export default function AuditLog() { return <AdminOnly><AuditLogInner /></AdminOnly>; }
