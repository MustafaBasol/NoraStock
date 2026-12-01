#!/usr/bin/env tsx
/**
 * Independent privacy validation of a NoraMedi export bundle (read-only).
 *
 *   cd apps/api
 *   NORASTOCK_SUBJECT_REF_KEY=<key> NORAMEDI_SCAN_SOURCE_DATABASE_URL=postgresql://...  \
 *   ../../node_modules/.bin/tsx scripts/migration/privacy-scan.ts --bundle <dir> \
 *     [--sensitive-values <json>] [--source-from-database] [--json-out <file>]
 *
 * Known sensitive values come from --sensitive-values (a JSON list, e.g. the synthetic generator's) and/or are derived from the
 * NoraMedi source database with --source-from-database (patients, appointments, password hashes of the bundle's organization).
 * Exit 0 clean, 1 leak suspected, 2 usage error. Findings never print the matched value.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { parseCli } from './lib/args.js';
import { formatPrivacyReport, loadSensitiveFromSource, loadSourceDirectory, mergeSensitive, scanBundlePrivacy, type SensitiveValues, type SourceDirectory } from './lib/privacy.js';

async function main(): Promise<number> {
  const { flags, values } = parseCli(process.argv.slice(2), { booleans: ['--source-from-database'], strings: ['--bundle', '--sensitive-values', '--json-out'] });
  const bundle = values.get('--bundle');
  if (!bundle) throw new Error('--bundle <dir> is required');
  const parts: SensitiveValues[] = [];
  let sourceDirectory: SourceDirectory | undefined;
  const sv = values.get('--sensitive-values');
  if (sv) parts.push(JSON.parse(readFileSync(sv, 'utf8')) as SensitiveValues);
  if (flags.has('--source-from-database')) {
    const url = process.env.NORAMEDI_SCAN_SOURCE_DATABASE_URL;
    if (!url) throw new Error('--source-from-database needs NORAMEDI_SCAN_SOURCE_DATABASE_URL');
    const manifest = JSON.parse(readFileSync(`${bundle}/manifest.json`, 'utf8')) as { organizationId: string };
    parts.push(await loadSensitiveFromSource(url, manifest.organizationId));
    sourceDirectory = await loadSourceDirectory(url, manifest.organizationId);
  }
  if (parts.length === 0) throw new Error('give at least one of --sensitive-values / --source-from-database (a scan without known values only checks shapes)');
  const key = process.env.NORASTOCK_SUBJECT_REF_KEY;
  const report = await scanBundlePrivacy(bundle, mergeSensitive(...parts), { subjectRefKey: key && key.length >= 16 ? key : undefined, extraSecrets: key ? [key] : [], sourceDirectory });
  console.log(formatPrivacyReport(report));
  const out = values.get('--json-out');
  if (out) writeFileSync(out, JSON.stringify(report, null, 2) + '\n');
  return report.ok ? 0 : 1;
}

main().then((c) => process.exit(c), (e) => { console.error(`privacy-scan failed: ${(e as Error).message}`); process.exit(2); });
