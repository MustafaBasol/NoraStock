/**
 * gs1ScanDiagnostics.ts — TEMPORARY, EPIC-05-GS1-UDI-001-R3.
 *
 * R2's `partialFields` recovery (server/src/services/inventory/gs1.ts,
 * scanResolver.ts) did not fix a real physical GS1 DataMatrix retest: the
 * whole raw value still landed in the legacy `barcode` field, GTIN/lot/dates
 * all empty. WHERE the structure is lost — native `BarcodeDetector`, the
 * jsQR fallback, this frontend's own normalization, or the backend parser —
 * is genuinely unproven from source alone (frameDecoders.vitest.test.ts
 * proves this layer's OWN code never strips a GS1 group separator, but
 * cannot prove what the underlying browser/OS decoder itself emits for a
 * real symbol). This module exists to answer that from a REAL production
 * scan, not to guess it — see the R3 evidence doc.
 *
 * PRIVACY (KVKK): the console summary below carries no identifier — never
 * the raw decoded value, never a GTIN/lot/serial. The raw value is kept only
 * in an in-memory module variable (cleared on page reload, never persisted,
 * never sent anywhere beyond the pre-existing POST /scan/resolve call this
 * scan already makes) and is reachable ONLY via a deliberate accessor a
 * developer calls by hand in DevTools — never logged automatically.
 *
 * OFF by default: nothing here runs unless a developer has explicitly opted
 * this browser session in via `localStorage.setItem('gs1ScanDiagnostics',
 * '1')` — never flipped on for an ordinary clinic user, and never wired to
 * any UI control a clinic operator could reach.
 *
 * Remove this whole module (and its two call sites in CameraScanner.tsx)
 * once the production loss boundary is proven and a real fix — or a
 * documented, standards-safe manual-confirmation fallback — has shipped.
 */

import type { DecoderKind } from './cameraCapability';

/**
 * Aliased rather than re-declared: the whole point of this diagnostic is
 * WHICH decode path produced a value, so a second literal union here could
 * drift from the real one and quietly mislabel a scan. Type-only import —
 * erased at build, no runtime edge added to the module graph.
 */
export type Gs1ScanDecoderKind = DecoderKind;

export interface Gs1ScanDiagnosticsSummary {
  decoderKind: Gs1ScanDecoderKind;
  /** The decoder's reported symbology, e.g. 'data_matrix', 'qr_code'. */
  format: string | null;
  stringLength: number;
  gsPresent: boolean;
  gsPositions: number[];
  /** First two characters of the decoded value, or a shape label when that is not a plausible AI. */
  firstAiPrefix: string;
}

/** ASCII GS (29) — the GS1 FNC1 / variable-length field terminator. */
const GS1_GROUP_SEPARATOR_CODE = 29;

export function buildGs1ScanDiagnosticsSummary(
  decoderKind: Gs1ScanDecoderKind,
  format: string | null,
  value: string,
): Gs1ScanDiagnosticsSummary {
  const gsPositions: number[] = [];
  for (let i = 0; i < value.length; i++) {
    if (value.charCodeAt(i) === GS1_GROUP_SEPARATOR_CODE) gsPositions.push(i);
  }
  const prefix = value.slice(0, 2);
  const firstAiPrefix = prefix.length < 2 ? 'TOO_SHORT' : /^\d{2}$/.test(prefix) ? prefix : 'NON_NUMERIC';
  return {
    decoderKind,
    format,
    stringLength: value.length,
    gsPresent: gsPositions.length > 0,
    gsPositions,
    firstAiPrefix,
  };
}

let lastRawValue: string | null = null;

export function isGs1ScanDiagnosticsEnabled(): boolean {
  try {
    return typeof window !== 'undefined' && window.localStorage?.getItem('gs1ScanDiagnostics') === '1';
  } catch {
    // Storage access denied (private browsing, hardened policy) — diagnostics stay off, never a thrown error mid-scan.
    return false;
  }
}

/**
 * Called at each accepted-candidate commit point in CameraScanner.tsx. A
 * no-op unless the developer opted in (see module header) — never logs, and
 * never stores the raw value, in the default (off) case.
 */
export function logGs1ScanDiagnostics(decoderKind: Gs1ScanDecoderKind, format: string | null, value: string): void {
  if (!isGs1ScanDiagnosticsEnabled()) return;
  lastRawValue = value;
  // eslint-disable-next-line no-console
  console.debug('[GS1-SCAN-DIAG]', buildGs1ScanDiagnosticsSummary(decoderKind, format, value));
}

/**
 * Deliberate developer action only (call from DevTools) — never invoked by
 * this module's own code. Returns null when diagnostics were never enabled
 * or no candidate has been accepted yet this page load.
 */
export function getLastGs1ScanRawValueForDiagnostics(): string | null {
  return lastRawValue;
}

if (typeof window !== 'undefined') {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (window as any).__gs1ScanDiagnostics = { getLastRawValue: getLastGs1ScanRawValueForDiagnostics };
}
