/**
 * frameDecoders.ts — EPIC-05-TRACE-UNIT-001-R6-R1C.
 *
 * ONE interface, three implementations, so that "what can this browser
 * actually read" is answered exactly once — here — and never again anywhere
 * downstream.
 *
 *   native            window.BarcodeDetector       Chrome/Edge, Android + desktop
 *   native-datamatrix native + ZXing Data Matrix   an Android device whose
 *                                                  BarcodeDetector cannot read
 *                                                  Data Matrix, or whose
 *                                                  detect() throws
 *   fallback          jsQR + ZXing over a canvas   every browser on iOS
 *                     frame grab                   (WebKit), and a native
 *                                                  decoder demoted after
 *                                                  proving itself broken
 *
 * The middle one exists because "does this browser HAVE a native decoder" and
 * "can that decoder read the symbology in front of the camera" turned out to
 * be different questions — see `createNativeDataMatrixDecoder`.
 *
 * ── WHY AN INTERFACE AND NOT A SECOND SCAN LOOP ──────────────────────────
 * The R6 contract that protects the operator lives downstream of decoding:
 * multi-frame consensus (scanStability.ts), structural validation, the
 * batch-mode re-arm gate, single-mode self-lock, and the single `onScan`
 * exit. If the fallback had its own loop, every one of those would exist
 * twice and could drift — and a decoder that fires `onScan` off one noisy
 * frame is exactly the production regression EPIC-05-UX-CONV-001C-R1 was
 * opened to fix. Handing CameraScanner a `decodeFrame()` that returns AT MOST
 * ONE candidate per tick makes it structurally impossible for the two paths
 * to disagree about anything except how a bitmap becomes a string.
 *
 * ── PRIVACY (KVKK) — WHAT LEAVES THE BROWSER ─────────────────────────────
 * Nothing. Both decoders take the live <video> element and return a string.
 * The fallback rasterises frames into an in-memory canvas that is never added
 * to the document, never serialised (no toDataURL/toBlob), never uploaded,
 * never logged, and is zeroed on dispose(). There is no fetch/XHR/WebSocket
 * anywhere in this module — asserted as a static tripwire in
 * __tests__/cameraCapability.test.ts, because "we did not mean to upload
 * anything" is not a control. The ONLY thing that escapes a frame is the
 * decoded identifier, which then travels the pre-existing, already-audited
 * POST /api/inventory/scan/resolve path.
 *
 * ── WHY TWO PURE-JS DECODERS AND NOT ONE WASM ONE ────────────────────────
 * A WASM-backed decoder (zxing-wasm, or the `barcode-detector` ponyfill that
 * wraps it) needs a Content-Security-Policy that permits 'wasm-unsafe-eval';
 * this app sends no CSP of its own and the production policy is not modelled
 * in this repository, so shipping WASM would mean answering a question about
 * live infrastructure that nobody here can answer from source. Both decoders
 * below are pure JavaScript — zero .wasm files, no worker, no blob: URL — so
 * the question does not have to be answered to ship, whatever the live policy
 * turns out to be.
 *
 * ── WHY jsQR *AND* @zxing/library, RATHER THAN ONE OF THEM ───────────────
 * jsQR reads QR and nothing else, which is what left iOS unable to read the
 * GS1 Data Matrix on a supplier's box (see FALLBACK_SCAN_FORMATS). Two ways to
 * add Data Matrix were on the table; the split below is the measured one.
 *
 *   - ZXing's MultiFormatReader could replace jsQR outright and cover both.
 *     Measured on a 640x360 frame (Node 24, this workstation): 48ms on a hit
 *     and 81ms on a miss, against a 200ms decode budget — 25-40x the cost of
 *     the targeted reader, because it also tries Aztec, PDF417 and MaxiCode.
 *     It would also replace the QR decoder that the mandatory NM-<uuid> label
 *     workflow already runs on in production, for no gain.
 *   - ZXing's DataMatrixReader ALONE, added beside jsQR, measured 2.0ms on a
 *     hit and 1.8-3.0ms on a miss over the same frame. QR keeps its existing,
 *     already-shipping decoder byte for byte; Data Matrix costs ~2ms a frame
 *     on top, i.e. ~1% of the budget.
 *
 * So: jsQR first (the mandatory case, and the cheaper hit), ZXing's Data
 * Matrix reader second, at most one candidate out either way.
 */

