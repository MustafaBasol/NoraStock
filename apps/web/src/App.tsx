import { Suspense } from 'react';
import { RouterProvider, createBrowserRouter, type RouteObject } from 'react-router-dom';
import { useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { SessionProvider, useSession } from './context/SessionContext';
import { LANGUAGE_STORAGE_KEY, normalizeLanguage, setLanguage } from './i18n';
import AuthGate, { ONBOARDING_PATH } from './components/common/AuthGate';
import Spinner from './components/common/Spinner';
import MainLayout from './layouts/MainLayout';
import Home from './pages/Home';
import NotFound from './pages/NotFound';
import { inventoryRoutes } from './routes/inventoryRoutes';
import { platformAppRoutes, platformPublicRoutes } from './routes/platformRoutes';

const isOnboarding = (r: RouteObject) => typeof r.path === 'string' && r.path.startsWith('/onboarding');

/**
 * Route table:
 *  - public routes (login, signup, invitations …) from `platformPublicRoutes`
 *  - authenticated: the onboarding page renders without the shell; every other
 *    in-app route (`platformAppRoutes` + inventory) renders inside MainLayout.
 */
export function buildRoutes(): RouteObject[] {
  const onboarding = platformAppRoutes.filter(isOnboarding);
  const inShell = platformAppRoutes.filter((r) => !isOnboarding(r));
  return [
    ...platformPublicRoutes,
    {
      element: <AuthGate />,
      children: [
        ...onboarding,
        {
          element: <MainLayout />,
          children: [
            { path: '/', element: <Home /> },
            ...inventoryRoutes,
            ...inShell,
            { path: '*', element: <NotFound /> },
          ],
        },
      ],
    },
  ];
}

export const router = createBrowserRouter(buildRoutes());

export { ONBOARDING_PATH };

/** Adopts the signed-in user's locale unless the user already picked a language explicitly. */
function LocaleSync() {
  const { user } = useSession();
  const { i18n } = useTranslation();
  useEffect(() => {
    const target = normalizeLanguage(user?.locale);
    let stored: string | null = null;
    try { stored = localStorage.getItem(LANGUAGE_STORAGE_KEY); } catch { /* ignore */ }
    if (target && !stored && normalizeLanguage(i18n.language) !== target) void setLanguage(target);
  }, [user?.locale, i18n]);
  return null;
}

export default function App() {
  return (
    <SessionProvider>
      <LocaleSync />
      <Suspense fallback={<Spinner fullScreen />}>
        <RouterProvider router={router} />
      </Suspense>
    </SessionProvider>
  );
}
