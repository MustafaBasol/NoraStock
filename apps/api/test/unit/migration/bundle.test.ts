import { afterAll, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BUNDLE_ENTITIES, BundleError, loadBundle, readAll, readBatches } from '../../../scripts/migration/lib/bundle.js';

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
