// GET /api/v1/inventory/transactions - additive integration history filters (reasons / ownIntegrationReasons /
// excludeOwnIntegrationReasons / actorSubject). The integrated product shows ITS vocabulary for the rows it wrote (NoraMedi:
// external_reversal -> treatment_use_reversal, a committed reservation of a procedure -> treatment_completed, the human of a
// service row as performer); its history filters must select exactly those rows. Another integration's rows never match through
// the own-integration predicates; site scope and X-Total-Count are unchanged.
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { prisma, resetDatabase } from '../../support/db.js';
import { api } from '../../support/http.js';
import { createMember } from '../../support/factories.js';
import { createIntegration, createItem, federatedToken, provisionTenant, type TestIntegration } from './helpers.js';

let integ: TestIntegration;
beforeEach(async () => {
  await resetDatabase();
  integ = await createIntegration();
});
afterAll(() => prisma.$disconnect());

async function world() {
  const t = await provisionTenant(integ);
  const owner = await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'owner-sub' });
  const mina = await federatedToken(integ, { org: t.extOrg, orgRole: 'OWNER', sub: 'mina-sub' });
  const partner = await createIntegration({ kind: 'PARTNER' });
  const otherNoramedi = await createIntegration(); // a SECOND NoraMedi-kind integration: same source string, different identity
  const svc = await prisma.user.create({ data: { email: `svc-${randomUUID()}@service.norastock.invalid`, name: 'NoraMedi (service)', passwordHash: null } });
  const item = await createItem(t.s1, t.organizationId);
  const item2 = await createItem(t.s2, t.organizationId);
  const own = { externalSource: 'noramedi', writtenByIntegrationId: integ.id };
  const mk = (tag: string, data: Record<string, unknown>, siteId = t.s1, itemId = item.id) =>
    prisma.inventoryTransaction.create({ data: { siteId, itemId, type: 'out', quantity: 1, performedById: svc.id, notes: tag, ...data } as never }).then((r) => [tag, r.id] as const);
  const rows = Object.fromEntries(await Promise.all([
    mk('r1-migrated-reversal', { type: 'in', reason: 'treatment_use_reversal', performedById: mina.userId }),
    mk('r2-own-reversal', { type: 'in', reason: 'external_reversal', referenceType: 'REVERSAL', externalActorRef: 'mina-sub', ...own }),
    mk('r3-partner-reversal', { type: 'in', reason: 'external_reversal', referenceType: 'REVERSAL', externalActorRef: 'mina-sub', externalSource: `partner-${partner.id.slice(0, 8)}`, writtenByIntegrationId: partner.id }),
    mk('r4-own-commit-proc', { reason: 'reservation_committed', referenceType: 'RESERVATION', externalRefType: 'treatment_procedure', externalActorRef: 'mina-sub', ...own }),
    mk('r5-own-commit-pkg', { reason: 'reservation_committed', referenceType: 'RESERVATION', externalRefType: 'package_application', externalActorRef: 'other-sub', ...own }),
    mk('r6-partner-commit-proc', { reason: 'reservation_committed', referenceType: 'RESERVATION', externalRefType: 'treatment_procedure', externalSource: `partner-${partner.id.slice(0, 8)}`, writtenByIntegrationId: partner.id }),
    mk('r7-native-by-mina', { type: 'in', reason: 'purchase', performedById: mina.userId }),
    mk('r8-own-warn-consume', { reason: 'treatment_completed', referenceType: 'treatment_procedure', externalRefType: 'treatment_procedure', externalActorRef: 'mina-sub', ...own }),
    mk('r9-other-noramedi-commit', { reason: 'reservation_committed', referenceType: 'RESERVATION', externalRefType: 'treatment_procedure', externalActorRef: 'mina-sub', externalSource: 'noramedi', writtenByIntegrationId: otherNoramedi.id }),
    mk('r10-own-other-site', { reason: 'external_reversal', type: 'in', referenceType: 'REVERSAL', externalActorRef: 'mina-sub', ...own }, t.s2, item2.id),
    mk('r11-native-consume-by-mina', { reason: 'treatment_completed', performedById: mina.userId }),
    mk('r12-own-delegated-by-mina', { reason: 'usage', referenceType: 'CUSTODY_EVENT', performedById: mina.userId, ...own }),
  ]));
  return { t, owner, mina, rows, svc };
}

const tags = (body: Array<{ notes: string }>) => body.map((r) => r.notes).sort();

