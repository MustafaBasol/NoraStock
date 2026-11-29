/**
 * CameraScanner.vitest.test.tsx — EPIC-05-UX-CONV-001C-R1. The multi-frame
 * consensus and GTIN-checksum logic itself is unit-tested exhaustively in
 * scanStability.test.ts (pure functions, no camera needed) — per this
 * task's own guidance, this component-level suite stays minimal and covers
 * only what actually needs a rendered component: the lock/re-arm contract,
 * that an `onScan`/`mode` identity change never restarts the camera stream
 * (the second root cause of the production regression — see CameraScanner's
 * own file header), and resource cleanup.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, act } from '@testing-library/react';
import React from 'react';
import CameraScanner from '../CameraScanner';
import { FALLBACK_DECODE_INTERVAL_MS } from '../frameDecoders';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

/**
 * EPIC-05-TRACE-UNIT-001-R6-R1C. jsQR is mocked at the module boundary — the
 * same treatment BarcodeDetector already gets below — so the fallback path is
 * exercised end to end (capability check -> getUserMedia -> canvas frame grab
 * -> consensus -> onScan) without needing a real camera or a real QR bitmap.
 * The decoder ITSELF is jsQR's business, not this suite's; what is under test
 * is that iOS gets a working scanner at all, and that it obeys exactly the
 * same commit rules as the native path.
 */
const jsQRMock = vi.fn();
let jsQRImports = 0;
vi.mock('jsqr', () => {
  jsQRImports += 1;
  return { default: (...args: unknown[]) => jsQRMock(...args) };
});

/**
 * The OTHER half of the fallback — @zxing/library's Data Matrix reader — is
 * deliberately NOT mocked. It is real here, exactly as in the browser; what
 * it can actually decode is proved against committed bitmap fixtures in
 * frameDecoders.vitest.test.ts, and this suite only needs it to exist so the
 * fallback decoder can be built at all.
 *
 * It is warmed once, here, at REAL time. Every case below runs under fake
 * timers, and fake timers cannot advance real module loading (transform +
 * disk I/O): without this, the first `settle()` after a render would return
 * while `createFallbackDecoder()` was still awaiting its import, and the
 * scanner would still read 'starting'. Warming makes the component's own
 * import() resolve from vitest's module cache in a microtask, which fake
 * timers DO flush — a test-harness fix, not a change to what the browser does.
 */
await Promise.all([
  import('@zxing/library/esm/core/datamatrix/DataMatrixReader'),
  import('@zxing/library/esm/core/RGBLuminanceSource'),
  import('@zxing/library/esm/core/common/HybridBinarizer'),
  import('@zxing/library/esm/core/BinaryBitmap'),
]);

type MockCode = { rawValue: string; format?: string };

let detectQueue: MockCode[][] = [];
let detectCallCount = 0;
let getUserMediaSpy: ReturnType<typeof vi.fn>;
let tracks: { stop: ReturnType<typeof vi.fn> }[];

class MockBarcodeDetector {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  constructor(_opts: unknown) {}
  async detect(): Promise<MockCode[]> {
    const frame = detectQueue[detectCallCount] ?? [];
    detectCallCount += 1;
    return frame;
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  detectQueue = [];
  detectCallCount = 0;
  tracks = [{ stop: vi.fn() }];
  getUserMediaSpy = vi.fn().mockResolvedValue({ getTracks: () => tracks });

  (window as unknown as { BarcodeDetector: unknown }).BarcodeDetector = MockBarcodeDetector;
  Object.defineProperty(navigator, 'mediaDevices', {
    value: { getUserMedia: getUserMediaSpy },
    configurable: true,
  });
  // jsdom's HTMLMediaElement.play() throws "not implemented" by default.
  HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
  // Deterministic frame loop under fake timers — a rAF tick is a 16ms timer.
  vi.stubGlobal('requestAnimationFrame', ((cb: FrameRequestCallback) =>
    setTimeout(() => cb(performance.now()), 16) as unknown as number) as typeof requestAnimationFrame);
  vi.stubGlobal('cancelAnimationFrame', ((id: number) => clearTimeout(id)) as typeof cancelAnimationFrame);

  // The fallback decoder throttles itself off `performance.now()`. Pinning it
  // to the faked Date clock makes the cadence advance with the fake timers
  // regardless of whether this vitest version fakes `performance` itself —
  // otherwise the throttle would see zero elapsed time and never decode.
  vi.spyOn(performance, 'now').mockImplementation(() => Date.now());

  // jsdom has no canvas backend: getContext('2d') returns null, which the
  // fallback correctly treats as "cannot decode". Stub the two calls it makes.
  jsQRMock.mockReset().mockReturnValue(null);
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
    drawImage: vi.fn(),
    getImageData: (_x: number, _y: number, w: number, h: number) => ({
      data: new Uint8ClampedArray(w * h * 4),
      width: w,
      height: h,
    }),
  })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  // A live 1280x720 rear-camera stream. Zero (jsdom's default) means "no
  // frame yet", which the fallback skips.
  Object.defineProperty(HTMLVideoElement.prototype, 'videoWidth', { configurable: true, get: () => 1280 });
  Object.defineProperty(HTMLVideoElement.prototype, 'videoHeight', { configurable: true, get: () => 720 });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector;
});

