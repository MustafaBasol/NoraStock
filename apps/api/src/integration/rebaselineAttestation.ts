/**
 * GET /api/integration/v1/migrations/rebaseline-attestation (contract 1.5.0): the signed, machine-verifiable statement that an
 * organization whose NoraMedi data was imported WITHOUT a MigrationImportRun (pre-1.4.0 import / lost bundle) was independently
 * re-verified against a reconstructed historical baseline (MigrationRebaselineRun, written by scripts/migration/rebaseline.ts).
 *
 * Same trust model as /migrations/attestation: signed with the calling integration's webhook secret, scoped to the integration and
 * the requested NoraMedi organization; revoked and superseded runs are still returned (with their status) so the caller can refuse them.
 * `supersededByLaterRun` is true when a later COMPLETED re-baseline run OR a later COMPLETED import run covers the clinic.
 */
import type { IntegrationClient } from '@prisma/client';
import { MIGRATION_PROBE_TABLES, type MigrationRebaselineAttestationResponse } from '@norastock/contracts';
import { signWebhook } from '@norastock/contracts/webhook-signature';
import prisma from '../db.js';
import { conflict, HttpError } from '../http/errors.js';
import { decryptSecret } from '../lib/crypto.js';

type ClinicTables = Record<string, { rows: number; idsSha256: string }>;
type RunClinic = { externalSiteId: string; siteId: string; tables: ClinicTables };
type CurrentSite = { externalSiteId: string; siteId: string; rows: Record<string, number>; nativeRows: Record<string, number>; explainedChanges: number };
type RunCurrent = { fingerprintSha256: string; sites: CurrentSite[]; explainedChangesByAction?: Record<string, number> };

const clinicsOf = (json: unknown): RunClinic[] =>
  Array.isArray(json) ? (json as RunClinic[]).filter((c) => c && typeof c.externalSiteId === 'string' && typeof c.siteId === 'string') : [];

/** jsonb does not preserve key order: probe tables in contract order (then any unknown key alphabetically). */
function inContractOrder<T>(m: Record<string, T>): Record<string, T> {
  const known = MIGRATION_PROBE_TABLES.filter((k) => k in m);
  const rest = Object.keys(m).filter((k) => !(MIGRATION_PROBE_TABLES as readonly string[]).includes(k)).sort();
  return Object.fromEntries([...known, ...rest].map((k) => [k, m[k]!]));
}
const sortedKeys = <T>(m: Record<string, T>): Record<string, T> => Object.fromEntries(Object.keys(m).sort().map((k) => [k, m[k]!]));

/** Canonical gap object of the payload (fixed key order, rowIds are not part of the signed payload: only their digest). */
function gapOf(json: unknown): { table: string; rows: number; rowIdsSha256: string; rowsCanonicalSha256: string; intervalStart: string; intervalEnd: string } | null {
  if (json === null || json === undefined || typeof json !== 'object') return null;
  const g = json as Record<string, unknown>;
  return { table: String(g.table), rows: Number(g.rows), rowIdsSha256: String(g.rowIdsSha256), rowsCanonicalSha256: String(g.rowsCanonicalSha256), intervalStart: String(g.intervalStart), intervalEnd: String(g.intervalEnd) };
}

const notFound = () => new HttpError(404, 'REBASELINE_RUN_NOT_FOUND', 'No re-baseline run found');

