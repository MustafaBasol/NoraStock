// Ported from NoraMedi server/src/tests/gs1ScanDiagnosticsLogging.test.ts @35fe2b53 — tsx+node:assert script converted to vitest (assertions unchanged).
/**
 * gs1ScanDiagnosticsLogging.test.ts — EPIC-05-GS1-UDI-001-R3, production
 * logging-observability fix.
 *
 * Run with: cd server && npx tsx src/tests/gs1ScanDiagnosticsLogging.test.ts
 * Wired to:  npm run test:gs1-scan-diagnostics-logging
 *            (member of server:test:non-disposable — CI Layer 2)
 *
 * R3's original diagnostic (services/inventory/scanResolver.ts) logged the
 * gated, redacted `gs1ScanDiagnostics` summary via `logger.debug(...)`. But
 * NoraMedi's production logger defaults to `LOG_LEVEL || 'info'`
 * (utils/logger.ts) — a `debug` call is silently dropped by pino's own level
 * filter before it ever reaches stdout, so setting only
 * `GS1_SCAN_DIAGNOSTICS_ENABLED=1` (the documented production retest step)
 * would never actually produce a log line. Raising `LOG_LEVEL=debug` globally
 * was explicitly rejected (task brief): it would widen the KVKK/log-volume
 * surface for the ENTIRE application just to see this one temporary signal.
 *
 * The fix: `logGs1ScanDiagnostics()` now logs at `info` — a level a
 * production `LOG_LEVEL || 'info'` logger always emits — while the opt-in
 * gate (`GS1_SCAN_DIAGNOSTICS_ENABLED === '1'`) is unchanged: default OFF,
 * zero log lines. Nothing here reads or changes `LOG_LEVEL`.
 *
 * This suite exercises `logGs1ScanDiagnostics()` directly against a REAL pino
 * instance (not a mock) backed by a capturing stream at level 'info' — the
 * same production default — so a regression to `debug` (or any level pino
 * itself would filter out under 'info') fails this suite even without a real
 * server or LOG_LEVEL override.
 *
 * FALSIFICATION: change `instance.info(...)` back to `instance.debug(...)`
 * and GATE-ON-1/GATE-ON-2/GATE-ON-3 fail (zero lines captured, since the
 * capturing instance is level 'info'). Change the gate to `=== undefined`
 * or drop it and GATE-OFF-1/GATE-OFF-2 fail. Add `rawCode`/`gtin`/`lot`/
 * `serial`/date fields to the logged payload and REDACT-1..6 fail.
 *
 * CONTROLLER FOLLOW-UP (same PR): the diagnostic originally summarized only
 * the already-trimmed `code` (`resolveScan()`'s `rawCode.trim()`), so it
 * could never show whether a production loss happens AT the server-side
 * normalization boundary. `logGs1ScanDiagnostics()`/`buildGs1ScanDiagnostics()`
 * now take BOTH `rawCode` (as resolveScan() received it) and `code` (the
 * normalized parser input) and report `received`/`normalized` shape metadata
 * independently, plus `normalizationChanged`. NORM-1..3 below exercise that;
 * REDACT-7 proves the whitespace-padded raw string is still never logged.
 */

import assert from 'node:assert/strict';
import { test, section } from './_harness.js';
import pino from 'pino';
import { Writable } from 'node:stream';
import { logGs1ScanDiagnostics } from '../../../src/services/inventory/scanResolver.js';
import { parseGs1ElementString, GS1_GROUP_SEPARATOR, gtinCheckDigit } from '../../../src/services/inventory/gs1.js';




/** A real pino instance at 'info' — NoraMedi's production default level — backed by a capturing stream. */
function capturingProdLevelLogger(): { instance: pino.Logger; lines: () => Record<string, unknown>[] } {
  const records: Record<string, unknown>[] = [];
  const stream = new Writable({
    write(chunk, _enc, cb) {
      records.push(JSON.parse(chunk.toString('utf8')));
      cb();
    },
  });
  const instance = pino({ level: 'info', base: undefined }, stream);
  return { instance, lines: () => records };
}

const GS = GS1_GROUP_SEPARATOR;
const REF_YEAR = 2026;

/** A real, check-digit-valid GTIN — never a hand-typed digit string that merely "looks like" one. */
const GTIN = '0401234567890' + String(gtinCheckDigit('0401234567890'));

const RAW_CODE = `01${GTIN}10SECRETLOT9${GS}21SERIALVALUE7`;
const PARSE_RESULT = parseGs1ElementString(RAW_CODE, { referenceYear: REF_YEAR });

