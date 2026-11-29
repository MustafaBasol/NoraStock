/**
 * mainLayoutStockProGate.test.ts — which stock nav groups a (feature entitlement, role) combination renders.
 *
 *   inventory.pro ON            -> exactly ONE converged group ("stockPro"), containing basic stock as an item,
 *                                  never a separate legacy group, never the locked upsell entry
 *   inventory.pro OFF + manager -> the legacy "stock" group PLUS exactly ONE locked Pro entry
 *   inventory.pro OFF + other   -> the legacy "stock" group only (basic inventory is never gated behind Pro)
 *
 * Exercises the REAL pure model (navigation/buildNavGroups.ts) the sidebar renders, plus a route-table check that every
 * converged nav path has a route and that the upsell + legacy routes stay outside the Pro gate.
 */
import { describe, expect, it } from 'vitest';
import { buildNavGroups, buildSettingsLinks, homeRoute, shouldShowProUpsell } from '../../navigation/buildNavGroups';
import { inventoryRoutes } from '../../routes/inventoryRoutes';
import { canViewInventory, canViewInventoryCustody } from '../../utils/permissions';
import type { RouteObject } from 'react-router-dom';

const ROLES = ['OWNER', 'ORG_ADMIN', 'SITE_MANAGER', 'WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF', 'PRACTITIONER', 'FRONT_DESK', 'FINANCE', 'ASSISTANT'];
const ctx = (role: string, hasPro: boolean, hasProcurement = hasPro) => ({
  user: { role }, hasPro, hasProcurement, isOrgAdmin: false, isPlatformAdmin: false,
});
const groupIds = (role: string, hasPro: boolean) => {
  const ids: string[] = buildNavGroups(ctx(role, hasPro)).map((g) => g.id);
  if (shouldShowProUpsell({ user: { role }, hasPro })) ids.push('upsell');
  return ids;
};

describe('Pro ON — convergence', () => {
  it('OWNER -> exactly ONE inventory group, the converged "stockPro"', () => {
    expect(groupIds('OWNER', true)).toEqual(['stockPro']);
  });
  it('the legacy "stock" group and the upsell entry are NEVER rendered alongside it', () => {
    for (const role of ROLES) {
      const ids = groupIds(role, true);
      expect(ids, role).not.toContain('stock');
      expect(ids, role).not.toContain('upsell');
    }
  });
  it('/inventory is still reachable as an item INSIDE the converged group, for every role', () => {
    for (const role of ROLES) {
      const [group] = buildNavGroups(ctx(role, true));
      expect(group?.id, role).toBe('stockPro');
      expect(group.items.map((i) => i.path), role).toContain('/inventory');
    }
  });
  it('OWNER -> the full 13-item canonical IA', () => {
    const [group] = buildNavGroups(ctx('OWNER', true));
    expect(group.items.map((i) => i.path)).toEqual([
      '/inventory/pro', '/inventory', '/inventory/kits', '/inventory/reservations', '/inventory/lot-alerts', '/inventory/scan', '/inventory/custody', '/inventory/suppliers',
      '/inventory/purchase-invoices', '/inventory/purchase-suggestions',
      '/inventory/consumption-report', '/inventory/abc-classification', '/inventory/risk-analysis',
    ]);
  });
  it('without the procurement feature the supplier / purchasing items are absent', () => {
    const [group] = buildNavGroups(ctx('OWNER', true, false));
    const paths = group.items.map((i) => i.path);
    for (const p of ['/inventory/suppliers', '/inventory/purchase-invoices', '/inventory/purchase-suggestions']) expect(paths).not.toContain(p);
  });
  it('operational roles get their real (narrower) item set, never empty', () => {
    for (const role of ['PRACTITIONER', 'WAREHOUSE_STAFF', 'FRONT_DESK', 'FINANCE', 'ASSISTANT']) {
      const [group] = buildNavGroups(ctx(role, true));
      expect(group.items.length, role).toBeGreaterThan(0);
    }
  });
});

describe('Pro OFF — legacy behaviour', () => {
  it('management role -> legacy "stock" group AND exactly one locked upsell entry', () => {
    expect(groupIds('OWNER', false)).toEqual(['stock', 'upsell']);
    expect(groupIds('SITE_MANAGER', false)).toEqual(['stock', 'upsell']);
    expect(buildNavGroups(ctx('OWNER', false))[0].items.map((i) => i.path)).toEqual(['/inventory']);
  });
  it('operational roles -> the legacy stock group only, no advanced-module clutter', () => {
    for (const role of ['PRACTITIONER', 'WAREHOUSE_STAFF', 'WAREHOUSE_MANAGER', 'FRONT_DESK', 'FINANCE', 'ASSISTANT']) {
      expect(groupIds(role, false), role).toEqual(['stock']);
    }
  });
  it('basic /inventory stays reachable for every inventory-viewing role; convergence never gated it behind Pro', () => {
    for (const role of ROLES) {
      const groups = buildNavGroups(ctx(role, false));
      expect(groups.some((g) => g.items.some((i) => i.path === '/inventory')), role).toBe(true);
    }
  });
  it('warehouse roles hold inventory.read and a custody entry point (same predicates the sidebar uses)', () => {
    for (const role of ['WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF']) {
      expect(canViewInventory({ role }), role).toBe(true);
      expect(canViewInventoryCustody({ role }), role).toBe(true);
    }
  });
  it('a role without inventory.read gets no stock group at all', () => {
    expect(buildNavGroups({ ...ctx('OWNER', true), user: { role: 'NOBODY', permissions: [] } })).toEqual([]);
  });
});

describe('route table', () => {
  const collect = (routes: RouteObject[], insideGate = false, out: { path: string; gated: boolean }[] = []) => {
    for (const r of routes) {
      const gated = insideGate || r.element !== undefined && !r.path;
      if (r.path) out.push({ path: r.path, gated: insideGate });
      if (r.children) collect(r.children, gated, out);
    }
    return out;
  };
  const flat = collect(inventoryRoutes);

  it('the upsell route and the legacy /inventory route are declared OUTSIDE the Pro gate', () => {
    expect(flat.find((r) => r.path === '/inventory/pro-upsell')?.gated).toBe(false);
    expect(flat.find((r) => r.path === '/inventory')?.gated).toBe(false);
  });
  it('every converged nav path resolves to a declared route', () => {
    const [group] = buildNavGroups(ctx('OWNER', true));
    for (const item of group.items) expect(flat.some((r) => r.path === item.path), item.path).toBe(true);
  });
  it('the home route is the Pro dashboard when entitled, the stock page otherwise', () => {
    expect(homeRoute(true, true)).toBe('/inventory/pro');
    expect(homeRoute(false, true)).toBe('/inventory');
    expect(homeRoute(true, false)).toBe('/settings/profile');
  });
});

describe('settings links', () => {
  it('admin items only for organization admins', () => {
    expect(buildSettingsLinks({ isOrgAdmin: false }).map((l) => l.path)).toEqual(['/settings/profile']);
    expect(buildSettingsLinks({ isOrgAdmin: true }).map((l) => l.path)).toEqual([
      '/settings/profile', '/settings/organization', '/settings/members', '/settings/sites', '/settings/invitations',
      '/settings/api-keys', '/settings/integrations',
    ]);
  });
});