import {
  FALLBACK_SCAN_FORMATS,
  NATIVE_SCAN_FORMATS,
  classifyNativeDataMatrixSupport,
  isNativeDecoderAvailable,
  type DecoderKind,
  type NativeDataMatrixSupport,
} from './cameraCapability';
import type { FrameCandidate } from './scanStability';

export interface FrameDecoder {
  readonly kind: DecoderKind;
  /** Symbologies this decoder can actually read — see FALLBACK_SCAN_FORMATS. */
  readonly formats: readonly string[];
  /**
   * Minimum wall-clock gap between two decode attempts. The native detector
   * is hardware/GPU accelerated and self-paces, so it runs on every animation
   * frame (0). The fallback decodes on the main thread and is throttled — see
   * FALLBACK_DECODE_INTERVAL_MS.
   */
  readonly minDecodeIntervalMs: number;
  /** At most ONE candidate per call, so consensus counts one frame as one frame. */
  decodeFrame(video: HTMLVideoElement): Promise<FrameCandidate | null>;
  dispose(): void;
}

/**
 * ── DECODE CADENCE ───────────────────────────────────────────────────────
 * 200ms => 5 decode attempts per second.
 *
 * Chosen against the consensus contract, not by feel: `advanceScanConsensus`
 * needs `requiredMatches: 3` agreeing frames inside `windowMs: 1500`. At 5fps
 * three frames span 400ms — comfortably inside the window with room for a
 * missed frame, while a steady code still commits in well under a second.
 *
 * Decoding every animation frame instead (~60fps) would burn a phone battery
 * and thermally throttle the camera for no additional detection quality: a
 * hand cannot present a new physical code 60 times a second, and a decode pass
 * over a 640px frame costs real MAIN-THREAD time. Measured here on a 640x360
 * frame (Node 24, this workstation — a phone is slower, so treat these as a
 * floor): jsQR ~6-8ms, plus ~2-3ms for the Data Matrix pass that now runs when
 * jsQR misses. At 5fps that is a low single-digit percentage of one core; at
 * 60fps it would saturate it and visibly stall the UI.
 *
 * ADDING DATA MATRIX DID NOT MOVE THIS CONSTANT, and that was checked rather
 * than assumed: the added pass is ~2-3ms against a 200ms period, so the worst
 * case per tick stays an order of magnitude inside budget and the 3-frames-in-
 * 1500ms consensus contract is untouched.
 */
export const FALLBACK_DECODE_INTERVAL_MS = 200;

/**
 * Longest edge the fallback rasterises to before decoding.
 *
 * Cost is O(pixels): a modern rear camera frame is 1920x1080 (2.1M px), which
 * is ~7x the work of a 640px-long-edge frame (~0.3M px) for no benefit — a QR
 * whose modules are unreadable at 640px is out of focus or too far away, and
 * the operator's fix is to move the phone, not to burn seven times the CPU.
 * Downscaling is also what keeps a decode inside the 200ms budget above.
 *
 * The canvas is re-derived from `video.videoWidth/videoHeight` on every frame,
 * so a device rotation (which swaps those dimensions) is handled with no
 * orientation-change listener of its own.
 */
export const FALLBACK_MAX_EDGE_PX = 640;

/**
 * Wraps the browser's own BarcodeDetector. Behaviourally identical to the
 * pre-R6-R1C inline code, including reducing a multi-result detect() to
 * exactly one candidate.
 */
