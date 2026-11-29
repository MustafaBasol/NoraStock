import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { CheckCheck } from 'lucide-react';
import { api } from '../lib/api';
import { Alert, Badge, Button, Card, EmptyState, PageHeader, PageLoading, toList, useLoad } from '../components/platform/ui';
import { errorMessage } from '../components/platform/errors';

type Notification = { id: string; type?: string; title?: string | null; body?: string | null; message?: string | null; link?: string | null; createdAt: string; readAt?: string | null };

export default function Notifications() {
  const { t } = useTranslation(['notifications', 'auth']);
  const [unreadOnly, setUnreadOnly] = useState(false);
  const { data, loading, error, reload, setData } = useLoad(
    () => api.get('/notifications', { params: unreadOnly ? { unread: true } : undefined }).then((r) => toList<Notification>(r.data, 'notifications')),
    [unreadOnly],
  );
  const [actionError, setActionError] = useState<string | null>(null);
  const rows = data ?? [];
  const unread = rows.filter((n) => !n.readAt).length;

  const markRead = async (id: string) => {
    setActionError(null);
    try {
      await api.post(`/notifications/${id}/read`, {});
      setData((rows) => (rows ?? []).map((n) => (n.id === id ? { ...n, readAt: new Date().toISOString() } : n)));
    } catch (err) { setActionError(errorMessage(t, err)); }
  };
  const markAll = async () => {
    setActionError(null);
    try { await api.post('/notifications/read-all', {}); await reload(); } catch (err) { setActionError(errorMessage(t, err)); }
  };

  return (
    <div className="mx-auto w-full max-w-3xl p-4 sm:p-6">
      <PageHeader title={t('notifications:title')} description={t('notifications:description')}
        actions={<Button variant="secondary" onClick={markAll} disabled={!unread}><CheckCheck size={16} aria-hidden />{t('notifications:markAll')}</Button>} />
      <div className="mb-4 flex gap-2" role="group" aria-label={t('notifications:filter')}>
        <Button variant={unreadOnly ? 'secondary' : 'primary'} aria-pressed={!unreadOnly} onClick={() => setUnreadOnly(false)}>{t('notifications:all')}</Button>
        <Button variant={unreadOnly ? 'primary' : 'secondary'} aria-pressed={unreadOnly} onClick={() => setUnreadOnly(true)}>{t('notifications:unread')}</Button>
      </div>
      {(error || actionError) && <Alert className="mb-4">{actionError ?? errorMessage(t, error)}</Alert>}
      <Card flush>
        {loading && !data ? <PageLoading label={t('notifications:loading')} /> : !rows.length ? (
          <EmptyState title={unreadOnly ? t('notifications:emptyUnread') : t('notifications:empty')} />
        ) : (
          <ul className="divide-y divide-gray-100">
            {rows.map((n) => (
              <li key={n.id} className={`flex items-start gap-3 px-5 py-4 ${n.readAt ? '' : 'bg-primary-50/40'}`}>
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-semibold text-gray-900">{n.title ?? t(`notifications:types.${n.type}`, { defaultValue: n.type ?? t('notifications:generic') })} {!n.readAt && <Badge tone="blue">{t('notifications:new')}</Badge>}</p>
                  {(n.body ?? n.message) && <p className="mt-0.5 text-sm text-gray-600">{n.body ?? n.message}</p>}
                  <p className="mt-1 text-xs text-gray-400">{new Date(n.createdAt).toLocaleString()}</p>
                  {n.link && n.link.startsWith('/') && <Link to={n.link} className="mt-1 inline-block text-sm font-medium text-primary-600 hover:underline">{t('notifications:open')}</Link>}
                </div>
                {!n.readAt && <Button variant="ghost" onClick={() => void markRead(n.id)}>{t('notifications:markRead')}</Button>}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}
