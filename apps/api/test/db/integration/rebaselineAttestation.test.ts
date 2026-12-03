/**
 * NORASTOCK-011 SPEC-011-REBASELINE §2.3: GET /api/integration/v1/migrations/rebaseline-attestation (contract 1.5.0, additive).
 * The run is produced by the REAL importer + the REAL re-baseline verifier against a synthetic bundle.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Prisma } from '@prisma/client';
import { verifyWebhookSignature } from '@norastock/contracts/webhook-signature';
import { MigrationRebaselinePayload } from '@norastock/contracts';
import { prisma, resetDatabase } from '../../support/db.js';
import { api } from '../../support/http.js';
import { runImport } from '../../../scripts/migration/lib/importer.js';
import { runRebaseline } from '../../../scripts/migration/lib/rebaseline.js';
import { buildGapOriginal, buildSyntheticBundle, deriveGapBaseline, GAP_AS_OF, GAP_EXPORTED_AT, type SyntheticBundle } from '../migration/syntheticBundle.js';
import { createIntegration, mintProvision, mintService, mintUser, provisionTenant, type TestIntegration } from './helpers.js';

const SECRET = 'whsec_rebaseline_test_secret';
let integ: TestIntegration;
let t: Awaited<ReturnType<typeof provisionTenant>>;
const cleanups: Array<() => void> = [];

beforeEach(async () => {
  await resetDatabase();
  integ = await createIntegration({ webhookSecret: SECRET });
  t = await provisionTenant(integ);
});
afterEach(() => { cleanups.splice(0).forEach((f) => f()); });
afterAll(() => prisma.$disconnect());

function baselineDir(b: SyntheticBundle): string {
  const root = mkdtempSync(path.join(os.tmpdir(), 'ns-rbatt-'));
  const dir = path.join(root, 'bundle');
  mkdirSync(dir);
  for (const f of readdirSync(b.dir)) copyFileSync(path.join(b.dir, f), path.join(dir, f));
  const m = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  m.baseline = { asOf: '2026-12-01T09:00:00.000Z', sourceKind: 'HISTORICAL_BACKUP', sourceEvidenceSha256: 'e'.repeat(64), evidenceClass: 'HISTORICAL_BACKUP', gap: null };
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m, null, 2) + '\n');
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return dir;
}

/** Real import, drop its run (pre-attestation state), real re-baseline --apply. Returns the rebaseline run id. */
async function rebaselined(over: { organizationId?: string; clinicIds?: string[]; i?: TestIntegration } = {}): Promise<string> {
  const b = buildSyntheticBundle({ organizationId: over.organizationId ?? t.extOrg, clinicIds: over.clinicIds ?? ['s1', 's2'] });
  cleanups.push(b.cleanup);
  const issuer = (over.i ?? integ).issuer;
  const imp = await runImport({ bundleDir: b.dir, databaseUrl: process.env.DATABASE_URL!, issuer, apply: true });
  if (!imp.ok || !imp.committed) throw new Error('import failed');
  await prisma.migrationImportRun.deleteMany({ where: { externalOrganizationId: over.organizationId ?? t.extOrg } });
  const r = await runRebaseline({ bundleDir: baselineDir(b), databaseUrl: process.env.DATABASE_URL!, issuer, reason: 'PRE_ATTESTATION_IMPORT', operatorRef: 'op.test', apply: true });
  if (!r.ok || !r.runId) throw new Error(`rebaseline failed: ${r.code}`);
  return r.runId;
}
const attest = (query: Record<string, string>, i: TestIntegration = integ, token: string = mintProvision(i)) =>
  api().get('/api/integration/v1/migrations/rebaseline-attestation').query(query).set('Authorization', `Assertion ${token}`);
const q = (site = 's1', extra: Record<string, string> = {}) => ({ externalOrganizationId: t.extOrg, externalSiteId: site, ...extra });

