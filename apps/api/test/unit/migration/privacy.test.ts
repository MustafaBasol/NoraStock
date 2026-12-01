/** Unit tests of the independent bundle privacy scan (lib/privacy.ts): detection, no false positive on opaque ids, no value echo. */
import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatPrivacyReport, mergeSensitive, scanBundlePrivacy, subjectRefOf, type SensitiveValues, type SourceDirectory } from '../../../scripts/migration/lib/privacy.js';

const tmp = mkdtempSync(path.join(os.tmpdir(), 'ns-privacy-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
const KEY = 'unit-test-key-0123456789abcdef';
const ORG = '11111111-1111-4111-8111-111111111111';
const PATIENT = '22222222-2222-4222-8222-222222222222';
const sensitive: SensitiveValues = { patientIds: [PATIENT], patientNames: ['SynthName'], patientPhones: ['+90 555 000 11 22'], identityNumbers: ['98765432101'], appointmentIds: ['33333333-3333-4333-8333-333333333333'], freeTextMarkers: ['FREETEXT-X'], secrets: ['HASH-SECRET-1'] };

function bundle(name: string, events: Array<Record<string, unknown>>, extra: Record<string, Array<Record<string, unknown>>> = {}): string {
  const dir = path.join(tmp, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ organizationId: ORG, privacy: { rawPatientIdsExported: 0, distinctSubjects: new Set(events.map((e) => e.subjectRef).filter(Boolean)).size }, files: { x: { sha256: 'a'.repeat(30) + '12345678901' } } }, null, 2));
  writeFileSync(path.join(dir, 'custodyEvents.ndjson'), events.map((e) => JSON.stringify(e)).join('\n') + '\n');
  for (const [entity, rows] of Object.entries(extra)) writeFileSync(path.join(dir, `${entity}.ndjson`), rows.map((e) => JSON.stringify(e)).join('\n') + '\n');
  return dir;
}
const ok = { id: '44444444-4444-4444-8444-444444444444', requestId: 'req-1', reason: null, overrideReason: null, appointmentId: null, subjectRef: subjectRefOf(KEY, ORG, PATIENT) };

