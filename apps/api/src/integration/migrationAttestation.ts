/**
 * GET /api/integration/v1/migrations/attestation (contract 1.4.0): the signed, machine-verifiable statement that a CLEAN NoraMedi bulk import
 * of one clinic happened (MigrationImportRun, written by scripts/migration inside the import transaction).
 *
 * Trust model: the payload is signed with the calling integration's webhook secret (the shared secret NoraMedi already holds to verify
 * NoraStock webhooks); only the integration that owns the run can read it. The caller (NoraMedi) re-verifies the MAC, then compares the
 * attested per-table row counts / id digests with its own data. Revoked and superseded runs are still returned (with their status) so the
 * caller can refuse them; `siteLinkMatches` is false when the clinic is no longer linked to the site / tenant link the run imported into.
 */
import type { IntegrationClient } from '@prisma/client';
import { MIGRATION_PROBE_TABLES, type MigrationAttestationResponse } from '@norastock/contracts';
import { signWebhook } from '@norastock/contracts/webhook-signature';
import prisma from '../db.js';
import { conflict, HttpError } from '../http/errors.js';
import { decryptSecret } from '../lib/crypto.js';

export type ClinicTables = Record<string, { rows: number; idsSha256: string }>;
export type RunClinic = { externalSiteId: string; siteId: string; tables: ClinicTables };

function clinicsOf(json: unknown): RunClinic[] {
  return Array.isArray(json) ? (json as RunClinic[]).filter((c) => c && typeof c.externalSiteId === 'string' && typeof c.siteId === 'string') : [];
}

/** jsonb does not preserve key order: emit the probe tables in their contract order (then any unknown key alphabetically) so the payload is deterministic. */
function orderedTables(tables: ClinicTables): ClinicTables {
  const known = MIGRATION_PROBE_TABLES.filter((k) => k in tables);
  const rest = Object.keys(tables).filter((k) => !(MIGRATION_PROBE_TABLES as readonly string[]).includes(k)).sort();
  return Object.fromEntries([...known, ...rest].map((k) => [k, { rows: tables[k]!.rows, idsSha256: tables[k]!.idsSha256 }]));
}

const notFound = () => new HttpError(404, 'MIGRATION_RUN_NOT_FOUND', 'No migration run found');

export async function buildMigrationAttestation(
  client: Pick<IntegrationClient, 'id' | 'issuer' | 'webhookSecretEnc'>,
  q: { externalOrganizationId: string; externalSiteId: string; runId?: string | undefined },
  now: Date = new Date(),
): Promise<MigrationAttestationResponse> {
  // Always scoped by THIS integration and the requested NoraMedi organization: another integration's / organization's runs are invisible.
  const runs = await prisma.migrationImportRun.findMany({
    where: { integrationId: client.id, externalOrganizationId: q.externalOrganizationId, ...(q.runId ? { id: q.runId } : {}) },
    orderBy: [{ importedAt: 'desc' }, { id: 'desc' }],
  });
  const covering = runs.filter((r) => clinicsOf(r.clinics).some((c) => c.externalSiteId === q.externalSiteId));
  const run = covering[0];
  if (!run) throw notFound();
  const clinic = clinicsOf(run.clinics).find((c) => c.externalSiteId === q.externalSiteId)!;

  const later = await prisma.migrationImportRun.findMany({
    where: { integrationId: client.id, externalOrganizationId: q.externalOrganizationId, status: 'COMPLETED', importedAt: { gt: run.importedAt } },
    select: { clinics: true },
  });
  const supersededByLaterRun = later.some((r) => clinicsOf(r.clinics).some((c) => c.externalSiteId === q.externalSiteId));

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
    runId: run.id,
    issuer: client.issuer,
    externalOrganizationId: run.externalOrganizationId,
    organizationId: run.organizationId,
    externalSiteId: clinic.externalSiteId,
    siteId: clinic.siteId,
    siteLinkMatches,
    manifestSha256: run.manifestSha256,
    formatVersion: run.formatVersion,
    exporterVersion: run.exporterVersion,
    exportedAt: run.exportedAt.toISOString(),
    sourceSnapshot: run.sourceSnapshot,
    targetSchemaMigration: run.targetSchemaMigration,
    reconcileMode: run.reconcileMode,
    reconcileChecks: run.reconcileChecks,
    tables: orderedTables(clinic.tables),
    status: run.status,
    revokedAt: run.revokedAt ? run.revokedAt.toISOString() : null,
    revokedReason: run.revokedReason,
    importedAt: run.importedAt.toISOString(),
    supersededByLaterRun,
    issuedAt: now.toISOString(),
  });
  return { payload, signature: signWebhook(secret, payload, Math.floor(now.getTime() / 1000)) };
}
