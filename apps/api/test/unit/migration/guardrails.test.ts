/**
 * Safety guardrails of the migration tooling, asserted on its own source (these are invariants of the tool, not of a
 * route): triggers stay enabled, ledger tables are insert-only, and nothing outside INSERT/SELECT touches stock tables.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';

const dir = path.resolve(import.meta.dirname, '../../../scripts/migration');
const files = [...readdirSync(dir).filter((f) => f.endsWith('.ts')).map((f) => path.join(dir, f)), ...readdirSync(path.join(dir, 'lib')).map((f) => path.join(dir, 'lib', f))];
const source = (f: string) => readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
const importerSources = files.filter((f) => /importer\.ts$|import\.ts$/.test(f)).map(source).join('\n');

describe('migration tooling guardrails', () => {
  it('never disables triggers or constraints', () => {
    for (const f of files) {
      const s = source(f);
      expect(s, f).not.toMatch(/session_replication_role/i);
      expect(s, f).not.toMatch(/DISABLE\s+TRIGGER/i);
      expect(s, f).not.toMatch(/ALTER\s+TABLE/i);
      expect(s, f).not.toMatch(/ledger_purge/);
    }
  });

  it('the importer only INSERTs into inventory/ledger tables (no UPDATE/DELETE/TRUNCATE of migrated data)', () => {
    expect(importerSources).not.toMatch(/\bDELETE\s+FROM\b/i);
    expect(importerSources).not.toMatch(/\bTRUNCATE\b/i);
    expect(importerSources).not.toMatch(/\bUPDATE\s+"/i);
    expect(importerSources).not.toMatch(/ON\s+CONFLICT/i); // conflicts are reported, never swallowed or overwritten
    expect(importerSources).toMatch(/INSERT INTO/);
  });

  it('the reconciler and reconcile CLI are read-only', () => {
    for (const f of files.filter((x) => /reconcile/.test(x))) {
      const s = source(f);
      expect(s, f).not.toMatch(/\b(INSERT\s+INTO|UPDATE\s+"|DELETE\s+FROM|TRUNCATE|DROP\s)/i);
    }
  });

  it('no script prints the database URL or the subject key', () => {
    for (const f of files) {
      const s = source(f);
      expect(s, f).not.toMatch(/console\.(log|error)\([^)]*(databaseUrl|DATABASE_URL|SUBJECT_REF_KEY)/);
    }
  });
});
