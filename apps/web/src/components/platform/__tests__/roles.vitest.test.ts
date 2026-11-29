import { describe, expect, it } from 'vitest';
import { ROLE_RANK, STOCK_ROLES, canGrantRole, canManageMember, grantableRoles } from '../roles';

describe('role rank filtering', () => {
  it('OWNER can grant every role', () => {
    expect(grantableRoles('OWNER')).toEqual([...STOCK_ROLES]);
  });

  it('ORG_ADMIN cannot grant OWNER or ORG_ADMIN but can grant everything below', () => {
    const roles = grantableRoles('ORG_ADMIN');
    expect(roles).not.toContain('OWNER');
    expect(roles).not.toContain('ORG_ADMIN');
    expect(roles).toEqual(STOCK_ROLES.filter((r) => r !== 'OWNER' && r !== 'ORG_ADMIN'));
  });

  it('non-admin roles and missing role grant nothing', () => {
    for (const r of STOCK_ROLES.filter((x) => x !== 'OWNER' && x !== 'ORG_ADMIN')) expect(grantableRoles(r)).toEqual([]);
    expect(grantableRoles(null)).toEqual([]);
    expect(grantableRoles(undefined)).toEqual([]);
  });

  it('ranks match the server table', () => {
    expect(ROLE_RANK.OWNER).toBeGreaterThan(ROLE_RANK.ORG_ADMIN);
    expect(ROLE_RANK.ORG_ADMIN).toBeGreaterThan(ROLE_RANK.SITE_MANAGER);
    expect(canGrantRole('OWNER', 'OWNER')).toBe(true);
    expect(canGrantRole('ORG_ADMIN', 'ORG_ADMIN')).toBe(false);
  });

  it('member management respects rank and federation', () => {
    expect(canManageMember('OWNER', 'ORG_ADMIN', false)).toBe(true);
    expect(canManageMember('ORG_ADMIN', 'ORG_ADMIN', false)).toBe(false);
    expect(canManageMember('ORG_ADMIN', 'OWNER', false)).toBe(false);
    expect(canManageMember('ORG_ADMIN', 'VIEWER', false)).toBe(true);
    expect(canManageMember('OWNER', 'VIEWER', true)).toBe(false);
  });
});
