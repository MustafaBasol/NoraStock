import { afterAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, appendFileSync, readFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BUNDLE_ENTITIES, BundleError, loadBundle, readAll, readBatches, readGapRows } from '../../../scripts/migration/lib/bundle.js';

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** Builds a minimal, internally consistent bundle in a temp dir. */
function makeBundle(rows: Record<string, unknown[]> = {}, tweak?: (m: any) => void): { dir: string; manifestSha: string } { // eslint-disable-line @typescript-eslint/no-explicit-any
  const dir = mkdtempSync(path.join(os.tmpdir(), 'bundle-unit-'));
  dirs.push(dir);
  const files: Record<string, unknown> = {};
  const rowCounts: Record<string, number> = {};
  for (const e of BUNDLE_ENTITIES) {
    const data = (rows[e] ?? []).map((r) => JSON.stringify(r) + '\n').join('');
    writeFileSync(path.join(dir, `${e}.ndjson`), data);
    const n = (rows[e] ?? []).length;
    files[e] = { file: `${e}.ndjson`, rows: n, bytes: Buffer.byteLength(data), sha256: createHash('sha256').update(data).digest('hex') };
    rowCounts[e] = n;
  }
  const manifest = {
    format: 'norastock-migration-bundle', formatVersion: 1, exporter: { name: 'x', version: '1' },
    source: { system: 'noramedi', databaseNameSha256: 'a'.repeat(64) }, exportedAt: new Date().toISOString(),
    organizationId: 'org', clinicIds: ['c1'], clinics: [{ id: 'c1', name: 'C1' }],
    privacy: { subjectRefScheme: 'nm1', subjectRefKeyCheck: 'k', rawPatientIdsExported: 0, distinctSubjects: 0 },
    files, rowCounts, reconciliation: { perSite: {}, perItem: {} }, warnings: [],
  };
  tweak?.(manifest);
  const text = JSON.stringify(manifest, null, 2) + '\n';
  writeFileSync(path.join(dir, 'manifest.json'), text);
  return { dir, manifestSha: createHash('sha256').update(text).digest('hex') };
}

describe('loadBundle', () => {
  it('accepts a consistent bundle and exposes its manifest hash', async () => {
    const { dir, manifestSha } = makeBundle({ items: [{ id: 'i1' }, { id: 'i2' }] });
    const b = await loadBundle(dir, { expectManifestSha256: manifestSha });
    expect(b.manifestSha256).toBe(manifestSha);
    expect((await readAll(b, 'items')).map((r) => r.id)).toEqual(['i1', 'i2']);
    const sizes: number[] = [];
    for await (const batch of readBatches(b, 'items', 1)) sizes.push(batch.length);
    expect(sizes).toEqual([1, 1]);
  });

  it('rejects a modified file, a wrong row count, a missing file and an extra file', async () => {
    const t1 = makeBundle({ items: [{ id: 'i1' }] });
    appendFileSync(path.join(t1.dir, 'items.ndjson'), '{"id":"forged"}\n');
    const e1 = await loadBundle(t1.dir).catch((e) => e);
    expect(e1).toBeInstanceOf(BundleError);
    expect(e1.problems.join('\n')).toMatch(/items: sha256 mismatch/);
    expect(e1.problems.join('\n')).toMatch(/items: row count mismatch/);

    const t2 = makeBundle();
    rmSync(path.join(t2.dir, 'units.ndjson'));
    expect((await loadBundle(t2.dir).catch((e) => e)).problems.join()).toMatch(/units: file units.ndjson missing/);

    const t3 = makeBundle();
    writeFileSync(path.join(t3.dir, 'extra.ndjson'), '{}\n');
    expect((await loadBundle(t3.dir).catch((e) => e)).problems.join()).toMatch(/unexpected extra file/);
  });

  it('rejects wrong format/version/source and any exported raw patient id counter', async () => {
    await expect(loadBundle(makeBundle({}, (m) => { m.formatVersion = 2; }).dir)).rejects.toThrow(/manifest invalid/);
    await expect(loadBundle(makeBundle({}, (m) => { m.source.system = 'other'; }).dir)).rejects.toThrow(/manifest invalid/);
    await expect(loadBundle(makeBundle({}, (m) => { m.privacy.rawPatientIdsExported = 1; }).dir)).rejects.toThrow(/manifest invalid/);
  });

  it('enforces a pinned manifest sha256 and a missing manifest', async () => {
    const { dir } = makeBundle();
    await expect(loadBundle(dir, { expectManifestSha256: 'f'.repeat(64) })).rejects.toThrow(/does not match the expected/);
    await expect(loadBundle(path.join(dir, 'nope'))).rejects.toThrow(/manifest.json not found/);
  });
});

