/**
 * StockOutSourceSelector.vitest.test.tsx — EPIC-05-TRACE-UNIT-001-R6-R1.
 *
 * Production found "QR Okut" a dead button: it only flipped `surface` to
 * 'scan' (already the default), never turning the camera on — a bug the
 * existing static-scan suite (stockOutSourceSelection.test.ts) could not
 * catch because it only greps for `<CameraScanner onScan=` existing
 * SOMEWHERE in the file, not that the button's own handler reaches it.
 *
 * This suite renders the REAL CameraScanner (mocked only at the browser-API
 * boundary — BarcodeDetector/getUserMedia, exactly like
 * CameraScanner.vitest.test.tsx) through the real StockOutSourceSelector, so
 * a wiring regression between the two is caught the same way production hit
 * it: by pressing the button and checking whether a camera actually opens.
 *
 * Follows CameraScanner.vitest.test.tsx's own convention of driving fake
 * timers explicitly (tick/settle) rather than `waitFor`, which polls via
 * real timers and does not mix reliably with `vi.useFakeTimers()`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import React from 'react';
import StockOutSourceSelector from '../StockOutSourceSelector';
import type { ManualStockMovementSourceSelection } from '../inventoryApiTypes';

// A STABLE `t` reference matters here, not just a stub: StockOutSourceSelector's
// data-load effect lists `t` as a dependency (real react-i18next memoizes it,
// so this never fires in production), and a mock handing back a fresh arrow
// function on every call turns that effect into an infinite re-fetch/re-render
// loop that starves the event loop — discovered the hard way while writing
// this suite, not a StockOutSourceSelector defect.
const t = (key: string, opts?: Record<string, unknown>) => (opts ? `${key}:${JSON.stringify(opts)}` : key);
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t }),
}));

/**
 * EPIC-05-TRACE-UNIT-001-R6-R1C — the browser-side QR decoder iOS falls back
 * to, mocked at the module boundary exactly as BarcodeDetector already is, so
 * the R6 exact-identity workflow can be driven end to end on an iPhone-shaped
 * capability profile.
 */
const jsQRMock = vi.fn();
vi.mock('jsqr', () => ({ default: (...args: unknown[]) => jsQRMock(...args) }));

const getOutSources = vi.fn();
const resolve = vi.fn();
vi.mock('../../../services/api', () => ({
  inventoryCustodyService: {
    getOutSources: (...args: unknown[]) => getOutSources(...args),
  },
  inventoryScanService: {
    resolve: (...args: unknown[]) => resolve(...args),
  },
}));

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

const QR = (value: string): MockCode => ({ rawValue: value, format: 'qr_code' });

const unitA = {
  custodyRecordId: 'custody-A',
  qrCode: 'NM-A',
  quantity: 1,
  batchId: null,
  lotNo: null,
  serialNo: 'NM-A',
  expiryDate: null,
};
const unitB = {
  custodyRecordId: 'custody-B',
  qrCode: 'NM-B',
  quantity: 1,
  batchId: null,
  lotNo: null,
  serialNo: 'NM-B',
  expiryDate: null,
};

const sourcesDto = (units = [unitA, unitB]) => ({
  itemId: 'item-1',
  trackingType: 'SERIALIZED' as const,
  units,
  unbackedQuantity: 0,
  aggregateQuantity: 0,
  batches: [],
});

