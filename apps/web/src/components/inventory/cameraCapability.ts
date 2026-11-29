/**
 * cameraCapability.ts — EPIC-05-TRACE-UNIT-001-R6-R1C.
 *
 * ── THE PRODUCTION DEFECT THIS MODULE EXISTS TO MAKE IMPOSSIBLE ──────────
 * A real iPhone user was told "Bu cihaz kamera kullanımını desteklemiyor"
 * inside inventory QR scanning. The device's camera was fine. CameraScanner
 * asked exactly ONE question before opening anything:
 *
 *     'BarcodeDetector' in window        // -> false on iOS Safari
 *
 * and, on `false`, set status 'unsupported' and never called getUserMedia at
 * all. So the app conflated two entirely independent capabilities:
 *
 *   A. CAN THIS BROWSER OPEN A CAMERA?      navigator.mediaDevices.getUserMedia
 *   B. CAN THIS BROWSER DECODE A SYMBOL?    window.BarcodeDetector
 *
 * WebKit (every browser on iOS — Safari, Chrome for iOS, Edge for iOS, all of
 * which are WebKit under Apple's engine rule) ships (A) and does not ship (B).
 * That combination is not an unsupported device; it is the single most common
 * phone in a dental clinic, and it needs a decoder supplied in JavaScript.
 *
 * ── WHY THE PREDICATES LIVE HERE AND NOT INSIDE THE COMPONENT ────────────
 * Both questions are one-line expressions, which is exactly why the original
 * defect was invisible: a single `if` inside a 200-line effect reads as
 * correct until you notice which capability it actually names. Pulling them
 * out means each is separately named, separately unit-testable against a
 * synthetic iOS-Safari capability profile with no camera and no React
 * (__tests__/cameraCapability.test.ts), and structurally impossible to
 * collapse back into one another.
 *
 * Nothing here touches the DOM, `window`, or `navigator` implicitly — every
 * function takes the object it inspects, so a test states the capability
 * profile it is describing instead of mutating globals and hoping.
 */

/**
 * Formats the native BarcodeDetector path requests. Unchanged from the
 * pre-R6-R1C behavior — this is the full list a browser with a native
 * decoder is asked for, and no browser loses a format because of R6-R1C.
 */
export const NATIVE_SCAN_FORMATS = [
  'ean_13',
  'ean_8',
  'code_128',
  'code_39',
  'upc_a',
  'upc_e',
  'qr_code',
  'data_matrix',
  'itf',
] as const;

/**
 * What the browser-side fallback decoder can read: the two 2D symbologies this
 * system actually depends on — QR and GS1 Data Matrix.
 *
 * ── WHY DATA MATRIX HAD TO BE ADDED (the second production defect) ────────
 * R6-R1C shipped a QR-only fallback, on the reasoning that every identity this
 * system MINTS is a QR carrying `NM-<uuid>` (custodyLabelPdf.ts). That is still
 * true, and it is not the whole workflow: the codes an operator SCANS off a
 * supplier's box are GS1 Data Matrix. Production then showed the exact split
 * this list encodes — the same physical GS1 Data Matrix package read fine on
 * Android (which gets `NATIVE_SCAN_FORMATS`, Data Matrix included) and was
 * unreadable on an iPhone, whose compatibility mode announced itself as
 * "yalnızca QR kod okunur" and meant it.
 *
 * So iOS is no longer limited to identities this system printed itself. What
 * the fallback still cannot read is the 1D family (EAN/UPC/Code-128/Code-39/
 * ITF), which the compatibility notice keeps saying out loud rather than
 * failing silently — see `scan.camera.fallbackActive`.
 *
 * Every entry here MUST also appear in NATIVE_SCAN_FORMATS: a fallback that
 * advertised something the native path does not would be a matrix inversion,
 * not a fallback.
 */
export const FALLBACK_SCAN_FORMATS = ['qr_code', 'data_matrix'] as const;

export type ScanFormat = (typeof NATIVE_SCAN_FORMATS)[number];

/**
 * Which decoder implementation a given browser will end up using.
 *
 * `native-datamatrix` is the Android capability gap, not a third platform: a
 * browser that HAS a native BarcodeDetector but whose implementation cannot
 * actually read Data Matrix (see `classifyNativeDataMatrixSupport`) or whose
 * `detect()` throws at runtime. It keeps the native decoder — and therefore
 * the whole 1D family — and adds the browser-side Data Matrix reader
 * underneath it. It is NOT a degraded state: the camera is live and every
 * format in NATIVE_SCAN_FORMATS still reads.
 *
 * `fallback` is reached two ways: a browser with no native decoder at all
 * (every browser on iOS), and a native decoder DEMOTED after proving itself
 * broken at runtime (see NATIVE_DECODE_FAILURE_LIMIT in frameDecoders.ts).
 */
export type DecoderKind = 'native' | 'native-datamatrix' | 'fallback';

/**
 * What a native `BarcodeDetector.getSupportedFormats()` answer tells us about
 * Data Matrix.
 *
 * ── WHY THREE VALUES AND NOT A BOOLEAN ───────────────────────────────────
 * This is the predicate behind a real, reported customer defect: an Android
 * device that could not scan an implant Data Matrix that a DIFFERENT Android
 * device read fine. `'BarcodeDetector' in window` was the only question ever
 * asked, so a browser whose implementation ships the API but not the
 * symbology looked identical to one that ships both — camera live, preview
 * fine, `detect()` returning an empty list forever, status stuck on
 * "scanning".
 *
 * A boolean would collapse "the device TOLD us it cannot read Data Matrix"
 * into "we could not find out", and those must produce different decoders:
 * the first is a proven gap worth paying the compatibility decoder for, the
 * second is an unknown that must NOT cost every device an extra chunk on a
 * guess. `getSupportedFormats` is a STATIC method that may be absent, may not
 * be a function, may reject, and may resolve to something that is not an
 * array — every one of those is `unknown`, never `unsupported`.
 */
