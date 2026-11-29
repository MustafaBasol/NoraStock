import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { Download } from 'lucide-react';
import type { FeatureKeyName } from '@norastock/contracts';
import { api } from '../../lib/api';
import { useSession } from '../../context/SessionContext';
import { AdminOnly } from '../../components/platform/AdminOnly';
import { Alert, Badge, Button, Card, PageHeader, SelectField, TextField } from '../../components/platform/ui';
import { errorMessage } from '../../components/platform/errors';
import { INDUSTRIES, LOCALES } from '../../components/platform/roles';

export const FEATURE_KEYS: FeatureKeyName[] = ['inventory', 'inventory.pro', 'procurement', 'api.access', 'integration.noramedi'];

function OrganizationInner() {
  const { t } = useTranslation(['settings', 'auth']);
  const { organization, features, user, reload } = useSession();
  const navigate = useNavigate();
  const org = organization!;
  const [form, setForm] = useState({ name: org.name, industry: org.industry, defaultLocale: org.defaultLocale, currency: org.currency, timezone: org.timezone });
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [confirmText, setConfirmText] = useState('');
  const [closing, setClosing] = useState(false);
  const [closeError, setCloseError] = useState<string | null>(null);
  const isOwner = useSession().membershipRole === 'OWNER';

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true); setSaved(false); setError(null);
    try {
      await api.patch(`/organizations/${org.id}`, { ...form, name: form.name.trim(), currency: form.currency.trim().toUpperCase() });
      await reload();
      setSaved(true);
    } catch (err) { setError(errorMessage(t, err)); } finally { setSaving(false); }
  };

  const exportData = async () => {
    setExporting(true); setExportError(null);
    try {
      const { data } = await api.get(`/organizations/${org.id}/export`, { responseType: 'blob' });
      const url = URL.createObjectURL(data as Blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `norastock-${org.slug}-export.json`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) { setExportError(errorMessage(t, err)); } finally { setExporting(false); }
  };

  const close = async () => {
    setClosing(true); setCloseError(null);
    try {
      await api.post(`/organizations/${org.id}/close`, {});
      await reload();
      navigate('/', { replace: true });
    } catch (err) { setCloseError(errorMessage(t, err)); setClosing(false); }
  };

  return (
    <>
      <PageHeader title={t('settings:organization.title')} description={t('settings:organization.description')} />
      <div className="space-y-6">
        <Card title={t('settings:organization.details')}>
          <form onSubmit={save} className="grid gap-4 sm:grid-cols-2" noValidate>
            {error && <div className="sm:col-span-2"><Alert>{error}</Alert></div>}
            {saved && <div className="sm:col-span-2"><Alert kind="success">{t('settings:saved')}</Alert></div>}
            <TextField label={t('auth:fields.organizationName')} required value={form.name} onChange={set('name')} />
            <SelectField label={t('auth:fields.industry')} value={form.industry} onChange={set('industry')}>
              {INDUSTRIES.map((i) => <option key={i} value={i}>{t(`settings:industries.${i}`)}</option>)}
            </SelectField>
            <SelectField label={t('settings:organization.defaultLocale')} value={form.defaultLocale} onChange={set('defaultLocale')}>
              {LOCALES.map((l) => <option key={l} value={l}>{t(`settings:languages.${l}`)}</option>)}
            </SelectField>
            <TextField label={t('settings:organization.currency')} maxLength={3} value={form.currency} onChange={set('currency')} hint={t('settings:organization.currencyHint')} />
            <TextField label={t('settings:organization.timezone')} value={form.timezone} onChange={set('timezone')} hint={t('settings:organization.timezoneHint')} />
            <div className="sm:col-span-2"><Button type="submit" loading={saving} disabled={!form.name.trim()}>{t('settings:save')}</Button></div>
          </form>
        </Card>

        <Card title={t('settings:organization.plan')} description={t('settings:organization.planDescription')}>
          <ul className="divide-y divide-gray-100">
            {FEATURE_KEYS.map((f) => (
              <li key={f} className="flex items-center justify-between gap-3 py-2.5 text-sm">
                <span className="min-w-0">
                  <span className="block font-medium text-gray-900">{t(`settings:features.${f}.name`)}</span>
                  <span className="block text-gray-500">{t(`settings:features.${f}.description`)}</span>
                </span>
                <Badge tone={features[f] ? 'green' : 'gray'}>{features[f] ? t('settings:enabled') : t('settings:disabled')}</Badge>
              </li>
            ))}
          </ul>
        </Card>

        <Card title={t('settings:organization.export')} description={t('settings:organization.exportDescription')}>
          {exportError && <Alert className="mb-4">{exportError}</Alert>}
          <Button variant="secondary" onClick={exportData} loading={exporting}><Download size={16} aria-hidden />{t('settings:organization.exportAction')}</Button>
        </Card>

        <Card danger title={t('settings:organization.danger')} description={t('settings:organization.closeDescription')}>
          {!isOwner ? (
            <p className="text-sm text-gray-500">{t('settings:organization.closeOwnerOnly')}</p>
          ) : (
            <div className="max-w-md space-y-4">
              {closeError && <Alert>{closeError}</Alert>}
              <TextField label={t('settings:organization.closeConfirmLabel', { name: org.name })} value={confirmText} onChange={(e) => setConfirmText(e.target.value)} autoComplete="off" />
              <Button variant="danger" loading={closing} disabled={confirmText !== org.name || !user} onClick={close}>{t('settings:organization.closeAction')}</Button>
            </div>
          )}
        </Card>
      </div>
    </>
  );
}

export default function Organization() {
  return <AdminOnly><OrganizationInner /></AdminOnly>;
}