export function createNativeDecoder(win: Window & typeof globalThis = window): FrameDecoder {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const BarcodeDetectorCtor = (win as any).BarcodeDetector;
  const detector = new BarcodeDetectorCtor({ formats: [...NATIVE_SCAN_FORMATS] });
  return {
    kind: 'native',
    formats: NATIVE_SCAN_FORMATS,
    minDecodeIntervalMs: 0,
    async decodeFrame(video: HTMLVideoElement): Promise<FrameCandidate | null> {
      const codes = await detector.detect(video);
      // One detect() call can return duplicated/multiple results for a single
      // physical read — reduce to exactly one candidate for this tick so
      // consensus counts one frame as one frame, never more.
      const first = codes?.[0];
      if (!first) return null;
      return {
        // VERBATIM — EPIC-05-AIDC-001E-R5. `.trim()` used to run here, which
        // silently discarded a legal ANSI/HIBC 2.6 Modulo-43 check character
        // when it happened to be SPACE (hibc.ts#parseHibc, HIBC_EXACT_INPUT).
        // Nothing downstream needs whitespace stripped: consensus compares by
        // exact value (scanStability.ts#sameCandidate), and the server
        // computes its own `code = rawCode.trim()` for DB/GS1 matching while
        // classifying HIBC off the untrimmed value it receives — see
        // scanResolver.ts's EPIC-05-AIDC-001E-R4 note.
        value: String(first.rawValue ?? ''),
        format: typeof first.format === 'string' ? first.format : null,
      };
    },
    dispose() {
      /* The native detector owns no resources we can release. */
    },
  };
}

/** The subset of an ImageData a decoder needs — canvas gives us exactly this. */
type Frame = { data: Uint8ClampedArray; width: number; height: number };

/**
 * RGBA -> single-channel luminance.
 *
 * ZXing's RGBLuminanceSource takes ONE BYTE PER PIXEL when handed a
 * Uint8ClampedArray (it only auto-converts packed Int32Array ARGB), so feeding
 * it canvas RGBA directly does not throw — it silently reads every fourth
 * pixel's red channel as a whole image and never finds a symbol. Getting this
 * wrong is invisible except as "Data Matrix never reads", which is the bug
 * this module is here to fix, so the conversion is explicit and named.
 *
 * Integer BT.601 weights (306/601/117 over 1024) — the same approximation
 * ZXing's own canvas source uses, so the binarizer sees what it expects.
 */
function toLuminance(frame: Frame): Uint8ClampedArray {
  const { data, width, height } = frame;
  const luminances = new Uint8ClampedArray(width * height);
  for (let i = 0, p = 0; p < luminances.length; i += 4, p++) {
    luminances[p] = (data[i] * 306 + data[i + 1] * 601 + data[i + 2] * 117) >> 10;
  }
  return luminances;
}

/** Decodes one frame, or returns null. Never throws. */
type SymbolDecoder = (frame: Frame) => string | null;

/**
 * Owns the in-memory canvas that turns a live <video> into decodable pixels.
 *
 * ── WHY THIS IS EXTRACTED RATHER THAN WRITTEN TWICE ──────────────────────
 * Two decode paths now need pixels: the iOS fallback, and the native decoder
 * SUPPLEMENT added for Android devices whose BarcodeDetector cannot read Data
 * Matrix. Both need the identical downscale, the identical `willReadFrequently`
 * hint, the identical "no frame yet" guard and the identical bitmap release on
 * dispose. A second copy of that is a second place for the downscale rule, the
 * lifetime, or the privacy properties (never attached to the document, never
 * serialised) to drift — and the drift would be invisible except as "Data
 * Matrix does not read on this phone", which is the whole defect class this
 * module exists to close.
 */
type FrameGrabber = {
  /** The current frame, downscaled — or null when there is nothing to read yet. */
  grab(video: HTMLVideoElement): Frame | null;
  dispose(): void;
};

/**
 * Throws CANVAS_2D_CONTEXT_UNAVAILABLE when the browser cannot give us a 2D
 * context. Callers decide what that means: for the fallback it is fatal (a
 * decoder that can never decode must not be handed back as working — see
 * `createFallbackDecoder`), for the native supplement it is not (the native
 * decoder still reads everything it always did).
 */