/** Lets pending microtasks (getUserMedia/video.play resolution) settle before the frame loop starts. */
async function settle() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(0);
  });
}

/** Advances the mocked rAF loop by `frames` ticks (one BarcodeDetector.detect() call each). */
async function tick(frames = 1) {
  await act(async () => {
    for (let i = 0; i < frames; i++) {
      await vi.advanceTimersByTimeAsync(16);
    }
  });
}

const EAN = (value: string): MockCode => ({ rawValue: value, format: 'ean_13' });

describe('CameraScanner', () => {
  it('single mode: commits only after 3 consecutive matching frames, then locks (parent sets locked=true)', async () => {
    const onScan = vi.fn();
    detectQueue = [[EAN('3017620422003')], [EAN('3017620422003')], [EAN('3017620422003')]];
    const { rerender } = render(<CameraScanner active mode="single" locked={false} onScan={onScan} />);
    await settle();

    await tick(2);
    expect(onScan).not.toHaveBeenCalled();

    await tick(1);
    expect(onScan).toHaveBeenCalledTimes(1);
    expect(onScan).toHaveBeenCalledWith('3017620422003', { format: 'ean_13' });

    // Parent reacts by setting locked=true; while locked, detect() is never
    // even called (verified below), so further identical frames — were the
    // barcode still physically in view — could not commit again either way.
    rerender(<CameraScanner active mode="single" locked onScan={onScan} />);
    await tick(3);
    expect(onScan).toHaveBeenCalledTimes(1);
    expect(detectCallCount).toBe(3);
  });

  it('single mode: "Scan Again" (locked -> false) re-arms and a new steady code commits once', async () => {
    const onScan = vi.fn();
    detectQueue = [[EAN('3017620422003')], [EAN('3017620422003')], [EAN('3017620422003')]];
    const { rerender } = render(<CameraScanner active mode="single" locked={false} onScan={onScan} />);
    await settle();
    await tick(3);
    expect(onScan).toHaveBeenCalledTimes(1);

    // Locked — scanFrame bails before calling detect() at all, so no more
    // detect() calls are consumed while these two ticks run.
    rerender(<CameraScanner active mode="single" locked onScan={onScan} />);
    await tick(2);
    expect(onScan).toHaveBeenCalledTimes(1);
    expect(detectCallCount).toBe(3);

    // Re-armed: the next three detect() calls (indices 3-5) are a different, valid EAN-8.
    const ean8 = { rawValue: '96385074', format: 'ean_8' };
    detectQueue[3] = [ean8];
    detectQueue[4] = [ean8];
    detectQueue[5] = [ean8];
    rerender(<CameraScanner active mode="single" locked={false} onScan={onScan} />);
    await tick(3);
    expect(onScan).toHaveBeenCalledTimes(2);
    expect(onScan).toHaveBeenLastCalledWith('96385074', { format: 'ean_8' });
  });

  it('a checksum-invalid EAN-13 is never committed even after 3 consistent frames', async () => {
    const onScan = vi.fn();
    const bad = { rawValue: '3017620422004', format: 'ean_13' }; // wrong check digit
    detectQueue = [[bad], [bad], [bad], [bad], [bad]];
    render(<CameraScanner active mode="single" locked={false} onScan={onScan} />);
    await settle();
    await tick(5);
    expect(onScan).not.toHaveBeenCalled();
  });

  it('batch mode: a code held steady in frame commits once, not repeatedly', async () => {
    const onScan = vi.fn();
    const code = EAN('3017620422003');
    detectQueue = Array.from({ length: 10 }, () => [code]);
    render(<CameraScanner active mode="batch" locked={false} onScan={onScan} />);
    await settle();
    await tick(10);
    expect(onScan).toHaveBeenCalledTimes(1);
  });

  it('batch mode: the code leaving frame re-arms it for a second commit', async () => {
    const onScan = vi.fn();
    const code = EAN('3017620422003');
    detectQueue = [code, code, code, null, code, code, code].map((c) => (c ? [c] : []));
    render(<CameraScanner active mode="batch" locked={false} onScan={onScan} />);
    await settle();
    await tick(7);
    expect(onScan).toHaveBeenCalledTimes(2);
  });

  it('does not tear down and restart getUserMedia when the onScan prop identity changes (root cause of the production regression)', async () => {
    const { rerender } = render(<CameraScanner active mode="single" locked={false} onScan={() => {}} />);
    await settle();
    expect(getUserMediaSpy).toHaveBeenCalledTimes(1);

    for (let i = 0; i < 5; i++) {
      rerender(<CameraScanner active mode="single" locked={false} onScan={() => {}} />);
    }
    await settle();
    expect(getUserMediaSpy).toHaveBeenCalledTimes(1);
    expect(tracks[0].stop).not.toHaveBeenCalled();
  });

  it('does not restart the stream on a mode change either', async () => {
    const onScan = vi.fn();
    const { rerender } = render(<CameraScanner active mode="single" locked={false} onScan={onScan} />);
    await settle();
    expect(getUserMediaSpy).toHaveBeenCalledTimes(1);

    rerender(<CameraScanner active mode="batch" locked={false} onScan={onScan} />);
    await settle();
    expect(getUserMediaSpy).toHaveBeenCalledTimes(1);
    expect(tracks[0].stop).not.toHaveBeenCalled();
  });

  it('stops every media track on unmount', async () => {
    const { unmount } = render(<CameraScanner active mode="single" locked={false} onScan={vi.fn()} />);
    await settle();
    expect(getUserMediaSpy).toHaveBeenCalledTimes(1);
    unmount();
    expect(tracks[0].stop).toHaveBeenCalledTimes(1);
  });

  it('stops the stream when active becomes false (source switched to keyboard)', async () => {
    const { rerender } = render(<CameraScanner active mode="single" locked={false} onScan={vi.fn()} />);
    await settle();
    rerender(<CameraScanner active={false} mode="single" locked={false} onScan={vi.fn()} />);
    expect(tracks[0].stop).toHaveBeenCalledTimes(1);
  });

  it('a browser with NO CAMERA API AT ALL falls back to manual entry, which still respects the lock', () => {
    // R6-R1C narrowed what "unsupported" means. Deleting BarcodeDetector is no
    // longer enough to reach this branch — the camera API itself has to be
    // gone (an insecure origin, or a genuinely ancient browser). The
    // BarcodeDetector-only case is covered by C2/C3 below, where it must
    // produce a WORKING camera instead.
    Object.defineProperty(navigator, 'mediaDevices', { value: undefined, configurable: true });
    const onScan = vi.fn();
    const { rerender } = render(<CameraScanner active mode="single" locked={false} onScan={onScan} />);
    // The unsupported branch returns synchronously from the effect — no
    // getUserMedia/decode promise chain is ever started.
    expect(document.querySelector('input')).toBeTruthy();
    rerender(<CameraScanner active mode="single" locked onScan={onScan} />);
    expect((document.querySelector('input') as HTMLInputElement).disabled).toBe(true);
  });
});

