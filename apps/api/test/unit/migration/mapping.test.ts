import { describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import {
  ENTITY_DEFS, EXTERNAL_SOURCE, MappingError, SUBJECT_REF_RE, diffFields, mapTransactionRefs, normalizeValue, sameQty, syntheticEmail, terminalLocation,
  type Anomaly, type TargetCtx,
} from '../../../scripts/migration/lib/mapping.js';

const ctx: TargetCtx = {
  organizationId: 'org-ns',
  siteIdByClinic: new Map([['clinic-1', 'site-1']]),
  userIdBySource: new Map([['u1', 'ns-u1'], ['u2', 'ns-u2']]),
};
const def = (name: string) => ENTITY_DEFS.find((d) => d.entity === name)!;

describe('syntheticEmail', () => {
  it('uses EXACTLY ${sha256(`${issuer}|${externalUserId}`).slice(0,24)}@${integrationId.slice(0,8)}.federated.invalid', () => {
    const issuer = 'https://noramedi.example.test';
    const user = '3f6c2d1e-0000-4000-8000-000000000001';
    const integrationId = 'abcdef12-3456-7890-abcd-ef1234567890';
    const expected = `${createHash('sha256').update(`${issuer}|${user}`).digest('hex').slice(0, 24)}@abcdef12.federated.invalid`;
    expect(syntheticEmail(issuer, user, integrationId)).toBe(expected);
    expect(expected).toMatch(/^[0-9a-f]{24}@abcdef12\.federated\.invalid$/);
  });
  it('differs per issuer and per user', () => {
    expect(syntheticEmail('a', 'u', 'iiiiiiii-x')).not.toBe(syntheticEmail('b', 'u', 'iiiiiiii-x'));
    expect(syntheticEmail('a', 'u', 'iiiiiiii-x')).not.toBe(syntheticEmail('a', 'v', 'iiiiiiii-x'));
  });
});

describe('mapTransactionRefs', () => {
  const run = (src: Record<string, unknown>) => {
    const an: Anomaly[] = [];
    return { refs: mapTransactionRefs({ id: 't1', ...src }, an), an };
  };
  it('leaves non-clinical movements without any external source', () => {
    expect(run({ reason: 'purchase' }).refs).toEqual({ externalSource: null, externalRefType: null, externalRefId: null, externalGroupRef: null, externalServiceRef: null });
  });
  it('procedure movement: treatment_procedure + case group + service', () => {
    expect(run({ treatmentPlanProcedureId: 'p1', treatmentCaseId: 'c1', serviceId: 's1' }).refs).toEqual({
      externalSource: EXTERNAL_SOURCE, externalRefType: 'treatment_procedure', externalRefId: 'p1', externalGroupRef: 'c1', externalServiceRef: 's1',
    });
  });
  it('package application only: package_application + package service ref', () => {
    expect(run({ packageApplicationId: 'a1', treatmentPackageId: 'k1' }).refs).toMatchObject({ externalRefType: 'package_application', externalRefId: 'a1', externalServiceRef: 'k1' });
  });
  it('package_completed with procedure AND application keeps the application and the procedure survives in referenceType/Id', () => {
    const { refs, an } = run({ reason: 'package_completed', treatmentPlanProcedureId: 'p1', packageApplicationId: 'a1', referenceType: 'PROCEDURE', referenceId: 'p1' });
    expect(refs).toMatchObject({ externalRefType: 'package_application', externalRefId: 'a1' });
    expect(an).toEqual([]);
  });
  it('reports an anomaly when a secondary clinical link cannot be represented', () => {
    expect(run({ reason: 'package_completed', treatmentPlanProcedureId: 'p1', packageApplicationId: 'a1' }).an.map((a) => a.code)).toEqual(['SECONDARY_REF_NOT_REPRESENTABLE']);
    const other = run({ reason: 'treatment_use', treatmentPlanProcedureId: 'p1', packageApplicationId: 'a1' });
    expect(other.refs).toMatchObject({ externalRefType: 'treatment_procedure', externalRefId: 'p1' });
    expect(other.an).toHaveLength(1);
    expect(run({ serviceId: 's1', treatmentPackageId: 'k1' }).an).toHaveLength(1);
  });
});

describe('entity mapping', () => {
  it('maps clinicId -> siteId and refuses an unlinked clinic', () => {
    expect(def('units').map({ id: 'u', clinicId: 'clinic-1', name: 'n', abbreviation: 'a', isActive: true, allowsFractionalQuantity: true, createdAt: 'x', updatedAt: 'y' }, ctx, []).siteId).toBe('site-1');
    expect(() => def('units').map({ id: 'u', clinicId: 'nope' }, ctx, [])).toThrow(MappingError);
    expect(() => def('units').map({ id: 'u', clinicId: 'nope' }, ctx, [])).toThrow(/IntegrationSiteLink/);
  });
  it('items: organizationId from the target, maximumStock null, ids preserved', () => {
    const r = def('items').map({ id: 'i1', clinicId: 'clinic-1', name: 'n', currentStock: 3.25, trackingType: 'SERIALIZED' }, ctx, []);
    expect(r).toMatchObject({ id: 'i1', siteId: 'site-1', organizationId: 'org-ns', maximumStock: null, currentStock: 3.25, trackingType: 'SERIALIZED' });
    expect(Object.keys(r)).toEqual(def('items').columns);
  });
  it('transactions: maps users, clears kitId, keeps ledger fields and idempotencyKey', () => {
    const r = def('transactions').map({ id: 't1', clinicId: 'clinic-1', itemId: 'i1', type: 'out', quantity: 2, performedById: 'u1', createdAt: '2026-01-01T00:00:00.123Z', idempotencyKey: 'k', treatmentPlanProcedureId: 'p1' }, ctx, []);
    expect(r).toMatchObject({ id: 't1', performedById: 'ns-u1', kitId: null, idempotencyKey: 'k', externalRefType: 'treatment_procedure', createdAt: '2026-01-01T00:00:00.123Z' });
    expect(() => def('transactions').map({ id: 't2', clinicId: 'clinic-1', performedById: 'ghost' }, ctx, [])).toThrow(/USER_UNMAPPED|not in the bundle/);
  });
  it('custody events: rejects a raw patientId and malformed subject tokens', () => {
    const base = { id: 'e1', clinicId: 'clinic-1', actorUserId: 'u1', type: 'CONSUME', quantity: 1, toLocation: 'CONSUMED' };
    expect(() => def('custodyEvents').map({ ...base, patientId: '0b1c2d3e-0000-4000-8000-000000000009' }, ctx, [])).toThrow(/raw patientId/);
    expect(() => def('custodyEvents').map({ ...base, subjectRef: 'patient-123' }, ctx, [])).toThrow(/nm1_/);
    const ok = def('custodyEvents').map({ ...base, subjectRef: 'nm1_' + 'a'.repeat(40), appointmentId: 'a1', treatmentCaseId: 'c1', treatmentPlanProcedureId: 'p1' }, ctx, []);
    expect(ok).toMatchObject({ externalSource: 'noramedi', externalVisitRef: 'a1', externalGroupRef: 'c1', externalRefType: 'treatment_procedure', externalRefId: 'p1', actorUserId: 'ns-u1' });
    expect('patientId' in ok).toBe(false);
    expect(def('custodyEvents').map(base, ctx, [])).toMatchObject({ externalSource: null, subjectRef: null });
  });
  it('count sessions: CLINIC scope becomes SITE', () => {
    const r = def('countSessions').map({ id: 's', clinicId: 'clinic-1', startedById: 'u1', scopeType: 'CLINIC' }, ctx, []);
    expect(r.scopeType).toBe('SITE');
    expect(def('countSessions').map({ id: 's', clinicId: 'clinic-1', startedById: 'u1', scopeType: 'LOCATION' }, ctx, []).scopeType).toBe('LOCATION');
  });
  it('purchase invoices: the NoraMedi storage documentKey is dropped', () => {
    expect(def('purchaseInvoices').map({ id: 'p', clinicId: 'clinic-1', createdById: 'u1', documentKey: 'tenant/doc.pdf' }, ctx, []).documentKey).toBeNull();
  });
  it('every definition maps to exactly its declared columns (FK-safe order is preserved)', () => {
    expect(ENTITY_DEFS.map((d) => d.entity)).toEqual(['units', 'locations', 'suppliers', 'items', 'batches', 'purchaseInvoices', 'purchaseInvoiceItems', 'transactions', 'countSessions', 'countLines', 'custodyRecords', 'custodyEvents', 'supplierTransactions']);
    expect(ENTITY_DEFS.filter((d) => d.ledger).map((d) => d.entity)).toEqual(['transactions', 'custodyEvents', 'supplierTransactions']);
    for (const d of ENTITY_DEFS) expect(new Set(d.columns).size).toBe(d.columns.length);
  });
});

describe('comparison helpers', () => {
  it('normalizes dates, arrays, null/undefined', () => {
    expect(normalizeValue(undefined)).toBeNull();
    expect(normalizeValue(new Date('2026-01-01T00:00:00.123Z'))).toBe('2026-01-01T00:00:00.123Z');
    expect(normalizeValue(['a', 'b'])).toBe('["a","b"]');
  });
  it('diffFields lists only differing columns', () => {
    expect(diffFields({ a: 1, b: 'x', c: null }, { a: 1, b: 'y', c: undefined }, ['a', 'b', 'c'])).toEqual(['b']);
    expect(diffFields({ q: 1.1 }, { q: 1.1000001 }, ['q'])).toEqual(['q']);
  });
  it('quantities compare within float noise only', () => {
    expect(sameQty(0.1 + 0.2, 0.3)).toBe(true);
    expect(sameQty(10, 10.01)).toBe(false);
  });
  it('terminal custody locations and subject token shape', () => {
    for (const l of ['CONSUMED', 'LOST', 'DAMAGED', 'EXPIRED']) expect(terminalLocation(l)).toBe(true);
    for (const l of ['WAREHOUSE', 'STAFF', 'PRACTITIONER', 'IN_TRANSIT', 'RETURN_PENDING']) expect(terminalLocation(l)).toBe(false);
    expect(SUBJECT_REF_RE.test('nm1_' + '0123456789abcdef0123456789abcdef01234567')).toBe(true);
    expect(SUBJECT_REF_RE.test('nm1_ABC')).toBe(false);
    expect(SUBJECT_REF_RE.test('00000000-0000-4000-8000-000000000000')).toBe(false);
  });
});

describe('parity with the NoraStock federated login', () => {
  it('syntheticEmail equals src/integration/federation.ts#syntheticEmail for the same inputs', async () => {
    const live = await import('../../../src/integration/federation.js');
    for (const [iss, sub, integ] of [['noramedi', 'u-1', '12345678-aaaa-bbbb-cccc-dddddddddddd'], ['https://noramedi.example.test', '3f6c2d1e-0000-4000-8000-000000000001', 'abcdef12-3456-7890-abcd-ef1234567890']] as const) {
      expect(syntheticEmail(iss, sub, integ)).toBe(live.syntheticEmail(iss, sub, integ));
    }
  });
});
