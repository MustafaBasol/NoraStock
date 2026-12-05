import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { loadConfig } from '../../../src/config.js';
import { compareWatermarks, LedgerLockError, readLedgerFile, withLedgerLock, writeLedgerFile, type Ledger } from '../../../src/recovery/ledger.js';
import { isTightenOnlyRequest } from '../../../src/recovery/gate.js';
import { ManifestBodySchema, MANIFEST_KIND } from '../../../src/recovery/manifest.js';
import type { Request } from 'express';
import { compareToLedger } from '../../../src/recovery/fence.js';
import { sha256Of } from '../../../src/recovery/manifest.js';
import { assertManifestPinned, parseArgs } from '../../../scripts/recovery/fence.js';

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
    expect(loadConfig({ ...PROD_OK, RECOVERY_FENCE_MODE: 'off', RECOVERY_FENCE_ALLOW_OFF: 'I_UNDERSTAND_THIS_DISABLES_RESTORE_PROTECTION' }).RECOVERY_FENCE_MODE).toBe('off'); // S2: only with the explicit acknowledgement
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

// ── S2: production refuses to run without restore protection unless it is acknowledged explicitly ───────────────────────────
describe('config: S2 unsafe recovery toggles in production', () => {
  const ACK = 'I_UNDERSTAND_THIS_DISABLES_RESTORE_PROTECTION';
  it('RECOVERY_FENCE_MODE=off is refused in production unless RECOVERY_FENCE_ALLOW_OFF carries the exact acknowledgement', () => {
    expect(() => loadConfig({ ...PROD_OK, RECOVERY_FENCE_MODE: 'off' })).toThrow(/RECOVERY_FENCE_MODE=off/);
    expect(() => loadConfig({ ...PROD_OK, RECOVERY_FENCE_MODE: 'off', RECOVERY_FENCE_ALLOW_OFF: 'yes' })).toThrow(/RECOVERY_FENCE_MODE=off/);
    expect(() => loadConfig({ ...PROD_OK, RECOVERY_FENCE_MODE: 'off', RECOVERY_FENCE_ALLOW_OFF: ACK.toLowerCase() })).toThrow(/RECOVERY_FENCE_MODE=off/);
    expect(loadConfig({ ...PROD_OK, RECOVERY_FENCE_MODE: 'off', RECOVERY_FENCE_ALLOW_OFF: ACK }).RECOVERY_FENCE_MODE).toBe('off');
    // the unset default (enforce) never needs the acknowledgement; non-production environments never do
    expect(loadConfig(PROD_OK).RECOVERY_FENCE_MODE).toBe('enforce');
    expect(loadConfig({ ...DEV, NODE_ENV: 'development', RECOVERY_FENCE_MODE: 'off' }).RECOVERY_FENCE_MODE).toBe('off');
  });
  it('a heartbeat interval above 60 s is refused in production the same way (a wide window of revocations missing from the ledger)', () => {
    expect(() => loadConfig({ ...PROD_OK, RECOVERY_HEARTBEAT_SECONDS: '120' })).toThrow(/RECOVERY_HEARTBEAT_SECONDS>60/);
    expect(loadConfig({ ...PROD_OK, RECOVERY_HEARTBEAT_SECONDS: '60' }).RECOVERY_HEARTBEAT_SECONDS).toBe(60);
    expect(loadConfig({ ...PROD_OK, RECOVERY_HEARTBEAT_SECONDS: '120', RECOVERY_FENCE_ALLOW_OFF: ACK }).RECOVERY_HEARTBEAT_SECONDS).toBe(120);
  });
  it('the refusal names the variable but never echoes a value', () => {
    try {
      loadConfig({ ...PROD_OK, RECOVERY_FENCE_MODE: 'off', RECOVERY_FENCE_ALLOW_OFF: 'secret-looking-value' });
      throw new Error('should have thrown');
    } catch (e) {
      expect((e as Error).message).not.toContain('secret-looking-value');
    }
  });
});

