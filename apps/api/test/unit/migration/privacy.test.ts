/** Unit tests of the independent bundle privacy scan (lib/privacy.ts): detection, no false positive on opaque ids, no value echo. */
import { afterAll, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { formatPrivacyReport, mergeSensitive, scanBundlePrivacy, subjectRefOf, type SensitiveValues } from '../../../scripts/migration/lib/privacy.js';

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
