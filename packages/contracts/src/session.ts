/** Session API shapes used by the NoraStock web app (`/api/v1`). */
export type StockRoleName =
  | 'OWNER' | 'ORG_ADMIN' | 'SITE_MANAGER' | 'WAREHOUSE_MANAGER' | 'WAREHOUSE_STAFF'
  | 'PRACTITIONER' | 'ASSISTANT' | 'FRONT_DESK' | 'FINANCE' | 'VIEWER';

export type FeatureKeyName = 'inventory' | 'inventory.pro' | 'procurement' | 'api.access' | 'integration.noramedi';

/** POST /api/v1/auth/login | /auth/signup | /auth/refresh | /auth/launch → */
export type SessionTokensResponse = {
  accessToken: string;
  expiresIn: number; // seconds
  /** Refresh token is set as httpOnly cookie `ns_refresh` (path /api/v1/auth). */
  user: SessionUser;
};

export type SessionUser = {
  id: string;
  email: string;
  name: string;
  locale: string;
  isPlatformAdmin: boolean;
  federated: boolean;
  /** E-mail ownership proven (verification link, accepted invitation, reset link) or asserted by a federated product. */
  emailVerified?: boolean;
};

/** GET /api/v1/auth/me */
export type MeResponse = {
  user: SessionUser;
  memberships: Array<{
    organizationId: string;
    organizationName: string;
    organizationSlug: string;
    organizationStatus: 'ACTIVE' | 'SUSPENDED' | 'CLOSED';
    role: StockRoleName;
    allSites: boolean;
  }>;
};

/** GET /api/v1/organizations/:organizationId/context */
export type OrganizationContextResponse = {
  organization: {
    id: string;
    name: string;
    slug: string;
    status: 'ACTIVE' | 'SUSPENDED' | 'CLOSED';
    industry: string;
    defaultLocale: string;
    currency: string;
    timezone: string;
  };
  membershipRole: StockRoleName;
  features: Record<FeatureKeyName, boolean>;
  sites: Array<{
    id: string;
    name: string;
    code: string | null;
    isActive: boolean;
    role: StockRoleName;
    /** Inventory permission verbs the caller holds at this site. */
    permissions: string[];
  }>;
};

/** Standard error body. */
export type ApiErrorBody = { error: string; code: string; details?: Record<string, unknown>; [k: string]: unknown };