/** Save/restore so this suite never leaks the env var to tests that run after it in the same process. */
function withEnv(value: string | undefined, fn: () => void) {
  const prior = process.env.GS1_SCAN_DIAGNOSTICS_ENABLED;
  if (value === undefined) delete process.env.GS1_SCAN_DIAGNOSTICS_ENABLED;
  else process.env.GS1_SCAN_DIAGNOSTICS_ENABLED = value;
  try {
    fn();
  } finally {
    if (prior === undefined) delete process.env.GS1_SCAN_DIAGNOSTICS_ENABLED;
    else process.env.GS1_SCAN_DIAGNOSTICS_ENABLED = prior;
  }
}

async function main() {
  console.log('\n══ EPIC-05-GS1-UDI-001-R3 — GS1 scan diagnostic logging (production observability fix) ══');

  section('GATE OFF');

  await test('GATE-OFF-1. unset GS1_SCAN_DIAGNOSTICS_ENABLED emits no diagnostic log', () => {
    withEnv(undefined, () => {
      const { instance, lines } = capturingProdLevelLogger();
      logGs1ScanDiagnostics(RAW_CODE, RAW_CODE, PARSE_RESULT, instance);
      assert.equal(lines().length, 0);
    });
  });

  await test('GATE-OFF-2. any value other than exactly "1" emits no diagnostic log', () => {
    for (const value of ['0', 'true', 'TRUE', 'yes', '01', ' 1', '1 ']) {
      withEnv(value, () => {
        const { instance, lines } = capturingProdLevelLogger();
        logGs1ScanDiagnostics(RAW_CODE, RAW_CODE, PARSE_RESULT, instance);
        assert.equal(lines().length, 0, `expected no log for GS1_SCAN_DIAGNOSTICS_ENABLED=${JSON.stringify(value)}`);
      });
    }
  });

  section('GATE ON — production-visible level, no reliance on global LOG_LEVEL');

  await test('GATE-ON-1. GS1_SCAN_DIAGNOSTICS_ENABLED=1 emits exactly one diagnostic log line', () => {
    withEnv('1', () => {
      const { instance, lines } = capturingProdLevelLogger();
      logGs1ScanDiagnostics(RAW_CODE, RAW_CODE, PARSE_RESULT, instance);
      assert.equal(lines().length, 1);
    });
  });

  await test('GATE-ON-2. the log is visible at pino level "info" (30) — production default, not "debug"', () => {
    withEnv('1', () => {
      const { instance, lines } = capturingProdLevelLogger();
      logGs1ScanDiagnostics(RAW_CODE, RAW_CODE, PARSE_RESULT, instance);
      const line = lines()[0];
      assert.equal(line.level, 30, 'pino level 30 is "info" — the capturing instance itself is configured at "info", the production default, so a "debug" (20) call would be silently dropped and produce zero lines, not a visible one at the wrong level');
      assert.equal(line.msg, 'GS1 scan decode diagnostics (temporary, EPIC-05-GS1-UDI-001-R3)');
    });
  });

  await test('GATE-ON-3. the default (no `instance` argument) call also goes through the shared logger without throwing', () => {
    withEnv('1', () => {
      assert.doesNotThrow(() => logGs1ScanDiagnostics(RAW_CODE, RAW_CODE, PARSE_RESULT));
    });
  });

  section('REDACTION — the emitted line never carries an identifier value');

  await test('REDACT-1. the raw code string itself is never present in the log line', () => {
    withEnv('1', () => {
      const { instance, lines } = capturingProdLevelLogger();
      logGs1ScanDiagnostics(RAW_CODE, RAW_CODE, PARSE_RESULT, instance);
      const serialized = JSON.stringify(lines()[0]);
      assert.ok(!serialized.includes(RAW_CODE), 'raw scanned value must never be logged');
    });
  });

  await test('REDACT-2..6. GTIN, LOT, serial, manufacture and expiry VALUES are never present in the log line', () => {
    withEnv('1', () => {
      const raw = `01${GTIN}10LOTVALUE42${GS}1124063017250101${GS}21SERIALVALUE99`;
      const result = parseGs1ElementString(raw, { referenceYear: REF_YEAR });
      assert.equal(result.status, 'parsed');
      const { instance, lines } = capturingProdLevelLogger();
      logGs1ScanDiagnostics(raw, raw, result, instance);
      const serialized = JSON.stringify(lines()[0]);
      assert.ok(!serialized.includes(GTIN), 'GTIN value must never be logged');
      assert.ok(!serialized.includes('LOTVALUE42'), 'LOT value must never be logged');
      assert.ok(!serialized.includes('SERIALVALUE99'), 'serial value must never be logged');
      assert.ok(!serialized.includes('240630'), 'manufacture date value must never be logged');
      assert.ok(!serialized.includes('250101'), 'expiry date value must never be logged');
    });
  });

  await test('REDACT-7. a whitespace-padded raw value is never present in the log line, and neither is the normalized value', () => {
    withEnv('1', () => {
      const padded = `  ${RAW_CODE}  `;
      const normalized = padded.trim();
      const result = parseGs1ElementString(normalized, { referenceYear: REF_YEAR });
      const { instance, lines } = capturingProdLevelLogger();
      logGs1ScanDiagnostics(padded, normalized, result, instance);
      const serialized = JSON.stringify(lines()[0]);
      assert.ok(!serialized.includes(padded), 'the padded, as-received value must never be logged');
      assert.ok(!serialized.includes(normalized), 'the normalized (trimmed) value must never be logged');
    });
  });

  section('NORMALIZATION — received vs. normalized shape is reported independently');

  await test('NORM-1. leading/trailing whitespace: received length differs from normalized, normalized matches parser input, normalizationChanged=true', () => {
    withEnv('1', () => {
      const padded = `  ${RAW_CODE}  `;
      const normalized = padded.trim();
      assert.equal(normalized, RAW_CODE, 'the normalized value must be exactly what resolveScan() hands the parser');
      const result = parseGs1ElementString(normalized, { referenceYear: REF_YEAR });
      const { instance, lines } = capturingProdLevelLogger();
      logGs1ScanDiagnostics(padded, normalized, result, instance);
      const diag = lines()[0].gs1ScanDiagnostics as any;
      assert.equal(diag.received.stringLength, padded.length);
      assert.equal(diag.normalized.stringLength, normalized.length);
      assert.notEqual(diag.received.stringLength, diag.normalized.stringLength);
      assert.equal(diag.normalizationChanged, true);
    });
  });

  await test('NORM-2. an embedded ASCII GS survives normalization; only a leading-whitespace offset shifts its reported position', () => {
    withEnv('1', () => {
      const padded = `  ${RAW_CODE}`;
      const normalized = padded.trim();
      const result = parseGs1ElementString(normalized, { referenceYear: REF_YEAR });
      const { instance, lines } = capturingProdLevelLogger();
      logGs1ScanDiagnostics(padded, normalized, result, instance);
      const diag = lines()[0].gs1ScanDiagnostics as any;
      assert.equal(diag.received.gsPresent, true);
      assert.equal(diag.normalized.gsPresent, true, 'the GS itself must not disappear across normalization');
      assert.equal(
        diag.received.gsPositions[0] - diag.normalized.gsPositions[0],
        2,
        'the only offset change must be the 2 leading whitespace characters trimmed off',
      );
    });
  });

  await test('NORM-3. received === normalized reports normalizationChanged=false with equivalent shape metadata', () => {
    withEnv('1', () => {
      const { instance, lines } = capturingProdLevelLogger();
      logGs1ScanDiagnostics(RAW_CODE, RAW_CODE, PARSE_RESULT, instance);
      const diag = lines()[0].gs1ScanDiagnostics as any;
      assert.equal(diag.normalizationChanged, false);
      assert.deepEqual(diag.received, diag.normalized);
    });
  });

  section('SAFE METADATA — the payload carries only the intended shape/status fields');

  await test('SAFE-1. gs1ScanDiagnostics carries exactly the documented diagnostic keys, nothing else', () => {
    withEnv('1', () => {
      const { instance, lines } = capturingProdLevelLogger();
      logGs1ScanDiagnostics(RAW_CODE, RAW_CODE, PARSE_RESULT, instance);
      const diag = lines()[0].gs1ScanDiagnostics as Record<string, unknown>;
      assert.ok(diag, 'the log line must carry a gs1ScanDiagnostics field');
      assert.deepEqual(
        Object.keys(diag).sort(),
        [
          'received',
          'normalized',
          'normalizationChanged',
          'failingAi',
          'malformedReason',
          'parserStatus',
          'partialGtinPresent',
        ].sort(),
      );
      const shapeKeys = ['stringLength', 'gsPresent', 'gsPositions', 'firstAiPrefix'].sort();
      assert.deepEqual(Object.keys(diag.received as Record<string, unknown>).sort(), shapeKeys);
      assert.deepEqual(Object.keys(diag.normalized as Record<string, unknown>).sort(), shapeKeys);
    });
  });
}

await main();
