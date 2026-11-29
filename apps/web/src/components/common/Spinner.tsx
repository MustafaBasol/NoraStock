import { useTranslation } from 'react-i18next';

export default function Spinner({ fullScreen = false, label }: { fullScreen?: boolean; label?: string }) {
  const { t } = useTranslation('common');
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="spinner"
      className={`flex items-center justify-center gap-3 text-sm text-gray-500 dark:text-gray-400 ${fullScreen ? 'min-h-screen bg-page dark:bg-slate-900' : 'p-8'}`}
    >
      <span className="h-5 w-5 animate-spin rounded-full border-2 border-gray-300 border-t-primary-600" aria-hidden="true" />
      <span>{label ?? t('loading')}</span>
    </div>
  );
}