function createVideoFrameGrabber(): FrameGrabber {
  const element = document.createElement('canvas');
  // `willReadFrequently` tells the browser to keep this canvas on the CPU;
  // without it, a getImageData() every frame forces a GPU->CPU readback that
  // is far slower than the decode itself.
  const context = element.getContext('2d', { willReadFrequently: true });
  if (!context) {
    element.width = 0;
    element.height = 0;
    throw new Error('CANVAS_2D_CONTEXT_UNAVAILABLE');
  }

  let canvas: HTMLCanvasElement | null = element;
  let ctx: CanvasRenderingContext2D | null = context;

  return {
    grab(video: HTMLVideoElement): Frame | null {
      // Only reachable after dispose() — a grabber is never HANDED BACK
      // without a context (see the throw above).
      if (!canvas || !ctx) return null;
      // Zero until the stream produces its first frame — and on iOS also
      // while the tab is backgrounded, since WebKit pauses the element. Not
      // an error; the next tick simply tries again.
      const sourceWidth = video.videoWidth;
      const sourceHeight = video.videoHeight;
      if (!sourceWidth || !sourceHeight) return null;

      const scale = Math.min(1, FALLBACK_MAX_EDGE_PX / Math.max(sourceWidth, sourceHeight));
      const width = Math.max(1, Math.round(sourceWidth * scale));
      const height = Math.max(1, Math.round(sourceHeight * scale));
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;

      ctx.drawImage(video, 0, 0, width, height);
      return ctx.getImageData(0, 0, width, height);
    },
    dispose() {
      // Zeroing the dimensions is what actually frees the backing bitmap —
      // dropping the reference alone leaves it alive until GC runs, and this
      // is a phone.
      if (canvas) {
        canvas.width = 0;
        canvas.height = 0;
      }
      canvas = null;
      ctx = null;
    },
  };
}

/**
 * Builds the Data Matrix half of the fallback.
 *
 * DEEP IMPORTS, DELIBERATELY. `@zxing/library`'s barrel re-exports the whole
 * library — every 1D reader, Aztec, PDF417, MaxiCode, and both writers — and
 * the package declares no `sideEffects: false`, so Rollup cannot prove any of
 * that is droppable and keeps it. Naming the four modules this path actually
 * uses is what keeps the lazy chunk to the Data Matrix subgraph. The paths are
 * stable in 0.23.x, the version is pinned exactly, and if a future bump moves
 * them the build fails loudly at resolve time rather than shipping quietly.
 */
async function createDataMatrixDecoder(): Promise<SymbolDecoder> {
  const [{ default: DataMatrixReader }, { default: RGBLuminanceSource }, { default: HybridBinarizer }, { default: BinaryBitmap }] =
    await Promise.all([
      import('@zxing/library/esm/core/datamatrix/DataMatrixReader'),
      import('@zxing/library/esm/core/RGBLuminanceSource'),
      import('@zxing/library/esm/core/common/HybridBinarizer'),
      import('@zxing/library/esm/core/BinaryBitmap'),
    ]);

  const reader = new DataMatrixReader();

  return (frame: Frame): string | null => {
    const source = new RGBLuminanceSource(toLuminance(frame), frame.width, frame.height);
    try {
      return reader.decode(new BinaryBitmap(new HybridBinarizer(source))).getText();
    } catch {
      // ZXing signals "no symbol here" / "found one but it does not decode"
      // by throwing (NotFoundException, FormatException, ChecksumException) —
      // on a live camera that is the NORMAL case, several times a second.
      // Every one of them means the same thing to this layer: nothing was
      // read from this frame. Failing closed is the contract; a frame that
      // cannot be decoded produces no candidate, never a guess.
      return null;
    }
  };
}

