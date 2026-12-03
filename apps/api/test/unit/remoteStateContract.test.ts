import { describe, expect, it } from 'vitest';
import { INTEGRATION_CONTRACT_VERSION, MigrationAttestationPayload, RemoteStateRequest, SITE_STATE_REASONS, SUBJECT_STATE_REASONS } from '@norastock/contracts';
import { allActiveSiteLinksSuspended, suspendedSitesOf } from '../../src/integration/remoteState.js';
import { idsSha256 } from '../../scripts/migration/lib/digest.js';

describe('contract 1.4.0 (additive)', () => {
  it('version and closed reason code lists', () => {
    expect(INTEGRATION_CONTRACT_VERSION).toBe('1.4.0');
    expect([...SITE_STATE_REASONS]).toEqual(['operator', 'organization_suspended', 'clinic_suspended', 'entitlement_revoked', 'link_retired', 'resumed']);
    expect([...SUBJECT_STATE_REASONS]).toEqual(['user_deactivated', 'user_reactivated', 'role_changed', 'clinic_access_changed', 'reconcile']);
  });

  const site = { kind: 'site', externalOrganizationId: 'o', externalSiteId: 's', state: 'SUSPENDED', version: 1, reasonCode: 'operator' };
  const subject = { kind: 'subject', externalSubject: 'u', state: 'DISABLED', version: 1, revokeSessions: true, reasonCode: 'user_deactivated' };
  it('RemoteStateRequest is a strict discriminated union with bounded versions', () => {
    expect(RemoteStateRequest.safeParse(site).success).toBe(true);
    expect(RemoteStateRequest.safeParse(subject).success).toBe(true);
    expect(RemoteStateRequest.safeParse({ ...site, extra: 1 }).success).toBe(false);
    expect(RemoteStateRequest.safeParse({ ...site, state: 'DISABLED' }).success).toBe(false);
    expect(RemoteStateRequest.safeParse({ ...subject, state: 'SUSPENDED' }).success).toBe(false);
    expect(RemoteStateRequest.safeParse({ ...site, version: 0 }).success).toBe(false);
    expect(RemoteStateRequest.safeParse({ ...site, version: 2_147_483_648 }).success).toBe(false);
    expect(RemoteStateRequest.safeParse({ ...site, version: 1.5 }).success).toBe(false);
    expect(RemoteStateRequest.safeParse({ ...site, reasonCode: 'user_deactivated' }).success).toBe(false);
    expect(RemoteStateRequest.safeParse({ ...subject, revokeSessions: undefined }).success).toBe(false);
    expect(RemoteStateRequest.safeParse({ ...site, externalSiteId: '' }).success).toBe(false);
    expect(RemoteStateRequest.safeParse({ ...site, kind: 'other' }).success).toBe(false);
  });

  it('MigrationAttestationPayload requires 64-hex digests and v=1', () => {
    const ok = {
      v: 1, runId: 'r', issuer: 'i', externalOrganizationId: 'o', organizationId: 'org', externalSiteId: 's', siteId: 'sid', siteLinkMatches: true, manifestSha256: 'a'.repeat(64), formatVersion: 1,
      exporterVersion: '1', exportedAt: '2026-01-01T00:00:00.000Z', sourceSnapshot: null, targetSchemaMigration: 'm', reconcileMode: 'pre-live', reconcileChecks: 3,
      tables: { InventoryItem: { rows: 0, idsSha256: idsSha256([]) } }, status: 'COMPLETED', revokedAt: null, revokedReason: null, importedAt: '2026-01-01T00:00:00.000Z', supersededByLaterRun: false, issuedAt: '2026-01-01T00:00:00.000Z',
    };
    expect(MigrationAttestationPayload.safeParse(ok).success).toBe(true);
    expect(MigrationAttestationPayload.safeParse({ ...ok, v: 2 }).success).toBe(false);
    expect(MigrationAttestationPayload.safeParse({ ...ok, manifestSha256: 'zz' }).success).toBe(false);
    expect(MigrationAttestationPayload.safeParse({ ...ok, tables: { InventoryItem: { rows: 1, idsSha256: 'x' } } }).success).toBe(false);
  });
});

describe('federated site link state helpers (pure)', () => {
  const s = (siteId: string, suspended: boolean, active = true) => ({ siteId, suspended, active });
  it('suspendedSitesOf / allActiveSiteLinksSuspended', () => {
    expect([...suspendedSitesOf([s('a', true), s('b', false)])]).toEqual(['a']);
    expect(allActiveSiteLinksSuspended([])).toBe(false); // no site link -> not blocked
    expect(allActiveSiteLinksSuspended([s('a', true), s('b', false)])).toBe(false);
    expect(allActiveSiteLinksSuspended([s('a', true), s('b', true)])).toBe(true);
    // inactive links are ignored for the organization-level block (the link/integration status gate handles them)
    expect(allActiveSiteLinksSuspended([s('a', true), s('b', false, false)])).toBe(true);
    expect(allActiveSiteLinksSuspended([s('a', false, false)])).toBe(false);
  });
});

describe('digest', () => {
  it('pins the shared id-set digest', () => {
    expect(idsSha256(['b', 'a', 'c'])).toBe('ea7fb08b7a2dc4619ffb7c7bb38d95a2047935fa165d71b12efd3852a2e6d0cc');
    expect(idsSha256([])).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
  });
});