beforeEach(async () => {
  // EPIC-05-TRACE-UNIT-001-R6-R1C (iPhone Data Matrix) — WARM THE LAZY DECODER
  // MODULES BEFORE INSTALLING FAKE TIMERS.
  //
  // The browser-side fallback decoder now `await`s a REAL dynamic import of
  // @zxing/library's Data Matrix reader (frameDecoders.ts), on top of jsQR.
  // `vi.useFakeTimers()` can advance timers, but it cannot advance real module
  // loading — transform plus disk I/O happen on the real event loop. So this
  // suite's one-tick `settle()` returned while `createFallbackDecoder()` was
  // still awaiting its import, the scanner was still in `starting`, and
  // `jsQRMock` had not been called once (C11/C11b failed on
  // `calls.length >= target` with 0).
  //
  // Awaiting the imports HERE, before the fake clock is installed, moves that
  // one-time cost outside the frozen-time region. Nothing about the assertions
  // changes — they still bite exactly as before; only the module graph is warm.
  // The identical warm-up is applied in CameraScanner.vitest.test.tsx for the
  // same reason. It also makes the file order-independent: before this, the
  // suite passed when another file had already warmed the modules and failed
  // when run alone, which is a flake, not a pass.
  await Promise.all([
    import('@zxing/library/esm/core/datamatrix/DataMatrixReader'),
    import('@zxing/library/esm/core/RGBLuminanceSource'),
    import('@zxing/library/esm/core/common/HybridBinarizer'),
    import('@zxing/library/esm/core/BinaryBitmap'),
  ]);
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
  HTMLMediaElement.prototype.play = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal('requestAnimationFrame', ((cb: FrameRequestCallback) =>
    setTimeout(() => cb(performance.now()), 16) as unknown as number) as typeof requestAnimationFrame);
  vi.stubGlobal('cancelAnimationFrame', ((id: number) => clearTimeout(id)) as typeof cancelAnimationFrame);

  // R6-R1C fallback-path fixtures: a throttle clock tied to the fake timers, a
  // canvas jsdom does not otherwise provide, and a live 1280x720 frame size.
  vi.spyOn(performance, 'now').mockImplementation(() => Date.now());
  jsQRMock.mockReset().mockReturnValue(null);
  HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
    drawImage: vi.fn(),
    getImageData: (_x: number, _y: number, w: number, h: number) => ({
      data: new Uint8ClampedArray(w * h * 4),
      width: w,
      height: h,
    }),
  })) as unknown as typeof HTMLCanvasElement.prototype.getContext;
  Object.defineProperty(HTMLVideoElement.prototype, 'videoWidth', { configurable: true, get: () => 1280 });
  Object.defineProperty(HTMLVideoElement.prototype, 'videoHeight', { configurable: true, get: () => 720 });

  getOutSources.mockReset().mockResolvedValue({ data: sourcesDto() });
  resolve.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
  delete (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector;
});

/** Flushes pending microtasks (getOutSources/getUserMedia/video.play resolution) without advancing real time. */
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

function Harness({ requiredQuantity = 1 }: { requiredQuantity?: number }) {
  const [value, setValue] = React.useState<ManualStockMovementSourceSelection>({
    custodyRecordIds: [],
    unlabeledQuantity: 0,
    unlabeledBatchId: null,
    selectedPhysicalQuantity: 0,
  });
  return (
    <StockOutSourceSelector
      itemId="item-1"
      requiredQuantity={requiredQuantity}
      mode="out"
      value={value}
      onChange={setValue}
    />
  );
}

/** Renders and waits past the initial getOutSources load. */
async function renderLoaded(requiredQuantity = 1) {
  const utils = render(<Harness requiredQuantity={requiredQuantity} />);
  await settle();
  expect(screen.getByTestId('stock-out-source-selector')).toBeTruthy();
  return utils;
}

async function scanCode(code: string, frames = 3) {
  detectQueue.push(...Array.from({ length: frames }, () => [QR(code)]));
  await tick(frames);
  await settle();
}

const selectedText = () => screen.getByTestId('stock-out-source-count').textContent ?? '';