/**
 * How many CONSECUTIVE native `detect()` throws demote the native decoder for
 * the rest of this decoder's life.
 *
 * ── WHY 3, AND WHY CONSECUTIVE ───────────────────────────────────────────
 * On Android the Barcode Detection API is a thin shim over a Google Play
 * Services / ML Kit module that is downloaded ON DEMAND. It can be absent,
 * mid-download, or failing — and when it is, `detect()` THROWS rather than
 * returning nothing. Today that throw is swallowed by CameraScanner's
 * keep-scanning catch, so the device shows a live preview and a "scanning"
 * status and never reads anything, forever.
 *
 * 1 would be too eager: a single throw is a plausible transient (the module
 * finishing its download, a momentary resource failure), and demoting on it
 * permanently gives up the native 1D family on a device that was about to
 * work. Something like 10 would be too patient: at the native cadence
 * (`minDecodeIntervalMs: 0`, i.e. one attempt per animation frame) that is
 * still only ~160ms, but every one of those frames is a thrown exception on
 * the main thread of a phone, and the counter is only reached at all by a
 * detector that is genuinely broken.
 *
 * 3 CONSECUTIVE throws — with the counter reset by ANY non-throwing call — is
 * the smallest number that cannot be reached by an intermittent fault: an
 * ML Kit module that works even one frame in three never demotes. At the
 * native cadence three throws span ~50ms, so a genuinely broken module stops
 * costing frames almost immediately.
 *
 * Reset semantics are per DECODER INSTANCE, deliberately: `createFrameDecoder`
 * builds a new one on every `active` toggle of the scanner, so closing and
 * reopening the scanner starts un-demoted and gives the native path a fresh
 * chance (the ML Kit module may have finished downloading in between).
 */
export const NATIVE_DECODE_FAILURE_LIMIT = 3;

/**
 * ── THE ANDROID CAPABILITY GAP (native-first, Data Matrix supplemented) ──
 *
 * The reported defect: a customer's Android device could not scan an implant
 * GS1 Data Matrix that a DIFFERENT Android device scanned fine. Camera opens,
 * preview works, the code is visible, status stays "scanning", no result ever
 * appears. `'BarcodeDetector' in window` is true on both devices, so the old
 * selection rule could not tell them apart. Two independent causes produce
 * exactly that symptom, and neither was handled:
 *
 *   A. The implementation constructs fine but does not actually support
 *      `data_matrix`. `detect()` then returns an empty list forever.
 *   B. The implementation constructs fine but `detect()` THROWS at runtime
 *      (the on-demand ML Kit module is missing or failing). CameraScanner's
 *      keep-scanning catch swallows it, forever.
 *
 * This decoder answers both WITHOUT taking anything away from the devices
 * that work today:
 *
 *   - The NATIVE decoder still runs FIRST, every frame, so `ean_13`,
 *     `code_128`, `upc_a`, `itf` and the rest keep reading exactly as they do
 *     now. Replacing native wholesale would trade one regression for another:
 *     no browser-side decoder here reads 1D at all.
 *   - The ZXing Data Matrix reader runs ONLY when native produced no
 *     candidate, or threw. It is reached through the same dynamic import() as
 *     the iOS fallback, so it stays in the `camera-fallback-decoder` chunk and
 *     a healthy device downloads none of it.
 *   - After NATIVE_DECODE_FAILURE_LIMIT consecutive throws the native decoder
 *     is DEMOTED for the rest of this instance's life and the full
 *     browser-side fallback takes over. A detector that has proven broken is
 *     not worth a thrown exception per frame on a phone — and demoting to the
 *     Data Matrix reader alone would silently drop QR, which is the mandatory
 *     `NM-<uuid>` label format this system prints for itself.
 *
 * ── AT MOST ONE CANDIDATE PER CALL, STRUCTURALLY ─────────────────────────
 * `scanStability.ts`'s consensus counts one frame as one frame; two candidates
 * from one frame would let a single noisy frame satisfy a 3-frame contract by
 * itself, which is the duplicate-scan production regression
 * EPIC-05-UX-CONV-001C-R1 exists to prevent. So `decodeFrame` below returns
 * `FrameCandidate | null` (never a list), the native result is returned by an
 * EARLY RETURN that makes the supplement unreachable for that frame, and the
 * demoted branch returns before the native branch is even considered. There is
 * no path on which two decoders both emit.
 *
 * `engaged` = build the supplement now (case A: the probe already told us
 * `data_matrix` is missing). `false` = arm it only, and pay for nothing unless
 * `detect()` actually throws (case B). An UNKNOWN probe must never cost a
 * healthy device the extra chunk on a guess.
 */
