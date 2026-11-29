/**
 * NoraStock API client. Access token lives in memory only; the refresh token
 * is an httpOnly cookie (`ns_refresh`, path /api/v1/auth) rotated by
 * POST /auth/refresh (requires header `x-norastock-csrf: 1`).
 * Tenant selectors are sent as headers: x-organization-id, x-site-id —
 * selectors only; the server re-derives access on every request.
 */
import axios, { AxiosError, type AxiosInstance, type InternalAxiosRequestConfig } from 'axios';
import type { SessionTokensResponse } from '@norastock/contracts';

let accessToken: string | null = null;
let organizationId: string | null = null;
let siteId: string | null = null;
let onSessionLost: (() => void) | null = null;

export const setAccessToken = (t: string | null) => { accessToken = t; };
export const getAccessToken = () => accessToken;
export const setTenantSelection = (org: string | null, site: string | null) => { organizationId = org; siteId = site; };
export const getTenantSelection = () => ({ organizationId, siteId });
export const setOnSessionLost = (fn: (() => void) | null) => { onSessionLost = fn; };

export const api: AxiosInstance = axios.create({ baseURL: '/api/v1', withCredentials: true });

api.interceptors.request.use((cfg: InternalAxiosRequestConfig) => {
  if (accessToken) cfg.headers.set('Authorization', `Bearer ${accessToken}`);
  if (organizationId && !cfg.headers.has('x-organization-id')) cfg.headers.set('x-organization-id', organizationId);
  if (siteId && !cfg.headers.has('x-site-id')) cfg.headers.set('x-site-id', siteId);
  return cfg;
});

let refreshing: Promise<boolean> | null = null;

export async function refreshAccessToken(): Promise<boolean> {
  refreshing ??= axios
    .post<SessionTokensResponse>('/api/v1/auth/refresh', {}, { withCredentials: true, headers: { 'x-norastock-csrf': '1' } })
    .then((r) => { accessToken = r.data.accessToken; return true; })
    .catch(() => { accessToken = null; return false; })
    .finally(() => { refreshing = null; });
  return refreshing;
}

api.interceptors.response.use(undefined, async (error: AxiosError) => {
  const cfg = error.config as (InternalAxiosRequestConfig & { _retried?: boolean }) | undefined;
  const code = (error.response?.data as { code?: string } | undefined)?.code;
  if (error.response?.status === 401 && cfg && !cfg._retried && !cfg.url?.startsWith('/auth/')) {
    cfg._retried = true;
    if (await refreshAccessToken()) return api(cfg);
    onSessionLost?.();
  } else if (error.response?.status === 401 && code === 'SESSION_INVALID') {
    onSessionLost?.();
  }
  return Promise.reject(error);
});

/** Extract `{ error, code }` from an API error for display. */
export function apiErrorCode(err: unknown): { code: string; message: string } {
  const e = err as AxiosError<{ error?: string; code?: string }>;
  return { code: e.response?.data?.code ?? 'NETWORK_ERROR', message: e.response?.data?.error ?? e.message ?? 'Error' };
}