describe('history filters for an integration session', () => {
  it('legacy reason views: own-integration reasons are added, other integrations never match through them', async () => {
    const { t, owner } = await world();
    const get = (q: Record<string, string>) => api(owner.token).get('/api/v1/inventory/transactions').query({ siteId: t.s1, limit: '100', ...q });
    const rev = await get({ reasons: 'treatment_use_reversal', ownIntegrationReasons: 'external_reversal' });
    expect(rev.status).toBe(200);
    expect(tags(rev.body)).toEqual(['r1-migrated-reversal', 'r2-own-reversal']);
    expect(rev.headers['x-total-count']).toBe('2');
    expect(tags((await get({ reasons: 'treatment_completed', ownIntegrationReasons: 'reservation_committed:treatment_procedure' })).body)).toEqual(['r11-native-consume-by-mina', 'r4-own-commit-proc', 'r8-own-warn-consume']);
    expect(tags((await get({ reasons: 'package_completed', ownIntegrationReasons: 'reservation_committed:package_application' })).body)).toEqual(['r5-own-commit-pkg']);
    // the raw NoraStock reasons as the integration shows them: only rows it did NOT turn into its own vocabulary
    expect(tags((await get({ reasons: 'reservation_committed', excludeOwnIntegrationReasons: 'reservation_committed:treatment_procedure,reservation_committed:package_application' })).body)).toEqual(['r6-partner-commit-proc', 'r9-other-noramedi-commit']);
    expect(tags((await get({ reasons: 'external_reversal', excludeOwnIntegrationReasons: 'external_reversal' })).body)).toEqual(['r3-partner-reversal']);
    // the plain filters are unchanged
    expect(tags((await get({ reason: 'external_reversal' })).body)).toEqual(['r2-own-reversal', 'r3-partner-reversal']);
    expect(tags((await get({ reasons: 'purchase,usage' })).body)).toEqual(['r12-own-delegated-by-mina', 'r7-native-by-mina']);
  });

  it('actorSubject: rows the human performed himself plus the own integration\'s rows written on his behalf; paging and total stay exact', async () => {
    const { t, owner, mina, svc } = await world();
    const get = (q: Record<string, string>) => api(owner.token).get('/api/v1/inventory/transactions').query({ siteId: t.s1, ...q });
    const all = await get({ actorSubject: 'mina-sub', limit: '100' });
    expect(all.status).toBe(200);
    // not r3 (partner act), not r9 (other NoraMedi integration's act), not r10 (other site), not r5 (another human)
    expect(tags(all.body)).toEqual(['r1-migrated-reversal', 'r11-native-consume-by-mina', 'r12-own-delegated-by-mina', 'r2-own-reversal', 'r4-own-commit-proc', 'r7-native-by-mina', 'r8-own-warn-consume']);
    expect(all.headers['x-total-count']).toBe('7');
    const page = await get({ actorSubject: 'mina-sub', limit: '3', offset: '6', sort: 'date', order: 'asc' });
    expect(page.body).toHaveLength(1);
    expect(page.headers['x-total-count']).toBe('7');
    // combined with a reason view
    expect(tags((await get({ actorSubject: 'mina-sub', reasons: 'treatment_use_reversal', ownIntegrationReasons: 'external_reversal' })).body)).toEqual(['r1-migrated-reversal', 'r2-own-reversal']);
    // the service user itself: its own-integration act rows are attributed to their humans, so only rows without an act remain
    expect((await get({ performedById: svc.id, limit: '100' })).body.length).toBe(7); // raw performer filter unchanged
    // an unknown subject: only rows written on its behalf (none here), never everything
    const none = await get({ actorSubject: 'nobody-sub' });
    expect(none.status).toBe(200);
    expect(none.body).toEqual([]);
    expect(none.headers['x-total-count']).toBe('0');
    expect(mina.userId).toBeTruthy();
  });

  it('validation: exclusive / malformed params and integration-only params on a native session -> 400', async () => {
    const { t, owner } = await world();
    const get = (tok: string, q: Record<string, string>) => api(tok).get('/api/v1/inventory/transactions').query({ siteId: t.s1, ...q });
    const bad: Array<Record<string, string>> = [
      { reason: 'purchase', reasons: 'usage' }, { reasons: 'a b' }, { ownIntegrationReasons: 'x:y:z' }, { reasons: Array(21).fill('usage').join(',') },
      { excludeOwnIntegrationReasons: 'external_reversal' }, { actorSubject: 'x'.repeat(65) }, { actorSubject: 'mina-sub', performedById: 'u' },
    ];
    for (const q of bad) {
      const r = await get(owner.token, q);
      expect(r.status, JSON.stringify(q)).toBe(400);
      expect(r.body.code).toBe('INVENTORY_HISTORY_INVALID_FILTER');
    }
    const native = await createMember(t.organizationId, { role: 'OWNER', allSites: true });
    const integrationOnly: Array<Record<string, string>> = [{ ownIntegrationReasons: 'external_reversal' }, { reasons: 'purchase', excludeOwnIntegrationReasons: 'external_reversal' }, { actorSubject: 'mina-sub' }];
    for (const q of integrationOnly) {
      expect((await get(native.token, q)).status, JSON.stringify(q)).toBe(400);
    }
    expect((await get(native.token, { reasons: 'purchase,treatment_use_reversal' })).status).toBe(200); // the plain list is generic
  });
});