async function createNativeDataMatrixDecoder(native: FrameDecoder, engaged: boolean): Promise<FrameDecoder> {
  let grabber: FrameGrabber | null = null;
  let decodeDataMatrix: SymbolDecoder | null = null;
  let supplementLoad: Promise<void> | null = null;
  let demotedDecoder: FrameDecoder | null = null;
  let demotionLoad: Promise<void> | null = null;
  let consecutiveNativeThrows = 0;
  let demoted = false;
  let disposed = false;

  /** Loads the Data Matrix supplement once. Never throws, never loads twice. */
  const engage = (): Promise<void> => {
    supplementLoad ??= (async () => {
      const decode = await createDataMatrixDecoder();
      // Sequential, not Promise.all: this one can throw synchronously (no 2D
      // context), and a rejected Promise.all would leave the other promise
      // unhandled.
      const frames = createVideoFrameGrabber();
      if (disposed || demoted) {
        frames.dispose();
        return;
      }
      decodeDataMatrix = decode;
      grabber = frames;
    })().catch(() => {
      // No supplement on this device (the lazy chunk failed to load, or the
      // browser gave us no 2D context). The native decoder still reads
      // everything it always did, so this must NOT become a dead scanner.
    });
    return supplementLoad;
  };

  /** Swaps in the full browser-side decoder once native has proven broken. */
  const demote = (): Promise<void> => {
    demoted = true;
    demotionLoad ??= createFallbackDecoder()
      .then((decoder) => {
        if (disposed) {
          decoder.dispose();
          return;
        }
        demotedDecoder = decoder;
        // The supplement's canvas is up to 640x360 RGBA and is now dead
        // weight — the full fallback owns its own. This is a phone.
        grabber?.dispose();
        grabber = null;
        decodeDataMatrix = null;
      })
      .catch(() => {
        // Nothing left that can read this frame. Failing closed (no candidate)
        // is the contract; a proven-broken native decoder is not a better
        // answer than none.
      });
    return demotionLoad;
  };

  if (engaged) await engage();

  return {
    get kind(): DecoderKind {
      if (demoted) return 'fallback';
      return decodeDataMatrix ? 'native-datamatrix' : 'native';
    },
    get formats(): readonly string[] {
      // Honest about what actually reads right now: a demoted device has lost
      // the 1D family with the native decoder, and says so.
      return demoted ? FALLBACK_SCAN_FORMATS : native.formats;
    },
    get minDecodeIntervalMs(): number {
      // Untouched while this is the plain native path (case B, armed but never
      // triggered): that device behaves byte for byte as it does today. Once a
      // browser-side decoder is actually running on the main thread, the
      // measured fallback cadence applies — see FALLBACK_DECODE_INTERVAL_MS.
      if (demoted) return FALLBACK_DECODE_INTERVAL_MS;
      return decodeDataMatrix ? FALLBACK_DECODE_INTERVAL_MS : native.minDecodeIntervalMs;
    },
    async decodeFrame(video: HTMLVideoElement): Promise<FrameCandidate | null> {
      // ── DEMOTED ────────────────────────────────────────────────────────
      // Native has proven broken; it is not called again this session.
      if (demoted) return demotedDecoder ? demotedDecoder.decodeFrame(video) : null;

      // ── NATIVE FIRST, ALWAYS ───────────────────────────────────────────
      let candidate: FrameCandidate | null = null;
      try {
        candidate = await native.decodeFrame(video);
        consecutiveNativeThrows = 0;
      } catch {
        consecutiveNativeThrows += 1;
        if (consecutiveNativeThrows >= NATIVE_DECODE_FAILURE_LIMIT) {
          await demote();
          return demotedDecoder ? demotedDecoder.decodeFrame(video) : null;
        }
        await engage();
      }
      // The early return is what makes "both decoders emit for one frame"
      // impossible rather than merely unlikely.
      if (candidate) return candidate;

      // ── THEN DATA MATRIX, ONLY IF NATIVE FOUND NOTHING ─────────────────
      const decode = decodeDataMatrix;
      const frames = grabber;
      if (!decode || !frames) return null;
      const frame = frames.grab(video);
      if (!frame) return null;
      // VERBATIM — EPIC-05-AIDC-001E-R5. No `.trim()`: a Data Matrix carrying
      // a HIBC message with a legal trailing SPACE check character must reach
      // the server unmodified, same as the native decoder above.
      const value = decode(frame);
      return value ? { value, format: 'data_matrix' } : null;
    },
    dispose() {
      disposed = true;
      native.dispose();
      grabber?.dispose();
      grabber = null;
      decodeDataMatrix = null;
      demotedDecoder?.dispose();
      demotedDecoder = null;
    },
  };
}

