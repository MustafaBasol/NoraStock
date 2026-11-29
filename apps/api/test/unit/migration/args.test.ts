import { describe, expect, it } from 'vitest';
import { parseCli } from '../../../scripts/migration/lib/args.js';
import { isLoopbackHost, databaseTarget, chunk } from '../../../scripts/migration/lib/pgutil.js';

const spec = { booleans: ['--apply', '--dry-run'], strings: ['--bundle', '--integration-issuer'] };

describe('parseCli', () => {
  it('parses flags, spaced and = values', () => {
    const r = parseCli(['--apply', '--bundle', '/tmp/b', '--integration-issuer=https://x'], spec);
    expect(r.flags.has('--apply')).toBe(true);
    expect(r.values.get('--bundle')).toBe('/tmp/b');
    expect(r.values.get('--integration-issuer')).toBe('https://x');
  });
  it('rejects unknown options, positional args, missing values and valued booleans', () => {
    expect(() => parseCli(['--nope'], spec)).toThrow(/Unknown option/);
    expect(() => parseCli(['x'], spec)).toThrow(/Unexpected argument/);
    expect(() => parseCli(['--bundle'], spec)).toThrow(/Missing value/);
    expect(() => parseCli(['--bundle', '--apply'], spec)).toThrow(/Missing value/);
    expect(() => parseCli(['--apply=1'], spec)).toThrow(/does not take a value/);
  });
});

describe('pg helpers', () => {
  it('detects loopback targets and parses the database name', () => {
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('db.internal.example')).toBe(false);
    expect(databaseTarget('postgresql://u:p@db.example.test:5432/norastock_prod')).toEqual({ host: 'db.example.test', database: 'norastock_prod' });
  });
  it('chunks arrays', () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
    expect(chunk([], 3)).toEqual([]);
  });
});
