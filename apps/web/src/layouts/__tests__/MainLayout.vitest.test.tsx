import { describe, expect, it, vi, beforeEach } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import '../../i18n';
import i18n from '../../i18n';
import MainLayout from '../MainLayout';
import { ROLE_INVENTORY_PERMISSIONS } from '../../utils/inventoryRoleMatrix';

const logout = vi.fn();
const selectSite = vi.fn();
const selectOrganization = vi.fn();
let session: any;
vi.mock('../../context/SessionContext', () => ({ useSession: () => session }));

function make(over: Record<string, unknown> = {}) {
  const role = (over.role as string) ?? 'OWNER';
  const features = (over.features as Record<string, boolean>) ?? { inventory: true, 'inventory.pro': true, procurement: true };
  const permissions = new Set(ROLE_INVENTORY_PERMISSIONS[role as keyof typeof ROLE_INVENTORY_PERMISSIONS] ?? []);
  return {
    status: 'authenticated',
    user: { id: 'u1', email: 'a@b.c', name: 'Ada Lovelace', locale: 'en', isPlatformAdmin: false, federated: false },
    memberships: [
      { organizationId: 'o1', organizationName: 'Acme', organizationSlug: 'acme', organizationStatus: 'ACTIVE', role, allSites: true },
      { organizationId: 'o2', organizationName: 'Globex', organizationSlug: 'globex', organizationStatus: 'ACTIVE', role, allSites: true },
    ],
    organization: { id: 'o1', name: 'Acme' },
    membershipRole: role,
    sites: [
      { id: 's1', name: 'Main depot', code: null, isActive: true, role, permissions: [...permissions] },
      { id: 's2', name: 'Annex', code: null, isActive: true, role, permissions: [...permissions] },
      { id: 's3', name: 'Closed', code: null, isActive: false, role, permissions: [] },
    ],
    site: { id: 's1', name: 'Main depot', code: null, isActive: true, role, permissions: [...permissions] },
    role,
    permissions,
    features,
    hasPermission: (p: string) => permissions.has(p),
    hasFeature: (f: string) => features[f] === true,
    isOrgAdmin: role === 'OWNER' || role === 'ORG_ADMIN',
    selectOrganization,
    selectSite,
    logout,
    ...over,
  };
}

function renderShell(path = '/inventory') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route element={<MainLayout />}>
          <Route path="*" element={<div data-testid="page">page</div>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(async () => {
  logout.mockReset();
  selectSite.mockReset();
  selectOrganization.mockReset();
  await i18n.changeLanguage('en');
  session = make();
});

describe('MainLayout — NoraStock shell', () => {
  it('brands as NoraStock by Peaknova and carries no NoraMedi branding', () => {
    renderShell();
    const brand = screen.getByTestId('sidebar-brand');
    expect(brand).toHaveTextContent('NoraStock');
    expect(brand).toHaveTextContent('Peaknova');
    expect(document.body.textContent ?? '').not.toMatch(/NoraMedi/i);
  });

  it('renders the converged stock navigation for an owner with Pro + procurement', () => {
    renderShell();
    for (const id of ['inventory.overview', 'inventory.stock', 'inventory.scan', 'inventory.suppliers', 'inventory.riskAnalysis']) {
      expect(screen.getByTestId(`nav-${id}`)).toBeInTheDocument();
    }
  });

  it('marks exactly the most specific route active', () => {
    renderShell('/inventory/scan');
    expect(screen.getByTestId('nav-inventory.scan')).toHaveAttribute('aria-current', 'page');
    expect(screen.getByTestId('nav-inventory.stock')).not.toHaveAttribute('aria-current');
  });

  it('shows admin settings links and hides them for non-admins', () => {
    renderShell();
    for (const id of ['organization', 'members', 'sites', 'invitations', 'api-keys', 'integrations']) {
      expect(screen.getByTestId(`nav-settings.${id}`)).toBeInTheDocument();
    }
    session = make({ role: 'WAREHOUSE_STAFF' });
    document.body.innerHTML = '';
    renderShell();
    expect(screen.getByTestId('nav-settings.profile')).toBeInTheDocument();
    expect(screen.queryByTestId('nav-settings.members')).toBeNull();
    expect(screen.queryByTestId('nav-settings.api-keys')).toBeNull();
  });

  it('shows the platform entry only for platform admins', () => {
    renderShell();
    expect(screen.queryByTestId('nav-platform')).toBeNull();
    document.body.innerHTML = '';
    session = make({ user: { ...make().user, isPlatformAdmin: true } });
    renderShell();
    expect(screen.getByTestId('nav-platform')).toHaveAttribute('href', '/platform');
  });

  it('without inventory.pro: legacy stock group + one locked upsell entry for managers, none for operators', () => {
    session = make({ features: { inventory: true } });
    renderShell();
    expect(screen.getByTestId('nav-inventory.stock')).toBeInTheDocument();
    expect(screen.getByTestId('nav-inventory.upsell')).toHaveAttribute('href', '/inventory/pro-upsell');
    expect(screen.queryByTestId('nav-inventory.scan')).toBeNull();
    document.body.innerHTML = '';
    session = make({ role: 'PRACTITIONER', features: { inventory: true } });
    renderShell();
    expect(screen.queryByTestId('nav-inventory.upsell')).toBeNull();
  });

  it('site switcher lists active sites only, with the neutral "Site / Location" label, and selects through the session', () => {
    renderShell();
    const select = screen.getByTestId('site-switcher') as HTMLSelectElement;
    expect(select).toHaveAttribute('title', 'Site / Location');
    expect([...select.options].map((o) => o.text)).toEqual(['Main depot', 'Annex']);
    fireEvent.change(select, { target: { value: 's2' } });
    expect(selectSite).toHaveBeenCalledWith('s2');
  });

  it('organization switcher switches through the session', () => {
    renderShell();
    fireEvent.change(screen.getByTestId('org-switcher'), { target: { value: 'o2' } });
    expect(selectOrganization).toHaveBeenCalledWith('o2');
  });

  it('user menu links to the profile, offers logout, and the bell links to /notifications', () => {
    renderShell();
    expect(screen.getByTestId('notifications-link')).toHaveAttribute('href', '/notifications');
    fireEvent.click(screen.getByTestId('user-menu-button'));
    const menu = screen.getByTestId('user-menu');
    expect(within(menu).getByRole('menuitem', { name: /profile/i })).toHaveAttribute('href', '/settings/profile');
    fireEvent.click(within(menu).getByRole('menuitem', { name: /logout/i }));
    expect(logout).toHaveBeenCalled();
  });

  it('language switcher changes the UI language', async () => {
    renderShell();
    fireEvent.change(screen.getAllByTestId('language-switcher')[0], { target: { value: 'tr' } });
    await vi.waitFor(() => expect(i18n.language).toBe('tr'));
    expect(screen.getByTestId('user-menu-button')).toBeInTheDocument();
    await i18n.changeLanguage('en');
  });

  it('renders the routed page inside the main landmark', () => {
    renderShell();
    expect(screen.getByTestId('page')).toBeInTheDocument();
    expect(document.getElementById('main-content')).toContainElement(screen.getByTestId('page'));
  });
});