/**
 * The iOS/WebKit path. Both decoders are reached through dynamic import() so
 * they land in a lazy Rollup chunk fetched ONLY by a browser with no native
 * decoder — a phone on Chrome/Android or a desktop downloads zero extra bytes.
 * They are loaded together, and share one chunk (see vite.config.ts), so the
 * fallback either has both symbologies or fails to build; it can never come up
 * quietly missing the half the operator is holding.
 */
export async function createFallbackDecoder(): Promise<FrameDecoder> {
  const [jsQR, decodeDataMatrix] = await Promise.all([
    import('jsqr').then((m) => m.default),
    createDataMatrixDecoder(),
  ]);

  // A decoder that cannot get a 2D context can never decode ANYTHING, and
  // must not be handed back as a working one: doing so produces exactly the
  // failure this whole task exists to remove — a live camera, a "scanning"
  // status, and nothing ever reading. `createVideoFrameGrabber` throws on a
  // null context, and letting that propagate routes it to the caller's
  // decoder-unavailable branch, which stops the stream and offers manual
  // entry. (Raised in review of PR #622.)
  const grabber = createVideoFrameGrabber();

  return {
    kind: 'fallback',
    formats: FALLBACK_SCAN_FORMATS,
    minDecodeIntervalMs: FALLBACK_DECODE_INTERVAL_MS,
    async decodeFrame(video: HTMLVideoElement): Promise<FrameCandidate | null> {
      // Null after dispose(), or before the stream has produced a frame.
      const frame = grabber.grab(video);
      if (!frame) return null;
      const { width, height } = frame;

      // ── QR FIRST ────────────────────────────────────────────────────────
      // Two reasons, in this order: it is the mandatory case (every identity
      // this system prints is a QR), and it is the decoder already proven in
      // production. 'dontInvert': the labels this reads are black modules on
      // white (custodyLabelPdf.ts), and asking jsQR to also try the inverted
      // image doubles the per-frame cost to cover a case this system never
      // prints.
      const qr = jsQR(frame.data, width, height, { inversionAttempts: 'dontInvert' })?.data;
      if (qr) return { value: qr, format: 'qr_code' };

      // ── THEN DATA MATRIX ────────────────────────────────────────────────
      // Only when QR found nothing, so a QR frame never pays for it. VERBATIM
      // — EPIC-05-AIDC-001E-R5: no `.trim()` on either candidate above. This
      // module used to trim, on the (correct, but incomplete) reasoning that
      // the GS1 group separator (FNC1 / ASCII 29) is not whitespace and so
      // survives — true, but a legal HIBC Modulo-43 check character CAN be
      // SPACE, and trimming discarded exactly that byte. What the canonical
      // server-side AIDC parser needs is documented in
      // frameDecoders.vitest.test.ts.
      const dataMatrix = decodeDataMatrix(frame);
      if (dataMatrix) return { value: dataMatrix, format: 'data_matrix' };

      // Neither decoder read anything: no candidate. One frame in, at most one
      // candidate out, and an undecodable frame produces none.
      return null;
    },
    dispose() {
      grabber.dispose();
    },
  };
}

