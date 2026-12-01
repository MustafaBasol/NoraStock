/**
 * Independent privacy validation of a NoraMedi export bundle (second line of defence behind the exporter's own leak guard).
 *
 * The exporter guard only knows patient ids. This scan works from the OTHER direction: it is given the sensitive values that must
 * never be in the artifact (patient ids / names / phones / e-mails / identity numbers, appointment ids, free-text markers, password
 * hashes, secrets) and scans every byte of every bundle file for them, plus generic shape detectors (11-digit identity numbers,
 * phone numbers, e-mail addresses, JWTs, PEM blocks, "Bearer" tokens), plus structural rules (redacted columns are null, no
 * forbidden keys, subjectRef shape / derivation). Findings never echo the matched value: only entity, line number and a short
 * fingerprint, so the report itself is safe to attach as evidence.
 */
import { createHash, createHmac } from 'node:crypto';
import { createReadStream, readFileSync, readdirSync } from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';
import pg from 'pg';

export interface SensitiveValues {
  patientIds?: string[];
  patientNames?: string[];
  patientPhones?: string[];
  patientEmails?: string[];
  identityNumbers?: string[];
  appointmentIds?: string[];
  freeTextMarkers?: string[];
  secrets?: string[];
}

export interface PrivacyFinding {
  rule: string;
  entity: string;
  line: number;
  /** First 10 hex of sha256(match): enough to correlate, never the value. */
  fingerprint: string;
}

export interface PrivacyReport {
  ok: boolean;
  bundle: string;
  files: number;
  bytesScanned: number;
  knownValueCount: number;
  checks: Array<{ id: string; title: string; status: 'pass' | 'fail'; count: number }>;
  findings: PrivacyFinding[];
  findingsTotal: number;
  subjectRefs: { distinct: number; allWellFormed: boolean; derivationChecked: boolean; unknownToSource: number };
  /** Matches that were waived because the exact field value was verified against the NoraMedi source database (never in file-only mode). */
  allowedContactMatches: Array<{ rule: string; entity: string; field: string; count: number; reason: string }>;
}

/**
 * Source-verified directory of staff / supplier values, read from the NoraMedi database (never from the bundle). A bundle field is
 * only waived when its exact value equals the source value of the SAME row id.
 */
export interface SourceDirectory {
  users: Record<string, { name: string }>;
  suppliers: Record<string, { name: string | null; contactName: string | null }>;
}

/** Columns the exporter writes as null on purpose (free text / patient-adjacent references). */
export const MUST_BE_NULL: Record<string, string[]> = {
  suppliers: ['notes'], items: ['notes'], batches: ['notes'], purchaseInvoices: ['notes', 'cancellationReason'],
  transactions: ['notes'], custodyEvents: ['reason', 'overrideReason', 'appointmentId'],
  countSessions: ['notes', 'reconciliationReason'], countLines: ['note'], supplierTransactions: ['description'], recipes: ['note'],
};

/** Keys that must not exist in any row of any entity. */
const FORBIDDEN_KEYS = ['patientId', 'patient', 'patientName', 'firstName', 'lastName', 'passwordHash', 'tcNo', 'identityNumber', 'nationalId', 'password', 'token', 'secret'];

/** Entities whose contact fields (phone / e-mail) are intentionally exported (staff and supplier data). */
const CONTACT_ENTITIES = new Set(['users', 'suppliers']);

