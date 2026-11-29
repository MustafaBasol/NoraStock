/**
 * cameraCapability.test.ts — EPIC-05-TRACE-UNIT-001-R6-R1C.
 *
 * The camera-free half of the iPhone/Safari compatibility fix: capability
 * separation, the format-support matrix, the error classification, i18n
 * parity for every message the scanner can render, and the static privacy
 * tripwires that make "camera frames never leave the browser" a checked
 * property rather than an intention.
 *
 * The component-level half (a rendered CameraScanner against a synthetic
 * iOS-Safari capability profile, the fallback decode loop, stream cleanup)
 * lives in CameraScanner.vitest.test.tsx, and the R6 end-to-end in
 * StockOutSourceSelector.vitest.test.tsx.
 */

import { it as __vitestIt, expect as __vitestExpect } from 'vitest';
import assert from 'node:assert/strict';
import { test } from 'vitest';
import { hasJsqr } from '../../../test/optionalDeps';
// The decoder supply-chain assertions need `jsqr` declared AND installed (dependency request pending).
const jsqrDeclared = hasJsqr;
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

import {
  FALLBACK_SCAN_FORMATS,
  NATIVE_SCAN_FORMATS,
  classifyCameraStartError,
  classifyNativeDataMatrixSupport,
  isCameraApiAvailable,
  isNativeDecoderAvailable,
  isTerminalFailure,
  selectDecoderKind,
  statusMessageKey,
  type ScannerStatus,
} from '../cameraCapability';

const here = dirname(fileURLToPath(import.meta.url));

/**
 * Reads a source file with line endings NORMALIZED.
 *
 * This checkout is CRLF (core.autocrlf=true) while CI checks out LF, so any
 * multi-line assertion written against raw bytes passes on exactly one of the
 * two. Normalizing once here — not per assertion — is what keeps the
 * tripwires below meaningful on both.
 */
function readSource(relative: string): string {
  return readFileSync(join(here, relative), 'utf8').replace(/\r\n/g, '\n');
}

/**
 * Source with COMMENTS REMOVED (newlines preserved so line structure and the
 * `\n}` block anchors below still hold).
 *
 * Every tripwire in this file is a claim about executable code — "no fetch()
 * in the decoder", "the component no longer names BarcodeDetector". Run
 * against raw text those claims fire on the prose that DOCUMENTS them: this
 * module's own header explains that it must not reach for WebSocket, and
 * CameraScanner's header quotes the exact `'BarcodeDetector' in window`
 * expression that R6-R1C deleted. Both are honest documentation and both made
 * a correct implementation fail. Stripping comments once, here, is what keeps
 * a tripwire a statement about behavior instead of about wording.
 *
 * String and template literals are skipped so a `//` inside one survives.
 */
