/**
 * gs1ScanDiagnostics.vitest.test.ts — EPIC-05-GS1-UDI-001-R3 (temporary).
 *
 * Covers the pure summary builder and the opt-in gate for the production
 * decode-boundary diagnostic added in CameraScanner.tsx. See gs1ScanDiagnostics.ts's
 * own header for why this exists and what it deliberately does not log.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  buildGs1ScanDiagnosticsSummary,
  isGs1ScanDiagnosticsEnabled,
  logGs1ScanDiagnostics,
  getLastGs1ScanRawValueForDiagnostics,
} from '../gs1ScanDiagnostics';

const GS = String.fromCharCode(29);

describe('buildGs1ScanDiagnosticsSummary — pure, no side effects', () => {
  it('reports every GS position, not just presence', () => {
    const value = `0104012345678905${GS}10LOT-1${GS}17250101`;
    const summary = buildGs1ScanDiagnosticsSummary('native', 'data_matrix', value);
    const expected: number[] = [];
    for (let i = 0; i < value.length; i++) if (value[i] === GS) expected.push(i);
    expect(summary.gsPositions).toEqual(expected);
    expect(summary.gsPresent).toBe(true);
    expect(summary.stringLength).toBe(value.length);
  });

  it('reports gsPresent=false and an empty position list when no GS survived', () => {
    const summary = buildGs1ScanDiagnosticsSummary('native', 'data_matrix', '01040123456789051020251231');
    expect(summary.gsPresent).toBe(false);
    expect(summary.gsPositions).toEqual([]);
  });

  it('classifies firstAiPrefix as the two-digit AI when numeric', () => {
    const summary = buildGs1ScanDiagnosticsSummary('native', 'data_matrix', '0104012345678905');
    expect(summary.firstAiPrefix).toBe('01');
  });

  it('classifies a non-numeric prefix (e.g. an ISO/IEC 15434 message envelope) as NON_NUMERIC, never as a false AI', () => {
    const summary = buildGs1ScanDiagnosticsSummary('native', 'data_matrix', '[)>\x1E0601...');
    expect(summary.firstAiPrefix).toBe('NON_NUMERIC');
  });

  it('classifies a too-short value without throwing', () => {
    const summary = buildGs1ScanDiagnosticsSummary('fallback', 'qr_code', '0');
    expect(summary.firstAiPrefix).toBe('TOO_SHORT');
  });

  it('carries the decoder kind and format through untouched', () => {
    const summary = buildGs1ScanDiagnosticsSummary('fallback', 'qr_code', 'NM-abc');
    expect(summary.decoderKind).toBe('fallback');
    expect(summary.format).toBe('qr_code');
  });
});

describe('logGs1ScanDiagnostics — OFF by default, opt-in only, never leaks the raw value into the log', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });
  afterEach(() => {
    window.localStorage.clear();
    vi.restoreAllMocks();
  });

  it('is disabled by default', () => {
    expect(isGs1ScanDiagnosticsEnabled()).toBe(false);
  });

  it('does nothing when not opted in — no console output, no raw value retained', () => {
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    logGs1ScanDiagnostics('native', 'data_matrix', `0104012345678905${GS}10LOT-1`);
    expect(debugSpy).not.toHaveBeenCalled();
    expect(getLastGs1ScanRawValueForDiagnostics()).toBeNull();
  });

  it('logs a redacted summary (never the raw value) once opted in, and stashes the raw value for a deliberate accessor', () => {
    window.localStorage.setItem('gs1ScanDiagnostics', '1');
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});
    const raw = `0104012345678905${GS}10SECRET-LOT`;

    logGs1ScanDiagnostics('native', 'data_matrix', raw);

    expect(debugSpy).toHaveBeenCalledTimes(1);
    const loggedPayload = JSON.stringify(debugSpy.mock.calls[0]);
    expect(loggedPayload.includes('SECRET-LOT')).toBe(false);
    expect(getLastGs1ScanRawValueForDiagnostics()).toBe(raw);
  });
});
