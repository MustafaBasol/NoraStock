import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { FeatureKeyName, MeResponse, OrganizationContextResponse, SessionTokensResponse, StockRoleName } from '@norastock/contracts';
import { api, refreshAccessToken, setAccessToken, setOnSessionLost, setTenantSelection } from '../lib/api';

const ORG_KEY = 'norastock.org';
const SITE_KEY = 'norastock.site';
const store = {
  get: (k: string) => { try { return localStorage.getItem(k); } catch { return null; } },
  set: (k: string, v: string | null) => { try { if (v) localStorage.setItem(k, v); else localStorage.removeItem(k); } catch { /* ignore */ } },
};

type SiteEntry = OrganizationContextResponse['sites'][number];

export type SessionValue = {
  status: 'loading' | 'anonymous' | 'authenticated';
  user: MeResponse['user'] | null;
  memberships: MeResponse['memberships'];
  organization: OrganizationContextResponse['organization'] | null;
  membershipRole: StockRoleName | null;
  sites: SiteEntry[];
  site: SiteEntry | null;
  /** Role at the current site (or membership role when no site). */
  role: StockRoleName | null;
  permissions: ReadonlySet<string>;
  features: Partial<Record<FeatureKeyName, boolean>>;
  hasPermission: (p: string) => boolean;
  hasFeature: (f: FeatureKeyName) => boolean;
  isOrgAdmin: boolean;
  selectOrganization: (id: string) => Promise<void>;
  selectSite: (id: string) => void;
  login: (email: string, password: string) => Promise<void>;
  /** Adopt tokens from signup / invitation accept / launch. */
  adoptSession: (tokens: SessionTokensResponse) => Promise<void>;
  logout: () => Promise<void>;
  reload: () => Promise<void>;
};

const SessionContext = createContext<SessionValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<SessionValue['status']>('loading');
  const [me, setMe] = useState<MeResponse | null>(null);
  const [ctx, setCtx] = useState<OrganizationContextResponse | null>(null);
  const [siteId, setSiteId] = useState<string | null>(store.get(SITE_KEY));

  const loadOrg = useCallback(async (organizationId: string, preferredSite: string | null) => {
    setTenantSelection(organizationId, null);
    const { data } = await api.get<OrganizationContextResponse>(`/organizations/${organizationId}/context`);
    const active = data.sites.filter((s) => s.isActive);
    const site = active.find((s) => s.id === preferredSite) ?? active[0] ?? data.sites[0] ?? null;
    setCtx(data);
    setSiteId(site?.id ?? null);
    setTenantSelection(organizationId, site?.id ?? null);
    store.set(ORG_KEY, organizationId);
    store.set(SITE_KEY, site?.id ?? null);
  }, []);

  const bootstrap = useCallback(async () => {
    try {
      const { data } = await api.get<MeResponse>('/auth/me');
      setMe(data);
      const activeMemberships = data.memberships.filter((m) => m.organizationStatus !== 'CLOSED');
      const orgId = activeMemberships.find((m) => m.organizationId === store.get(ORG_KEY))?.organizationId ?? activeMemberships[0]?.organizationId;
      if (orgId) await loadOrg(orgId, store.get(SITE_KEY));
      else setCtx(null);
      setStatus('authenticated');
    } catch {
      setMe(null);
      setCtx(null);
      setStatus('anonymous');
    }
  }, [loadOrg]);

  useEffect(() => {
    setOnSessionLost(() => { setAccessToken(null); setMe(null); setCtx(null); setStatus('anonymous'); });
    void (async () => {
      if (await refreshAccessToken()) await bootstrap();
      else setStatus('anonymous');
    })();
    return () => setOnSessionLost(null);
  }, [bootstrap]);

  const adoptSession = useCallback(async (tokens: SessionTokensResponse) => {
    setAccessToken(tokens.accessToken);
    await bootstrap();
  }, [bootstrap]);

  const login = useCallback(async (email: string, password: string) => {
    const { data } = await api.post<SessionTokensResponse>('/auth/login', { email, password });
    await adoptSession(data);
  }, [adoptSession]);

  const logout = useCallback(async () => {
    try { await api.post('/auth/logout', {}, { headers: { 'x-norastock-csrf': '1' } }); } catch { /* ignore */ }
    setAccessToken(null);
    setTenantSelection(null, null);
    setMe(null);
    setCtx(null);
    setStatus('anonymous');
  }, []);

  const value = useMemo<SessionValue>(() => {
    const site = ctx?.sites.find((s) => s.id === siteId) ?? null;
    const permissions = new Set(site?.permissions ?? []);
    const features: Partial<Record<FeatureKeyName, boolean>> = ctx?.features ?? {};
    const role = site?.role ?? ctx?.membershipRole ?? null;
    return {
      status,
      user: me?.user ?? null,
      memberships: me?.memberships ?? [],
      organization: ctx?.organization ?? null,
      membershipRole: ctx?.membershipRole ?? null,
      sites: ctx?.sites ?? [],
      site,
      role,
      permissions,
      features,
      hasPermission: (p) => permissions.has(p),
      hasFeature: (f) => features[f] === true,
      isOrgAdmin: ctx?.membershipRole === 'OWNER' || ctx?.membershipRole === 'ORG_ADMIN',
      selectOrganization: (id) => loadOrg(id, null),
      selectSite: (id) => {
        setSiteId(id);
        setTenantSelection(ctx?.organization.id ?? null, id);
        store.set(SITE_KEY, id);
      },
      login,
      adoptSession,
      logout,
      reload: bootstrap,
    };
  }, [status, me, ctx, siteId, loadOrg, login, adoptSession, logout, bootstrap]);

  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionValue {
  const v = useContext(SessionContext);
  if (!v) throw new Error('useSession must be used inside <SessionProvider>');
  return v;
}
