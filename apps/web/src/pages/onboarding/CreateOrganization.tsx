import { useState, type FormEvent } from 'react';
import { useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { api } from '../../lib/api';
import { useSession } from '../../context/SessionContext';
import { AuthLayout } from '../../components/platform/AuthLayout';
import { Alert, Button, SelectField, TextField } from '../../components/platform/ui';
import { errorMessage } from '../../components/platform/errors';
import { INDUSTRIES } from '../../components/platform/roles';

export default function CreateOrganization() {
  const { t } = useTranslation(['auth', 'settings']);
  const { reload, selectOrganization } = useSession();
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [industry, setIndustry] = useState('GENERIC');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const { data } = await api.post<{ organization?: { id: string }; id?: string }>('/organizations', { name: name.trim(), industry });
      await reload();
      const id = data.organization?.id ?? data.id;
      if (id) await selectOrganization(id);
      navigate('/', { replace: true });
    } catch (err) {
      setError(errorMessage(t, err));
      setBusy(false);
    }
  };

  return (
    <AuthLayout title={t('auth:onboarding.title')} subtitle={t('auth:onboarding.subtitle')}>
      <form onSubmit={submit} className="space-y-5" noValidate>
        {error && <Alert>{error}</Alert>}
        <TextField label={t('auth:fields.organizationName')} required value={name} onChange={(e) => setName(e.target.value)} />
        <SelectField label={t('auth:fields.industry')} value={industry} onChange={(e) => setIndustry(e.target.value)}>
          {INDUSTRIES.map((i) => <option key={i} value={i}>{t(`settings:industries.${i}`)}</option>)}
        </SelectField>
        <Button type="submit" loading={busy} className="w-full" disabled={!name.trim()}>{t('auth:onboarding.submit')}</Button>
      </form>
    </AuthLayout>
  );
}