describe('payload, canonical key order and signature', () => {
  it('canonical JSON signed with the integration secret; strict contract schema; existing attestation endpoint unaffected', async () => {
    const runId = await rebaselined();
    const res = await attest(q('s1'));
    expect(res.status).toBe(200);
    expect(Object.keys(res.body)).toEqual(['payload', 'signature']);
    const { payload, signature } = res.body as { payload: string; signature: string };
    expect(verifyWebhookSignature(SECRET, signature, payload).ok).toBe(true);
    expect(verifyWebhookSignature('another-secret', signature, payload)).toMatchObject({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(verifyWebhookSignature(SECRET, signature, payload.replace('"v":1', '"v":2'))).toMatchObject({ ok: false });
    const p = JSON.parse(payload) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(Object.keys(p)).toEqual([
      'v', 'kind', 'runId', 'issuer', 'externalOrganizationId', 'organizationId', 'externalSiteId', 'siteId', 'siteLinkMatches', 'reason', 'operatorRef', 'verifierVersion',
      'original', 'baseline', 'evidenceClass', 'gap', 'tables', 'current', 'status', 'revokedAt', 'revokedReason', 'verifiedAt', 'supersededByLaterRun', 'issuedAt',
    ]);
    expect(Object.keys(p.original)).toEqual(['manifestSha256', 'exportedAt', 'importedAt', 'importAuditIds']);
    expect(Object.keys(p.baseline)).toEqual(['manifestSha256', 'exporterVersion', 'sourceKind', 'sourceEvidenceSha256', 'asOf']);
    expect(Object.keys(p.current)).toEqual(['fingerprintSha256', 'rows', 'nativeRows', 'explainedChanges']);
    expect(payload).toBe(JSON.stringify(p));
    expect(MigrationRebaselinePayload.safeParse(p).success).toBe(true);
    expect(p).toMatchObject({ v: 1, kind: 'REBASELINE', runId, issuer: integ.issuer, externalOrganizationId: t.extOrg, organizationId: t.organizationId, externalSiteId: 's1', siteId: t.s1, siteLinkMatches: true, reason: 'PRE_ATTESTATION_IMPORT', operatorRef: 'op.test', status: 'COMPLETED', revokedAt: null, supersededByLaterRun: false });
    expect(p.baseline).toMatchObject({ sourceKind: 'HISTORICAL_BACKUP', asOf: '2026-12-01T09:00:00.000Z' });
    expect(p.evidenceClass).toBe('HISTORICAL_BACKUP');
    expect(p.gap).toBeNull();
    expect(p.tables.InventoryItem.rows).toBe(2);
    // the pre-existing import attestation endpoint still answers (404: no import run exists) with its own error code
    const old = await api().get('/api/integration/v1/migrations/attestation').query(q()).set('Authorization', `Assertion ${mintProvision(integ)}`);
    expect(old.status).toBe(404);
  });

  it('409 ATTESTATION_KEY_MISSING without a webhook secret', async () => {
    await rebaselined();
    await prisma.integrationClient.update({ where: { id: integ.id }, data: { webhookSecretEnc: null } });
    const res = await attest(q());
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ATTESTATION_KEY_MISSING');
  });
});

describe('evidence class HISTORICAL_BACKUP_CORROBORATED_GAP', () => {
  it('the signed payload carries evidenceClass and gap right after baseline, in the pinned key order; rowIds are not signed (digests only)', async () => {
    const b = buildGapOriginal({ organizationId: t.extOrg, clinicIds: ['s1', 's2'] });
    cleanups.push(b.cleanup);
    const imp = await runImport({ bundleDir: b.dir, databaseUrl: process.env.DATABASE_URL!, issuer: integ.issuer, apply: true });
    if (!imp.ok || !imp.committed) throw new Error('import failed');
    await prisma.migrationImportRun.deleteMany({ where: { externalOrganizationId: t.extOrg } });
    const g = deriveGapBaseline({ organizationId: t.extOrg, clinicIds: ['s1', 's2'] });
    cleanups.push(g.cleanup);
    const r = await runRebaseline({ bundleDir: g.dir, databaseUrl: process.env.DATABASE_URL!, issuer: integ.issuer, reason: 'PRE_ATTESTATION_IMPORT', operatorRef: 'op.test', apply: true });
    if (!r.ok || !r.runId) throw new Error(`rebaseline failed: ${r.code}`);

    const res = await attest(q('s1'));
    expect(res.status).toBe(200);
    const { payload, signature } = res.body as { payload: string; signature: string };
    expect(verifyWebhookSignature(SECRET, signature, payload).ok).toBe(true);
    const p = JSON.parse(payload) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(Object.keys(p).slice(11, 18)).toEqual(['verifierVersion', 'original', 'baseline', 'evidenceClass', 'gap', 'tables', 'current']);
    expect(p.evidenceClass).toBe('HISTORICAL_BACKUP_CORROBORATED_GAP');
    expect(Object.keys(p.gap)).toEqual(['table', 'rows', 'rowIdsSha256', 'rowsCanonicalSha256', 'intervalStart', 'intervalEnd']);
    expect(p.gap).toMatchObject({ table: 'InventoryTransaction', rows: 2, intervalStart: GAP_AS_OF, intervalEnd: GAP_EXPORTED_AT });
    expect(p.gap.rowIdsSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(p.original.exportedAt).toBe(GAP_EXPORTED_AT);
    expect(p.baseline.sourceKind).toBe('HISTORICAL_BACKUP'); // the source kind stays the backup; the class is a separate field
    expect(payload).toBe(JSON.stringify(p));
    expect(MigrationRebaselinePayload.safeParse(p).success).toBe(true);
    // the other site of the same run carries the same class + gap
    expect(JSON.parse((await attest(q('s2'))).body.payload).evidenceClass).toBe('HISTORICAL_BACKUP_CORROBORATED_GAP');
  });
});

describe('scoping and authentication', () => {
  it('invisible across integrations and across organizations; unknown site / org / runId are 404', async () => {
    const runId = await rebaselined();
    const other = await createIntegration({ webhookSecret: 'whsec_other_secret_value' });
    await provisionTenant(other, t.extOrg); // same external organization id under another integration
    expect((await attest(q('s1'), other)).status).toBe(404);
    expect((await attest(q('s1', { runId }), other)).status).toBe(404);
    await provisionTenant(integ, 'org-two', 'o2-');
    expect((await attest({ externalOrganizationId: 'org-two', externalSiteId: 'o2-s1', runId })).status).toBe(404); // runId of org one asked under org two
    expect((await attest({ externalOrganizationId: 'org-two', externalSiteId: 's1' })).status).toBe(404);
    expect((await attest({ externalOrganizationId: 'org-nobody', externalSiteId: 's1' })).status).toBe(404);
    expect((await attest(q('s9'))).status).toBe(404);
    expect((await attest(q('s1', { runId }))).status).toBe(200);
  });

  it('provision assertion required (401), user/service assertion refused, replay refused, bad query 400', async () => {
    await rebaselined();
    expect((await api().get('/api/integration/v1/migrations/rebaseline-attestation').query(q())).status).toBe(401);
    expect((await attest(q(), integ, mintUser(integ, { org: t.extOrg }))).status).toBe(401);
    expect((await attest(q(), integ, mintService(integ, { org: t.extOrg }))).status).toBe(401);
    const token = mintProvision(integ);
    expect((await attest(q(), integ, token)).status).toBe(200);
    expect((await attest(q(), integ, token)).body.code).toBe('ASSERTION_REPLAYED');
    expect((await attest({ externalOrganizationId: t.extOrg })).status).toBe(400);
  });
});

describe('status and supersession', () => {
  it('a revoked run reports REVOKED with its reason', async () => {
    const runId = await rebaselined();
    await prisma.migrationRebaselineRun.update({ where: { id: runId }, data: { status: 'REVOKED', revokedAt: new Date(), revokedReason: 'DATA_ERROR' } });
    const p = JSON.parse((await attest(q('s1'))).body.payload);
    expect(p).toMatchObject({ runId, status: 'REVOKED', revokedReason: 'DATA_ERROR' });
    expect(typeof p.revokedAt).toBe('string');
  });

  it('superseded by a later IMPORT run covering the site', async () => {
    const runId = await rebaselined();
    const b = buildSyntheticBundle({ organizationId: t.extOrg, clinicIds: ['s1', 's2'] });
    cleanups.push(b.cleanup);
    // a later import run row for the same site (as a re-import of a re-exported bundle would record)
    const link = await prisma.integrationTenantLink.findFirstOrThrow({ where: { organizationId: t.organizationId } });
    await prisma.migrationImportRun.create({
      data: {
        integrationId: integ.id, tenantLinkId: link.id, organizationId: t.organizationId, externalOrganizationId: t.extOrg, manifestSha256: b.manifestSha256, formatVersion: 1, exporterVersion: 'x',
        exportedAt: new Date(), sourceDatabaseNameSha256: 'a'.repeat(64), targetSchemaMigration: 'm', reconcileMode: 'pre-live', reconcileChecks: 1,
        clinics: [{ externalSiteId: 's1', siteId: t.s1, tables: {} }], importedAt: new Date(Date.now() + 60_000),
      } as never,
    });
    const p = JSON.parse((await attest(q('s1', { runId }))).body.payload);
    expect(p.supersededByLaterRun).toBe(true);
  });

  it('superseded by a later REBASELINE run: the latest is returned by default, the older one is marked superseded', async () => {
    const first = await rebaselined();
    const row = await prisma.migrationRebaselineRun.findUniqueOrThrow({ where: { id: first } });
    const { id: _id, ...rest } = row; // eslint-disable-line @typescript-eslint/no-unused-vars
    const second = await prisma.migrationRebaselineRun.create({ data: { ...rest, gap: Prisma.DbNull, currentFingerprintSha256: 'b'.repeat(64), verifiedAt: new Date(Date.now() + 60_000) } as never });
    const latest = JSON.parse((await attest(q('s1'))).body.payload);
    expect(latest).toMatchObject({ runId: second.id, supersededByLaterRun: false });
    const old = JSON.parse((await attest(q('s1', { runId: first }))).body.payload);
    expect(old).toMatchObject({ runId: first, supersededByLaterRun: true });
  });
});
