import { Link } from 'react-router-dom';
import { useTranslation } from 'react-i18next';

export default function NotFound() {
  const { t } = useTranslation('common');
  return (
    <div className="card mx-auto mt-10 max-w-md p-8 text-center" data-testid="not-found">
      <h1 className="text-xl font-bold text-gray-900 dark:text-white">{t('pageNotFound')}</h1>
      <p className="mt-2 text-sm text-gray-500 dark:text-gray-400">{t('pageNotFoundBody')}</p>
      <Link to="/" className="btn-primary mt-5 inline-flex">{t('goHome')}</Link>
    </div>
  );
}