describe('SHA256SUMS (exporter 1.1.0) and baseline manifest fields', () => {
  const NL = String.fromCharCode(10);
  const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');
  /** SHA256SUMS in sha256sum format over every file except itself. */
  function withSums(b: { dir: string }, skip: string[] = []): void {
    const lines = readdirSync(b.dir).filter((n) => n !== 'SHA256SUMS' && !skip.includes(n)).sort().map((n) => `${sha(path.join(b.dir, n))}  ${n}`);
    writeFileSync(path.join(b.dir, 'SHA256SUMS'), lines.join(NL) + NL);
  }
  const problems = async (dir: string): Promise<string> => ((await loadBundle(dir).catch((e) => e)) as BundleError).problems?.join(NL) ?? '';

  it('accepts a bundle whose SHA256SUMS is complete and correct; legacy bundles without it still load', async () => {
    const b = makeBundle({ items: [{ id: 'i1' }] });
    await loadBundle(b.dir); // legacy: no SHA256SUMS
    withSums(b);
    expect((await loadBundle(b.dir)).manifest.organizationId).toBe('org');
  });

  it('BUNDLE_CHECKSUM_MISMATCH: a listed file whose content differs (manifest.json included)', async () => {
    const b = makeBundle();
    withSums(b);
    writeFileSync(path.join(b.dir, 'manifest.json'), readFileSync(path.join(b.dir, 'manifest.json'), 'utf8') + ' ');
    expect(await problems(b.dir)).toMatch(/BUNDLE_CHECKSUM_MISMATCH: manifest.json does not match SHA256SUMS/);
  });

  it('BUNDLE_CHECKSUM_MISMATCH: a listed file that is missing', async () => {
    const b = makeBundle();
    withSums(b);
    writeFileSync(path.join(b.dir, 'SHA256SUMS'), readFileSync(path.join(b.dir, 'SHA256SUMS'), 'utf8') + `${'a'.repeat(64)}  ghost.ndjson${NL}`);
    expect(await problems(b.dir)).toMatch(/BUNDLE_CHECKSUM_MISMATCH: listed file ghost.ndjson is missing/);
  });

  it('BUNDLE_CHECKSUM_MISMATCH: an unlisted extra file, and a manifest that is not listed', async () => {
    const b = makeBundle();
    withSums(b);
    writeFileSync(path.join(b.dir, 'extra.txt'), 'x');
    const p = await problems(b.dir);
    expect(p).toMatch(/BUNDLE_CHECKSUM_MISMATCH: extra.txt is not listed in SHA256SUMS/);
    const b2 = makeBundle();
    withSums(b2, ['manifest.json']);
    expect(await problems(b2.dir)).toMatch(/BUNDLE_CHECKSUM_MISMATCH: manifest.json is not listed/);
  });

  it('BUNDLE_CHECKSUM_MISMATCH: malformed or path-traversing lines', async () => {
    const b = makeBundle();
    withSums(b);
    writeFileSync(path.join(b.dir, 'SHA256SUMS'), readFileSync(path.join(b.dir, 'SHA256SUMS'), 'utf8') + `${'a'.repeat(64)}  ../x${NL}garbage${NL}`);
    expect(await problems(b.dir)).toMatch(/malformed SHA256SUMS line/);
  });

  it('the manifest accepts baseline and excludedProjectionRows', async () => {
    const b = makeBundle({}, (m) => {
      m.baseline = { asOf: '2026-12-01T09:00:00.000Z', sourceKind: 'HISTORICAL_BACKUP', sourceEvidenceSha256: 'e'.repeat(64) };
      m.excludedProjectionRows = { InventoryItem: 2 };
    });
    const loaded = await loadBundle(b.dir);
    expect(loaded.manifest.baseline?.sourceKind).toBe('HISTORICAL_BACKUP');
    expect(loaded.manifest.excludedProjectionRows).toEqual({ InventoryItem: 2 });
  });

  const gapManifest = (m: Record<string, any>) => { // eslint-disable-line @typescript-eslint/no-explicit-any
    m.baseline = { asOf: '2026-12-01T09:00:00.000Z', sourceKind: 'HISTORICAL_BACKUP', sourceEvidenceSha256: 'e'.repeat(64), evidenceClass: 'HISTORICAL_BACKUP_CORROBORATED_GAP',
      gap: { table: 'InventoryTransaction', rows: 1, rowIds: ['t1'], rowIdsSha256: 'a'.repeat(64), rowsCanonicalSha256: 'b'.repeat(64), intervalStart: '2026-12-01T09:00:00.000Z', intervalEnd: '2026-12-01T09:30:00.000Z' } };
  };

  it('gap file: accepted only with manifest.baseline.gap, covered by SHA256SUMS, read back as rows', async () => {
    const b = makeBundle({}, gapManifest);
    writeFileSync(path.join(b.dir, 'gap.InventoryTransaction.jsonl'), JSON.stringify({ id: 't1', quantity: 1 }) + NL);
    withSums(b);
    const loaded = await loadBundle(b.dir);
    expect(await readGapRows(loaded)).toEqual([{ id: 't1', quantity: 1 }]);
    // present in the directory but missing from SHA256SUMS
    withSums(b, ['gap.InventoryTransaction.jsonl']);
    expect(await problems(b.dir)).toMatch(/gap.InventoryTransaction.jsonl is not listed in SHA256SUMS/);
    // gap declared but file absent
    const b2 = makeBundle({}, gapManifest);
    expect(await problems(b2.dir)).toMatch(/gap file gap.InventoryTransaction.jsonl missing/);
    // gap file without a declared gap is an unexpected extra file
    const b3 = makeBundle();
    writeFileSync(path.join(b3.dir, 'gap.InventoryTransaction.jsonl'), '{}' + NL);
    expect(await problems(b3.dir)).toMatch(/unexpected extra file in bundle: gap.InventoryTransaction.jsonl/);
    expect(await readGapRows(await loadBundle(makeBundle().dir))).toEqual([]);
  });
});
