import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../../src/config.js';
import { compareWatermarks, readLedgerFile, writeLedgerFile, type Ledger } from '../../../src/recovery/ledger.js';
import { compareToLedger } from '../../../src/recovery/fence.js';
import { sha256Of } from '../../../src/recovery/manifest.js';
import { parseArgs } from '../../../scripts/recovery/fence.js';

const PROD_OK = {
  NODE_ENV: 'production',
  DATABASE_URL: 'postgresql://u:p@db:5432/x',
  NORASTOCK_JWT_SECRET: 'a'.repeat(48),
  NORASTOCK_SECRETS_KEY: 'k'.repeat(44),
  METRICS_TOKEN: 'm'.repeat(24),
  WEB_ORIGIN: 'https://stock.example.com',
  PUBLIC_BASE_URL: 'https://stock.example.com',
  MAIL_PROVIDER: 'smtp',
  MAIL_FROM: 'NoraStock <no-reply@mail.stock.example.com>',
  SMTP_HOST: 'smtp.mail.stock.example.com',
};
const DEV = { DATABASE_URL: 'postgresql://u:p@localhost:5432/x' };

describe('config: recovery fence', () => {
  it('defaults: enforce in production, off elsewhere; state file and heartbeat defaults', () => {
    const p = loadConfig(PROD_OK);
    expect(p.RECOVERY_FENCE_MODE).toBe('enforce');
    expect(p.RECOVERY_STATE_FILE).toBe('/var/lib/norastock-state/boot-ledger.json');
    expect(p.RECOVERY_HEARTBEAT_SECONDS).toBe(15);
    expect(loadConfig({ ...DEV, NODE_ENV: 'development' }).RECOVERY_FENCE_MODE).toBe('off');
    expect(loadConfig({ ...DEV, NODE_ENV: 'test' }).RECOVERY_FENCE_MODE).toBe('off');
  });

  it('explicit values win; empty strings count as unset; invalid values are rejected without echoing them', () => {
    expect(loadConfig({ ...DEV, NODE_ENV: 'test', RECOVERY_FENCE_MODE: 'enforce' }).RECOVERY_FENCE_MODE).toBe('enforce');
    expect(loadConfig({ ...PROD_OK, RECOVERY_FENCE_MODE: 'off' }).RECOVERY_FENCE_MODE).toBe('off');
    expect(loadConfig({ ...PROD_OK, RECOVERY_FENCE_MODE: '' }).RECOVERY_FENCE_MODE).toBe('enforce');
    expect(loadConfig({ ...PROD_OK, RECOVERY_STATE_FILE: '/data/x.json', RECOVERY_HEARTBEAT_SECONDS: '30' })).toMatchObject({ RECOVERY_STATE_FILE: '/data/x.json', RECOVERY_HEARTBEAT_SECONDS: 30 });
    expect(() => loadConfig({ ...PROD_OK, RECOVERY_FENCE_MODE: 'warn' })).toThrow(/RECOVERY_FENCE_MODE/);
    expect(() => loadConfig({ ...PROD_OK, RECOVERY_HEARTBEAT_SECONDS: '1' })).toThrow(/RECOVERY_HEARTBEAT_SECONDS/);
    expect(() => loadConfig({ ...PROD_OK, RECOVERY_HEARTBEAT_SECONDS: 'soon' })).toThrow(/RECOVERY_HEARTBEAT_SECONDS/);
    try {
      loadConfig({ ...PROD_OK, RECOVERY_FENCE_MODE: 'secret-looking-value' });
    } catch (e) {
      expect(String((e as Error).message)).not.toContain('secret-looking-value');
    }
  });
});

const LEDGER: Ledger = {
  v: 1,
  databaseOid: 16384,
  systemIdentifier: '7715030642130251814',
  timelineId: 1,
  watermark: { auditLogCount: 10, auditLogMaxCreatedAt: '2026-12-05T10:00:00.000Z' },
  status: 'OK',
  assertionNotBefore: null,
  fenceEpoch: 0,
  lastAckAt: null,
  lastHeartbeatAt: '2026-12-05T10:00:05.000Z',
};
const DB = { databaseOid: 16384, systemIdentifier: '7715030642130251814', timelineId: 1, watermark: LEDGER.watermark, integrationClientCount: 1 };

