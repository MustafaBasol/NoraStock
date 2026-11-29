// New NoraStock tests (no NoraMedi counterpart): opaque consume linkage shape validation, subject-linkage visibility including the
// NoraStock-only VIEWER, and the ASSISTANT / PRACTITIONER / WAREHOUSE_STAFF custody permission matrix required by the product.
import { describe, expect, it } from 'vitest';
import { mayViewSubjectLinkage, mayViewPatientLinkage, hasInventoryPermission } from '../../../src/permissions/inventoryPermissions.js';
import { STOCK_ROLES, type StockRole } from '../../../src/permissions/roles.js';
import { evaluateTransition } from '../../../src/services/inventory/custodyStateMachine.js';
import {
  LINKAGE_FIELDS,
  MAX_LINKAGE_REF_LENGTH,
  checkConsumeLinkageVisibility,
  normalizeLinkageRefs,
  validateLinkageShape,
} from '../../../src/services/inventory/custodyLinkageVisibility.js';
import { assertConsumeLinkageShape, CustodyServiceError } from '../../../src/services/inventory/custodyService.js';
import {
  composeCustodyAssignmentBody,
  custodyNotificationExternalId,
  custodyNotificationLinkForRole,
} from '../../../src/services/inventory/custodyNotifications.js';

describe('consume linkage shape (opaque fields, no clinical validation)', () => {
  it('accepts absent, null and ≤200-char strings for every field', () => {
    expect(validateLinkageShape({})).toEqual({ ok: true });
    const full = Object.fromEntries(LINKAGE_FIELDS.map((f) => [f, 'x'.repeat(MAX_LINKAGE_REF_LENGTH)]));
    expect(validateLinkageShape(full)).toEqual({ ok: true });
    expect(validateLinkageShape({ subjectRef: null, externalRefId: undefined })).toEqual({ ok: true });
  });

  it('rejects an over-long string and a non-string, naming the first offending field', () => {
    expect(validateLinkageShape({ subjectRef: 'x'.repeat(MAX_LINKAGE_REF_LENGTH + 1) })).toEqual({ ok: false, field: 'subjectRef' });
    expect(validateLinkageShape({ externalRefId: 42 })).toEqual({ ok: false, field: 'externalRefId' });
    expect(validateLinkageShape({ externalGroupRef: { a: 1 } })).toEqual({ ok: false, field: 'externalGroupRef' });
  });

  it('normalizes blanks to null and trims', () => {
    const n = normalizeLinkageRefs({ subjectRef: '  tok-1 ', externalSource: '', externalRefType: 'treatment_procedure' });
    expect(n.subjectRef).toBe('tok-1');
    expect(n.externalSource).toBeNull();
    expect(n.externalRefType).toBe('treatment_procedure');
    expect(n.externalVisitRef).toBeNull();
  });

  it('checkConsumeLinkageVisibility refuses only a malformed reference (never touches a DB)', async () => {
    const actor = { siteId: 's', organizationId: 'o', actorUserId: 'u', actorRole: 'PRACTITIONER' as StockRole };
    expect(await checkConsumeLinkageVisibility({ id: 'u' }, actor, { subjectRef: 'ok' })).toEqual({ ok: true });
    expect(await checkConsumeLinkageVisibility({ id: 'u' }, actor, { externalVisitRef: 'x'.repeat(201) })).toMatchObject({ ok: false, refused: 'LINKAGE' });
  });

  it('assertConsumeLinkageShape throws CUSTODY_LINKAGE_INVALID (400) for a malformed reference', () => {
    expect(() => assertConsumeLinkageShape({ subjectRef: 7 })).toThrow(CustodyServiceError);
    try {
      assertConsumeLinkageShape({ externalRefId: 'y'.repeat(300) });
    } catch (e) {
      expect((e as CustodyServiceError).code).toBe('CUSTODY_LINKAGE_INVALID');
      expect((e as CustodyServiceError).statusCode).toBe(400);
    }
    expect(assertConsumeLinkageShape({ subjectRef: 'p-1', externalSource: 'noramedi' })).toMatchObject({ subjectRef: 'p-1', externalSource: 'noramedi', externalRefId: null });
  });
});

