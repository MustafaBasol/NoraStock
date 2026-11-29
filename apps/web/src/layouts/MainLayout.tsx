/**
 * MainLayout — NoraStock app shell. Same design language as the NoraMedi shell
 * (white sidebar, 16-high top bar, collapsible on desktop, off-canvas on mobile)
 * restricted to stock navigation, settings, and the organization / site switchers.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Link, Outlet, useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import {
  BarChart3, Bell, Bookmark, Boxes, Building2, Calculator, ChevronDown, Layers, LayoutDashboard, Lock, LogOut, MapPin, Menu, Moon, Package,
  PieChart, Receipt, ScanLine, Settings, Shield, ShieldAlert, ShoppingCart, Sun, Truck, UserCircle, Users, X,
} from 'lucide-react';
import { useSession } from '../context/SessionContext';
import { buildNavGroups, buildSettingsLinks, shouldShowProUpsell } from '../navigation/buildNavGroups';
import { resolveActiveNavPath } from '../utils/navActiveMatch';
import LanguageSwitcher from '../components/common/LanguageSwitcher';
import { useAuth } from '../context/AuthContext';

const ICONS: Record<string, ReactNode> = {
  'layout-dashboard': <LayoutDashboard size={18} />,
  package: <Package size={18} />,
  layers: <Layers size={18} />,
  boxes: <Boxes size={18} />,
  bookmark: <Bookmark size={18} />,
  'scan-line': <ScanLine size={18} />,
  users: <Users size={18} />,
  truck: <Truck size={18} />,
  receipt: <Receipt size={18} />,
  'shopping-cart': <ShoppingCart size={18} />,
  calculator: <Calculator size={18} />,
  'bar-chart': <BarChart3 size={18} />,
  'pie-chart': <PieChart size={18} />,
  'shield-alert': <ShieldAlert size={18} />,
  lock: <Lock size={18} />,
};

const MOBILE_QUERY = '(max-width: 1023px)';
const readMobile = () => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(MOBILE_QUERY).matches : false);

function useIsMobile() {
  const [mobile, setMobile] = useState(readMobile);
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia(MOBILE_QUERY);
    const on = () => setMobile(mq.matches);
    on();
    mq.addEventListener?.('change', on);
    return () => mq.removeEventListener?.('change', on);
  }, []);
  return mobile;
}

function readTheme(): boolean {
  try { return localStorage.getItem('theme') === 'dark' || (!localStorage.getItem('theme') && window.matchMedia?.('(prefers-color-scheme: dark)').matches); } catch { return false; }
}

export default function MainLayout() {
  const { t } = useTranslation(['common', 'inventory']);
  const location = useLocation();
  const session = useSession();
  const { user } = useAuth();
  const isMobile = useIsMobile();
  const [sidebarOpen, setSidebarOpen] = useState(() => !readMobile());
  const [dark, setDark] = useState(readTheme);
  const [menuOpen, setMenuOpen] = useState(false);

  const { memberships, organization, sites, site, isOrgAdmin } = session;
  const hasPro = session.hasFeature('inventory.pro');
  const hasProcurement = session.hasFeature('procurement');

  useEffect(() => { setSidebarOpen(!isMobile); }, [isMobile]);
  useEffect(() => { if (isMobile) setSidebarOpen(false); setMenuOpen(false); }, [location.pathname, isMobile]);
  useEffect(() => {
    document.documentElement.classList.toggle('dark', dark);
    try { localStorage.setItem('theme', dark ? 'dark' : 'light'); } catch { /* ignore */ }
  }, [dark]);

  const groups = useMemo(
    () => buildNavGroups({ user, hasPro, hasProcurement, isOrgAdmin, isPlatformAdmin: Boolean(session.user?.isPlatformAdmin) }),
    [user, hasPro, hasProcurement, isOrgAdmin, session.user?.isPlatformAdmin],
  );
  const settingsLinks = useMemo(() => buildSettingsLinks({ isOrgAdmin }), [isOrgAdmin]);
  const showUpsell = shouldShowProUpsell({ user, hasPro });

  const allPaths = [
    ...groups.flatMap((g) => g.items.map((i) => i.path)),
    ...(showUpsell ? ['/inventory/pro-upsell'] : []),
    ...settingsLinks.map((s) => s.path),
    '/notifications',
    '/platform',
  ];
  const activePath = resolveActiveNavPath(location.pathname, allPaths, location.search);
  const showLabels = isMobile || sidebarOpen;

  const linkClass = (active: boolean) => [
    'flex items-center gap-3 px-3 py-2 rounded-lg text-sm transition-all',
    active
      ? 'bg-primary-50 text-primary-700 font-medium dark:bg-primary-600/20 dark:text-primary-100'
      : 'text-gray-600 hover:bg-gray-50 dark:text-gray-400 dark:hover:bg-gray-800',
    showLabels ? '' : 'justify-center',
  ].join(' ');

  const close = () => { if (isMobile) setSidebarOpen(false); };

  const NavLinkItem = ({ path, icon, label, id }: { path: string; icon: ReactNode; label: string; id: string }) => (
    <Link
      to={path}
      onClick={close}
      title={!showLabels ? label : undefined}
      aria-current={activePath === path ? 'page' : undefined}
      data-testid={`nav-${id}`}
      className={linkClass(activePath === path)}
    >
      <span className="shrink-0">{icon}</span>
      {showLabels && <span className="truncate">{label}</span>}
    </Link>
  );

  return (
    <div className="flex min-h-screen bg-page dark:bg-slate-900" data-testid="app-shell">
      <a
        href="#main-content"
        className="sr-only focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:z-[100] focus:rounded-lg focus:bg-white focus:px-4 focus:py-3 focus:font-bold focus:text-primary-700 focus:shadow-lg"
      >
        {t('common:skipToMain')}
      </a>

      {isMobile && sidebarOpen && (
        <div className="fixed inset-0 z-40 bg-gray-900/50 backdrop-blur-sm" onClick={() => setSidebarOpen(false)} aria-hidden="true" />
      )}

      <aside
        aria-label={t('common:navLabel')}
        className={[
          'bg-white dark:bg-gray-900 border-r border-gray-200 dark:border-gray-700 transition-all duration-300 flex flex-col fixed inset-y-0 z-50',
          isMobile ? 'w-64' : sidebarOpen ? 'w-64' : 'w-20',
          isMobile ? (sidebarOpen ? 'translate-x-0' : '-translate-x-full') : 'translate-x-0',
        ].join(' ')}
      >
        <div className="px-4 h-16 flex items-center border-b border-gray-200 dark:border-gray-700 shrink-0">
          <Link to="/" className="flex items-center gap-2 min-w-0" data-testid="sidebar-brand">
            <span className="w-8 h-8 rounded-lg bg-primary-600 text-white flex items-center justify-center shrink-0" aria-hidden="true">
              <Package size={18} />
            </span>
            {showLabels && (
              <span className="min-w-0 leading-tight">
                <span className="block font-bold text-lg tracking-tight truncate text-gray-900 dark:text-white">{t('common:appName')}</span>
                <span className="block text-[10px] text-gray-400 truncate">{t('common:byPeaknova')}</span>
              </span>
            )}
          </Link>
        </div>

        <nav className="flex-1 overflow-y-auto px-3 py-4 space-y-5" aria-label={t('common:navLabel')}>
          {groups.map((g) => (
            <div key={g.id}>
              {showLabels && <p className="px-3 mb-1 text-[11px] font-semibold uppercase tracking-wide text-gray-400">{t(g.labelKey)}</p>}
              <div className="space-y-0.5">
                {g.items.map((i) => (
                  <NavLinkItem key={i.id} id={i.id} path={i.path} icon={ICONS[i.iconKey]} label={t(i.labelKey)} />
                ))}
                {g.id === 'stock' && showUpsell && (
                  <NavLinkItem id="inventory.upsell" path="/inventory/pro-upsell" icon={ICONS.lock} label={t('inventory:nav.pro.upsell')} />
                )}
              </div>
            </div>
          ))}

          <div>
            {showLabels && <p className="px-3 mb-1 text-[11px] font-semibold uppercase tracking-wide text-gray-400">{t('common:navGroups.settings')}</p>}
            <div className="space-y-0.5">
              {settingsLinks.map((s) => (
                <NavLinkItem key={s.id} id={`settings.${s.id}`} path={s.path} icon={s.id === 'profile' ? <UserCircle size={18} /> : <Settings size={18} />} label={t(s.labelKey)} />
              ))}
              {session.user?.isPlatformAdmin && (
                <NavLinkItem id="platform" path="/platform" icon={<Shield size={18} />} label={t('common:platformAdmin')} />
              )}
            </div>
          </div>
        </nav>

        <div className="px-3 py-3 border-t border-gray-200 dark:border-gray-700 shrink-0">
          <button
            onClick={() => void session.logout()}
            title={!showLabels ? t('common:logout') : undefined}
            className={`w-full flex items-center gap-3 px-3 py-2 text-red-600 hover:bg-red-50 dark:hover:bg-red-900/20 rounded-lg text-sm ${showLabels ? '' : 'justify-center'}`}
          >
            <LogOut size={18} className="shrink-0" />
            {showLabels && <span>{t('common:logout')}</span>}
          </button>
        </div>
      </aside>

      <main className={`flex-1 flex flex-col min-w-0 overflow-x-hidden transition-all duration-300 ${isMobile ? 'ml-0' : sidebarOpen ? 'ml-64' : 'ml-20'}`}>
        <header className="h-16 bg-white dark:bg-gray-900 border-b border-gray-200 dark:border-gray-700 flex items-center justify-between gap-2 px-3 sm:px-8 sticky top-0 z-30">
          <div className="flex items-center gap-2 sm:gap-3 min-w-0">
            <button
              onClick={() => setSidebarOpen((v) => !v)}
              className="p-2 hover:bg-gray-100 dark:hover:bg-gray-800 rounded-lg text-gray-500 dark:text-gray-400 shrink-0"
              aria-label={sidebarOpen ? t('common:closeMenu') : t('common:openMenu')}
              data-testid="sidebar-toggle"
            >
              {sidebarOpen ? <X size={20} /> : <Menu size={20} />}
            </button>

            {memberships.length > 0 && (
              <label className="hidden sm:flex items-center gap-1.5 min-w-0 text-sm text-gray-600 dark:text-gray-300">
                <Building2 size={16} className="shrink-0" aria-hidden="true" />
                <span className="sr-only">{t('common:switchOrganization')}</span>
                <select
                  data-testid="org-switcher"
                  value={organization?.id ?? ''}
                  onChange={(e) => void session.selectOrganization(e.target.value)}
                  className="max-w-[12rem] truncate rounded-lg border border-gray-300 bg-white px-2 py-1 text-sm dark:border-gray-600 dark:bg-gray-800"
                >
                  {memberships.filter((m) => m.organizationStatus !== 'CLOSED').map((m) => (
                    <option key={m.organizationId} value={m.organizationId}>{m.organizationName}</option>
                  ))}
                </select>
              </label>
            )}

            {sites.length > 0 && (
              <label className="flex items-center gap-1.5 min-w-0 text-sm text-gray-600 dark:text-gray-300">
                <MapPin size={16} className="shrink-0" aria-hidden="true" />
                <span className="sr-only">{t('common:switchSite')}</span>
                <select
                  data-testid="site-switcher"
                  title={t('common:site')}
                  value={site?.id ?? ''}
                  onChange={(e) => session.selectSite(e.target.value)}
                  className="max-w-[10rem] sm:max-w-[14rem] truncate rounded-lg border border-gray-300 bg-white px-2 py-1 text-sm dark:border-gray-600 dark:bg-gray-800"
                >
                  {sites.filter((s) => s.isActive).map((s) => (
                    <option key={s.id} value={s.id}>{s.name}</option>
                  ))}
                </select>
              </label>
            )}
          </div>

          <div className="flex items-center gap-1 sm:gap-2 shrink-0">
            <LanguageSwitcher className="hidden md:inline-flex" />
            <button
              onClick={() => setDark((v) => !v)}
              className="p-2 hover:bg-gray-100 dark:hover:bg-gray-800 rounded-lg text-gray-500 dark:text-gray-400"
              aria-label={t('common:toggleTheme')}
            >
              {dark ? <Sun size={18} /> : <Moon size={18} />}
            </button>
            <Link
              to="/notifications"
              className="p-2 hover:bg-gray-100 dark:hover:bg-gray-800 rounded-lg text-gray-500 dark:text-gray-400"
              aria-label={t('common:notifications')}
              data-testid="notifications-link"
            >
              <Bell size={18} />
            </Link>

            <div className="relative">
              <button
                onClick={() => setMenuOpen((v) => !v)}
                aria-haspopup="menu"
                aria-expanded={menuOpen}
                aria-label={t('common:userMenu')}
                data-testid="user-menu-button"
                className="flex items-center gap-2 pl-2 pr-1 py-1 hover:bg-gray-100 dark:hover:bg-gray-800 rounded-lg"
              >
                <span className="w-8 h-8 rounded-full bg-primary-100 text-primary-700 flex items-center justify-center text-sm font-semibold">
                  {(session.user?.name ?? '?').trim().charAt(0).toUpperCase()}
                </span>
                <span className="hidden sm:block text-left leading-tight">
                  <span className="block text-sm font-medium text-gray-900 dark:text-white max-w-[9rem] truncate">{session.user?.name}</span>
                  {session.role && <span className="block text-[11px] text-gray-500">{t(`common:roles.${session.role}`, { defaultValue: session.role })}</span>}
                </span>
                <ChevronDown size={14} className="hidden sm:block text-gray-400" />
              </button>
              {menuOpen && (
                <div role="menu" data-testid="user-menu" className="absolute right-0 mt-2 w-56 rounded-xl border border-gray-200 bg-white py-1 shadow-lg dark:border-gray-700 dark:bg-gray-800 z-50">
                  <div className="px-4 py-2 text-xs text-gray-500 border-b border-gray-100 dark:border-gray-700 truncate">{session.user?.email}</div>
                  <Link role="menuitem" to="/settings/profile" onClick={() => setMenuOpen(false)} className="flex items-center gap-2 px-4 py-2 text-sm text-gray-700 hover:bg-gray-50 dark:text-gray-200 dark:hover:bg-gray-700">
                    <UserCircle size={16} /> {t('common:profile')}
                  </Link>
                  <div className="px-4 py-2 md:hidden"><LanguageSwitcher /></div>
                  <button role="menuitem" onClick={() => void session.logout()} className="flex w-full items-center gap-2 px-4 py-2 text-sm text-red-600 hover:bg-red-50 dark:hover:bg-red-900/20">
                    <LogOut size={16} /> {t('common:logout')}
                  </button>
                </div>
              )}
            </div>
          </div>
        </header>

        <div id="main-content" tabIndex={-1} className="p-4 sm:p-6 lg:p-8 focus:outline-none">
          <Outlet />
        </div>
      </main>
    </div>
  );
}