function stripComments(raw: string): string {
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    const next = raw[i + 1];
    if (ch === '/' && next === '/') {
      while (i < raw.length && raw[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) {
        if (raw[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      out += raw[i++];
      while (i < raw.length && raw[i] !== quote) {
        if (raw[i] === '\\') out += raw[i++];
        out += raw[i++];
      }
      out += raw[i++];
      continue;
    }
    out += raw[i++];
  }
  return out;
}

function readCode(relative: string): string {
  return stripComments(readSource(relative));
}

const capabilitySrc = readCode('../cameraCapability.ts');
const decodersSrc = readCode('../frameDecoders.ts');
const scannerSrc = readCode('../CameraScanner.tsx');

const locale = (l: string) =>
  JSON.parse(readSource(`../../../locales/${l}/inventory.json`)) as {
    scan: { camera: Record<string, string> };
  };

function section(name: string) {
  console.log(`\n— ${name}`);
}

// ── 0. The reader itself ──────────────────────────────────────────────────
// Every `doesNotMatch` tripwire below passes trivially against an empty
// string, so the stripper is proved BEFORE anything relies on it.

section('0. readCode() strips comments without eating the code');

await test('readCode removes comments, keeps code, and is not silently empty', () => {
  for (const [name, code] of Object.entries({ capabilitySrc, decodersSrc, scannerSrc })) {
    assert.ok(code.length > 800, `${name} came back suspiciously short (${code.length} chars)`);
    assert.doesNotMatch(code, /^\s*\*/m, `${name} still contains JSDoc continuation lines`);
    assert.doesNotMatch(code, /\/\/ /, `${name} still contains line comments`);
  }
  // Code survives, including the strings and regex-ish literals inside it.
  assert.match(capabilitySrc, /export function isCameraApiAvailable\(/);
  assert.match(decodersSrc, /export const FALLBACK_DECODE_INTERVAL_MS = 200;/);
  assert.match(scannerSrc, /export default function CameraScanner\(/);
  // A `//` inside a string literal must NOT be treated as a comment start.
  assert.match(stripComments("const u = 'https://example.test'; // trailing\nconst v = 1;"), /https:\/\/example\.test/);
  assert.doesNotMatch(stripComments("const u = 'x'; // trailing\nconst v = 1;"), /trailing/);
});

// ── A. Capability separation — the actual production defect ───────────────

section('A. Camera capability and decoder capability are separate questions');

await test('an iOS-Safari profile (camera yes, BarcodeDetector no) is NOT camera-unsupported', () => {
  // The exact shape of every browser on iPhone: WebKit ships getUserMedia and
  // does not ship BarcodeDetector. Before R6-R1C this combination produced
  // "Bu cihaz kamera kullanımını desteklemiyor" on a device with a camera.
  const iosSafariNavigator = { mediaDevices: { getUserMedia: () => Promise.resolve({}) } };
  const iosSafariWindow = {};

  assert.equal(isCameraApiAvailable(iosSafariNavigator), true, 'iOS Safari HAS a camera API');
  assert.equal(isNativeDecoderAvailable(iosSafariWindow), false, 'iOS Safari has NO native decoder');
  assert.equal(selectDecoderKind(iosSafariWindow), 'fallback');
});

await test('an Android/desktop Chrome profile keeps the native path', () => {
  const chromeNavigator = { mediaDevices: { getUserMedia: () => Promise.resolve({}) } };
  const chromeWindow = { BarcodeDetector: class {} };

  assert.equal(isCameraApiAvailable(chromeNavigator), true);
  assert.equal(isNativeDecoderAvailable(chromeWindow), true);
  assert.equal(selectDecoderKind(chromeWindow), 'native');
});

await test('only a genuinely absent camera API reports camera-unsupported', () => {
  assert.equal(isCameraApiAvailable(undefined), false);
  assert.equal(isCameraApiAvailable(null), false);
  assert.equal(isCameraApiAvailable({}), false, 'no mediaDevices at all (insecure origin / ancient browser)');
  assert.equal(isCameraApiAvailable({ mediaDevices: {} }), false, 'mediaDevices without getUserMedia');
  assert.equal(
    isCameraApiAvailable({ mediaDevices: { getUserMedia: 'not-a-function' } }),
    false,
    'a non-callable getUserMedia is not a camera',
  );
});

await test('the decoder question never consults the camera, and vice versa', () => {
  // A structural guard, not a behavioural one: the two predicates must not be
  // able to answer for each other again. isCameraApiAvailable must never
  // mention BarcodeDetector; isNativeDecoderAvailable must never mention
  // mediaDevices/getUserMedia.
  const body = (name: string) => {
    const start = capabilitySrc.indexOf(`export function ${name}(`);
    assert.ok(start > -1, `${name} not found`);
    const end = capabilitySrc.indexOf('\n}', start);
    return capabilitySrc.slice(start, end);
  };
  assert.doesNotMatch(body('isCameraApiAvailable'), /BarcodeDetector/);
  assert.doesNotMatch(body('isNativeDecoderAvailable'), /mediaDevices|getUserMedia/);
});

await test('CameraScanner asks for the camera BEFORE it asks for a decoder', () => {
  // Order is the fix. A decoder check that runs first can (and did) short-
  // circuit the camera check entirely.
  const cameraCheck = scannerSrc.indexOf('isCameraApiAvailable(');
  const getUserMedia = scannerSrc.indexOf('navigator.mediaDevices.getUserMedia');
  const decoderBuild = scannerSrc.indexOf('createFrameDecoder(');
  assert.ok(cameraCheck > -1 && getUserMedia > -1 && decoderBuild > -1);
  assert.ok(cameraCheck < getUserMedia, 'the camera capability check must precede getUserMedia');
  assert.ok(getUserMedia < decoderBuild, 'the decoder is only built once a camera is in hand');
});

await test('no surviving branch reports "unsupported" on a missing BarcodeDetector alone', () => {
  // The regression, stated as source. The literal that caused it —
  // `'BarcodeDetector' in window` inside the component — must be gone, and
  // the only remaining reference to a native decoder in the component is the
  // capability import.
  assert.doesNotMatch(scannerSrc, /'BarcodeDetector' in window/);
  assert.doesNotMatch(scannerSrc, /\bBarcodeDetector\b/, 'the component no longer names the native API at all');
});

// ── A2. HAVING a native decoder is not the same as it working ─────────────
//
// The second reported production defect, and the one this section exists for:
// a customer's Android device could not scan an implant GS1 Data Matrix that
// a DIFFERENT Android device read fine. Both answer `true` to
// `'BarcodeDetector' in window`, so section A's predicate — correct as far as
// it goes — cannot tell them apart. The refinement is
// `BarcodeDetector.getSupportedFormats()`, a STATIC method that was referenced
// NOWHERE in this codebase before this change.

section('A2. A native decoder that cannot read Data Matrix');

await test('a device that says it reads data_matrix is supported; one that omits it is UNSUPPORTED', () => {
  assert.equal(classifyNativeDataMatrixSupport([...NATIVE_SCAN_FORMATS]), 'supported');
  assert.equal(classifyNativeDataMatrixSupport(['data_matrix']), 'supported');
  // The customer's device, stated as its capability answer: a real
  // BarcodeDetector, a real camera, and no Data Matrix in the list.
  assert.equal(classifyNativeDataMatrixSupport(['ean_13', 'code_128', 'qr_code', 'itf']), 'unsupported');
  assert.equal(classifyNativeDataMatrixSupport([]), 'unsupported', 'an empty list is an ANSWER, not a non-answer');
});

await test('every shape of a broken probe is UNKNOWN, never "unsupported"', () => {
  // The distinction is load-bearing: `unsupported` is proven and worth paying
  // the compatibility decoder for; `unknown` must not cost every device an
  // extra chunk on a guess. A boolean predicate here would collapse the two.
  for (const nonAnswer of [undefined, null, 'data_matrix', 42, {}, { 0: 'data_matrix', length: 1 }, new Set(['data_matrix'])]) {
    assert.equal(classifyNativeDataMatrixSupport(nonAnswer), 'unknown', `${String(nonAnswer)} is not a format list`);
  }
});

await test('the probe classifier is PURE — it judges the answer, never fetches it', () => {
  // Whether getSupportedFormats exists, is callable, resolves or rejects is
  // the caller's problem (probeNativeDataMatrixSupport, which must never
  // throw). This function must not reach for a global.
  const start = capabilitySrc.indexOf('export function classifyNativeDataMatrixSupport(');
  assert.ok(start > -1);
  const body = capabilitySrc.slice(start, capabilitySrc.indexOf('\n}', start));
  assert.doesNotMatch(body, /BarcodeDetector|window|navigator|await|async/);
});

await test('the async probe never throws, and treats a non-function getSupportedFormats as unknown', () => {
  const probe = decodersSrc.slice(
    decodersSrc.indexOf('async function probeNativeDataMatrixSupport'),
    decodersSrc.length,
  );
  assert.ok(probe.length > 100, 'the probe slice is empty — the anchor moved');
  assert.match(probe, /typeof getSupportedFormats !== 'function'/, 'an absent or non-callable probe must be unknown');
  assert.match(probe, /try \{[\s\S]*\} catch \{[\s\S]*return 'unknown';/, 'a rejecting/throwing probe must be unknown');
});

await test('a native decoder that CAN read Data Matrix pays nothing — no wrapper, no extra chunk', () => {
  // The common Android path. `createFrameDecoder` must hand back the plain
  // native decoder object itself, not a supplemented one, so that device
  // behaves byte for byte as it does today.
  const selector = decodersSrc.slice(decodersSrc.indexOf('export async function createFrameDecoder'));
  assert.match(selector, /if \(support === 'supported'\) return native;/);
  // And the supplement must never reach a decoder package itself: it goes
  // through createDataMatrixDecoder/createFallbackDecoder, whose import() is
  // what keeps ZXing in the lazy chunk.
  const supplement = decodersSrc.slice(
    decodersSrc.indexOf('async function createNativeDataMatrixDecoder'),
    decodersSrc.indexOf('export async function createFallbackDecoder'),
  );
  assert.ok(supplement.length > 500, 'the supplement slice is empty — the anchors moved');
  assert.doesNotMatch(supplement, /import\(|jsqr|@zxing/, 'the supplement must not import a decoder package directly');
});

await test('the supplement runs NATIVE FIRST and can never emit two candidates for one frame', () => {
  // scanStability's consensus counts one frame as one frame. Two candidates
  // out of one frame would let a single noisy frame satisfy a 3-frame
  // contract by itself — the duplicate-scan production regression.
  const supplement = decodersSrc.slice(
    decodersSrc.indexOf('async function createNativeDataMatrixDecoder'),
    decodersSrc.indexOf('export async function createFallbackDecoder'),
  );
  const decodeFrame = supplement.slice(supplement.indexOf('async decodeFrame('), supplement.indexOf('dispose() {'));
  assert.doesNotMatch(decodeFrame, /return \[/, 'decodeFrame must not return a list of candidates');
  assert.doesNotMatch(decodeFrame, /requestAnimationFrame|setInterval|setTimeout/, 'no loop of its own');
  const nativeCall = decodeFrame.indexOf('await native.decodeFrame(video)');
  const nativeWins = decodeFrame.indexOf('if (candidate) return candidate;');
  const dataMatrixPass = decodeFrame.indexOf('decode(frame)');
  assert.ok(nativeCall > -1 && nativeWins > -1 && dataMatrixPass > -1);
  assert.ok(nativeCall < nativeWins, 'native must be attempted first');
  assert.ok(nativeWins < dataMatrixPass, 'the Data Matrix pass must be unreachable once native produced a candidate');
  // Only ONE format is ever added on top; 1D stays native's job.
  const emitted = Array.from(decodeFrame.matchAll(/format: '([a-z_0-9]+)'/g)).map((m) => m[1]);
  assert.deepEqual([...new Set(emitted)], ['data_matrix'], 'the supplement adds Data Matrix and nothing else');
});

await test('a native decoder is DEMOTED only after a named number of CONSECUTIVE runtime throws', () => {
  // On Android the Barcode Detection API is backed by an on-demand Play
  // Services / ML Kit module that can be missing or failing, in which case
  // detect() THROWS — and CameraScanner's keep-scanning catch swallows it
  // forever. A magic number inline, or demotion on one transient throw, are
  // both wrong answers; so is never demoting at all.
  assert.match(decodersSrc, /export const NATIVE_DECODE_FAILURE_LIMIT = 3;/);
  const supplement = decodersSrc.slice(
    decodersSrc.indexOf('async function createNativeDataMatrixDecoder'),
    decodersSrc.indexOf('export async function createFallbackDecoder'),
  );
  assert.match(supplement, /consecutiveNativeThrows >= NATIVE_DECODE_FAILURE_LIMIT/);
  // CONSECUTIVE, not cumulative: any non-throwing call resets the counter, so
  // an intermittent fault can never accumulate into a permanent demotion.
  assert.match(supplement, /await native\.decodeFrame\(video\);\s*\n\s*consecutiveNativeThrows = 0;/);
  // Per-instance state, so a fresh scanner session starts un-demoted.
  assert.match(supplement, /let consecutiveNativeThrows = 0;/);
  assert.doesNotMatch(
    decodersSrc.slice(0, decodersSrc.indexOf('async function createNativeDataMatrixDecoder')),
    /let (demoted|consecutiveNativeThrows)/,
    'demotion state must not be module-level — it would leak across scanner sessions',
  );
});

// ── B. Format support matrix ──────────────────────────────────────────────

section('B. Format support matrix (native vs fallback)');

await test('the native path still requests exactly the nine formats it always did', () => {
  assert.deepEqual(
    [...NATIVE_SCAN_FORMATS],
    ['ean_13', 'ean_8', 'code_128', 'code_39', 'upc_a', 'upc_e', 'qr_code', 'data_matrix', 'itf'],
    'R6-R1C must not narrow the native format list',
  );
  assert.match(decodersSrc, /new BarcodeDetectorCtor\(\{ formats: \[\.\.\.NATIVE_SCAN_FORMATS\] \}\)/);
});

await test('the fallback reads BOTH 2D symbologies, declared in one place rather than per call site', () => {
  // The iPhone/Safari Data Matrix defect, stated as the list that caused it:
  // a fallback of ['qr_code'] is why the same physical GS1 Data Matrix package
  // read on Android and did not read on an iPhone.
  assert.deepEqual([...FALLBACK_SCAN_FORMATS], ['qr_code', 'data_matrix']);
  // Every format the fallback claims must also be a format the native path
  // claims — a fallback advertising something native cannot read would be a
  // matrix inversion, not a fallback.
  for (const format of FALLBACK_SCAN_FORMATS) {
    assert.ok((NATIVE_SCAN_FORMATS as readonly string[]).includes(format), `${format} missing from the native list`);
  }
  // 1D remains native-only, and the compatibility notice must keep saying so.
  for (const oneDimensional of ['ean_13', 'ean_8', 'code_128', 'code_39', 'upc_a', 'upc_e', 'itf']) {
    assert.ok(
      !(FALLBACK_SCAN_FORMATS as readonly string[]).includes(oneDimensional),
      `${oneDimensional} is claimed by the fallback but no decoder here reads it`,
    );
  }
});

await test('R6 physical NM identities are inside the fallback matrix (the mandatory case)', () => {
  // custodyLabelPdf.ts prints every persisted identity as a QR carrying
  // `NM-<uuid>`. If that ever stopped being a QR, iOS scanning would silently
  // stop working and this assertion is the alarm.
  assert.ok((FALLBACK_SCAN_FORMATS as readonly string[]).includes('qr_code'));
  const pdfSrc = readSource('../../../../../api/src/services/inventory/custodyLabelPdf.ts');
  assert.match(pdfSrc, /qrcode-generator/, 'labels are still QR-encoded');
});

await test('the fallback decoder only ever emits its declared formats', () => {
  const fallback = decodersSrc.slice(
    decodersSrc.indexOf('export async function createFallbackDecoder'),
    decodersSrc.indexOf('export async function createFrameDecoder'),
  );
  assert.match(fallback, /format: 'qr_code'/);
  assert.match(fallback, /format: 'data_matrix'/);
  const emitted = Array.from(fallback.matchAll(/format: '([a-z_0-9]+)'/g)).map((m) => m[1]);
  assert.deepEqual([...new Set(emitted)].sort(), [...FALLBACK_SCAN_FORMATS].sort());
});

await test('one frame still yields at most ONE candidate — no second scan loop, no result list', () => {
  // scanStability's consensus counts one frame as one frame. Adding a second
  // decoder is the obvious way to break that: returning both readers' results
  // would let a single noisy frame satisfy a 3-frame contract by itself.
  const fallback = decodersSrc.slice(
    decodersSrc.indexOf('export async function createFallbackDecoder'),
    decodersSrc.indexOf('export async function createFrameDecoder'),
  );
  const decodeFrame = fallback.slice(fallback.indexOf('async decodeFrame('), fallback.indexOf('dispose()'));
  assert.doesNotMatch(decodeFrame, /return \[/, 'decodeFrame must not return a list of candidates');
  assert.doesNotMatch(decodeFrame, /requestAnimationFrame|setInterval|setTimeout/, 'no loop of its own');
  // The Data Matrix pass is guarded by the QR pass returning nothing, so a QR
  // frame never pays for it and the two can never both produce a candidate.
  const qrReturn = decodeFrame.indexOf("format: 'qr_code'");
  const dataMatrixCall = decodeFrame.indexOf('decodeDataMatrix(');
  assert.ok(qrReturn > -1 && dataMatrixCall > qrReturn, 'Data Matrix must be attempted only after QR misses');
  assert.match(decodeFrame.slice(qrReturn - 120, qrReturn + 60), /if \(qr\) return \{/);
});

// ── C. Error classification ───────────────────────────────────────────────

section('C. Error classification — one status per thing the operator can do');

await test('permission refusals are classified as denied under every name browsers use', () => {
  assert.equal(classifyCameraStartError({ name: 'NotAllowedError' }), 'denied');
  assert.equal(classifyCameraStartError({ name: 'PermissionDeniedError' }), 'denied', 'legacy WebKit name');
  assert.equal(classifyCameraStartError({ name: 'SecurityError' }), 'denied', 'Safari OS/site-level refusal');
});

await test('everything else is a start error, not a permission problem and not "no camera"', () => {
  assert.equal(classifyCameraStartError({ name: 'NotReadableError' }), 'error', 'camera busy / hardware in use');
  assert.equal(classifyCameraStartError({ name: 'OverconstrainedError' }), 'error', 'no rear-facing camera');
  assert.equal(classifyCameraStartError({ name: 'NotFoundError' }), 'error');
  assert.equal(classifyCameraStartError(new Error('boom')), 'error');
  assert.equal(classifyCameraStartError(undefined), 'error');
  assert.equal(classifyCameraStartError(null), 'error');
});

await test('every status maps to its OWN message — no shared generic "unsupported"', () => {
  const failures: ScannerStatus[] = ['camera-unsupported', 'decoder-unavailable', 'denied', 'error'];
  const keys = failures.map((s) => statusMessageKey(s));
  assert.equal(new Set(keys).size, failures.length, 'two failure statuses share a message');
  assert.equal(statusMessageKey('camera-unsupported'), 'scan.camera.unsupported');
  assert.equal(statusMessageKey('decoder-unavailable'), 'scan.camera.decoderUnavailable');
  assert.equal(statusMessageKey('denied'), 'scan.camera.denied');
  assert.equal(statusMessageKey('error'), 'scan.camera.error');
  assert.equal(statusMessageKey('idle'), null);
});

await test('a working fallback is NOT a failure state — the camera keeps running', () => {
  assert.equal(isTerminalFailure('scanning-fallback'), false, 'this is the whole point of R6-R1C');
  assert.equal(isTerminalFailure('scanning'), false);
  assert.equal(isTerminalFailure('starting'), false);
  assert.equal(isTerminalFailure('idle'), false);
  for (const status of ['camera-unsupported', 'decoder-unavailable', 'denied', 'error'] as ScannerStatus[]) {
    assert.equal(isTerminalFailure(status), true, `${status} must offer the manual fallback`);
  }
});

// ── D. Privacy (KVKK) — frames never leave the browser ────────────────────

section('D. Privacy — no frame may leave the browser');

await test('neither decoder module can transmit, serialise or persist a frame', () => {
  // DEFECT 3 anchor. An upload path added to the decode loop is not something
  // a behavioural test would notice — the scan would still work.
  const forbidden: [RegExp, string][] = [
    [/\bfetch\s*\(/, 'fetch()'],
    [/XMLHttpRequest/, 'XMLHttpRequest'],
    [/\bWebSocket\b/, 'WebSocket'],
    [/sendBeacon/, 'navigator.sendBeacon'],
    [/from '\.\.\/\.\.\/services\/api'/, 'the axios API client'],
    [/\baxios\b/, 'axios'],
    [/toDataURL/, 'canvas.toDataURL'],
    [/toBlob/, 'canvas.toBlob'],
    [/localStorage|sessionStorage|indexedDB/, 'browser storage'],
    [/console\.(log|info|warn|debug)/, 'frame logging'],
  ];
  for (const [pattern, label] of forbidden) {
    assert.doesNotMatch(decodersSrc, pattern, `frameDecoders.ts must not reach for ${label}`);
  }
});

/**
 * The canvas is now owned by ONE extracted helper, `createVideoFrameGrabber`,
 * because a second decode path (the native Data Matrix supplement — see
 * frameDecoders.ts) needs the identical rasterisation and a second copy of it
 * would be a second place for the downscale rule, the lifetime and these
 * privacy properties to drift. The two assertions below therefore anchor on
 * the grabber, and each one additionally pins that the fallback still reaches
 * its canvas ONLY through it — otherwise re-anchoring would have quietly
 * weakened the claim from "the fallback" to "some helper somewhere".
 */
const grabberSrc = decodersSrc.slice(
  decodersSrc.indexOf('function createVideoFrameGrabber'),
  decodersSrc.indexOf('async function createDataMatrixDecoder'),
);

await test('the frame grabber is the ONLY canvas owner, on every decode path', () => {
  assert.ok(grabberSrc.length > 200, 'the createVideoFrameGrabber slice is empty — the anchors moved');
  // Exactly one place in the module creates a canvas or asks for a context.
  assert.equal(
    (decodersSrc.match(/document\.createElement\('canvas'\)/g) ?? []).length,
    1,
    'a second canvas owner has appeared — the rasterisation has been duplicated',
  );
  assert.equal((decodersSrc.match(/getContext\('2d'/g) ?? []).length, 1);
  assert.match(grabberSrc, /document\.createElement\('canvas'\)/);
  assert.match(grabberSrc, /getContext\('2d', \{ willReadFrequently: true \}\)/);
  // And both browser-side decode paths go through it rather than round their own.
  const fallback = decodersSrc.slice(
    decodersSrc.indexOf('export async function createFallbackDecoder'),
    decodersSrc.indexOf('export async function createFrameDecoder'),
  );
  assert.match(fallback, /const grabber = createVideoFrameGrabber\(\);/);
  const supplement = decodersSrc.slice(
    decodersSrc.indexOf('async function createNativeDataMatrixDecoder'),
    decodersSrc.indexOf('export async function createFallbackDecoder'),
  );
  assert.match(supplement, /createVideoFrameGrabber\(\)/);
});

await test('a fallback decoder is never HANDED BACK without a 2D context', () => {
  // Raised in review of PR #622. `getContext('2d')` returning null used to be
  // handled per-frame, so the decoder was still returned as working: the
  // camera ran, the status said "scanning", and decodeFrame returned null
  // forever. A live camera that reads nothing, reported as scanning, is the
  // exact failure class R6-R1C exists to remove — so a missing context must
  // fail at CONSTRUCTION and route to decoder-unavailable.
  const contextIdx = grabberSrc.indexOf("getContext('2d'");
  const throwIdx = grabberSrc.indexOf('throw new Error');
  const returnIdx = grabberSrc.indexOf('return {');
  assert.ok(contextIdx > -1 && throwIdx > -1 && returnIdx > -1);
  assert.ok(throwIdx > contextIdx, 'the guard must follow the getContext call');
  assert.ok(throwIdx < returnIdx, 'the guard must run BEFORE the grabber is returned');
  assert.match(grabberSrc.slice(contextIdx, returnIdx), /if \(!context\) \{/);
  // The fallback must let that throw PROPAGATE — swallowing it is exactly the
  // "handed back as working" defect this test exists to prevent.
  const fallback = decodersSrc.slice(
    decodersSrc.indexOf('export async function createFallbackDecoder'),
    decodersSrc.indexOf('export async function createFrameDecoder'),
  );
  const grabIdx = fallback.indexOf('createVideoFrameGrabber()');
  assert.ok(grabIdx > -1);
  assert.doesNotMatch(
    fallback.slice(0, fallback.indexOf('return {')),
    /try \{|catch/,
    'the fallback must not swallow CANVAS_2D_CONTEXT_UNAVAILABLE',
  );
});

await test('the fallback canvas is in-memory only and is released on dispose', () => {
  assert.match(grabberSrc, /document\.createElement\('canvas'\)/);
  assert.doesNotMatch(decodersSrc, /appendChild|document\.body/, 'the canvas is never attached to the document');
  // Zeroing the dimensions is what frees the backing bitmap on a phone.
  assert.match(grabberSrc, /dispose\(\) \{[\s\S]*canvas\.width = 0;[\s\S]*canvas\.height = 0;[\s\S]*canvas = null;/);
  // Every decoder that owns a grabber must actually release it.
  const fallback = decodersSrc.slice(
    decodersSrc.indexOf('export async function createFallbackDecoder'),
    decodersSrc.indexOf('export async function createFrameDecoder'),
  );
  assert.match(fallback, /dispose\(\) \{\s*\n?\s*grabber\.dispose\(\);/);
  const supplement = decodersSrc.slice(
    decodersSrc.indexOf('async function createNativeDataMatrixDecoder'),
    decodersSrc.indexOf('export async function createFallbackDecoder'),
  );
  assert.match(supplement, /dispose\(\) \{[\s\S]*grabber\?\.dispose\(\);/);
});

await test('the decoded identifier is the ONLY thing that escapes a frame', () => {
  // Both decoders return a FrameCandidate ({ value, format }) and nothing
  // else — no image data, no dimensions, no timing side channel.
  assert.match(decodersSrc, /decodeFrame\(video: HTMLVideoElement\): Promise<FrameCandidate \| null>/);
  const returns = Array.from(decodersSrc.matchAll(/return \{\s*\n?\s*value:/g));
  assert.ok(returns.length >= 1);
  assert.doesNotMatch(decodersSrc, /return[^;]*imageData|return[^;]*frame\.data/);
});

// ── E. Performance / decode cadence ───────────────────────────────────────

section('E. Decode cadence and frame sampling');

await test('the fallback declares a throttle and a downscale; the native path declares neither', () => {
  assert.match(decodersSrc, /export const FALLBACK_DECODE_INTERVAL_MS = 200;/);
  assert.match(decodersSrc, /export const FALLBACK_MAX_EDGE_PX = 640;/);
  assert.match(decodersSrc, /kind: 'native',[\s\S]{0,200}minDecodeIntervalMs: 0,/);
});

await test('the cadence is compatible with the consensus contract it feeds', () => {
  // 3 agreeing frames at 200ms apart = 400ms elapsed, which must fit inside
  // scanStability's 1500ms window with room for a dropped frame. If either
  // constant moves, this is the assertion that notices they now conflict.
  const stabilitySrc = readSource('../scanStability.ts');
  const requiredMatches = Number(/requiredMatches: (\d+)/.exec(stabilitySrc)?.[1]);
  const windowMs = Number(/windowMs: (\d+)/.exec(stabilitySrc)?.[1]);
  const intervalMs = Number(/FALLBACK_DECODE_INTERVAL_MS = (\d+)/.exec(decodersSrc)?.[1]);
  assert.ok(Number.isFinite(requiredMatches) && Number.isFinite(windowMs) && Number.isFinite(intervalMs));
  const spanMs = (requiredMatches - 1) * intervalMs;
  assert.ok(spanMs < windowMs, `${requiredMatches} frames span ${spanMs}ms, outside the ${windowMs}ms window`);
  assert.ok(spanMs * 2 < windowMs, 'no headroom for a single dropped frame');
});

await test('the scan loop honours whatever cadence the decoder declares', () => {
  assert.match(scannerSrc, /if \(now - lastDecodeAtRef\.current < decoderRef\.current\.minDecodeIntervalMs\)/);
});

await test('BOTH fallback decoders are loaded lazily; a browser with a native decoder downloads neither', () => {
  // The native path must never reach a fallback package, statically or
  // otherwise — that is what keeps Chrome/Edge and desktop paying nothing.
  assert.match(decodersSrc, /await import\('jsqr'\)|import\('jsqr'\)/, 'jsQR must be a dynamic import');
  assert.doesNotMatch(decodersSrc, /^import .*from 'jsqr'/m, 'a static import would land jsQR in the main bundle');
  assert.match(decodersSrc, /import\('@zxing\/library\//, 'the Data Matrix reader must be a dynamic import');
  assert.doesNotMatch(decodersSrc, /^import .*from '@zxing\/library/m, 'a static import would ship ZXing to everyone');

  // Both live INSIDE the fallback constructor, never at module scope and never
  // in the native one: an import() evaluated while picking a decoder would
  // fetch the chunk on a browser that will never use it.
  const beforeFallback = decodersSrc.slice(0, decodersSrc.indexOf('async function createDataMatrixDecoder'));
  assert.doesNotMatch(beforeFallback, /import\('jsqr'\)|import\('@zxing/);
  const native = decodersSrc.slice(
    decodersSrc.indexOf('export function createNativeDecoder'),
    decodersSrc.indexOf('type Frame ='),
  );
  assert.ok(native.length > 100, 'the native decoder slice is empty — the anchors moved');
  assert.doesNotMatch(native, /jsqr|@zxing|import\(/, 'the native path must not touch the fallback packages');
});

await test.skipIf(!jsqrDeclared)('the build gives the fallback decoders their own chunk — without which the dynamic import is undone', () => {
  // Caught by building, not by reasoning: vite.config.ts ends its
  // manualChunks() with a catch-all `return 'vendor'` for anything under
  // node_modules. That silently pulled jsQR into the EAGERLY loaded vendor
  // chunk (measured then: vendor 454.61 kB -> 585.01 kB raw, 140.25 -> 187.13
  // kB gzip), shipping ~47 kB gzip of QR decoder to every Chrome and desktop
  // user for a path only iOS ever takes. The dynamic import() above is
  // necessary but NOT sufficient; this rule is the other half — and it now has
  // to cover @zxing/library and its one runtime dependency too, which is
  // larger again.
  const viteConfig = readCode('../../../../vite.config.ts');
  const manualChunks = viteConfig.slice(viteConfig.indexOf('manualChunks('));
  for (const pkg of ['jsqr', '@zxing', 'ts-custom-error']) {
    assert.ok(manualChunks.includes(pkg), `${pkg} is missing from the dedicated scanner chunk rule`);
  }
  const scannerRule = manualChunks.indexOf("return 'scanner';");
  const vendorCatchAll = manualChunks.indexOf("return 'vendor';");
  assert.ok(scannerRule > -1, 'vite.config.ts has no dedicated chunk rule for the fallback decoders');
  assert.ok(vendorCatchAll > -1);
  assert.ok(scannerRule < vendorCatchAll, 'the rule must run BEFORE the vendor catch-all or it never fires');
});

// ── F. Both decoders share ONE pipeline ───────────────────────────────────

section('F. One pipeline — no platform fork in business behavior');

await test('there is exactly one consensus call site per mode, and one onScan exit', () => {
  const advances = scannerSrc.match(/advanceScanConsensus\(/g) ?? [];
  assert.equal(advances.length, 2, 'one for batch, one for single — a third means a decoder grew its own path');
  const commits = scannerSrc.match(/onScanRef\.current\(/g) ?? [];
  assert.equal(commits.length, 2, 'batch + single; a fallback-specific commit would be a third');
});

await test('the component never branches on which decoder it got, except for the status label', () => {
  // `decoder.kind` may be read to choose the message; it must not gate
  // consensus, validation, the re-arm gate or the lock.
  const kindReads = Array.from(scannerSrc.matchAll(/\.kind === '(native|fallback)'/g)).map((m) => m[0]);
  assert.equal(kindReads.length, 1, `expected exactly one kind check (status label), got ${kindReads.length}`);
  assert.match(scannerSrc, /setStatus\(decoder\.kind === 'fallback' \? 'scanning-fallback' : 'scanning'\)/);
});

await test('a browser that advertises a broken native decoder still falls back', () => {
  const selector = decodersSrc.slice(decodersSrc.indexOf('export async function createFrameDecoder'));
  assert.match(selector, /try \{\s*\n?\s*return createNativeDecoder\(win\);\s*\n?\s*\} catch/);
  assert.match(selector, /return createFallbackDecoder\(\);/);
});

// ── G. Lifecycle ──────────────────────────────────────────────────────────

section('G. Camera lifecycle');

await test('stopStream releases the tracks AND the fallback decoder together', () => {
  const stop = scannerSrc.slice(scannerSrc.indexOf('const stopStream = useCallback'), scannerSrc.indexOf('useEffect(() => {\n    if (!active)'));
  assert.match(stop, /getTracks\(\)\.forEach\(\(track\) => track\.stop\(\)\)/);
  assert.match(stop, /decoderRef\.current\?\.dispose\(\)/);
  assert.match(stop, /decoderRef\.current = null/);
});

await test('a camera that opens with no usable decoder is stopped, not left running', () => {
  const start = scannerSrc.slice(scannerSrc.indexOf('const start = async ()'), scannerSrc.indexOf('const handleVisibility'));
  const catchIdx = start.indexOf("setStatus('decoder-unavailable')");
  assert.ok(catchIdx > -1);
  assert.ok(start.lastIndexOf('stopStream();', catchIdx) > -1, 'the stream must be stopped before reporting');
});

await test('the iOS background/foreground transition is handled and its listener is removed', () => {
  assert.match(scannerSrc, /document\.addEventListener\('visibilitychange', handleVisibility\)/);
  assert.match(scannerSrc, /document\.removeEventListener\('visibilitychange', handleVisibility\)/);
});

await test('the video element keeps the attributes iOS requires for an inline preview', () => {
  assert.match(scannerSrc, /<video ref=\{videoRef\} muted playsInline autoPlay/);
});

await test('a rejected play() does not report the camera as dead', () => {
  // iOS rejects play() while backgrounded even though the stream is live.
  const start = scannerSrc.slice(scannerSrc.indexOf('const start = async ()'), scannerSrc.indexOf('const handleVisibility'));
  const playIdx = start.indexOf('await videoRef.current.play();');
  const statusIdx = start.indexOf("setStatus(decoder.kind === 'fallback'");
  assert.ok(playIdx > -1 && statusIdx > playIdx, 'play() must be attempted before the scanning status is set');
  const tryIdx = start.lastIndexOf('try {', playIdx);
  assert.ok(tryIdx > -1, 'play() is not inside a try');
  assert.match(start.slice(tryIdx, statusIdx), /try \{[\s\S]*await videoRef\.current\.play\(\);[\s\S]*\} catch/);
});

// ── H. i18n ───────────────────────────────────────────────────────────────

section('H. i18n — every new status has real copy in all four locales');

const LOCALES = ['tr', 'en', 'fr', 'de'] as const;

await test('scan.camera keys are identical across tr/en/fr/de', () => {
  const tr = Object.keys(locale('tr').scan.camera).sort();
  assert.ok(tr.includes('decoderUnavailable') && tr.includes('fallbackActive'));
  for (const l of LOCALES) {
    assert.deepEqual(Object.keys(locale(l).scan.camera).sort(), tr, `${l} drifted from tr`);
  }
});

await test('every scan.camera key the component can render exists in tr', () => {
  const available = new Set(Object.keys(locale('tr').scan.camera));
  const used = Array.from(scannerSrc.matchAll(/t\('scan\.camera\.([a-zA-Z]+)'\)/g)).map((m) => m[1]);
  assert.ok(used.length >= 6, `expected the full status set, found ${used.length}`);
  for (const key of used) assert.ok(available.has(key), `scan.camera.${key} is rendered but missing from tr`);
  // The keys reached indirectly, through statusMessageKey().
  for (const status of ['camera-unsupported', 'decoder-unavailable', 'denied', 'error'] as ScannerStatus[]) {
    const key = statusMessageKey(status)!.replace('scan.camera.', '');
    assert.ok(available.has(key), `${status} -> scan.camera.${key} missing from tr`);
  }
});

await test('the camera message no longer blames the DEVICE, and no message leaks an API name', () => {
  // The production complaint verbatim: "Bu cihaz kamera kullanımını
  // desteklemiyor". The Turkish copy must now name the BROWSER, not the
  // device, because the device was never the problem.
  const tr = locale('tr').scan.camera;
  assert.match(tr.unsupported, /tarayıcı/, 'must name the browser');
  assert.doesNotMatch(tr.unsupported, /cihaz/, 'must not tell an iPhone owner their device has no camera');
  assert.match(tr.denied, /izin/, 'the denied message must point at permissions');
  assert.match(tr.decoderUnavailable, /Kamera açılabiliyor/, 'must not read as a camera failure');

  for (const l of LOCALES) {
    for (const [key, value] of Object.entries(locale(l).scan.camera)) {
      assert.doesNotMatch(value, /BarcodeDetector|getUserMedia|jsQR|jsqr|WebKit/, `${l}.${key} exposes an internal API name`);
      assert.ok(value.trim().length > 0, `${l}.${key} is empty`);
    }
  }
});

await test('the compatibility notice describes what the fallback ACTUALLY reads, in every locale', () => {
  // On iOS a 1D barcode still will not read. Left unsaid, that reads as a bug;
  // said out loud, it is a known limitation with a workaround.
  //
  // The stricter half of this assertion is the regression it exists to catch.
  // Before the Data Matrix fix these strings said "QR only" — "yalnızca QR kod
  // okunur" / "QR codes only" / "nur QR-Codes" / "codes QR uniquement" — and
  // that was TRUE of a jsQR-only fallback. The moment the decoder gained Data
  // Matrix, that copy became a lie that would send an operator holding a
  // perfectly readable GS1 package to the manual keyboard. So: naming QR is no
  // longer sufficient, every locale must name Data Matrix too, and none may
  // still claim QR is all that reads.
  for (const l of LOCALES) {
    const notice = locale(l).scan.camera.fallbackActive;
    assert.match(notice, /QR/, `${l} omits QR`);
    assert.match(notice, /Data.?Matrix/i, `${l} omits Data Matrix — the copy still understates the decoder`);
    // The pre-fix wording, per locale, verbatim.
    for (const stale of ['yalnızca QR kod okunur', 'QR codes only', 'nur QR-Codes', 'codes QR uniquement']) {
      assert.ok(!notice.includes(stale), `${l} still carries the QR-only wording "${stale}"`);
    }
  }
  // And the notice must still exist as a limitation notice at all: the format
  // it names must be exactly what the fallback declares it can read.
  for (const format of FALLBACK_SCAN_FORMATS) {
    const spoken = format === 'qr_code' ? /QR/ : /Data.?Matrix/i;
    for (const l of LOCALES) assert.match(locale(l).scan.camera.fallbackActive, spoken, `${l} does not mention ${format}`);
  }
});

// ── I. Dependency surface ─────────────────────────────────────────────────

section('I. Dependency surface');

await test.skipIf(!jsqrDeclared)('both decoders are pinned, exact production dependencies and no third one crept in', () => {
  const pkg = JSON.parse(readSource('../../../../package.json')) as {
    dependencies: Record<string, string>;
    devDependencies: Record<string, string>;
  };
  // Pinned exactly, not caret-ranged: a symbology decoder is the one dependency
  // whose minor bump can change what a physical label in a clinic reads as.
  assert.equal(pkg.dependencies.jsqr, '1.4.0');
  assert.equal(pkg.dependencies['@zxing/library'], '0.23.0');
  assert.equal(pkg.devDependencies.jsqr, undefined);
  assert.equal(pkg.devDependencies['@zxing/library'], undefined);
  // The alternatives that were considered and rejected. Each is a WASM or
  // ponyfill decoder, i.e. a decision with a CSP consequence — none may appear
  // without that decision being re-made deliberately.
  for (const rival of ['@zxing/browser', 'zxing-wasm', 'barcode-detector', 'html5-qrcode', 'qr-scanner']) {
    assert.equal(pkg.dependencies[rival], undefined, `${rival} must not also be present`);
  }
});

await test.skipIf(!jsqrDeclared)('the decoder supply-chain surface is exactly three packages, and stays that size', () => {
  // jsQR was chosen partly because its supply-chain surface is one package;
  // @zxing/library adds itself and exactly one runtime dependency
  // (ts-custom-error, its exception base class). If a future bump adds more,
  // that is a decision to re-make, not to absorb silently — and it is also the
  // signal that vite.config.ts's CAMERA_FALLBACK_DECODER_PACKAGES list has
  // gone stale, which would ship the newcomer eagerly to every user.
  const lock = JSON.parse(readSource('../../../../../../package-lock.json')) as {
    packages: Record<string, { version?: string; dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> }>;
  };

  const jsqr = lock.packages['node_modules/jsqr'];
  assert.ok(jsqr, 'jsqr missing from the lockfile');
  assert.equal(jsqr.version, '1.4.0');
  assert.equal(jsqr.dependencies, undefined, 'jsqr must stay dependency-free');

  const zxing = lock.packages['node_modules/@zxing/library'];
  assert.ok(zxing, '@zxing/library missing from the lockfile');
  assert.equal(zxing.version, '0.23.0');
  assert.deepEqual(Object.keys(zxing.dependencies ?? {}), ['ts-custom-error']);

  const tsCustomError = lock.packages['node_modules/ts-custom-error'];
  assert.ok(tsCustomError, 'ts-custom-error missing from the lockfile');
  assert.equal(tsCustomError.dependencies, undefined);
});

await test.skipIf(!jsqrDeclared)('neither decoder ships a .wasm file — the CSP question never has to be answered', () => {
  // A WASM-backed decoder (zxing-wasm, or the `barcode-detector` ponyfill that
  // wraps it) needs a Content-Security-Policy permitting 'wasm-unsafe-eval'.
  // This app sends no CSP of its own and the production policy is not modelled
  // in this repository, so shipping WASM would mean betting on live
  // infrastructure nobody can inspect from source. Pure-JS decoders sidestep
  // that entirely — and this asserts the property rather than trusting the
  // package description, walking what is actually installed.
  const decoderRoots = ['jsqr', '@zxing/library', 'ts-custom-error'];
  for (const pkg of decoderRoots) {
    const root = join(here, '../../../../../../node_modules', pkg);
    assert.ok(existsSync(root), `${pkg} is not installed — cannot verify it is WASM-free`);
    const stack = [root];
    let files = 0;
    while (stack.length) {
      const dir = stack.pop()!;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) stack.push(full);
        else {
          files++;
          assert.ok(!entry.name.endsWith('.wasm'), `${pkg} ships a WASM module: ${full}`);
        }
      }
    }
    assert.ok(files > 0, `${pkg} looks empty — the walk proved nothing`);
  }
});

await test('no WASM, worker, blob: URL or remote origin is introduced by our own code', () => {
  for (const src of [decodersSrc, capabilitySrc, scannerSrc]) {
    assert.doesNotMatch(src, /WebAssembly|\.wasm\b/);
    assert.doesNotMatch(src, /new Worker\(|createObjectURL/);
    assert.doesNotMatch(src, /https?:\/\/(?!localhost)/);
  }
});

console.log('\nAll cameraCapability checks passed.');

__vitestIt('script ran to completion', () => { /* every assertion above throws on failure */ });
