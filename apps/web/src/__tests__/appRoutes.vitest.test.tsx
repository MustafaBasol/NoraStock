import { describe, expect, it, vi } from 'vitest';

vi.mock('../context/SessionContext', () => ({ SessionProvider: ({ children }: any) => children, useSession: vi.fn() }));
vi.mock('../routes/platformRoutes', () => ({
  platformPublicRoutes: [{ path: '/login', element: null }],
  platformAppRoutes: [
    { path: '/onboarding/create-organization', element: null },
    { path: '/settings', element: null },
    { path: '/notifications', element: null },
  ],
}));

import { buildRoutes } from '../App';

describe('route table', () => {
  const routes = buildRoutes();
  const [publicRoute, gate] = routes;

  it('public routes sit outside the auth gate', () => {
    expect(publicRoute.path).toBe('/login');
    expect(gate.children).toBeDefined();
  });

  it('onboarding renders inside the gate but WITHOUT the app shell; everything else is inside the shell', () => {
    const [onboarding, shell] = gate.children!;
    expect(onboarding.path).toBe('/onboarding/create-organization');
    const shellPaths = (shell.children ?? []).map((r) => r.path);
    expect(shellPaths).toEqual(expect.arrayContaining(['/', '/inventory', '/inventory/pro-upsell', '/settings', '/notifications', '*']));
    expect(shellPaths).not.toContain('/onboarding/create-organization');
  });
});