/**
 * Picks and builds the decoder for this browser.
 *
 * A browser that ADVERTISES BarcodeDetector but throws while constructing it
 * (or for the format list we ask for) still falls through to the browser-side
 * decoder rather than dead-ending — advertised-but-broken is a real WebKit-
 * derivative and embedded-webview shape, and "the camera opened but nothing
 * reads" is precisely the failure class R6-R1C exists to end.
 *
 * ── THE DECISION TABLE ───────────────────────────────────────────────────
 * A constructor that throws was the ONLY broken-native shape handled before
 * this change, and it is the rarest one. The rest come from the capability
 * probe:
 *
 *   no BarcodeDetector at all      -> createFallbackDecoder()   (every iOS browser)
 *   constructor throws             -> createFallbackDecoder()   (unchanged)
 *   probe says data_matrix YES     -> the PLAIN native decoder, byte for byte
 *                                     what this device gets today, and zero
 *                                     extra bytes downloaded. THE COMMON
 *                                     ANDROID PATH.
 *   probe says data_matrix NO      -> native + Data Matrix supplement (case A)
 *   probe absent/rejects/unusable  -> the plain native decoder with runtime
 *                                     escalation ARMED (case B). Nothing is
 *                                     fetched unless detect() actually throws:
 *                                     an unknown must not cost every device an
 *                                     extra chunk on a guess.
 *
 * Rejects only when NEITHER path can be built; the caller turns that into
 * 'decoder-unavailable' and stops the camera rather than leaving a live but
 * useless stream running.
 */
export async function createFrameDecoder(win: Window & typeof globalThis = window): Promise<FrameDecoder> {
  if (isNativeDecoderAvailable(win)) {
    const native = buildNativeDecoder(win);
    if (native) {
      const support = await probeNativeDataMatrixSupport(win);
      if (support === 'supported') return native;
      return createNativeDataMatrixDecoder(native, support === 'unsupported');
    }
  }
  return createFallbackDecoder();
}

/**
 * Constructs the native decoder, or null when the browser advertises
 * BarcodeDetector and cannot actually build one.
 *
 * Kept as its own function so `createFrameDecoder` above reads as a decision
 * table rather than as a try/catch with a probe wedged inside it.
 */
function buildNativeDecoder(win: Window & typeof globalThis): FrameDecoder | null {
  try {
    return createNativeDecoder(win);
  } catch {
    /* Advertised but unusable — fall through to the browser-side decoder. */
    return null;
  }
}

/**
 * Asks the device whether its native decoder can read Data Matrix.
 *
 * `getSupportedFormats()` is a STATIC method on the BarcodeDetector
 * constructor that resolves to a list of format strings. Every part of that
 * sentence is optional in the field: the method may be absent, may not be a
 * function, may reject, may throw synchronously, and may resolve to something
 * that is not an array. None of those tell us the device cannot read Data
 * Matrix — they tell us we do not know — and none of them may escape as an
 * exception, because this runs while a camera is already open.
 */
async function probeNativeDataMatrixSupport(win: Window & typeof globalThis): Promise<NativeDataMatrixSupport> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const ctor = (win as any).BarcodeDetector;
    const getSupportedFormats = ctor?.getSupportedFormats;
    if (typeof getSupportedFormats !== 'function') return 'unknown';
    return classifyNativeDataMatrixSupport(await getSupportedFormats.call(ctor));
  } catch {
    return 'unknown';
  }
}
