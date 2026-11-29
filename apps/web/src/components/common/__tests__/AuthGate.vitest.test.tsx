import { describe, expect, it, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import AuthGate, { loginRedirectTarget, ONBOARDING_PATH } from '../AuthGate';

let session: any;
vi.mock('../../../context/SessionContext', () => ({ useSession: () => session }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (k: string) => k }) }));

const Where = () => {
  const l = useLocation();
  return <div data-testid="where">{l.pathname + l.search}</div>;
};

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/login" element={<Where />} />
        <Route path={ONBOARDING_PATH} element={<Where />} />
        <Route element={<AuthGate />}>
          <Route path="*" element={<div data-testid="app">app</div>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  session = { status: 'authenticated', organization: { id: 'o1' }, memberships: [{ organizationId: 'o1', organizationStatus: 'ACTIVE' }] };
});

describe('AuthGate', () => {
  it('shows a spinner while the session is loading', () => {
    session = { status: 'loading', organization: null, memberships: [] };
    renderAt('/inventory');
    expect(screen.getByTestId('spinner')).toBeInTheDocument();
    expect(screen.queryByTestId('app')).toBeNull();
  });

  it('redirects an anonymous visitor to /login keeping the deep link in ?next=', () => {
    session = { status: 'anonymous', organization: null, memberships: [] };
    renderAt('/inventory/scan?x=1');
    expect(screen.getByTestId('where').textContent).toBe(`/login?next=${encodeURIComponent('/inventory/scan?x=1')}`);
  });

  it('redirects an authenticated user WITHOUT an organization to onboarding', () => {
    session = { status: 'authenticated', organization: null, memberships: [] };
    renderAt('/inventory');
    expect(screen.getByTestId('where').textContent).toBe(ONBOARDING_PATH);
  });

  it('treats only CLOSED memberships as "no organization"', () => {
    session = { status: 'authenticated', organization: null, memberships: [{ organizationId: 'o9', organizationStatus: 'CLOSED' }] };
    renderAt('/inventory');
    expect(screen.getByTestId('where').textContent).toBe(ONBOARDING_PATH);
  });

  it('lets an authenticated user with an organization through', () => {
    renderAt('/inventory');
    expect(screen.getByTestId('app')).toBeInTheDocument();
  });

  it('loginRedirectTarget never loops on the root path', () => {
    expect(loginRedirectTarget('/', '')).toBe('/login');
    expect(loginRedirectTarget('/a', '?b=1')).toBe('/login?next=%2Fa%3Fb%3D1');
  });
});