export async function buildRebaselineAttestation(
  client: Pick<IntegrationClient, 'id' | 'issuer' | 'webhookSecretEnc'>,
  q: { externalOrganizationId: string; externalSiteId: string; runId?: string | undefined },
  now: Date = new Date(),
): Promise<MigrationRebaselineAttestationResponse> {
  // Always scoped by THIS integration and the requested NoraMedi organization: another integration's / organization's runs are invisible.
  const runs = await prisma.migrationRebaselineRun.findMany({
    where: { integrationId: client.id, externalOrganizationId: q.externalOrganizationId, ...(q.runId ? { id: q.runId } : {}) },
    orderBy: [{ verifiedAt: 'desc' }, { id: 'desc' }],
  });
  const run = runs.find((r) => clinicsOf(r.clinics).some((c) => c.externalSiteId === q.externalSiteId));
  if (!run) throw notFound();
  const clinic = clinicsOf(run.clinics).find((c) => c.externalSiteId === q.externalSiteId)!;
  const current = run.current as unknown as RunCurrent;
  const cur = (current.sites ?? []).find((s) => s.externalSiteId === q.externalSiteId);
  if (!cur) throw notFound();

  const [laterRebaselines, laterImports] = await Promise.all([
    prisma.migrationRebaselineRun.findMany({
      where: { integrationId: client.id, externalOrganizationId: q.externalOrganizationId, status: 'COMPLETED', verifiedAt: { gt: run.verifiedAt } },
      select: { clinics: true },
    }),
    prisma.migrationImportRun.findMany({
      where: { integrationId: client.id, externalOrganizationId: q.externalOrganizationId, status: 'COMPLETED', importedAt: { gt: run.verifiedAt } },
      select: { clinics: true },
    }),
  ]);
  const supersededByLaterRun = [...laterRebaselines, ...laterImports].some((r) => clinicsOf(r.clinics).some((c) => c.externalSiteId === q.externalSiteId));

  const link = await prisma.integrationSiteLink.findUnique({ where: { integrationId_externalSiteId: { integrationId: client.id, externalSiteId: q.externalSiteId } }, select: { tenantLinkId: true, siteId: true } });
  const siteLinkMatches = link !== null && link.tenantLinkId === run.tenantLinkId && link.siteId === clinic.siteId;

  if (!client.webhookSecretEnc) throw conflict('ATTESTATION_KEY_MISSING', 'The integration has no webhook secret to sign the attestation with');
  let secret: string;
  try {
    secret = decryptSecret(client.webhookSecretEnc);
  } catch {
    throw conflict('ATTESTATION_KEY_MISSING', 'The integration has no usable webhook secret to sign the attestation with');
  }

  // Canonical JSON: keys in exactly this order, no whitespace (JSON.stringify of an insertion-ordered object).
  const payload = JSON.stringify({
    v: 1,
    kind: 'REBASELINE',
    runId: run.id,
    issuer: client.issuer,
    externalOrganizationId: run.externalOrganizationId,
    organizationId: run.organizationId,
    externalSiteId: clinic.externalSiteId,
    siteId: clinic.siteId,
    siteLinkMatches,
    reason: run.reason,
    operatorRef: run.operatorRef,
    verifierVersion: run.verifierVersion,
    original: {
      manifestSha256: run.originalManifestSha256,
      exportedAt: run.originalExportedAt.toISOString(),
      importedAt: run.originalImportedAt.toISOString(),
      importAuditIds: run.originalImportAuditIds,
    },
    baseline: {
      manifestSha256: run.baselineManifestSha256,
      exporterVersion: run.baselineExporterVersion,
      sourceKind: run.baselineSourceKind,
      sourceEvidenceSha256: run.baselineSourceEvidenceSha256,
      asOf: run.baselineAsOf.toISOString(),
    },
    evidenceClass: run.evidenceClass,
    gap: gapOf(run.gap),
    tables: Object.fromEntries(Object.entries(inContractOrder(clinic.tables)).map(([k, v]) => [k, { rows: v.rows, idsSha256: v.idsSha256 }])),
    current: {
      fingerprintSha256: run.currentFingerprintSha256,
      rows: inContractOrder(cur.rows),
      nativeRows: sortedKeys(cur.nativeRows),
      explainedChanges: cur.explainedChanges,
    },
    status: run.status,
    revokedAt: run.revokedAt ? run.revokedAt.toISOString() : null,
    revokedReason: run.revokedReason,
    verifiedAt: run.verifiedAt.toISOString(),
    supersededByLaterRun,
    issuedAt: now.toISOString(),
  });
  return { payload, signature: signWebhook(secret, payload, Math.floor(now.getTime() / 1000)) };
}