/**
 * EPIC-05-TRACE-UNIT-001-R6-R1C — iPhone/Safari compatibility.
 *
 * Production symptom: a real iPhone user was told "Bu cihaz kamera kullanımını
 * desteklemiyor" inside inventory QR scanning. The camera worked; the browser
 * merely lacked window.BarcodeDetector, and the scanner treated that as "no
 * camera" before ever calling getUserMedia.
 *
 * Every case below is stated as a CAPABILITY PROFILE — what the browser has —
 * rather than as a user-agent string, because the fix is about capabilities
 * and because a UA test would pass on a browser that lies.
 */
describe('CameraScanner — camera vs decoder capability (EPIC-05-TRACE-UNIT-001-R6-R1C)', () => {
  /** Chrome/Edge on Android or desktop: camera + native decoder. */
  function useNativeProfile() {
    (window as unknown as { BarcodeDetector: unknown }).BarcodeDetector = MockBarcodeDetector;
  }

  /**
   * Every browser on iPhone (Safari, Chrome for iOS, Edge for iOS — all WebKit
   * under Apple's engine rule): getUserMedia YES, BarcodeDetector NO.
   */
  function useIosWebKitProfile() {
    delete (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector;
  }

  const NM = 'NM-3f2a1c66-9d4e-4b71-8a10-2c9f5e77b401';

  /** Queues jsQR results, consumed one per decode call. */
  function queueFallbackFrames(...values: (string | null)[]) {
    for (const value of values) {
      jsQRMock.mockImplementationOnce(() => (value === null ? null : { data: value }));
    }
  }

  /**
   * Drives the rAF loop until the fallback decoder has been asked for
   * `target` frames. Counting DECODES rather than milliseconds keeps these
   * cases readable and independent of the throttle's exact value — the
   * throttle itself is asserted on its own, below.
   */
  async function fallbackDecodes(target: number) {
    for (let i = 0; i < 400 && jsQRMock.mock.calls.length < target; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(16);
      });
    }
    expect(jsQRMock.mock.calls.length).toBeGreaterThanOrEqual(target);
  }

  it('C1: camera YES + BarcodeDetector YES — the native path starts and jsQR is never even downloaded', async () => {
    useNativeProfile();
    const onScan = vi.fn();
    // `jsQRImports` counts module EVALUATIONS, and a mocked module is
    // evaluated at most once per file — so the order-independent claim is
    // that running the NATIVE path adds none.
    const importsBefore = jsQRImports;
    detectQueue = [[EAN('3017620422003')], [EAN('3017620422003')], [EAN('3017620422003')]];
    render(<CameraScanner active mode="single" locked={false} onScan={onScan} />);
    await settle();
    await tick(3);

    expect(getUserMediaSpy).toHaveBeenCalledTimes(1);
    expect(onScan).toHaveBeenCalledWith('3017620422003', { format: 'ean_13' });
    // The whole point of the dynamic import(): a phone with a native decoder
    // pays nothing for the compatibility path.
    expect(jsQRImports).toBe(importsBefore);
    expect(jsQRMock).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('scan.camera.scanning');
  });

  it('C2: camera YES + BarcodeDetector NO — must NOT render "camera unsupported"; the camera opens', async () => {
    useIosWebKitProfile();
    render(<CameraScanner active mode="single" locked={false} onScan={vi.fn()} />);
    await settle();

    // The production defect, stated directly.
    expect(document.body.textContent).not.toContain('scan.camera.unsupported');
    expect(getUserMediaSpy).toHaveBeenCalledTimes(1);
    expect(getUserMediaSpy).toHaveBeenCalledWith({ video: { facingMode: 'environment' } });
    expect(document.querySelector('video')).toBeTruthy();
  });

  it('C3: an iPhone/Safari capability profile activates the fallback decoder and says so', async () => {
    useIosWebKitProfile();
    render(<CameraScanner active mode="single" locked={false} onScan={vi.fn()} />);
    await settle();
    await fallbackDecodes(1);

    expect(jsQRImports).toBeGreaterThanOrEqual(1);
    // A compatibility notice, not an error: the operator is told 1D barcodes
    // will not read here rather than discovering it by holding one up.
    expect(document.body.textContent).toContain('scan.camera.fallbackActive');
    expect(document.body.textContent).not.toContain('scan.camera.error');
    // Manual entry is no longer the ONLY option on iOS — that is the success
    // condition — but the keyboard/wedge input on the parent surfaces remains.
    expect(document.querySelector('video')).toBeTruthy();
  });

  it('C3b: the fallback downscales the frame instead of decoding it at full sensor resolution', async () => {
    useIosWebKitProfile();
    render(<CameraScanner active mode="single" locked={false} onScan={vi.fn()} />);
    await settle();
    await fallbackDecodes(1);

    // 1280x720 -> longest edge capped at 640.
    const [, width, height] = jsQRMock.mock.calls[0] as [Uint8ClampedArray, number, number, unknown];
    expect(width).toBe(640);
    expect(height).toBe(360);
    // Inverted decoding is not attempted: the labels this reads are printed
    // black-on-white, and asking for both doubles the per-frame cost.
    expect(jsQRMock.mock.calls[0][3]).toEqual({ inversionAttempts: 'dontInvert' });
  });

  it('C3c: the fallback is throttled, not run on every animation frame', async () => {
    useIosWebKitProfile();
    render(<CameraScanner active mode="single" locked={false} onScan={vi.fn()} />);
    await settle();

    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });

    // ~1000ms at one decode per FALLBACK_DECODE_INTERVAL_MS, not the ~62
    // decodes a per-animation-frame loop would run. The upper bound is what
    // protects the phone's battery and thermals.
    const expected = Math.round(1000 / FALLBACK_DECODE_INTERVAL_MS);
    expect(jsQRMock.mock.calls.length).toBeLessThanOrEqual(expected + 1);
    expect(jsQRMock.mock.calls.length).toBeGreaterThan(1);
  });

  it('C4: camera API ABSENT — the camera-unsupported message, and getUserMedia is never attempted', async () => {
    useIosWebKitProfile();
    Object.defineProperty(navigator, 'mediaDevices', { value: undefined, configurable: true });
    render(<CameraScanner active mode="single" locked={false} onScan={vi.fn()} />);
    await settle();

    expect(document.body.textContent).toContain('scan.camera.unsupported');
    expect(getUserMediaSpy).not.toHaveBeenCalled();
    expect(document.querySelector('video')).toBeFalsy();
    expect(document.querySelector('input[placeholder="scan.camera.manualPlaceholder"]')).toBeTruthy();
  });

  it('C5: permission denied — the denied message, distinct from both unsupported and error', async () => {
    useIosWebKitProfile();
    getUserMediaSpy.mockRejectedValue(Object.assign(new Error('no'), { name: 'NotAllowedError' }));
    render(<CameraScanner active mode="single" locked={false} onScan={vi.fn()} />);
    await settle();

    expect(document.body.textContent).toContain('scan.camera.denied');
    expect(document.body.textContent).not.toContain('scan.camera.unsupported');
    expect(document.body.textContent).not.toContain('scan.camera.decoderUnavailable');
    expect(document.querySelector('input[placeholder="scan.camera.manualPlaceholder"]')).toBeTruthy();
  });

  it('C5b: a camera that opens but yields NO usable decoder is stopped, and blamed on the decoder', async () => {
    useIosWebKitProfile();
    // A browser that cannot give the fallback a canvas at all — the reachable
    // shape of "the compatibility decoder could not be built" (a failed lazy
    // chunk load reaches the identical catch).
    const realCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string, options?: unknown) => {
      if (tag === 'canvas') throw new Error('no canvas in this browser');
      return realCreateElement(tag as 'div', options as ElementCreationOptions);
    }) as typeof document.createElement);

    render(<CameraScanner active mode="single" locked={false} onScan={vi.fn()} />);
    await settle();
    assertDecoderUnavailable();
  });

  /** The one honest outcome for "the camera opened but nothing can read it". */
  function assertDecoderUnavailable() {
    expect(document.body.textContent).toContain('scan.camera.decoderUnavailable');
    // NOT the camera's fault, and it must not be reported as such.
    expect(document.body.textContent).not.toContain('scan.camera.unsupported');
    expect(getUserMediaSpy).toHaveBeenCalledTimes(1);
    // A live camera nothing can read is worse than a closed one: it burns
    // battery and implies scanning is happening.
    expect(tracks[0].stop).toHaveBeenCalledTimes(1);
    expect(document.querySelector('video')).toBeFalsy();
    expect(document.querySelector('input[placeholder="scan.camera.manualPlaceholder"]')).toBeTruthy();
  }

  it('C5c: a null 2D context is decoder-unavailable, NOT a "scanning" camera that silently reads nothing', async () => {
    // Raised in review of PR #622, and it is the exact failure class this task
    // exists to remove. `getContext('2d')` returning null used to be handled
    // per-frame: the decoder was still handed back as working, the status
    // became `scanning-fallback`, the camera ran, and `decodeFrame` returned
    // null forever — a live camera that reads nothing, reported as scanning.
    // A decoder with no context can never decode anything, so it must fail at
    // CONSTRUCTION and route to the same honest branch as C5b.
    useIosWebKitProfile();
    HTMLCanvasElement.prototype.getContext = vi.fn(
      () => null,
    ) as unknown as typeof HTMLCanvasElement.prototype.getContext;

    render(<CameraScanner active mode="single" locked={false} onScan={vi.fn()} />);
    await settle();
    assertDecoderUnavailable();

    // And it does not merely LOOK stopped: nothing decodes afterwards either.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(jsQRMock).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toContain('scan.camera.fallbackActive');
  });

  it('C6: a valid NM QR read through the fallback reaches onScan on the SHARED pipeline', async () => {
    useIosWebKitProfile();
    const onScan = vi.fn();
    queueFallbackFrames(NM, NM, NM);
    render(<CameraScanner active mode="single" locked={false} onScan={onScan} />);
    await settle();

    await fallbackDecodes(2);
    expect(onScan).not.toHaveBeenCalled(); // consensus is not satisfied yet

    await fallbackDecodes(3);
    expect(onScan).toHaveBeenCalledTimes(1);
    expect(onScan).toHaveBeenCalledWith(NM, { format: 'qr_code' });
  });

  it('C7: one noisy fallback frame does not bypass consensus', async () => {
    useIosWebKitProfile();
    const onScan = vi.fn();
    // A misread in the middle of an otherwise steady read. Exactly the
    // production failure EPIC-05-UX-CONV-001C-R1 fixed for the native path —
    // the fallback must not reintroduce it.
    queueFallbackFrames(NM, 'NM-WRONG-MISREAD', NM, NM, NM);
    render(<CameraScanner active mode="single" locked={false} onScan={onScan} />);
    await settle();

    await fallbackDecodes(3);
    expect(onScan).not.toHaveBeenCalled();

    await fallbackDecodes(5);
    expect(onScan).toHaveBeenCalledTimes(1);
    expect(onScan).toHaveBeenCalledWith(NM, { format: 'qr_code' });
  });

  it('C8: single mode self-locks after a fallback scan — no second commit before the parent re-arms', async () => {
    useIosWebKitProfile();
    const onScan = vi.fn();
    queueFallbackFrames(NM, NM, NM, NM, NM, NM);
    const { rerender } = render(<CameraScanner active mode="single" locked={false} onScan={onScan} />);
    await settle();

    await fallbackDecodes(3);
    expect(onScan).toHaveBeenCalledTimes(1);

    rerender(<CameraScanner active mode="single" locked onScan={onScan} />);
    const decodesAtLock = jsQRMock.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(onScan).toHaveBeenCalledTimes(1);
    // While locked the loop does not even decode — the stream stays live for a
    // fast resume, but nothing can commit.
    expect(jsQRMock.mock.calls.length).toBe(decodesAtLock);
  });

  it('C9: closing the scanner (active=false) stops every media track on the fallback path', async () => {
    useIosWebKitProfile();
    const { rerender } = render(<CameraScanner active mode="single" locked={false} onScan={vi.fn()} />);
    await settle();
    await fallbackDecodes(1);
    expect(getUserMediaSpy).toHaveBeenCalledTimes(1);

    rerender(<CameraScanner active={false} mode="single" locked={false} onScan={vi.fn()} />);
    expect(tracks[0].stop).toHaveBeenCalledTimes(1);
  });

  it('C10: unmounting stops every media track on the fallback path', async () => {
    useIosWebKitProfile();
    const { unmount } = render(<CameraScanner active mode="single" locked={false} onScan={vi.fn()} />);
    await settle();
    await fallbackDecodes(1);

    unmount();
    expect(tracks[0].stop).toHaveBeenCalledTimes(1);
    // And nothing keeps decoding after the component is gone.
    const decodesAtUnmount = jsQRMock.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(jsQRMock.mock.calls.length).toBe(decodesAtUnmount);
  });
});