const UUID_RE = /[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/g;
const SHAPES: Array<{ rule: string; re: RegExp; contactOk: boolean }> = [
  { rule: 'shape.identity-number-11-digits', re: /(?<![0-9])[0-9]{11}(?![0-9])/g, contactOk: false },
  { rule: 'shape.phone', re: /(?:\+?90[\s-]?|\b0)?\(?5[0-9]{2}\)?[\s-]?[0-9]{3}[\s-]?[0-9]{2}[\s-]?[0-9]{2}\b/g, contactOk: true },
  { rule: 'shape.email', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, contactOk: true },
  { rule: 'shape.jwt', re: /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, contactOk: false },
  { rule: 'shape.pem', re: /-----BEGIN [A-Z ]*(?:PRIVATE KEY|CERTIFICATE)-----/g, contactOk: false },
  { rule: 'shape.bearer', re: /\bBearer\s+[A-Za-z0-9._~+/-]{12,}/gi, contactOk: false },
];

const fp = (s: string): string => createHash('sha256').update(s).digest('hex').slice(0, 10);

export function subjectRefOf(key: string, organizationId: string, patientId: string): string {
  return 'nm1_' + createHmac('sha256', key).update(`${organizationId}:${patientId}`).digest('hex').slice(0, 40);
}

/** Derives the sensitive value set straight from a (synthetic) NoraMedi source database, independently of the exporter. */
export async function loadSensitiveFromSource(databaseUrl: string, organizationId: string): Promise<SensitiveValues> {
  const c = new pg.Client({ connectionString: databaseUrl, application_name: 'norastock-privacy-scan' });
  await c.connect();
  try {
    await c.query('BEGIN READ ONLY');
    const pat = (await c.query('SELECT id, "firstName", "lastName", phone, email FROM "Patient" WHERE "organizationId" = $1', [organizationId])).rows;
    const appt = (await c.query('SELECT a.id FROM "Appointment" a JOIN "Clinic" c ON c.id = a."clinicId" WHERE c."organizationId" = $1', [organizationId])).rows;
    const hashes = (await c.query('SELECT "passwordHash" FROM "User" WHERE "organizationId" = $1', [organizationId])).rows;
    await c.query('ROLLBACK');
    const nz = (xs: Array<string | null | undefined>): string[] => xs.filter((x): x is string => !!x && x.length >= 4);
    return {
      patientIds: pat.map((p) => String(p.id)),
      patientNames: nz(pat.flatMap((p) => [p.firstName, p.lastName])),
      patientPhones: nz(pat.map((p) => p.phone)),
      patientEmails: nz(pat.map((p) => p.email)),
      appointmentIds: appt.map((a) => String(a.id)),
      secrets: nz(hashes.map((h) => h.passwordHash)),
    };
  } finally {
    await c.end();
  }
}

/** Staff display names (built exactly as the exporter does) and supplier names of the organization, keyed by row id. */
export async function loadSourceDirectory(databaseUrl: string, organizationId: string): Promise<SourceDirectory> {
  const c = new pg.Client({ connectionString: databaseUrl, application_name: 'norastock-privacy-scan' });
  await c.connect();
  try {
    await c.query('BEGIN READ ONLY');
    const users = (await c.query(`SELECT id, btrim(coalesce("firstName",'') || ' ' || coalesce("lastName",'')) AS name FROM "User" WHERE "organizationId" = $1`, [organizationId])).rows;
    const sup = (await c.query('SELECT s.id, s.name, s."contactName" FROM "Supplier" s JOIN "Clinic" c ON c.id = s."clinicId" WHERE c."organizationId" = $1', [organizationId])).rows;
    await c.query('ROLLBACK');
    return {
      users: Object.fromEntries(users.map((u) => [String(u.id), { name: String(u.name ?? '') }])),
      suppliers: Object.fromEntries(sup.map((s) => [String(s.id), { name: s.name ?? null, contactName: s.contactName ?? null }])),
    };
  } finally {
    await c.end();
  }
}

/** A Turkish mobile number written with trunk 0 / 90 / 0090 prefix (separators ignored). */
const isTurkishPhone = (v: string): boolean => /^(?:0|90|0090)?5[0-9]{9}$/.test(v.replace(/[\s\-()+]/g, ''));
const digitsOf = (v: string): string => v.replace(/[^0-9]/g, '');

export function mergeSensitive(...parts: SensitiveValues[]): SensitiveValues {
  const out: Record<string, string[]> = {};
  for (const part of parts) for (const [k, v] of Object.entries(part)) if (Array.isArray(v)) out[k] = [...new Set([...(out[k] ?? []), ...v])];
  return out as SensitiveValues;
}

export async function scanBundlePrivacy(
  bundleDir: string,
  sensitive: SensitiveValues,
  opts: { subjectRefKey?: string; extraSecrets?: string[]; maxFindings?: number; sourceDirectory?: SourceDirectory } = {},
): Promise<PrivacyReport> {
  const dir = path.resolve(bundleDir);
  const manifest = JSON.parse(readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as { organizationId: string; privacy?: { rawPatientIdsExported?: number; distinctSubjects?: number } };
  const needles: Array<{ rule: string; value: string }> = [];
  const addNeedles = (rule: string, xs: string[] | undefined) => { for (const x of xs ?? []) if (x && x.length >= 4) needles.push({ rule, value: x }); };
  addNeedles('known.patient-id', sensitive.patientIds);
  addNeedles('known.patient-name', sensitive.patientNames);
  addNeedles('known.patient-phone', sensitive.patientPhones);
  addNeedles('known.patient-email', sensitive.patientEmails);
  addNeedles('known.identity-number', sensitive.identityNumbers);
  addNeedles('known.appointment-id', sensitive.appointmentIds);
  addNeedles('known.free-text-marker', sensitive.freeTextMarkers);
  addNeedles('known.secret', [...(sensitive.secrets ?? []), ...(opts.extraSecrets ?? [])]);
  // case-insensitive literal matching for ids/e-mails; exact for everything else
  const lowered = needles.map((n) => ({ ...n, lower: n.value.toLowerCase() }));
  const byRule = new Map<string, number>();
  const findings: PrivacyFinding[] = [];
  let findingsTotal = 0;
  const cap = opts.maxFindings ?? 50;
  const hit = (rule: string, entity: string, line: number, matched: string): void => {
    findingsTotal++;
    byRule.set(rule, (byRule.get(rule) ?? 0) + 1);
    if (findings.length < cap) findings.push({ rule, entity, line, fingerprint: fp(matched) });
  };

  const waived = new Map<string, { rule: string; entity: string; field: string; count: number; reason: string }>();
  const waive = (rule: string, entity: string, field: string, reason: string): void => {
    const k = `${rule}|${entity}|${field}`;
    const w = waived.get(k) ?? { rule, entity, field, count: 0, reason };
    w.count++;
    waived.set(k, w);
  };
  const dir_ = opts.sourceDirectory;
  // Tail-equality (last 10 digits) catches a patient PHONE re-written in another format (+90 555 ... vs 0555...). Identity numbers are NOT
  // tail-compared: an 11-digit identity number's last 10 digits colliding with a supplier phone is a false positive (caught on the
  // synthetic-export fixture); a verbatim identity number in a phone field is still caught by the exact known.identity-number rule.
  const patientPhoneTails = new Set((sensitive.patientPhones ?? []).map(digitsOf).filter((d) => d.length >= 10).map((d) => d.slice(-10)));
  const patientIdSet = new Set((sensitive.patientIds ?? []).map((x) => x.toLowerCase()));
  const apptIdSet = new Set((sensitive.appointmentIds ?? []).map((x) => x.toLowerCase()));
  const refs = new Set<string>();
  let refsWellFormed = true;
  const expectedRefs = opts.subjectRefKey ? new Set((sensitive.patientIds ?? []).map((p) => subjectRefOf(opts.subjectRefKey!, manifest.organizationId, p))) : null;
  let unknownToSource = 0;
  let bytes = 0;
  let nFiles = 0;

  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.ndjson') && name !== 'manifest.json') continue;
    nFiles++;
    const entity = name.replace(/\.ndjson$/, '');
    const rl = createInterface({ input: createReadStream(path.join(dir, name), { encoding: 'utf8' }), crlfDelay: Infinity });
    let line = 0;
    for await (const text of rl) {
      line++;
      bytes += Buffer.byteLength(text) + 1;
      if (!text.trim()) continue;
      let row: Record<string, unknown> | null = null;
      if (name !== 'manifest.json') { try { row = JSON.parse(text) as Record<string, unknown>; } catch { row = null; } }
      // Source-verified field waivers (only with a source directory): the field value must equal the source value of the same row id.
      let needleText = text;
      let shapeText = text;
      const nameFields: string[] = [];
      if (dir_ && row && typeof row.id === 'string') {
        if (entity === 'users') {
          const src = dir_.users[row.id];
          if (src && typeof row.name === 'string' && row.name === src.name) nameFields.push('name');
        } else if (entity === 'suppliers') {
          const src = dir_.suppliers[row.id];
          if (src) for (const f of ['name', 'contactName'] as const) if (typeof row[f] === 'string' && row[f] === src[f]) nameFields.push(f);
        }
        if (nameFields.length) needleText = JSON.stringify({ ...row, ...Object.fromEntries(nameFields.map((f) => [f, ''])) });
      }
      if (row && entity === 'suppliers' && typeof row.phone === 'string' && /(?<![0-9])[0-9]{11}(?![0-9])/.test(row.phone) && isTurkishPhone(row.phone)) {
        // phones are intentionally exported in contact entities; a patient phone / identity value is still caught by the known-value rule below
        shapeText = JSON.stringify({ ...row, phone: '' });
        waive('shape.identity-number-11-digits', entity, 'phone', 'Turkish phone number with trunk prefix in an intentionally exported contact field');
      }
      if (row && CONTACT_ENTITIES.has(entity) && typeof row.phone === 'string' && patientPhoneTails.has(digitsOf(row.phone).slice(-10)) && digitsOf(row.phone).length >= 10) hit('known.patient-phone', entity, line, row.phone);
      const lower = needleText.toLowerCase();
      const fullLower = text.toLowerCase();
      for (const n of lowered) {
        if (lower.includes(n.lower)) hit(n.rule, entity, line, n.value);
        else if (n.rule === 'known.patient-name' && fullLower.includes(n.lower)) waive(n.rule, entity, nameFields.join('/'), 'staff/supplier name field equals the NoraMedi source value of the same row id');
      }
      // uuid-level check (covers ids that were reformatted or embedded in other strings)
      for (const m of text.match(UUID_RE) ?? []) {
        const l = m.toLowerCase();
        if (patientIdSet.has(l)) hit('uuid.patient-id', entity, line, m);
        if (apptIdSet.has(l)) hit('uuid.appointment-id', entity, line, m);
      }
      const stripped = shapeText.replace(UUID_RE, '00000000-0000-0000-0000-000000000000').replace(/"(?:\w*[sS]ha256|subjectRefKeyCheck|subjectRef|qrCode|lotNo|serialNo|barcode|gtin|manufacturerBarcode|productIdValue|invoiceNo|taxNumber|batchLotNo)":\s*"[^"]*"/g, '""');
      for (const sh of SHAPES) {
        if (sh.contactOk && CONTACT_ENTITIES.has(entity)) continue;
        sh.re.lastIndex = 0;
        for (const m of stripped.match(sh.re) ?? []) hit(sh.rule, entity, line, m);
      }
      if (name === 'manifest.json') continue;
      if (!row) { hit('structure.invalid-json', entity, line, text.slice(0, 20)); continue; }
      for (const k of FORBIDDEN_KEYS) if (k in row) hit(`structure.forbidden-key.${k}`, entity, line, k);
      for (const col of MUST_BE_NULL[entity] ?? []) if (row[col] !== null && row[col] !== undefined) hit(`structure.redacted-column-not-null.${col}`, entity, line, String(row[col]).slice(0, 20));
      if (entity === 'custodyEvents') {
        const ref = row.subjectRef;
        if (ref != null) {
          const s = String(ref);
          refs.add(s);
          if (!/^nm1_[0-9a-f]{40}$/.test(s)) { refsWellFormed = false; hit('structure.malformed-subjectRef', entity, line, s); }
          if (expectedRefs && !expectedRefs.has(s)) { unknownToSource++; hit('structure.subjectRef-not-derivable-from-a-source-patient', entity, line, s); }
        }
      }
    }
  }
  // manifest must itself claim zero raw ids
  if ((manifest.privacy?.rawPatientIdsExported ?? -1) !== 0) hit('manifest.rawPatientIdsExported', 'manifest.json', 1, 'rawPatientIdsExported');

  const rules: Array<[string, string, (r: string) => boolean]> = [
    ['known-values', 'no known sensitive value (patient id / name / phone / e-mail / identity number / appointment id / free-text marker / secret) appears anywhere in the bundle', (r) => r.startsWith('known.') || r.startsWith('uuid.')],
    ['shapes', 'no identity-number, phone, e-mail, JWT, PEM or Bearer shape outside the intentionally exported staff/supplier contact fields', (r) => r.startsWith('shape.')],
    ['redaction', 'every redacted free-text / appointment column is null in every row', (r) => r.startsWith('structure.redacted-column-not-null')],
    ['keys', 'no forbidden key (patientId, names, passwordHash, token, secret ...) exists in any row', (r) => r.startsWith('structure.forbidden-key') || r === 'structure.invalid-json' || r === 'manifest.rawPatientIdsExported'],
    ['subjectRef', 'every custody subject is a well-formed nm1_ pseudonym' + (expectedRefs ? ' derivable from a source patient with the HMAC key' : ''), (r) => r.startsWith('structure.malformed-subjectRef') || r.startsWith('structure.subjectRef')],
  ];
  const checks = rules.map(([id, title, match]) => {
    const count = [...byRule].filter(([r]) => match(r)).reduce((n, [, c]) => n + c, 0);
    return { id, title, status: (count === 0 ? 'pass' : 'fail') as 'pass' | 'fail', count };
  });
  if (manifest.privacy?.distinctSubjects !== undefined && manifest.privacy.distinctSubjects !== refs.size) {
    checks.push({ id: 'subject-count', title: 'manifest distinctSubjects equals the distinct subjectRef tokens in the events', status: 'fail', count: 1 });
    findingsTotal++;
  } else {
    checks.push({ id: 'subject-count', title: 'manifest distinctSubjects equals the distinct subjectRef tokens in the events', status: 'pass', count: 0 });
  }
  return {
    ok: findingsTotal === 0 && checks.every((c) => c.status === 'pass'),
    bundle: dir,
    files: nFiles,
    bytesScanned: bytes,
    knownValueCount: needles.length,
    checks,
    findings,
    findingsTotal,
    subjectRefs: { distinct: refs.size, allWellFormed: refsWellFormed, derivationChecked: !!expectedRefs, unknownToSource },
    allowedContactMatches: [...waived.values()],
  };
}

export function formatPrivacyReport(r: PrivacyReport): string {
  const lines = [`Privacy scan of ${r.bundle}: ${r.files} files, ${r.bytesScanned} bytes, ${r.knownValueCount} known sensitive values + shape detectors`];
  for (const c of r.checks) lines.push(`  [${c.status.toUpperCase()}] ${c.id}: ${c.title}${c.count ? ` (${c.count})` : ''}`);
  lines.push(`  subjectRef tokens: ${r.subjectRefs.distinct} distinct, well-formed=${r.subjectRefs.allWellFormed}, derivation ${r.subjectRefs.derivationChecked ? `verified against source patients (${r.subjectRefs.unknownToSource} unknown)` : 'not checked (no key given)'}`);
  for (const w of r.allowedContactMatches) lines.push(`  WAIVED ${w.rule} in ${w.entity}.${w.field} x${w.count}: ${w.reason}`);
  for (const f of r.findings.slice(0, 20)) lines.push(`    FINDING ${f.rule} in ${f.entity}:${f.line} (fp ${f.fingerprint})`);
  lines.push(r.ok ? 'PRIVACY: CLEAN' : `PRIVACY: LEAK SUSPECTED (${r.findingsTotal} finding(s))`);
  return lines.join('\n');
}