// ── S1: ledger lock ───────────────────────────────────────────────────────────────────────────────────────────────────────
describe('ledger lock (S1)', () => {
  let d: string;
  beforeEach(() => void (d = mkdtempSync(path.join(tmpdir(), 'ns-lock-'))));
  afterEach(() => rmSync(d, { recursive: true, force: true }));

  it('serialises concurrent critical sections (no interleaving) and leaves no lock file behind', async () => {
    const f = path.join(d, 'l.json');
    let inside = 0;
    let maxInside = 0;
    const order: number[] = [];
    await Promise.all(
      [1, 2, 3, 4, 5, 6].map((n) =>
        withLedgerLock(f, async () => {
          inside++;
          maxInside = Math.max(maxInside, inside);
          await new Promise((r) => setTimeout(r, 10));
          order.push(n);
          inside--;
        }),
      ),
    );
    expect(maxInside).toBe(1);
    expect(order.sort()).toEqual([1, 2, 3, 4, 5, 6]);
    expect(existsSync(`${f}.lock`)).toBe(false);
  });

  it('releases the lock when the critical section throws', async () => {
    const f = path.join(d, 'l.json');
    await expect(withLedgerLock(f, () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(existsSync(`${f}.lock`)).toBe(false);
    await expect(withLedgerLock(f, () => 'ok')).resolves.toBe('ok');
  });

  it('a lock held by a live holder times out (LEDGER_LOCK_TIMEOUT) instead of writing unlocked', async () => {
    const f = path.join(d, 'l.json');
    writeFileSync(`${f}.lock`, 'other-holder');
    await expect(withLedgerLock(f, () => 'never', { timeoutMs: 120, staleMs: 60_000 })).rejects.toBeInstanceOf(LedgerLockError);
    expect(readFileSync(`${f}.lock`, 'utf8'), 'the foreign lock is untouched').toBe('other-holder');
  });

  it('a STALE lock (crashed holder) is broken after the stale timeout', async () => {
    const f = path.join(d, 'l.json');
    writeFileSync(`${f}.lock`, 'crashed-holder');
    const old = new Date(Date.now() - 120_000);
    utimesSync(`${f}.lock`, old, old);
    await expect(withLedgerLock(f, () => 'got it', { timeoutMs: 500, staleMs: 30_000 })).resolves.toBe('got it');
    expect(existsSync(`${f}.lock`)).toBe(false);
  });

  it('does not remove a lock that another holder took over meanwhile', async () => {
    const f = path.join(d, 'l.json');
    await withLedgerLock(f, () => {
      // simulate: our lock was (wrongly) broken as stale and re-taken by someone else
      writeFileSync(`${f}.lock`, 'someone-else');
    });
    expect(readFileSync(`${f}.lock`, 'utf8')).toBe('someone-else');
  });
});

// ── ledger schema: new optional fields, backward compatible ─────────────────────────────────────────────────────────────
describe('ledger schema (F1/F2/F3 fields)', () => {
  it('accepts a ledger written before the new fields existed, and round-trips the new ones', () => {
    const d = mkdtempSync(path.join(tmpdir(), 'ns-ledger-'));
    try {
      const f = path.join(d, 'l.json');
      writeLedgerFile(f, LEDGER);
      const r = readLedgerFile(f);
      expect(r.kind === 'ok' && r.ledger.auditHighWater).toBeUndefined();
      const full: Ledger = { ...LEDGER, auditHighWater: { id: 'row-1', createdAt: '2026-12-05T10:00:00.000Z' }, restoreDetected: { at: '2026-12-05T10:01:00.000Z', reasons: ['x'] }, ackMode: 'QUARANTINE' };
      writeLedgerFile(f, full);
      const r2 = readLedgerFile(f);
      expect(r2.kind === 'ok' && r2.ledger).toEqual(full);
      expect(() => writeLedgerFile(f, { ...full, ackMode: 'SOMETHING' } as unknown as Ledger)).toThrow();
      expect(() => writeLedgerFile(f, { ...full, restoreDetected: { at: 'not a date', reasons: [] } } as unknown as Ledger)).toThrow();
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });
  it('a ledger with restoreDetected is never consistent (startup refuses even when identity and watermark match)', () => {
    const l: Ledger = { ...LEDGER, restoreDetected: { at: '2026-12-05T10:01:00.000Z', reasons: ['AUDIT_HIGH_WATER_ROW_MISSING'] } };
    expect(compareToLedger(l, DB).join()).toContain('RESTORE_DETECTED_AT_RUNTIME');
  });
});

// ── S4: manifest enums ──────────────────────────────────────────────────────────────────────────────────────────────────
describe('manifest schema (S4)', () => {
  const body = (restrictive: Record<string, unknown>) => ({
    v: 1,
    kind: MANIFEST_KIND,
    createdAt: '2026-12-05T10:00:00.000Z',
    source: { databaseOid: 1, systemIdentifier: '1', timelineId: 1, watermark: { auditLogCount: 1, auditLogMaxCreatedAt: null } },
    auditHighWater: { id: null, createdAt: null },
    restrictive: { integrationClients: [], integrationKeys: [], inactiveUsers: [], tenantLinks: [], tenantLinkIds: [], siteLinkIds: [], entitlementDenials: [], canceledSubscriptions: [], organizations: [], purgedOrganizationIds: [], remoteStates: [], revokedSessions: [], revokedApiKeys: [], disabledMemberships: [], ...restrictive },
  });
  it('accepts restrictive states only and defaults the new lists (an older manifest still loads)', () => {
    const ok = ManifestBodySchema.parse(body({ tenantLinks: [{ id: 'l', status: 'REVOKED', serviceAccessEnabled: false }], integrationClients: [{ id: 'c', status: 'DISABLED' }], remoteStates: [{ integrationId: 'i', kind: 'SITE', externalRef: 'x', state: 'SUSPENDED', version: 1 }] }));
    expect(ok.restrictive.credentials).toEqual([]);
    expect(ok.restrictive.memberships).toEqual([]);
    expect(ok.restrictive.reactivatableMemberships).toEqual([]);
  });
  it.each([
    ['client status ACTIVE', { integrationClients: [{ id: 'c', status: 'ACTIVE' }] }],
    ['client status unknown', { integrationClients: [{ id: 'c', status: 'WHATEVER' }] }],
    ['link status unknown', { tenantLinks: [{ id: 'l', status: 'PAUSED', serviceAccessEnabled: false }] }],
    ['remote state ACTIVE (loosening)', { remoteStates: [{ integrationId: 'i', kind: 'SITE', externalRef: 'x', state: 'ACTIVE', version: 1 }] }],
    ['remote state of the wrong kind', { remoteStates: [{ integrationId: 'i', kind: 'SITE', externalRef: 'x', state: 'DISABLED', version: 1 }] }],
    ['org status ACTIVE', { organizations: [{ id: 'o', status: 'ACTIVE' }] }],
    ['unknown role', { memberships: [{ id: 'm', role: 'GOD', allSites: true, siteIds: [] }] }],
    ['password fingerprint that is not a sha256', { credentials: [{ id: 'u', passwordFingerprint: '$argon2id$v=19$m=1', isPlatformAdmin: false }] }],
  ])('refuses %s', (_n, restrictive) => {
    expect(ManifestBodySchema.safeParse(body(restrictive)).success).toBe(false);
  });
});

// ── F5: which mutations stay available while a restore is unverified ──────────────────────────────────────────────────
describe('write gate: tighten-only allow-list (F5a)', () => {
  const req = (method: string, p: string, body: unknown = {}) => ({ method, path: p, body }) as unknown as Request;
  const O = '/api/v1/organizations/org-1';
  const allowed: Array<[string, string, string, unknown]> = [
    ['owner: suspend an integration link', 'POST', `${O}/integrations/int-1/suspend`, {}],
    ['owner: disable service access', 'POST', `${O}/integrations/int-1/service-access`, { enabled: false }],
    ['owner: revoke an API key', 'DELETE', `${O}/api-keys/k-1`, undefined],
    ['owner: remove a member', 'DELETE', `${O}/members/m-1`, undefined],
    ['owner: disable a member', 'PATCH', `${O}/members/m-1`, { status: 'DISABLED' }],
    ['owner: revoke an invitation', 'DELETE', `${O}/invitations/i-1`, undefined],
    ['platform: retire a signing key', 'POST', '/api/v1/platform/integrations/int-1/keys/k1/retire', {}],
    ['platform: disable an integration', 'PATCH', '/api/v1/platform/integrations/int-1', { status: 'DISABLED' }],
    ['platform: suspend an organization', 'PATCH', '/api/v1/platform/organizations/org-1/status', { status: 'SUSPENDED', reason: 'incident' }],
  ];
  it.each(allowed)('allows %s', (_n, method, p, body) => {
    expect(isTightenOnlyRequest(req(method, p, body))).toBe(true);
  });
  const refused: Array<[string, string, string, unknown]> = [
    ['owner: resume a link', 'POST', `${O}/integrations/int-1/resume`, {}],
    ['owner: ENABLE service access', 'POST', `${O}/integrations/int-1/service-access`, { enabled: true }],
    ['service access with extra fields', 'POST', `${O}/integrations/int-1/service-access`, { enabled: false, extra: 1 }],
    ['service access with a non-boolean', 'POST', `${O}/integrations/int-1/service-access`, { enabled: 'false' }],
    ['create an API key', 'POST', `${O}/api-keys`, {}],
    ['re-enable a member', 'PATCH', `${O}/members/m-1`, { status: 'ACTIVE' }],
    ['change a role while disabling', 'PATCH', `${O}/members/m-1`, { status: 'DISABLED', role: 'OWNER' }],
    ['change only a role', 'PATCH', `${O}/members/m-1`, { role: 'VIEWER' }],
    ['invite a member', 'POST', `${O}/invitations`, {}],
    ['activate an organization', 'PATCH', '/api/v1/platform/organizations/org-1/status', { status: 'ACTIVE' }],
    ['re-enable an integration', 'PATCH', '/api/v1/platform/integrations/int-1', { status: 'ACTIVE' }],
    ['rename an integration while disabling', 'PATCH', '/api/v1/platform/integrations/int-1', { status: 'DISABLED', name: 'x' }],
    ['add a signing key', 'POST', '/api/v1/platform/integrations/int-1/keys', {}],
    ['grant an entitlement', 'PUT', '/api/v1/platform/organizations/org-1/entitlements/inventory', { enabled: true }],
    ['close an organization', 'POST', `${O}/close`, {}],
    ['an inventory write', 'POST', '/api/v1/inventory/items', {}],
    ['a path that merely ends like an allowed one', 'DELETE', `${O}/api-keys/k-1/extra`, undefined],
    ['a body that is not an object', 'PATCH', `${O}/members/m-1`, 'DISABLED'],
  ];
  it.each(refused)('refuses %s', (_n, method, p, body) => {
    expect(isTightenOnlyRequest(req(method, p, body))).toBe(false);
  });
});

describe('CLI: ack --manifest requires --manifest-sha256 (S3)', () => {
  const sha = 'a'.repeat(64);
  it('refuses a manifest without a pinned digest, a digest without a manifest, and a malformed digest', () => {
    expect(() => assertManifestPinned('m.json', undefined)).toThrow(/--manifest-sha256 <hex> is required/);
    expect(() => assertManifestPinned(undefined, sha)).toThrow(/without --manifest/);
    expect(() => assertManifestPinned('m.json', 'abc')).toThrow(/64-character/);
    expect(() => assertManifestPinned('m.json', sha)).not.toThrow();
    expect(() => assertManifestPinned(undefined, undefined), 'quarantine ack: neither').not.toThrow();
  });
});
