/**
 * AuthContext — compatibility facade over SessionContext for the ported
 * inventory UI. `useAuth().user` is the signed-in user plus the role and the
 * inventory permission verbs held at the SELECTED site (what the server
 * computed for `x-site-id`), which is what the helpers in utils/permissions.ts
 * read. All real state lives in SessionContext.
 */
import { useMemo } from 'react';
import { useSession } from './SessionContext';

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  firstName: string;
  lastName: string;
  locale: string;
  role: string | null;
  permissions: ReadonlySet<string>;
  isPlatformAdmin: boolean;
  isAdmin: boolean;
  modules: { inventory: boolean; inventoryPro: boolean; procurement: boolean };
}

export function useAuth() {
  const s = useSession();
  const user = useMemo<AuthUser | null>(() => {
    if (!s.user) return null;
    const [firstName = '', ...rest] = (s.user.name ?? '').split(' ');
    return {
      id: s.user.id,
      email: s.user.email,
      name: s.user.name,
      firstName,
      lastName: rest.join(' '),
      locale: s.user.locale,
      role: s.role,
      permissions: s.permissions,
      isPlatformAdmin: s.user.isPlatformAdmin,
      isAdmin: s.isOrgAdmin,
      modules: {
        inventory: s.hasFeature('inventory'),
        inventoryPro: s.hasFeature('inventory.pro'),
        procurement: s.hasFeature('procurement'),
      },
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.user, s.role, s.permissions, s.features, s.isOrgAdmin]);
  return { user, isLoading: s.status === 'loading', isAuthenticated: s.status === 'authenticated', logout: s.logout };
}
