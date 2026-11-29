/**
 * Bundle reader/verifier. The bundle format is produced by
 * DisKlinikCRM/scripts/norastock-export/export.ts (formatVersion 1).
 */
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import type { Rec } from './pgutil.js';

export const BUNDLE_FORMAT = 'norastock-migration-bundle';
export const BUNDLE_FORMAT_VERSION = 1;

/** Every entity a v1 bundle carries, in the exporter's order. */
export const BUNDLE_ENTITIES = [
  'clinics',
  'users',
  'userClinicRoles',
  'units',
  'locations',
  'suppliers',
  'items',
  'batches',
  'purchaseInvoices',
  'purchaseInvoiceItems',
  'transactions',
  'custodyRecords',
  'custodyEvents',
  'countSessions',
  'countLines',
  'supplierTransactions',
  'recipes',
] as const;
export type BundleEntity = (typeof BUNDLE_ENTITIES)[number];

export interface BundleManifest {
  format: string;
  formatVersion: number;
  exporter: { name: string; version: string };
  source: { system: string; databaseNameSha256: string; serverVersion?: string; snapshot?: string | null };
  exportedAt: string;
  organizationId: string;
  clinicIds: string[];
  clinics: Array<{ id: string; name: string }>;
  privacy: { subjectRefScheme: string; subjectRefKeyCheck: string; rawPatientIdsExported: number; distinctSubjects: number };
  files: Record<string, { file: string; rows: number; bytes: number; sha256: string }>;
  rowCounts: Record<string, number>;
  schemaCheck?: { unmappedSourceColumns: Record<string, string[]> };
  reconciliation: {
    perSite: Record<string, {
      itemCount: number;
      currentStockSum: number;
      batchQuantitySum: number;
      custodyQuantityByLocation: Record<string, number>;
      transactionCount: number;
      transactionQuantityByType: Record<string, number>;
    }>;
    perItem: Record<string, { clinicId: string; currentStock: number; batchQuantitySum: number; custodyQuantityByLocation: Record<string, number> }>;
  };
  warnings: string[];
}

export interface Bundle {
  dir: string;
  manifest: BundleManifest;
  manifestSha256: string;
}

export class BundleError extends Error {
  constructor(message: string, public readonly problems: string[] = []) {
    super(message);
  }
}

async function sha256File(file: string): Promise<{ sha256: string; bytes: number; rows: number }> {
  const hash = createHash('sha256');
  let bytes = 0;
  let rows = 0;
  await new Promise<void>((resolve, reject) => {
    const s = createReadStream(file);
    s.on('data', (d) => {
      const b = d as Buffer;
      hash.update(b);
      bytes += b.length;
      for (let i = 0; i < b.length; i++) if (b[i] === 0x0a) rows++;
    });
    s.on('end', resolve);
    s.on('error', reject);
  });
  return { sha256: hash.digest('hex'), bytes, rows };
}

/** Loads manifest.json and verifies every file's sha256/bytes/rows. Throws BundleError listing every problem. */
export async function loadBundle(dir: string, opts: { expectManifestSha256?: string } = {}): Promise<Bundle> {
  const abs = path.resolve(dir);
  const manifestPath = path.join(abs, 'manifest.json');
  if (!existsSync(manifestPath)) throw new BundleError(`manifest.json not found in ${abs}`);
  const raw = readFileSync(manifestPath, 'utf8');
  const manifestSha256 = createHash('sha256').update(raw).digest('hex');
  if (opts.expectManifestSha256 && opts.expectManifestSha256.toLowerCase() !== manifestSha256) {
    throw new BundleError(`manifest.json sha256 ${manifestSha256} does not match the expected ${opts.expectManifestSha256}`);
  }
  let manifest: BundleManifest;
  try {
    manifest = JSON.parse(raw) as BundleManifest;
  } catch {
    throw new BundleError('manifest.json is not valid JSON');
  }
  const problems: string[] = [];
  if (manifest.format !== BUNDLE_FORMAT) problems.push(`unexpected format ${String(manifest.format)}`);
  if (manifest.formatVersion !== BUNDLE_FORMAT_VERSION) problems.push(`unsupported formatVersion ${String(manifest.formatVersion)}`);
  if (manifest.source?.system !== 'noramedi') problems.push('bundle source is not noramedi');
  if (!manifest.organizationId) problems.push('manifest.organizationId missing');
  if (!Array.isArray(manifest.clinicIds) || manifest.clinicIds.length === 0) problems.push('manifest.clinicIds missing');
  if ((manifest.privacy?.rawPatientIdsExported ?? -1) !== 0) problems.push('manifest.privacy.rawPatientIdsExported must be 0');
  if (problems.length) throw new BundleError('Bundle manifest invalid', problems);

  const declared = new Set<string>();
  for (const entity of BUNDLE_ENTITIES) {
    const f = manifest.files?.[entity];
    if (!f) {
      problems.push(`manifest lacks entity ${entity}`);
      continue;
    }
    if (f.file !== `${entity}.ndjson`) problems.push(`${entity}: unexpected file name ${f.file}`);
    declared.add(f.file);
    const p = path.join(abs, path.basename(f.file));
    if (!existsSync(p)) {
      problems.push(`${entity}: file ${f.file} missing`);
      continue;
    }
    const actual = await sha256File(p);
    if (actual.sha256 !== f.sha256) problems.push(`${entity}: sha256 mismatch (manifest ${f.sha256.slice(0, 12)}..., file ${actual.sha256.slice(0, 12)}...)`);
    if (actual.bytes !== f.bytes) problems.push(`${entity}: byte size mismatch (${actual.bytes} != ${f.bytes})`);
    if (actual.rows !== f.rows) problems.push(`${entity}: row count mismatch (${actual.rows} lines != manifest ${f.rows})`);
    if (manifest.rowCounts?.[entity] !== f.rows) problems.push(`${entity}: rowCounts disagrees with files entry`);
  }
  for (const name of readdirSync(abs)) {
    if (name === 'manifest.json') continue;
    if (!declared.has(name) && statSync(path.join(abs, name)).isFile()) problems.push(`unexpected extra file in bundle: ${name}`);
  }
  if (problems.length) throw new BundleError('Bundle verification failed', problems);
  return { dir: abs, manifest, manifestSha256 };
}

export async function* readEntity(bundle: Bundle, entity: BundleEntity): AsyncGenerator<Rec> {
  const file = path.join(bundle.dir, bundle.manifest.files[entity]!.file);
  const rl = createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of rl) if (line.trim()) yield JSON.parse(line) as Rec;
}

export async function readAll(bundle: Bundle, entity: BundleEntity): Promise<Rec[]> {
  const out: Rec[] = [];
  for await (const r of readEntity(bundle, entity)) out.push(r);
  return out;
}

/** Async-iterates fixed-size batches of an entity. */
export async function* readBatches(bundle: Bundle, entity: BundleEntity, size: number): AsyncGenerator<Rec[]> {
  let buf: Rec[] = [];
  for await (const r of readEntity(bundle, entity)) {
    buf.push(r);
    if (buf.length >= size) {
      yield buf;
      buf = [];
    }
  }
  if (buf.length) yield buf;
}
