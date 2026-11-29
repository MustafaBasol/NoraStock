import { useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Plus } from 'lucide-react';
import { api } from '../../lib/api';
import { AdminOnly } from '../../components/platform/AdminOnly';
import { Alert, Badge, Button, Card, CopyField, EmptyState, Modal, PageHeader, PageLoading, TextField, inputClass, toList, useLoad } from '../../components/platform/ui';
import { errorMessage } from '../../components/platform/errors';

type KeyRow = { kid: string; status?: string; retiredAt?: string | null };
type Client = { id: string; kind: string; name: string; issuer: string; webhookUrl?: string | null; scopes?: string[]; status: string; keys?: KeyRow[] };

function Inner() {
  const { t } = useTranslation(['platform', 'settings']);
  const { data, loading, error, reload } = useLoad(() => api.get('/platform/integrations').then((r) => toList<Client>(r.data, 'integrations')), []);
  const [form, setForm] = useState<{ kind: string; name: string; issuer: string; webhookUrl: string; scopes: string } | null>(null);
  const [secret, setSecret] = useState<{ name: string; value: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [keyForm, setKeyForm] = useState<{ client: Client; kid: string; pem: string } | null>(null);

  const create = async (e: FormEvent) => {
    e.preventDefault();
    if (!form) return;
    setBusy(true); setErr(null);
    try {
      const { data: res } = await api.post<{ integration?: Client; webhookSecret?: string }>('/platform/integrations', {
        kind: form.kind.trim(), name: form.name.trim(), issuer: form.issuer.trim(), webhookUrl: form.webhookUrl.trim() || undefined,
        scopes: form.scopes.split(/[\s,]+/).filter(Boolean),
      });
      if (res.webhookSecret) setSecret({ name: form.name.trim(), value: res.webhookSecret });
      setForm(null);
      await reload();
    } catch (e2) { setErr(errorMessage(t, e2)); } finally { setBusy(false); }
  };
  const act = async (fn: () => Promise<unknown>) => { setErr(null); try { await fn(); await reload(); } catch (e2) { setErr(errorMessage(t, e2)); } };
  const addKey = async (e: FormEvent) => {
    e.preventDefault();
    if (!keyForm) return;
    setBusy(true); setErr(null);
    try {
      await api.post(`/platform/integrations/${keyForm.client.id}/keys`, { kid: keyForm.kid.trim(), publicKeyPem: keyForm.pem.trim() });
      setKeyForm(null);
      await reload();
    } catch (e2) { setErr(errorMessage(t, e2)); } finally { setBusy(false); }
  };

  const rows = data ?? [];
  return (
    <div className="mx-auto w-full max-w-6xl p-4 sm:p-6">
      <PageHeader title={t('platform:integrations.title')} description={t('platform:integrations.description')}
        actions={<div className="flex items-center gap-4"><Link to="/platform" className="text-sm font-semibold text-primary-600 hover:underline">{t('platform:orgs.title')}</Link><Button onClick={() => { setErr(null); setForm({ kind: 'NORAMEDI', name: '', issuer: '', webhookUrl: '', scopes: '' }); }}><Plus size={16} aria-hidden />{t('platform:integrations.create')}</Button></div>} />
      {secret && (
        <Alert kind="success" className="mb-6">
          <div className="space-y-3">
            <p className="font-medium">{t('platform:integrations.secretTitle', { name: secret.name })}</p>
            <p>{t('platform:integrations.secretHint')}</p>
            <CopyField label={t('platform:integrations.webhookSecret')} value={secret.value} copyLabel={t('settings:copy')} copiedLabel={t('settings:copied')} />
            <Button variant="secondary" onClick={() => setSecret(null)}>{t('settings:apiKeys.savedIt')}</Button>
          </div>
        </Alert>
      )}
      {(error || (err && !form && !keyForm)) && <Alert className="mb-4">{err ?? errorMessage(t, error)}</Alert>}
      {loading && !data ? <PageLoading label={t('settings:loading')} /> : !rows.length ? <Card><EmptyState title={t('platform:integrations.empty')} /></Card> : (
        <div className="space-y-4">
          {rows.map((c) => (
            <Card key={c.id} title={<span className="flex flex-wrap items-center gap-2">{c.name}<Badge tone={c.status === 'ACTIVE' ? 'green' : 'amber'}>{t(`platform:clientStatus.${c.status}`, { defaultValue: c.status })}</Badge></span>}
              description={`${c.kind} · ${c.issuer}`}
              actions={<Button variant="secondary" onClick={() => void act(() => api.patch(`/platform/integrations/${c.id}`, { status: c.status === 'ACTIVE' ? 'SUSPENDED' : 'ACTIVE' }))}>{c.status === 'ACTIVE' ? t('platform:integrations.suspend') : t('platform:integrations.activate')}</Button>}>
              <dl className="mb-4 grid gap-1 text-sm sm:grid-cols-[10rem_1fr]">
                <dt className="text-gray-500">{t('platform:integrations.webhookUrl')}</dt><dd className="break-all text-gray-900">{c.webhookUrl ?? '—'}</dd>
                <dt className="text-gray-500">{t('platform:integrations.scopes')}</dt><dd className="text-gray-900">{c.scopes?.length ? c.scopes.join(', ') : '—'}</dd>
              </dl>
              <div className="flex items-center justify-between"><h3 className="text-sm font-semibold text-gray-900">{t('platform:integrations.keys')}</h3><Button variant="ghost" onClick={() => { setErr(null); setKeyForm({ client: c, kid: '', pem: '' }); }}>{t('platform:integrations.addKey')}</Button></div>
              {c.keys?.length ? (
                <ul className="mt-2 divide-y divide-gray-100 text-sm">
                  {c.keys.map((k) => (
                    <li key={k.kid} className="flex items-center justify-between gap-3 py-2">
                      <span className="font-mono text-xs">{k.kid} {(k.retiredAt || k.status === 'RETIRED') && <Badge tone="gray">{t('platform:integrations.retired')}</Badge>}</span>
                      {!(k.retiredAt || k.status === 'RETIRED') && <Button variant="ghost" className="!text-red-600" onClick={() => void act(() => api.post(`/platform/integrations/${c.id}/keys/${encodeURIComponent(k.kid)}/retire`, {}))}>{t('platform:integrations.retire')}</Button>}
                    </li>
                  ))}
                </ul>
              ) : <p className="mt-2 text-sm text-gray-500">{t('platform:integrations.noKeys')}</p>}
            </Card>
          ))}
        </div>
      )}

      <Modal open={!!form} onClose={() => setForm(null)} closeLabel={t('settings:close')} title={t('platform:integrations.create')}
        footer={<><Button variant="secondary" onClick={() => setForm(null)}>{t('settings:cancel')}</Button><Button type="submit" form="client-form" loading={busy} disabled={!form?.name.trim() || !form?.issuer.trim()}>{t('platform:integrations.createAction')}</Button></>}>
        {form && (
          <form id="client-form" onSubmit={create} className="space-y-4" noValidate>
            {err && <Alert>{err}</Alert>}
            <TextField label={t('platform:integrations.kind')} value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })} />
            <TextField label={t('platform:integrations.name')} required value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            <TextField label={t('platform:integrations.issuer')} required value={form.issuer} onChange={(e) => setForm({ ...form, issuer: e.target.value })} />
            <TextField label={t('platform:integrations.webhookUrl')} type="url" value={form.webhookUrl} onChange={(e) => setForm({ ...form, webhookUrl: e.target.value })} />
            <TextField label={t('platform:integrations.scopes')} value={form.scopes} onChange={(e) => setForm({ ...form, scopes: e.target.value })} hint={t('platform:integrations.scopesHint')} />
          </form>
        )}
      </Modal>
      <Modal open={!!keyForm} onClose={() => setKeyForm(null)} closeLabel={t('settings:close')} title={t('platform:integrations.addKey')}
        footer={<><Button variant="secondary" onClick={() => setKeyForm(null)}>{t('settings:cancel')}</Button><Button type="submit" form="key-form" loading={busy} disabled={!keyForm?.kid.trim() || !keyForm?.pem.trim()}>{t('platform:integrations.registerKey')}</Button></>}>
        {keyForm && (
          <form id="key-form" onSubmit={addKey} className="space-y-4" noValidate>
            {err && <Alert>{err}</Alert>}
            <TextField label="kid" required value={keyForm.kid} onChange={(e) => setKeyForm({ ...keyForm, kid: e.target.value })} />
            <div>
              <label htmlFor="pem" className="mb-1.5 block text-sm font-medium text-gray-700">{t('platform:integrations.publicKey')}</label>
              <textarea id="pem" rows={7} spellCheck={false} className={`${inputClass} font-mono text-xs`} value={keyForm.pem} onChange={(e) => setKeyForm({ ...keyForm, pem: e.target.value })} placeholder="-----BEGIN PUBLIC KEY-----" />
            </div>
          </form>
        )}
      </Modal>
    </div>
  );
}

export default function PlatformIntegrations() { return <AdminOnly platform><Inner /></AdminOnly>; }
