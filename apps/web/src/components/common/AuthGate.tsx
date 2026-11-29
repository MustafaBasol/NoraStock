import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useSession } from '../../context/SessionContext';
import Spinner from './Spinner';

export const ONBOARDING_PATH = '/onboarding/create-organization';

/** Where an anonymous visitor is sent, preserving the deep link in `?next=`. */
export function loginRedirectTarget(pathname: string, search: string): string {
  const next = `${pathname}${search}`;
  return next && next !== '/' ? `/login?next=${encodeURIComponent(next)}` : '/login';
}

/**
 * Session gate for everything inside the app:
 *  loading -> spinner; anonymous -> /login?next=…; authenticated without an
 *  organization -> /onboarding/create-organization.
 */
export default function AuthGate() {
  const { status, organization, memberships } = useSession();
  const location = useLocation();
  if (status === 'loading') return <Spinner fullScreen />;
  if (status === 'anonymous') return <Navigate to={loginRedirectTarget(location.pathname, location.search)} replace />;
  const hasOrganization = organization !== null || memberships.some((m) => m.organizationStatus !== 'CLOSED');
  if (!hasOrganization && location.pathname !== ONBOARDING_PATH) return <Navigate to={ONBOARDING_PATH} replace />;
  return <Outlet />;
}