describe('StockOutSourceSelector — QR Okut camera launch (EPIC-05-TRACE-UNIT-001-R6-R1)', () => {
  it('C1/C2: clicking "QR Okut" opens the real camera scanner (no camera before the click)', async () => {
    await renderLoaded(2);

    expect(getUserMediaSpy).not.toHaveBeenCalled();
    expect(document.querySelector('video')).toBeFalsy();

    fireEvent.click(screen.getByTestId('stock-out-source-scan'));
    await settle();

    expect(getUserMediaSpy).toHaveBeenCalledTimes(1);
    expect(document.querySelector('video')).toBeTruthy();
  });

  it('C3/C4: a valid NM scan resolves through the existing resolver and increments the exact selection', async () => {
    resolve.mockResolvedValue({ data: { kind: 'custody_qr', custodyRecordId: 'custody-A' } });
    await renderLoaded(2);

    fireEvent.click(screen.getByTestId('stock-out-source-scan'));
    await settle();
    expect(selectedText()).toContain('"selected":0');

    await scanCode('NM-A');
    expect(resolve).toHaveBeenCalledWith('NM-A');
    expect(screen.getByTestId('stock-out-source-selected')).toBeTruthy();
    expect(selectedText()).toContain('"selected":1');
  });

  it('C5: the scanner closes automatically once the required selection is complete', async () => {
    resolve.mockResolvedValue({ data: { kind: 'custody_qr', custodyRecordId: 'custody-A' } });
    await renderLoaded(1);

    fireEvent.click(screen.getByTestId('stock-out-source-scan'));
    await settle();
    expect(document.querySelector('video')).toBeTruthy();

    await scanCode('NM-A');

    expect(screen.getByTestId('stock-out-source-status').textContent).toBe('inventory:transaction.source.complete');
    expect(document.querySelector('video')).toBeFalsy();
    expect(tracks[0].stop).toHaveBeenCalled();
  });

  it('C6: a denied camera permission shows a visible failure and leaves "Kayıtlardan Seç" usable', async () => {
    getUserMediaSpy.mockRejectedValue(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
    await renderLoaded(1);

    fireEvent.click(screen.getByTestId('stock-out-source-scan'));
    await settle();

    expect(document.querySelector('video')).toBeFalsy();
    expect(document.body.textContent).toContain('scan.camera.denied');
    // Manual entry stays available inside the camera fallback.
    expect(document.querySelector('input[placeholder="scan.camera.manualPlaceholder"]')).toBeTruthy();

    // The independent manual-pick surface is unaffected by the camera failure.
    const pickButton = screen.getByTestId('stock-out-source-pick');
    expect(pickButton).not.toBeDisabled();
    fireEvent.click(pickButton);
    expect(screen.getByTestId('stock-out-source-list')).toBeTruthy();
  });

  it('C7: switching movement type (parent remount via key) closes the running camera and clears scanner state', async () => {
    const { rerender } = render(<Harness key="out" requiredQuantity={2} />);
    await settle();

    fireEvent.click(screen.getByTestId('stock-out-source-scan'));
    await settle();
    expect(document.querySelector('video')).toBeTruthy();
    expect(getUserMediaSpy).toHaveBeenCalledTimes(1);

    // Mirrors Inventory.tsx's `key={form.type}` remount on a type switch.
    rerender(<Harness key="adjustment" requiredQuantity={2} />);
    await settle();

    expect(tracks[0].stop).toHaveBeenCalledTimes(1);
    expect(document.querySelector('video')).toBeFalsy();
    expect(selectedText()).toContain('"selected":0');
  });

  it('C8: unmounting the selector while the camera is active stops every media track', async () => {
    const { unmount } = await renderLoaded(1);

    fireEvent.click(screen.getByTestId('stock-out-source-scan'));
    await settle();
    expect(getUserMediaSpy).toHaveBeenCalledTimes(1);

    unmount();
    expect(tracks[0].stop).toHaveBeenCalledTimes(1);
  });

  it('C9: a duplicate scanned unit is rejected and does not double-count', async () => {
    resolve.mockResolvedValue({ data: { kind: 'custody_qr', custodyRecordId: 'custody-A' } });
    await renderLoaded(2);

    fireEvent.click(screen.getByTestId('stock-out-source-scan'));
    await settle();

    await scanCode('NM-A');
    expect(selectedText()).toContain('"selected":1');

    // Re-present the SAME code after it leaves frame (re-arm) — batch mode's
    // accepted re-scan contract (see CameraScanner.vitest.test.tsx).
    detectQueue.push([QR('NM-A')], [QR('NM-A')], [QR('NM-A')], [], [QR('NM-A')], [QR('NM-A')], [QR('NM-A')]);
    await tick(7);
    await settle();

    expect(screen.getByTestId('stock-out-source-scan-message').textContent).toBe('inventory:transaction.source.scanErrors.duplicate');
    expect(selectedText()).toContain('"selected":1');
  });

  it("C10: a code that resolves outside this item's eligible list is rejected, and an unresolved code is rejected", async () => {
    await renderLoaded(2);

    fireEvent.click(screen.getByTestId('stock-out-source-scan'));
    await settle();

    resolve.mockResolvedValueOnce({ data: { kind: 'not_found' } });
    await scanCode('NM-NOWHERE');
    expect(screen.getByTestId('stock-out-source-scan-message').textContent).toBe('inventory:transaction.source.scanErrors.notFound');
    expect(selectedText()).toContain('"selected":0');

    resolve.mockResolvedValueOnce({ data: { kind: 'custody_qr', custodyRecordId: 'custody-elsewhere' } });
    await scanCode('NM-ELSEWHERE');
    expect(screen.getByTestId('stock-out-source-scan-message').textContent).toBe('inventory:transaction.source.scanErrors.notEligible');
    expect(selectedText()).toContain('"selected":0');
  });
});

/**
 * EPIC-05-TRACE-UNIT-001-R6-R1C — the R6 exact-identity workflow on an
 * iPhone-shaped browser.
 *
 * R6-R1 proved "QR Okut" opens a camera. Production then showed that on an
 * iPhone it opened nothing at all and reported the DEVICE as camera-less,
 * because the scanner asked only whether window.BarcodeDetector existed.
 * These cases render the real CameraScanner inside the real selector against
 * a capability profile with a camera and NO native decoder — the shape of
 * every browser on iOS — and require the R6 contract to hold unchanged
 * through the fallback decoder: exact identity selected, wrong item refused,
 * duplicate refused, Seçilen 1/1.
 */
describe('StockOutSourceSelector — iPhone/Safari fallback scanning (EPIC-05-TRACE-UNIT-001-R6-R1C)', () => {
  /** Every browser on iPhone: getUserMedia YES, BarcodeDetector NO. */
  function useIosWebKitProfile() {
    delete (window as unknown as { BarcodeDetector?: unknown }).BarcodeDetector;
  }

  function queueFallbackFrames(...values: (string | null)[]) {
    for (const value of values) {
      jsQRMock.mockImplementationOnce(() => (value === null ? null : { data: value }));
    }
  }

  /** Drives the rAF loop until the fallback decoder has been asked for `target` frames. */
  async function fallbackDecodes(target: number) {
    for (let i = 0; i < 400 && jsQRMock.mock.calls.length < target; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(16);
      });
    }
    expect(jsQRMock.mock.calls.length).toBeGreaterThanOrEqual(target);
  }

  /**
   * ONE physical presentation of a code: the previous code leaves the frame
   * (an empty frame, which re-arms batch mode) and then three agreeing frames
   * satisfy consensus. Mirrors the native path's own re-arm convention in the
   * C9 case above — a code held continuously in view must commit only once,
   * on either decoder.
   */
  async function fallbackScan(code: string) {
    const before = jsQRMock.mock.calls.length;
    queueFallbackFrames(null, code, code, code);
    await fallbackDecodes(before + 4);
    await settle();
  }

  it('C11: "QR Okut" opens a working camera and an NM QR reaches Seçilen 1/1 with no native decoder', async () => {
    useIosWebKitProfile();
    resolve.mockResolvedValue({ data: { kind: 'custody_qr', custodyRecordId: 'custody-A' } });
    await renderLoaded(1);

    fireEvent.click(screen.getByTestId('stock-out-source-scan'));
    await settle();

    // The production symptom, stated as an assertion.
    expect(document.body.textContent).not.toContain('scan.camera.unsupported');
    expect(getUserMediaSpy).toHaveBeenCalledTimes(1);
    expect(document.querySelector('video')).toBeTruthy();
    expect(selectedText()).toContain('"selected":0');

    await fallbackScan('NM-A');

    // The R6 contract, unchanged: the decoded value goes through the SAME
    // resolver and the same eligible-list cross-check as the native path.
    expect(resolve).toHaveBeenCalledWith('NM-A');
    expect(screen.getByTestId('stock-out-source-selected')).toBeTruthy();
    expect(selectedText()).toContain('"selected":1');
    expect(screen.getByTestId('stock-out-source-status').textContent).toBe('inventory:transaction.source.complete');
    // Completing the selection closes the scanner and releases the camera.
    expect(tracks[0].stop).toHaveBeenCalled();
  });

  it('C11b: R6 refusals still bite on the fallback path — wrong item and duplicate are both rejected', async () => {
    useIosWebKitProfile();
    await renderLoaded(2);

    fireEvent.click(screen.getByTestId('stock-out-source-scan'));
    await settle();

    // A code that resolves to a unit outside THIS item's eligible list.
    resolve.mockResolvedValueOnce({ data: { kind: 'custody_qr', custodyRecordId: 'custody-elsewhere' } });
    await fallbackScan('NM-ELSEWHERE');
    expect(screen.getByTestId('stock-out-source-scan-message').textContent).toBe(
      'inventory:transaction.source.scanErrors.notEligible',
    );
    expect(selectedText()).toContain('"selected":0');

    // A genuine unit, then the same one again after it leaves frame.
    resolve.mockResolvedValue({ data: { kind: 'custody_qr', custodyRecordId: 'custody-A' } });
    await fallbackScan('NM-A');
    expect(selectedText()).toContain('"selected":1');

    await fallbackScan('NM-A');
    expect(screen.getByTestId('stock-out-source-scan-message').textContent).toBe(
      'inventory:transaction.source.scanErrors.duplicate',
    );
    expect(selectedText()).toContain('"selected":1');
  });
});