describe('privacy scan', () => {
  it('passes a clean bundle (hex digests with long digit runs, qr codes, gtins and opaque ids are not false positives) and verifies subjectRef derivation', async () => {
    const dir = bundle('clean', [ok], { items: [{ id: '55555555-5555-4555-8555-555555555555', gtin: '04012345678901', barcode: 'SKU-12345678901', notes: null }] });
    const r = await scanBundlePrivacy(dir, sensitive, { subjectRefKey: KEY, extraSecrets: [KEY] });
    expect(r.ok).toBe(true);
    expect(r.subjectRefs).toMatchObject({ distinct: 1, allWellFormed: true, derivationChecked: true, unknownToSource: 0 });
    expect(formatPrivacyReport(r)).toContain('PRIVACY: CLEAN');
  });

  it.each([
    ['patient id (any case)', { requestId: PATIENT.toUpperCase() }],
    ['patient name embedded in text', { reason: 'seen with xxSynthNamexx' }],
    ['patient phone', { reason: '+90 555 000 11 22' }],
    ['identity number', { requestId: 'tc 98765432101' }],
    ['unlisted 11 digits', { requestId: 'a 12345678901 b' }],
    ['unlisted e-mail', { requestId: 'jane@example.org' }],
    ['appointment id', { requestId: '33333333-3333-4333-8333-333333333333' }],
    ['free text marker', { reason: 'FREETEXT-X' }],
    ['password hash', { requestId: 'HASH-SECRET-1' }],
    ['the HMAC key', { requestId: KEY }],
    ['a JWT', { requestId: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk' }],
    ['a bearer token', { requestId: 'Bearer abcdefghijklmnop1234' }],
    ['a PEM block', { requestId: '-----BEGIN PRIVATE KEY-----' }],
    ['a forbidden key', { patientId: 'x' }],
    ['an unredacted redacted column', { overrideReason: 'urgent' }],
    ['a subjectRef that is not a pseudonym', { subjectRef: 'plain-patient-id' }],
    ['a subjectRef that no source patient derives', { subjectRef: 'nm1_' + 'a'.repeat(40) }],
  ])('detects %s', async (name, patch) => {
    const dir = bundle(`leak-${name.replace(/\W+/g, '-')}`, [{ ...ok, ...patch }]);
    const r = await scanBundlePrivacy(dir, sensitive, { subjectRefKey: KEY, extraSecrets: [KEY] });
    expect(r.ok, name).toBe(false);
    expect(r.findingsTotal).toBeGreaterThan(0);
  });

  it('staff and supplier contact data is intentionally exported: e-mail / phone shapes are allowed there only', async () => {
    const dir = bundle('contacts', [ok], { users: [{ id: 'u', name: 'Staff', email: 'staff@synthetic.test' }], suppliers: [{ id: 's', phone: '+90 555 123 45 67', email: 'sales@supplier.test' }] });
    expect((await scanBundlePrivacy(dir, sensitive, { subjectRefKey: KEY })).ok).toBe(true);
    const bad = bundle('contacts-bad', [ok], { items: [{ id: 'i', name: 'x@example.org' }] });
    expect((await scanBundlePrivacy(bad, sensitive, { subjectRefKey: KEY })).ok).toBe(false);
  });

  it('findings never echo the matched value', async () => {
    const dir = bundle('no-echo', [{ ...ok, reason: 'seen with SynthName' }]);
    const r = await scanBundlePrivacy(dir, sensitive, { subjectRefKey: KEY });
    const text = JSON.stringify(r) + formatPrivacyReport(r);
    expect(text).not.toContain('SynthName');
    expect(r.findings[0]!.fingerprint).toMatch(/^[0-9a-f]{10}$/);
  });

  it('mergeSensitive unions value lists and ignores non-list fields', () => {
    expect(mergeSensitive({ patientIds: ['a'] }, { patientIds: ['a', 'b'], synthetic: true } as unknown as SensitiveValues).patientIds).toEqual(['a', 'b']);
  });
});

describe('privacy scan: source-verified contact waivers', () => {
  const U1 = 'aaaaaaaa-0000-4000-8000-000000000001';
  const S1 = 'bbbbbbbb-0000-4000-8000-000000000001';
  const dirSrc: SourceDirectory = { users: { [U1]: { name: 'Cansu SynthName' } }, suppliers: { [S1]: { name: 'Acme Dental', contactName: 'Ali SynthName' } } };
  const scan = (dir: string, withSource = true) => scanBundlePrivacy(dir, sensitive, { subjectRefKey: KEY, ...(withSource ? { sourceDirectory: dirSrc } : {}) });

  it('(a) a staff name equal to its source user is CLEAN and the waiver is reported', async () => {
    const dir = bundle('w-a', [ok], { users: [{ id: U1, name: 'Cansu SynthName', email: 'c@synthetic.test' }] });
    const r = await scan(dir);
    expect(r.ok).toBe(true);
    expect(r.allowedContactMatches).toEqual([expect.objectContaining({ rule: 'known.patient-name', entity: 'users', field: 'name', count: 1 })]);
    expect(formatPrivacyReport(r)).toContain('WAIVED known.patient-name in users.name x1');
  });

  it('(a2) a supplier name / contactName equal to its source row is CLEAN', async () => {
    const dir = bundle('w-a2', [ok], { suppliers: [{ id: S1, name: 'Acme Dental', contactName: 'Ali SynthName', phone: null, email: null, notes: null }] });
    expect((await scan(dir)).ok).toBe(true);
  });

  it('(b) the same patient name in another entity / field is still a LEAK', async () => {
    const tx = bundle('w-b1', [ok], { users: [{ id: U1, name: 'Cansu SynthName', email: 'c@synthetic.test' }], transactions: [{ id: 't', reason: 'Cansu SynthName' }] });
    expect((await scan(tx)).ok).toBe(false);
    const cust = bundle('w-b2', [{ ...ok, reason: 'Cansu SynthName' }], { users: [{ id: U1, name: 'Cansu SynthName', email: 'c@synthetic.test' }] });
    expect((await scan(cust)).ok).toBe(false);
    const email = bundle('w-b3', [ok], { users: [{ id: U1, name: 'Cansu SynthName', email: 'synthname@synthetic.test' }] });
    expect((await scan(email)).ok).toBe(false);
  });

  it('(c) a users row whose name differs from its source user (or has an unknown id) is a LEAK', async () => {
    const diff = bundle('w-c1', [ok], { users: [{ id: U1, name: 'Cansu SynthName Extra', email: 'c@synthetic.test' }] });
    expect((await scan(diff)).ok).toBe(false);
    const unknown = bundle('w-c2', [ok], { users: [{ id: 'cccccccc-0000-4000-8000-000000000009', name: 'Cansu SynthName', email: 'c@synthetic.test' }] });
    expect((await scan(unknown)).ok).toBe(false);
  });

  it('(d) a supplier phone with the trunk 0 (11 digits) is CLEAN and reported', async () => {
    const dir = bundle('w-d', [ok], { suppliers: [{ id: S1, name: 'Acme Dental', contactName: null, phone: '05321234567', notes: null }] });
    const r = await scan(dir);
    expect(r.ok).toBe(true);
    expect(r.allowedContactMatches).toEqual([expect.objectContaining({ rule: 'shape.identity-number-11-digits', entity: 'suppliers', field: 'phone', count: 1 })]);
    expect((await scan(dir, false)).ok).toBe(true);
  });

  it('(e) an 11-digit non-phone number in suppliers.notes-like fields or transactions is a LEAK', async () => {
    const sup = bundle('w-e1', [ok], { suppliers: [{ id: S1, name: 'Acme Dental', phone: '05321234567', contactName: 'ref 12345678901' }] });
    expect((await scan(sup)).ok).toBe(false);
    const nonPhone = bundle('w-e2', [ok], { suppliers: [{ id: S1, name: 'Acme Dental', phone: '12345678901' }] });
    expect((await scan(nonPhone)).ok).toBe(false);
    const tx = bundle('w-e3', [ok], { transactions: [{ id: 't', ref: '05321234567' }] });
    expect((await scan(tx)).ok).toBe(false);
  });

  it('(f) a supplier phone equal to a known patient phone is a LEAK', async () => {
    const same = bundle('w-f1', [ok], { suppliers: [{ id: S1, name: 'Acme Dental', phone: '+90 555 000 11 22' }] });
    expect((await scan(same)).ok).toBe(false);
    const trunk = bundle('w-f2', [ok], { suppliers: [{ id: S1, name: 'Acme Dental', phone: '05550001122' }] });
    expect((await scan(trunk)).ok).toBe(false);
  });

  it('(f2) a supplier phone whose last 10 digits merely equal an identity number tail is CLEAN; the identity number itself is still a LEAK', async () => {
    // identityNumbers: 98765432101 -> tail 8765432101; a phone '+90 876 543 21 01' must not be flagged by tail equality
    const tailOnly = bundle('w-f2a', [ok], { suppliers: [{ id: S1, name: 'Acme Dental', contactName: 'Ali SynthName', phone: '+90 876 543 21 01', email: null, notes: null }] });
    expect((await scan(tailOnly)).ok).toBe(true);
    const verbatim = bundle('w-f2b', [ok], { suppliers: [{ id: S1, name: 'Acme Dental', contactName: 'Ali SynthName', phone: '98765432101', email: null, notes: null }] });
    const r = await scan(verbatim);
    expect(r.ok).toBe(false);
    expect(r.findings.some((f) => f.rule === 'known.identity-number' || f.rule === 'shape.identity-number-11-digits')).toBe(true);
  });

  it('(g) file-only mode (no source directory) keeps the strict name rule', async () => {
    const dir = bundle('w-g', [ok], { users: [{ id: U1, name: 'Cansu SynthName', email: 'c@synthetic.test' }] });
    const r = await scan(dir, false);
    expect(r.ok).toBe(false);
    expect(r.allowedContactMatches).toEqual([]);
  });
});