describe('mayViewSubjectLinkage', () => {
  it('denies WAREHOUSE_STAFF, WAREHOUSE_MANAGER, ASSISTANT and (NoraStock) VIEWER; allows the rest', () => {
    const denied = STOCK_ROLES.filter((r) => !mayViewSubjectLinkage(r)).sort();
    expect(denied).toEqual(['ASSISTANT', 'VIEWER', 'WAREHOUSE_MANAGER', 'WAREHOUSE_STAFF']);
    for (const r of ['OWNER', 'ORG_ADMIN', 'SITE_MANAGER', 'PRACTITIONER', 'FRONT_DESK', 'FINANCE'] as StockRole[]) {
      expect(mayViewSubjectLinkage(r)).toBe(true);
    }
  });
  it('keeps the NoraMedi alias', () => {
    expect(mayViewPatientLinkage).toBe(mayViewSubjectLinkage);
  });
});

describe('role matrix for the custody chain', () => {
  const has = (role: StockRole, p: Parameters<typeof hasInventoryPermission>[1]) => hasInventoryPermission(role, p);

  it('ASSISTANT: general inventory READ-ONLY, can hand over and transport returns, no warehouse/consume/adjust verbs', () => {
    expect(has('ASSISTANT', 'inventory.read')).toBe(true);
    for (const p of ['inventory.receive', 'inventory.adjust', 'inventory.consume', 'inventory.transfer.create', 'inventory.product.manage', 'inventory.loss.approve', 'inventory.count', 'inventory.cost.read'] as const) {
      expect(has('ASSISTANT', p)).toBe(false);
    }
    expect(has('ASSISTANT', 'inventory.handover.create')).toBe(true);
    expect(has('ASSISTANT', 'inventory.return.transport')).toBe(true);
  });

  it('PRACTITIONER consumes; WAREHOUSE_STAFF cannot', () => {
    expect(has('PRACTITIONER', 'inventory.consume')).toBe(true);
    expect(has('WAREHOUSE_STAFF', 'inventory.consume')).toBe(false);
    expect(has('WAREHOUSE_MANAGER', 'inventory.consume')).toBe(false);
  });

  it('VIEWER holds no mutating custody verb', () => {
    for (const p of ['inventory.handover.create', 'inventory.consume', 'inventory.transfer.create', 'inventory.return.create', 'inventory.receive', 'inventory.loss.write'] as const) {
      expect(has('VIEWER', p)).toBe(false);
    }
  });

  it('state machine: an ASSISTANT may hand over only what it currently holds', () => {
    const perms = new Set(['inventory.handover.create'] as const);
    const own = evaluateTransition({
      eventType: 'HANDOVER',
      from: { location: 'STAFF', custodianUserId: 'assistant-1' },
      to: { location: 'PRACTITIONER', custodianUserId: 'dentist-1' },
      actorUserId: 'assistant-1',
      actorPermissions: perms,
    });
    expect(own.ok).toBe(true);
    const foreign = evaluateTransition({
      eventType: 'HANDOVER',
      from: { location: 'STAFF', custodianUserId: 'someone-else' },
      to: { location: 'PRACTITIONER', custodianUserId: 'dentist-1' },
      actorUserId: 'assistant-1',
      actorPermissions: perms,
    });
    expect(foreign.ok).toBe(false);
  });
});

describe('custody notifications (pure parts)', () => {
  it('routes a recipient by actual permission and carries inventory facts only', () => {
    expect(custodyNotificationLinkForRole('PRACTITIONER', ['b', 'a'])).toBe('/inventory/my-custody');
    expect(custodyNotificationLinkForRole('WAREHOUSE_STAFF', ['a'])).toBe('/inventory/custody');
    expect(custodyNotificationLinkForRole('FINANCE', ['b', 'a'])).toBe('/inventory/custody/assigned-to-me/a');
    expect(custodyNotificationLinkForRole(null, ['z'])).toBe('/inventory/custody/assigned-to-me/z');
    const body = composeCustodyAssignmentBody({ kind: 'HANDOVER', itemNames: ['A', 'B', 'C'], parcelCount: 3 });
    expect(body.title).toContain('3');
    expect(body.subtitle).toBe('A, B +1 kalem');
    expect(custodyNotificationExternalId('TRANSFER', 'u1', ['b', 'a'])).toBe(custodyNotificationExternalId('TRANSFER', 'u1', ['a', 'b']));
  });
});
