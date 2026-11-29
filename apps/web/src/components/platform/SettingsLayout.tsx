import { NavLink, Outlet } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useSession } from '../../context/SessionContext';

const ITEMS = [
  { to: '/settings/profile', key: 'profile', admin: false },
  { to: '/settings/organization', key: 'organization', admin: true },
  { to: '/settings/members', key: 'members', admin: true },
  { to: '/settings/sites', key: 'sites', admin: true },
  { to: '/settings/invitations', key: 'invitations', admin: true },
  { to: '/settings/api-keys', key: 'apiKeys', admin: true },
  { to: '/settings/integrations', key: 'integrations', admin: true },
  { to: '/settings/audit-log', key: 'auditLog', admin: true },
] as const;

export default function SettingsLayout() {
  const { t } = useTranslation(['settings']);
  const { isOrgAdmin } = useSession();
  return (
    <div className="mx-auto w-full max-w-6xl p-4 sm:p-6">
      <nav aria-label={t('settings:nav.label')} className="mb-6 overflow-x-auto">
        <ul className="flex min-w-max gap-1 border-b border-gray-200">
          {ITEMS.filter((i) => !i.admin || isOrgAdmin).map((i) => (
            <li key={i.to}>
              <NavLink to={i.to} className={({ isActive }) => `-mb-px block border-b-2 px-3 py-2.5 text-sm font-medium focus:outline-none focus-visible:ring-2 focus-visible:ring-primary-500 ${isActive ? 'border-primary-600 text-primary-700' : 'border-transparent text-gray-500 hover:text-gray-800'}`}>
                {t(`settings:nav.${i.key}`)}
              </NavLink>
            </li>
          ))}
        </ul>
      </nav>
      <Outlet />
    </div>
  );
}