describe('boot ledger file', () => {
  let dir: string;
  beforeEach(() => void (dir = mkdtempSync(path.join(tmpdir(), 'ns-ledger-'))));
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('round-trips atomically and leaves no temp files', () => {
    const f = path.join(dir, 'sub', 'boot-ledger.json');
    expect(readLedgerFile(f)).toEqual({ kind: 'missing' });
    writeLedgerFile(f, LEDGER);
    writeLedgerFile(f, { ...LEDGER, fenceEpoch: 1 });
    expect(readLedgerFile(f)).toEqual({ kind: 'ok', ledger: { ...LEDGER, fenceEpoch: 1 } });
    expect(readdirSync(path.dirname(f))).toEqual(['boot-ledger.json']);
    expect(readFileSync(f, 'utf8')).not.toMatch(/token|secret|password/i);
  });

  it('anything that is not a well-formed ledger is corrupt (fail closed), only a missing file is missing', () => {
    const f = path.join(dir, 'l.json');
    for (const content of ['', 'x', '[]', '{}', JSON.stringify({ ...LEDGER, v: 2 }), JSON.stringify({ ...LEDGER, status: 'MAYBE' }), JSON.stringify({ ...LEDGER, systemIdentifier: 'abc' }), JSON.stringify({ ...LEDGER, watermark: { auditLogCount: -1, auditLogMaxCreatedAt: null } })]) {
      writeFileSync(f, content);
      expect(readLedgerFile(f).kind, content).toBe('corrupt');
    }
    expect(readLedgerFile(dir).kind, 'a directory in place of the file').toBe('corrupt');
  });

  it('refuses to write an invalid ledger', () => {
    expect(() => writeLedgerFile(path.join(dir, 'l.json'), { ...LEDGER, status: 'MAYBE' } as unknown as Ledger)).toThrow();
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe('watermark comparison', () => {
  const w = (n: number, t: string | null) => ({ auditLogCount: n, auditLogMaxCreatedAt: t });
  it('orders by max createdAt, then count; an empty audit log is the lowest', () => {
    expect(compareWatermarks(w(1, '2026-01-01T00:00:00.000Z'), w(99, '2026-01-02T00:00:00.000Z'))).toBeLessThan(0);
    expect(compareWatermarks(w(5, '2026-01-01T00:00:00.000Z'), w(4, '2026-01-01T00:00:00.000Z'))).toBeGreaterThan(0);
    expect(compareWatermarks(w(5, '2026-01-01T00:00:00.000Z'), w(5, '2026-01-01T00:00:00.000Z'))).toBe(0);
    expect(compareWatermarks(w(0, null), w(1, '2026-01-01T00:00:00.000Z'))).toBeLessThan(0);
    expect(compareWatermarks(w(0, null), w(0, null))).toBe(0);
  });

  it('a purge that lowers the row count but writes a newer audit row is NOT a restore', () => {
    const purged = { ...DB, watermark: w(4, '2026-12-05T10:30:00.000Z') };
    expect(compareToLedger(LEDGER, purged)).toEqual([]);
  });
});

describe('compareToLedger', () => {
  it('is empty for the same database and reports every difference', () => {
    expect(compareToLedger(LEDGER, DB)).toEqual([]);
    expect(compareToLedger(LEDGER, { ...DB, databaseOid: 1 }).join()).toContain('DATABASE_OID_CHANGED');
    expect(compareToLedger(LEDGER, { ...DB, systemIdentifier: '1' }).join()).toContain('SYSTEM_IDENTIFIER_CHANGED');
    expect(compareToLedger(LEDGER, { ...DB, timelineId: 2 }).join()).toContain('TIMELINE_CHANGED');
    expect(compareToLedger(LEDGER, { ...DB, watermark: { auditLogCount: 9, auditLogMaxCreatedAt: '2026-12-05T09:59:00.000Z' } }).join()).toContain('AUDIT_WATERMARK_BEHIND');
    expect(compareToLedger({ ...LEDGER, ackInProgress: { id: 'ack-12345678', startedAt: '2026-12-05T11:00:00.000Z', reason: 'x', mode: 'QUARANTINE', manifestSha256: null } }, DB).join()).toContain('ACK_INCOMPLETE');
  });

  it('a database ahead of the ledger (normal operation between heartbeats) is consistent', () => {
    expect(compareToLedger(LEDGER, { ...DB, watermark: { auditLogCount: 50, auditLogMaxCreatedAt: '2026-12-05T11:00:00.000Z' } })).toEqual([]);
  });
});

describe('cli + manifest helpers', () => {
  it('parses subcommands and flags', () => {
    const a = parseArgs(['ack', '--manifest', 'm.json', '--reason', 'pitr drill', '--restart']);
    expect(a.cmd).toBe('ack');
    expect(a.flags.get('manifest')).toBe('m.json');
    expect(a.flags.get('reason')).toBe('pitr drill');
    expect(a.flags.get('restart')).toBe(true);
    expect(parseArgs(['export-manifest', '--out=/tmp/m.json']).flags.get('out')).toBe('/tmp/m.json');
    expect(() => parseArgs(['ack', 'stray'])).toThrow();
  });

  it('the manifest digest is stable and sensitive to every change', () => {
    const body = { a: 1, b: ['x'] };
    expect(sha256Of(body)).toBe(sha256Of(JSON.parse(JSON.stringify(body))));
    expect(sha256Of(body)).not.toBe(sha256Of({ a: 1, b: ['y'] }));
    expect(sha256Of(body)).toMatch(/^[0-9a-f]{64}$/);
  });
});
