/**
 * NORASTOCK-011 Part B.2: GET /api/integration/v1/migrations/attestation — signed, integration-scoped statement of a recorded import run.
 * The run is produced by the REAL importer against a synthetic bundle.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { verifyWebhookSignature } from '@norastock/contracts/webhook-signature';
import { MigrationAttestationPayload } from '@norastock/contracts';
import { prisma, resetDatabase } from '../../support/db.js';
import { api } from '../../support/http.js';
import { runImport } from '../../../scripts/migration/lib/importer.js';
import { revokeImportRun } from '../../../scripts/migration/lib/importRun.js';
import { newClient } from '../../../scripts/migration/lib/pgutil.js';
import { buildSyntheticBundle, type SyntheticBundle } from '../migration/syntheticBundle.js';
import { createIntegration, mintProvision, mintService, mintUser, provisionTenant, type TestIntegration } from './helpers.js';

const SECRET = 'whsec_attestation_test_secret';
let integ: TestIntegration;
let t: Awaited<ReturnType<typeof provisionTenant>>;
const bundles: SyntheticBundle[] = [];

beforeEach(async () => {
  await resetDatabase();
  integ = await createIntegration({ webhookSecret: SECRET });
  t = await provisionTenant(integ);
});
afterEach(() => { bundles.splice(0).forEach((b) => b.cleanup()); });
afterAll(() => prisma.$disconnect());

async function importBundle(over: { postLive?: boolean; organizationId?: string; i?: TestIntegration; clinicIds?: string[]; exportedAt?: string } = {}): Promise<SyntheticBundle> {
  const b = buildSyntheticBundle({ organizationId: over.organizationId ?? t.extOrg, clinicIds: over.clinicIds ?? ['s1', 's2'], exportedAt: over.exportedAt });
  bundles.push(b);
  const r = await runImport({ bundleDir: b.dir, databaseUrl: process.env.DATABASE_URL!, issuer: (over.i ?? integ).issuer, apply: true, postLive: over.postLive });
  if (!r.ok || !r.committed) throw new Error(`import failed: ${JSON.stringify(r.problems)} ${r.notes.join(' ')}`);
  return b;
}
const attest = (query: Record<string, string>, i: TestIntegration = integ, token: string = mintProvision(i)) =>
  api().get('/api/integration/v1/migrations/attestation').query(query).set('Authorization', `Assertion ${token}`);
const q = (site = 's1', extra: Record<string, string> = {}) => ({ externalOrganizationId: t.extOrg, externalSiteId: site, ...extra });
const runIds = async () => (await prisma.migrationImportRun.findMany({ orderBy: { importedAt: 'asc' } })).map((r) => r.id);

describe('attestation payload and signature', () => {
  it('returns canonical JSON signed with the integration secret (verifies; fails with another secret / tampered payload)', async () => {
    const b = await importBundle();
    const res = await attest(q('s1'));
    expect(res.status).toBe(200);
    const { payload, signature } = res.body as { payload: string; signature: string };
    expect(Object.keys(res.body)).toEqual(['payload', 'signature']);
    expect(verifyWebhookSignature(SECRET, signature, payload).ok).toBe(true);
    expect(verifyWebhookSignature('another-secret', signature, payload)).toMatchObject({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(verifyWebhookSignature(SECRET, signature, payload.replace('"v":1', '"v":2'))).toMatchObject({ ok: false });

    const p = JSON.parse(payload) as Record<string, unknown>;
    expect(Object.keys(p)).toEqual([
      'v', 'runId', 'issuer', 'externalOrganizationId', 'organizationId', 'externalSiteId', 'siteId', 'siteLinkMatches', 'manifestSha256', 'formatVersion', 'exporterVersion',
      'exportedAt', 'sourceSnapshot', 'targetSchemaMigration', 'reconcileMode', 'reconcileChecks', 'tables', 'status', 'revokedAt', 'revokedReason', 'importedAt', 'supersededByLaterRun', 'issuedAt',
    ]);
    expect(payload).toBe(JSON.stringify(p)); // no whitespace, stable re-serialisation
    expect(MigrationAttestationPayload.safeParse(p).success).toBe(true);
    const run = await prisma.migrationImportRun.findFirstOrThrow();
    expect(p).toMatchObject({
      v: 1, runId: run.id, issuer: integ.issuer, externalOrganizationId: t.extOrg, organizationId: t.organizationId, externalSiteId: 's1', siteId: t.s1, siteLinkMatches: true,
      manifestSha256: b.manifestSha256, formatVersion: 1, exporterVersion: '0.0.0-test', exportedAt: '2026-12-01T10:00:00.000Z', reconcileMode: 'pre-live', status: 'COMPLETED',
      revokedAt: null, revokedReason: null, supersededByLaterRun: false,
    });
    expect(p.importedAt).toBe(run.importedAt.toISOString());
    expect(p.reconcileChecks).toBe(run.reconcileChecks);
    expect(Object.keys(p.tables as object)).toEqual(['InventoryItem', 'InventoryTransaction', 'InventoryBatch', 'InventoryLocation', 'InventoryCustodyRecord', 'InventoryCountSession', 'Supplier', 'PurchaseInvoice']);
    expect((p.tables as Record<string, { rows: number }>).InventoryItem!.rows).toBe(2);
    // each clinic only reports its own tables
    const other = JSON.parse((await attest(q('s2'))).body.payload) as { siteId: string; tables: Record<string, unknown> };
    expect(other.siteId).toBe(t.s2);
    expect(other.tables).not.toEqual(p.tables);
  });

  it('409 ATTESTATION_KEY_MISSING without a webhook secret; the run is still integration-scoped', async () => {
    await importBundle();
    await prisma.integrationClient.update({ where: { id: integ.id }, data: { webhookSecretEnc: null } });
    const res = await attest(q());
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ATTESTATION_KEY_MISSING');
  });
});

describe('scoping', () => {
  it('another integration cannot see this integration run (404); a runId of another organization is 404', async () => {
    const run1 = await importBundle();
    const other = await createIntegration({ webhookSecret: 'whsec_other_secret_value' });
    await provisionTenant(other, t.extOrg); // SAME external organization id under another integration
    expect((await attest(q('s1'), other)).status).toBe(404);
    expect((await attest(q('s1'), other)).body.code).toBe('MIGRATION_RUN_NOT_FOUND');
    // the other integration knowing our runId does not help
    const [id1] = await runIds();
    expect((await attest(q('s1', { runId: id1! }), other)).status).toBe(404);

    // a second organization of the SAME integration
    const t2 = await provisionTenant(integ, 'org-two', 'o2-');
    await importBundle({ organizationId: 'org-two', clinicIds: ['o2-s1', 'o2-s2'] });
    const ids = await runIds();
    const org2Run = ids[1]!;
    expect((await attest(q('s1', { runId: org2Run }))).status).toBe(404); // runId of org two asked under org one
    expect((await attest({ externalOrganizationId: 'org-two', externalSiteId: 'o2-s1', runId: org2Run })).status).toBe(200);
    expect((await attest({ externalOrganizationId: 'org-two', externalSiteId: 's1' })).status).toBe(404); // site of org one under org two
    expect((await attest({ externalOrganizationId: 'org-nobody', externalSiteId: 's1' })).status).toBe(404);
    expect(t2.organizationId).not.toBe(t.organizationId);
    expect(run1.manifestSha256).toBeTruthy();
    // a site the run does not cover
    expect((await attest(q('s9'))).status).toBe(404);
  });

  it('authentication: provision assertion required (401), user/service assertion refused, replay refused, bad query 400', async () => {
    await importBundle();
    expect((await api().get('/api/integration/v1/migrations/attestation').query(q())).status).toBe(401);
    expect((await attest(q(), integ, mintUser(integ, { org: t.extOrg }))).status).toBe(401);
    expect((await attest(q(), integ, mintService(integ, { org: t.extOrg }))).status).toBe(401);
    const token = mintProvision(integ);
    expect((await attest(q(), integ, token)).status).toBe(200);
    expect((await attest(q(), integ, token)).body.code).toBe('ASSERTION_REPLAYED');
    expect((await attest({ externalOrganizationId: t.extOrg })).status).toBe(400);
  });
});

describe('run selection and status', () => {
  it('latest run by importedAt; an older run reports supersededByLaterRun; runId selects explicitly', async () => {
    await importBundle();
    await importBundle({ postLive: true });
    const [first, second] = await runIds();
    const latest = JSON.parse((await attest(q('s1'))).body.payload);
    expect(latest).toMatchObject({ runId: second, supersededByLaterRun: false, reconcileMode: 'post-live' });
    const old = JSON.parse((await attest(q('s1', { runId: first! }))).body.payload);
    expect(old).toMatchObject({ runId: first, supersededByLaterRun: true });
  });

  it('a later run that covers only ANOTHER clinic does not supersede this one', async () => {
    await importBundle();
    await importBundle({ clinicIds: ['s2'], postLive: true });
    const [first] = await runIds();
    expect(JSON.parse((await attest(q('s1', { runId: first! }))).body.payload).supersededByLaterRun).toBe(false);
    expect(JSON.parse((await attest(q('s2', { runId: first! }))).body.payload).supersededByLaterRun).toBe(true);
  });

  it('a REVOKED run is still returned, with status REVOKED, time and reason; a revoked later run does not supersede', async () => {
    await importBundle();
    await importBundle({ postLive: true });
    const [first, second] = await runIds();
    const c = newClient(process.env.DATABASE_URL!, 'test-revoke');
    await c.connect();
    try { await revokeImportRun(c, second!, 'DATA_ERROR'); } finally { await c.end(); }
    const latest = JSON.parse((await attest(q('s1'))).body.payload);
    expect(latest).toMatchObject({ runId: second, status: 'REVOKED', revokedReason: 'DATA_ERROR' });
    expect(typeof latest.revokedAt).toBe('string');
    expect(JSON.parse((await attest(q('s1', { runId: first! }))).body.payload)).toMatchObject({ runId: first, status: 'COMPLETED', supersededByLaterRun: false });
  });

  it('site moved / unlinked / re-linked elsewhere -> siteLinkMatches false (the run is still returned)', async () => {
    await importBundle();
    // unlinked
    await prisma.integrationSiteLink.deleteMany({ where: { integrationId: integ.id, externalSiteId: 's2' } });
    const gone = JSON.parse((await attest(q('s2'))).body.payload);
    expect(gone).toMatchObject({ siteLinkMatches: false, siteId: t.s2 });
    expect(JSON.parse((await attest(q('s1'))).body.payload).siteLinkMatches).toBe(true);
    // moved: the external id now points to a different NoraStock site of the same tenant link
    const link = await prisma.integrationTenantLink.findFirstOrThrow({ where: { integrationId: integ.id } });
    const moved = await prisma.site.create({ data: { organizationId: t.organizationId, name: 'Moved' } });
    await prisma.integrationSiteLink.create({ data: { integrationId: integ.id, tenantLinkId: link.id, siteId: moved.id, externalSiteId: 's2' } });
    expect(JSON.parse((await attest(q('s2'))).body.payload)).toMatchObject({ siteLinkMatches: false, siteId: t.s2 });
  });
});