export type NativeDataMatrixSupport = 'supported' | 'unsupported' | 'unknown';

/**
 * Classifies whatever `getSupportedFormats()` resolved to. Pure: the caller
 * is responsible for surviving a rejected or throwing probe, this function
 * only judges the ANSWER, and it treats anything that is not an array of
 * format strings as no answer at all.
 */
export function classifyNativeDataMatrixSupport(formats: unknown): NativeDataMatrixSupport {
  if (!Array.isArray(formats)) return 'unknown';
  return formats.includes('data_matrix') ? 'supported' : 'unsupported';
}

type MediaDevicesLike = { getUserMedia?: unknown } | undefined;
type NavigatorLike = { mediaDevices?: MediaDevicesLike } | undefined | null;
/** Anything with properties — the real `window`, or a synthetic capability profile in a test. */
type WindowLike = object | undefined | null;

/**
 * CAPABILITY A — can this browser open a camera at all?
 *
 * `navigator.mediaDevices` is undefined in two situations that matter: a
 * genuinely ancient browser, and — far more likely in the field — ANY browser
 * on a non-secure origin, because getUserMedia is gated on a secure context.
 * Both are correctly "this browser cannot give us a camera here", and both are
 * things the operator cannot fix from inside the app, so they share one
 * message. Production is HTTPS (app.norastock.com), so the secure-context case
 * only appears when someone opens the app over plain http on a LAN address.
 */
export function isCameraApiAvailable(nav: NavigatorLike): boolean {
  return typeof nav?.mediaDevices?.getUserMedia === 'function';
}

/**
 * CAPABILITY B — does this browser ship a NATIVE barcode decoder?
 *
 * Chrome/Edge on Android and desktop: yes. Every browser on iOS: no. A `false`
 * here says nothing whatsoever about the camera, which is the whole point of
 * this module.
 */
export function isNativeDecoderAvailable(win: WindowLike): boolean {
  return !!win && 'BarcodeDetector' in win;
}

/**
 * The decoder FAMILY this browser will use, from the one question that can be
 * answered synchronously. Kept as its own named function so the selection rule
 * is one testable expression rather than an inline ternary buried in an async
 * start sequence.
 *
 * It deliberately never returns `native-datamatrix`: whether a native decoder
 * can actually read Data Matrix is an ASYNC probe
 * (`BarcodeDetector.getSupportedFormats()`, see
 * `classifyNativeDataMatrixSupport`) plus runtime evidence, and neither is
 * available here. `createFrameDecoder` owns that refinement.
 */
export function selectDecoderKind(win: WindowLike): DecoderKind {
  return isNativeDecoderAvailable(win) ? 'native' : 'fallback';
}

/**
 * Statuses the scanner can report. Each maps to its own user-facing message —
 * the pre-R6-R1C code funnelled a missing decoder, a denied permission and a
 * dead camera through overlapping copy, which is how an iPhone owner came to
 * be told their device has no camera.
 *
 * `scanning-fallback` is NOT an error: the camera is live and reading both QR
 * and Data Matrix. It is a distinct state only so the UI can say the
 * compatibility decoder is active (and therefore that 1D barcodes will not
 * read here) instead of leaving the operator to discover that by holding up an
 * EAN-13 that never beeps.
 */
export type ScannerStatus =
  | 'idle'
  | 'starting'
  | 'scanning'
  | 'scanning-fallback'
  | 'camera-unsupported'
  | 'decoder-unavailable'
  | 'denied'
  | 'error';

/** The i18n key (under the `inventory` namespace) each status renders. */
const STATUS_MESSAGE_KEYS: Record<ScannerStatus, string | null> = {
  idle: null,
  starting: 'scan.camera.starting',
  scanning: 'scan.camera.scanning',
  'scanning-fallback': 'scan.camera.fallbackActive',
  'camera-unsupported': 'scan.camera.unsupported',
  'decoder-unavailable': 'scan.camera.decoderUnavailable',
  denied: 'scan.camera.denied',
  error: 'scan.camera.error',
};

export function statusMessageKey(status: ScannerStatus): string | null {
  return STATUS_MESSAGE_KEYS[status];
}

/**
 * Whether a status means "no camera preview to show, offer manual entry".
 *
 * `scanning-fallback` is deliberately NOT in this set: on iOS Safari the
 * camera IS running, and the R6-R1C success condition is precisely that
 * manual entry stops being the only option there.
 */
export function isTerminalFailure(status: ScannerStatus): boolean {
  return status === 'camera-unsupported' || status === 'decoder-unavailable' || status === 'denied' || status === 'error';
}

/**
 * Classifies a getUserMedia rejection into the two things an operator can act
 * on differently: "you (or the site) refused the camera, here is where to
 * change that" versus "the camera could not be started".
 *
 * `NotAllowedError` is the modern name; `PermissionDeniedError` is the legacy
 * one older WebKit still emits, and `SecurityError` is what Safari raises when
 * the permission was refused at the OS/site level rather than in the prompt —
 * all three are the same thing to the person holding the phone.
 */
export function classifyCameraStartError(err: unknown): 'denied' | 'error' {
  const name = (err as { name?: string } | null | undefined)?.name;
  return name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError' ? 'denied' : 'error';
}
