import { useState, type FormEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../../lib/api';
import { useSession } from '../../context/SessionContext';
import { Alert, Button, Card, PageHeader, SelectField, TextField } from '../../components/platform/ui';
import { errorMessage } from '../../components/platform/errors';
import { LOCALES } from '../../components/platform/roles';

export default function Profile() {
  const { t, i18n } = useTranslation(['settings', 'auth']);
  const { user, reload } = useSession();
  const [name, setName] = useState(user?.name ?? '');
  const [locale, setLocale] = useState(user?.locale ?? 'en');
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pw, setPw] = useState({ currentPassword: '', newPassword: '', confirm: '' });
  const [pwBusy, setPwBusy] = useState(false);
  const [pwDone, setPwDone] = useState(false);
  const [pwError, setPwError] = useState<string | null>(null);

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setSaving(true); setSaved(false); setError(null);
    try {
      await api.patch('/auth/me', { name: name.trim(), locale });
      await i18n.changeLanguage(locale);
      await reload();
      setSaved(true);
    } catch (err) { setError(errorMessage(t, err)); } finally { setSaving(false); }
  };

  const short = pw.newPassword.length > 0 && pw.newPassword.length < 10;
  const mismatch = pw.confirm.length > 0 && pw.confirm !== pw.newPassword;
  const changePassword = async (e: FormEvent) => {
    e.preventDefault();
    if (short || mismatch) return;
    setPwBusy(true); setPwDone(false); setPwError(null);
    try {
      await api.post('/auth/me/password', { currentPassword: pw.currentPassword, newPassword: pw.newPassword });
      setPw({ currentPassword: '', newPassword: '', confirm: '' });
      setPwDone(true);
    } catch (err) { setPwError(errorMessage(t, err)); } finally { setPwBusy(false); }
  };

  return (
    <>
      <PageHeader title={t('settings:profile.title')} description={t('settings:profile.description')} />
      <div className="grid gap-6 lg:grid-cols-2">
        <Card title={t('settings:profile.details')}>
          <form onSubmit={save} className="space-y-4" noValidate>
            {error && <Alert>{error}</Alert>}
            {saved && <Alert kind="success">{t('settings:saved')}</Alert>}
            <TextField label={t('auth:fields.email')} value={user?.email ?? ''} readOnly disabled />
            <TextField label={t('auth:fields.name')} required value={name} onChange={(e) => setName(e.target.value)} autoComplete="name" />
            <SelectField label={t('auth:fields.language')} value={locale} onChange={(e) => setLocale(e.target.value)}>
              {LOCALES.map((l) => <option key={l} value={l}>{t(`settings:languages.${l}`)}</option>)}
            </SelectField>
            <Button type="submit" loading={saving} disabled={!name.trim()}>{t('settings:save')}</Button>
          </form>
        </Card>
        <Card title={t('settings:profile.password')} description={user?.federated ? t('settings:profile.federatedPassword') : undefined}>
          {user?.federated ? null : (
            <form onSubmit={changePassword} className="space-y-4" noValidate>
              {pwError && <Alert>{pwError}</Alert>}
              {pwDone && <Alert kind="success">{t('settings:profile.passwordChanged')}</Alert>}
              <TextField label={t('settings:profile.currentPassword')} type="password" autoComplete="current-password" required value={pw.currentPassword} onChange={(e) => setPw({ ...pw, currentPassword: e.target.value })} />
              <TextField label={t('auth:fields.newPassword')} type="password" autoComplete="new-password" required value={pw.newPassword} onChange={(e) => setPw({ ...pw, newPassword: e.target.value })} hint={t('auth:passwordHint')} error={short ? t('auth:passwordTooShort') : null} />
              <TextField label={t('auth:fields.confirmPassword')} type="password" autoComplete="new-password" required value={pw.confirm} onChange={(e) => setPw({ ...pw, confirm: e.target.value })} error={mismatch ? t('auth:passwordMismatch') : null} />
              <Button type="submit" loading={pwBusy} disabled={!pw.currentPassword || !pw.newPassword || !pw.confirm}>{t('settings:profile.changePassword')}</Button>
            </form>
          )}
        </Card>
      </div>
    </>
  );
}
