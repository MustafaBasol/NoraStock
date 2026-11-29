/**
 * Pure unit tests of the NoraMedi-side exporter (DisKlinikCRM/scripts/norastock-export/export.ts). Skipped when the
 * NoraMedi checkout is not present (the DB suite covers the same behaviour end to end).
 */
import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';

const EXPORT_SCRIPT = path.join(process.env.NORAMEDI_REPO ?? '/home/user/DisKlinikCRM', 'scripts/norastock-export/export.ts');

describe.skipIf(!existsSync(EXPORT_SCRIPT))('NoraMedi exporter (pure parts)', async () => {
  const mod = await import(/* @vite-ignore */ EXPORT_SCRIPT);

  it('deriveSubjectRef = nm1_ + first 40 hex of HMAC-SHA256(key, `${organizationId}:${patientId}`)', () => {
    const key = 'unit-test-key-0123456789abcdef';
    const expected = 'nm1_' + createHmac('sha256', key).update('org-1:patient-1').digest('hex').slice(0, 40);
    expect(mod.deriveSubjectRef(key, 'org-1', 'patient-1')).toBe(expected);
    expect(mod.deriveSubjectRef(key, 'org-1', 'patient-1')).toMatch(/^nm1_[0-9a-f]{40}$/);
    expect(mod.deriveSubjectRef(key, 'org-2', 'patient-1')).not.toBe(expected);
    expect(mod.deriveSubjectRef('another-key-0123456789abcdef', 'org-1', 'patient-1')).not.toBe(expected);
  });

  it('refuses to parse without the read-only acknowledgement and rejects unknown options', () => {
    const base = ['--organization-id', 'o', '--out', '/tmp/x'];
    expect(() => mod.parseArgs(base)).toThrow(/--i-understand-this-is-read-only/);
    expect(() => mod.parseArgs([...base, '--i-understand-this-is-read-only', '--drop-tables', 'yes'])).toThrow(/Unknown option/);
    expect(() => mod.parseArgs(['--out', '/tmp/x', '--i-understand-this-is-read-only'])).toThrow(/--organization-id/);
    expect(() => mod.parseArgs(['--organization-id', 'o', '--i-understand-this-is-read-only'])).toThrow(/--out/);
    const ok = mod.parseArgs([...base, '--clinic-ids', 'a, b,a', '--i-understand-this-is-read-only']);
    expect(ok.clinicIds).toEqual(['a', 'b']);
    expect(ok.organizationId).toBe('o');
  });

  it('exports the entity set the importer expects, and never selects patientId into a written row', () => {
    const names = mod.ENTITY_SPECS.map((s: { entity: string }) => s.entity);
    expect(names).toEqual(['units', 'locations', 'suppliers', 'items', 'batches', 'purchaseInvoices', 'purchaseInvoiceItems', 'transactions', 'custodyRecords', 'custodyEvents', 'countSessions', 'countLines', 'supplierTransactions', 'recipes']);
    const events = mod.ENTITY_SPECS.find((s: { entity: string }) => s.entity === 'custodyEvents');
    const out = events.transform({ id: 'e', patientId: 'raw-patient-id', quantity: 1, appointmentId: 'a' }, { organizationId: 'org', key: 'unit-test-key-0123456789abcdef' });
    expect(Object.keys(out)).toEqual(['id', 'subjectRef', 'quantity', 'appointmentId']);
    expect(JSON.stringify(out)).not.toContain('raw-patient-id');
    expect(events.transform({ id: 'e', patientId: null }, { organizationId: 'o', key: 'k'.repeat(20) }).subjectRef).toBeNull();
    const userSpec = mod.ENTITY_ORDER.includes('users');
    expect(userSpec).toBe(true);
  });

  it('rounds aggregates to 6 decimals and fingerprints the key without revealing it', () => {
    expect(mod.round6(0.1 + 0.2)).toBe(0.3);
    const fp = mod.subjectRefKeyCheck('unit-test-key-0123456789abcdef');
    expect(fp).toMatch(/^[0-9a-f]{16}$/);
    expect('unit-test-key-0123456789abcdef').not.toContain(fp);
  });
});
