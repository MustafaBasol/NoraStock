import type { Request } from 'express';
import type { StockRole } from '../permissions/roles.js';
import type { InventoryPermission } from '../permissions/inventoryPermissions.js';

export type AuthPrincipal = {
  id: string;
  email: string;
  name: string;
  locale: string;
  isPlatformAdmin: boolean;
  /** session = interactive (password/federated) user; api_key = organization API key service user */
  kind: 'session' | 'api_key';
  sessionId?: string;
  /** FEDERATED (browser launch) or DELEGATED (server token exchange) — no NoraStock password. */
  federated?: boolean;
  /** True only for DELEGATED sessions: the integrated product's server acting for this user. */
  delegated?: boolean;
  integrationId?: string | null;
  /**
   * SERVICE session of an integration (background operations, no human): bound to one tenant link, an explicit site set and a
   * fixed scope list. Only /api/integration/v1 honours it; every other route refuses it (see authenticate).
   */
  service?: { tenantLinkId: string; siteIds: string[]; scopes: string[]; actorRef: string | null };
  apiKey?: { id: string; organizationId: string; role: StockRole; siteIds: string[]; scopes: string[] };
};

export type OrganizationContext = {
  organizationId: string;
  membershipId: string | null;
  /** Membership role (org-wide when OWNER/ORG_ADMIN or allSites). */
  role: StockRole;
  allSites: boolean;
};

export type InventoryContext = {
  organizationId: string;
  siteId: string;
  role: StockRole;
  permissions: ReadonlySet<InventoryPermission>;
  userId: string;
};

export interface AuthRequest extends Request {
  user?: AuthPrincipal;
  org?: OrganizationContext;
  inventoryContext?: InventoryContext;
  requestId?: string;
}
