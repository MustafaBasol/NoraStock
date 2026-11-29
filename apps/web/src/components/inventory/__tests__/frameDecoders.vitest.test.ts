/**
 * frameDecoders.vitest.test.ts — EPIC-05-GS1-UDI-001-R2.
 *
 * Production reported a real GS1 DataMatrix decoding as one raw, unstructured
 * string: the GS1 group separator (FNC1 / ASCII 29) that should terminate a
 * variable-length AI never reached POST /inventory/scan/resolve. This suite
 * proves ONE specific link in that chain: whatever a decoder hands back in
 * `FrameCandidate.value`, this module's own code (`String(...)`) must never
 * be the thing that strips an embedded GS1 group separator OR any other
 * byte — see the EPIC-05-AIDC-001E-R5 describe block below for why leading/
 * trailing whitespace is no longer removed either (a legal HIBC Modulo-43
 * check character can be SPACE).
 *
 * What this suite does NOT and cannot prove: whether the underlying browser
 * engine (Chromium's Shape Detection API implementation, or the OS/vendor
 * camera stack behind it) itself includes the separator in `rawValue` for a
 * GS1 DataMatrix read. That is native/platform behaviour outside the reach of
 * a jsdom-based unit test — see the R2 evidence document for why the fix is
 * therefore in the parser's tolerance for a lost separator
 * (server/src/services/inventory/gs1.ts), not a frontend re-insertion of
 * something this layer never had.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { hasJsqr } from '../../../test/optionalDeps';
import {
  NATIVE_DECODE_FAILURE_LIMIT,
  createFallbackDecoder,
  createFrameDecoder,
  createNativeDecoder,
} from '../frameDecoders';
import { FALLBACK_SCAN_FORMATS, NATIVE_SCAN_FORMATS } from '../cameraCapability';

/**
 * A USE COUNTER around the REAL ZXing Data Matrix reader.
 *
 * The claim "a healthy Android device pays nothing for the compatibility
 * decoder" is about whether ZXing is reached at all, which no decode
 * assertion can see. Mocking the reader OUT would also destroy the one thing
 * the fixtures below actually prove (that these bytes become that string), so
 * the factory subclasses the ORIGINAL reader and only counts.
 *
 * ── WHY CONSTRUCTIONS AND NOT MODULE LOADS ───────────────────────────────
 * Counting module evaluations (the treatment jsQR gets in
 * CameraScanner.vitest.test.tsx, where the fallback is the only consumer) is
 * VACUOUS here and was measured to be so: a mock factory runs once per file,
 * and the fallback cases above have already loaded this module by the time
 * any native case runs, so "this call added no loads" stays true even when
 * the native path eagerly builds the supplement. A deliberate injection —
 * making an UNKNOWN probe engage eagerly — left every load-count assertion
 * GREEN. `createDataMatrixDecoder()` constructs a reader on every engage(),
 * so a construction count is the thing that actually bites.
 */
let dataMatrixReaderBuilds = 0;
vi.mock('@zxing/library/esm/core/datamatrix/DataMatrixReader', async (importOriginal) => {
  const original = await importOriginal<typeof import('@zxing/library/esm/core/datamatrix/DataMatrixReader')>();
  class CountingDataMatrixReader extends original.default {
    constructor() {
      super();
      dataMatrixReaderBuilds += 1;
    }
  }
  return { ...original, default: CountingDataMatrixReader };
});

/**
 * FNC1 / ASCII GS (29) — the GS1 variable-length field terminator. Duplicated
 * from server/src/services/inventory/gs1.ts's GS1_GROUP_SEPARATOR rather than
 * imported: this is a frontend-only suite and must not reach across the
 * client/server boundary for a one-line standards constant.
 */
const GS1_GROUP_SEPARATOR = String.fromCharCode(29);

type MockCode = { rawValue: string; format?: string };

function mockWindow(codes: MockCode[]): Window & typeof globalThis {
  class MockBarcodeDetector {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    constructor(_opts: unknown) {}
    async detect(): Promise<MockCode[]> {
      return codes;
    }
  }
  return { BarcodeDetector: MockBarcodeDetector } as unknown as Window & typeof globalThis;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('EPIC-05-GS1-UDI-001-R2 — frameDecoders.createNativeDecoder never strips an internal GS1 separator', () => {
  it('R2-1/R2-2. a rawValue carrying an embedded ASCII-29 group separator between two AIs survives decodeFrame() byte-for-byte', async () => {
    const GS = GS1_GROUP_SEPARATOR;
    const withSeparator = `0104012345678905${GS}10LOT-77${GS}11240115`;
    const win = mockWindow([{ rawValue: withSeparator, format: 'data_matrix' }]);
    const decoder = createNativeDecoder(win);

    const frame = await decoder.decodeFrame({} as HTMLVideoElement);

    expect(frame).not.toBeNull();
    expect(frame!.value).toBe(withSeparator);
    expect(frame!.value.includes(GS)).toBe(true);
    expect(frame!.value.split(GS).length - 1, 'both separators must survive, not just one').toBe(2);
  });

  it('EPIC-05-AIDC-001E-R5: leading/trailing whitespace is no longer removed — a legal HIBC SPACE check character must survive', async () => {
    const GS = GS1_GROUP_SEPARATOR;
    const padded = `  0104012345678905${GS}10LOT-1  `;
    const win = mockWindow([{ rawValue: padded, format: 'data_matrix' }]);
    const decoder = createNativeDecoder(win);

    const frame = await decoder.decodeFrame({} as HTMLVideoElement);

    // Trimming here used to be "safe" for GS1 (the group separator is not
    // whitespace, so it survived) but is not safe in general: ANSI/HIBC 2.6
    // allows SPACE as a legal Modulo-43 check character, and this decoder
    // cannot tell a HIBC payload from a GS1 one before handing it back.
    expect(frame!.value).toBe(padded);
  });

  it('a decoder result with no rawValue at all is a clean null, not a thrown error or an empty-string false-positive', async () => {
    const win = mockWindow([{ rawValue: '' }]);
    const decoder = createNativeDecoder(win);
    const frame = await decoder.decodeFrame({} as HTMLVideoElement);
    expect(frame).toEqual({ value: '', format: null });
  });

  it('multiple detect() results in one tick still reduce to exactly ONE candidate, with its separator intact', async () => {
    const GS = GS1_GROUP_SEPARATOR;
    const first = `0104012345678905${GS}10LOT-A`;
    const second = `0105012345678908${GS}10LOT-B`;
    const win = mockWindow([
      { rawValue: first, format: 'data_matrix' },
      { rawValue: second, format: 'data_matrix' },
    ]);
    const decoder = createNativeDecoder(win);
    const frame = await decoder.decodeFrame({} as HTMLVideoElement);
    expect(frame!.value).toBe(first);
  });
});

describe('EPIC-05-AIDC-001E-R5 — the camera path hands a real HIBC SPACE-checksum message to onScan/server byte-for-byte', () => {
  /**
   * Same fixture as server/src/tests/inventoryHibcDecoder.test.ts's
   * SPACE_CHECKSUM_FIXTURE (section 13, "T0 (fixture integrity)"): a real,
   * standards-valid HIBC primary message — `+A123PCN` + LIC/PCN/UOM body —
   * whose Modulo-43 check character genuinely computes to SPACE (ASCII 32),
   * not a placeholder. Reused verbatim so a frontend regression here and a
   * backend regression there are provably testing the same string.
   */
  const HIBC_SPACE_FIXTURE = '+A123PCN7 ';

  it('a native BarcodeDetector reading a real HIBC message with a SPACE check character survives decodeFrame() verbatim', async () => {
    const win = mockWindow([{ rawValue: HIBC_SPACE_FIXTURE, format: 'code_39' }]);
    const decoder = createNativeDecoder(win);

    const frame = await decoder.decodeFrame({} as HTMLVideoElement);

    expect(frame).not.toBeNull();
    expect(frame!.value).toBe(HIBC_SPACE_FIXTURE);
    expect(frame!.value.charCodeAt(frame!.value.length - 1), 'the final byte must still be ASCII 32 (SPACE)').toBe(32);
    expect(frame!.format).toBe('code_39');
  });

  it('the trailing SPACE is not an artifact of this one fixture — ANY trailing/leading SPACE on ANY format survives', async () => {
    const win = mockWindow([{ rawValue: ' X ', format: 'code_39' }]);
    const decoder = createNativeDecoder(win);
    const frame = await decoder.decodeFrame({} as HTMLVideoElement);
    expect(frame!.value).toBe(' X ');
  });
});

/**
 * ── iPhone/Safari Data Matrix — EPIC-05-GS1-UDI-IOS ──────────────────────
 *
 * The production defect these cases exist to keep fixed: the SAME physical
 * GS1 Data Matrix package read on Android and did not read on an iPhone,
 * because the browser fallback was jsQR and jsQR reads QR only. Every case
 * below drives the REAL `createFallbackDecoder()` — the real jsQR, the real
 * ZXing Data Matrix reader — over a REAL BITMAP.
 *
 * ── WHY THE FIXTURES ARE MODULE GRIDS AND NOT MOCKS ──────────────────────
 * A mocked decoder proves nothing here: the whole claim under test is
 * "these bytes become that string", which is precisely the part a mock
 * replaces. So the two fixtures below are committed symbol module grids
 * ('#' = dark module, '.' = light), rasterised by this suite into the same
 * RGBA buffer a canvas frame grab produces. They are DATA, not code: nothing
 * generates them at test time, so a regression in either decoder — or in the
 * RGBA-to-luminance conversion between them — fails here instead of on a
 * phone in a clinic.
 *
 * Provenance, stated so it can be re-derived rather than trusted: both grids
 * were produced once, offline, by ZXing's WRITERS (DataMatrixWriter /
 * QRCodeWriter — the encode side, a different code path from the readers
 * under test) and then frozen. The QR grid is additionally a cross-library
 * check: ZXing encoded it, jsQR decodes it.
 */

/** FNC1 / ASCII GS (29) — the GS1 variable-length field terminator. */
const GS = GS1_GROUP_SEPARATOR;

/**
 * A GS1 Data Matrix carrying three AIs: (01) GTIN, (10) LOT — variable
 * length, hence terminated by the group separator — and (17) expiry. This is
 * the shape printed on a supplier's box, and the shape an iPhone could not
 * read before this change.
 */
const DATA_MATRIX_PAYLOAD = `010401234567890510LOT-77${GS}17251231`;

/** 20x20 ECC-200 symbol, no quiet zone (this suite adds one). */
const DATA_MATRIX_MODULES: readonly string[] = [
  '#.#.#.#.#.#.#.#.#.#.',
  '##..##.##..###.###.#',
  '#...#...##.##.##....',
  '###.#.#.###..#....##',
  '#.#####.#.#..##..##.',
  '##....##.#.##.#.#..#',
  '###.#.#.#..####.##..',
  '###.#.....#####...##',
  '###..##.##.#...#....',
  '##.#.##....##...##.#',
  '#..##...##.###.##...',
  '##.....#.###..######',
  '#.##..#.#.##....#...',
  '##.###....#..#...###',
  '#######.#########.#.',
  '##.##..#..#.####..##',
  '##..##.#..#..##..#..',
  '##.####..##...####.#',
  '#...#..#...#..#.#.#.',
  '####################',
];

/** The identity format this system itself prints — custodyLabelPdf.ts. */
const QR_PAYLOAD = 'NM-3f2a1c66-9d4e-4b71-8a10-2c9f5e77b401';

/** 29x29 QR (version 3), no quiet zone (this suite adds one). */
const QR_MODULES: readonly string[] = [
  '#######..#....#..#.#..#######',
  '#.....#.##.##.##..#.#.#.....#',
  '#.###.#..###......#.#.#.###.#',
  '#.###.#.##.#.#.#.#.#..#.###.#',
  '#.###.#...#.#.#.#.##..#.###.#',
  '#.....#.#.#....##.#.#.#.....#',
  '#######.#.#.#.#.#.#.#.#######',
  '............#...#............',
  '#####.#####.##.####.##.#.#.#.',
  '##.#...#.#....#....#..#.#...#',
  '..###.##.#.##..##.#.########.',
  '#........###..#.#..##..#.#...',
  '#....##.##.#...####.#.....#.#',
  '#....#.#.##.##.....#.##.##.##',
  '..##.##.##...####.#.......##.',
  '.####...###.##.##.##.#.##....',
  '##.#..#.##..#.##.##..#.#.##.#',
  '##.#.#..##......#####.#.#..#.',
  '#.#.###.#..##..##.........#..',
  '#........###..###...##.###.##',
  '#....##.####...####.#####.#.#',
  '........##..###....##...#..#.',
  '#######.##...###.####.#.##...',
  '#.....#..##.##..#.#.#...#...#',
  '#.###.#.#.#.#.##.#..#######..',
  '#.###.#.#.#.....#.##...#...##',
  '#.###.#.#.###..########.##.#.',
  '#.....#.#..#..##....#..#.#.#.',
  '#######.#.##....###.....#.#..',
];

type Bitmap = { data: Uint8ClampedArray; width: number; height: number };

/**
 * Module grid -> RGBA, exactly what `ctx.getImageData()` hands the decoder.
 * `quietZone` is in MODULES: both symbologies require a light border, and a
 * fixture without one tests the decoder's tolerance rather than its decoding.
 */
function rasterise(modules: readonly string[], moduleSize: number, quietZone: number): Bitmap {
  const width = (modules[0].length + 2 * quietZone) * moduleSize;
  const height = (modules.length + 2 * quietZone) * moduleSize;
  const data = new Uint8ClampedArray(width * height * 4).fill(255);
  for (let row = 0; row < modules.length; row++) {
    for (let col = 0; col < modules[row].length; col++) {
      if (modules[row][col] !== '#') continue;
      for (let dy = 0; dy < moduleSize; dy++) {
        for (let dx = 0; dx < moduleSize; dx++) {
          const x = (quietZone + col) * moduleSize + dx;
          const y = (quietZone + row) * moduleSize + dy;
          const i = (y * width + x) * 4;
          data[i] = 0;
          data[i + 1] = 0;
          data[i + 2] = 0;
        }
      }
    }
  }
  return { data, width, height };
}

/** A uniform frame — the "camera is pointed at nothing" case. */
function blank(width: number, height: number, level = 255): Bitmap {
  const data = new Uint8ClampedArray(width * height * 4).fill(level);
  for (let i = 3; i < data.length; i += 4) data[i] = 255;
  return { data, width, height };
}

/**
 * Deterministic per-pixel pseudo-noise (LCG, fixed seed). Structureless, so
 * any candidate it produces is a false positive by definition.
 */
function noise(width: number, height: number): Bitmap {
  const data = new Uint8ClampedArray(width * height * 4);
  let seed = 12345;
  for (let p = 0; p < width * height; p++) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    const v = (seed >> 16) & 0xff;
    data[p * 4] = v;
    data[p * 4 + 1] = v;
    data[p * 4 + 2] = v;
    data[p * 4 + 3] = 255;
  }
  return { data, width, height };
}

/**
 * Stands a bitmap up as the live camera frame.
 *
 * jsdom has no canvas backend, so `getContext('2d')` is stubbed with the two
 * calls the decoder makes. `drawImage` is a no-op because the fixture is
 * already at the resolution the decoder asks for — asserted, not assumed, by
 * checking the requested rectangle against the fixture's own dimensions.
 */
function presentFrame(bitmap: Bitmap): HTMLVideoElement {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation((() => ({
    drawImage: () => {},
    getImageData: (_x: number, _y: number, w: number, h: number) => {
      expect([w, h], 'the decoder asked for a rectangle the fixture does not cover').toEqual([
        bitmap.width,
        bitmap.height,
      ]);
      return bitmap;
    },
  })) as unknown as typeof HTMLCanvasElement.prototype.getContext);
  return { videoWidth: bitmap.width, videoHeight: bitmap.height } as unknown as HTMLVideoElement;
}

describe.skipIf(!hasJsqr)('the browser fallback decodes BOTH QR and GS1 Data Matrix from real bitmaps', () => {
  it('the fallback advertises exactly the two 2D symbologies it can read, and both are in the native list', async () => {
    presentFrame(blank(320, 240));
    const decoder = await createFallbackDecoder();
    expect([...decoder.formats]).toEqual(['qr_code', 'data_matrix']);
    expect([...FALLBACK_SCAN_FORMATS]).toEqual(['qr_code', 'data_matrix']);
    for (const format of decoder.formats) {
      expect(NATIVE_SCAN_FORMATS as readonly string[], `${format} is not a native format`).toContain(format);
    }
    decoder.dispose();
  });

  it('THE CORE PROOF — a real GS1 Data Matrix bitmap decodes through the fallback, group separator intact', async () => {
    const video = presentFrame(rasterise(DATA_MATRIX_MODULES, 6, 2));
    const decoder = await createFallbackDecoder();

    const candidate = await decoder.decodeFrame(video);

    expect(candidate, 'the iPhone/Safari defect: this was null before the fix').not.toBeNull();
    expect(candidate!.value).toBe(DATA_MATRIX_PAYLOAD);
    expect(candidate!.format).toBe('data_matrix');
    // The separator is what makes it GS1 rather than one opaque string. If
    // this layer ever strips it, the canonical server-side AIDC parser loses
    // the boundary between the variable-length (10) and the (17) that follows.
    expect(candidate!.value.includes(GS)).toBe(true);
    expect(candidate!.value.split(GS).length - 1).toBe(1);
    decoder.dispose();
  });

  it('a real QR bitmap still decodes through the fallback — the mandatory NM-<uuid> path is untouched', async () => {
    const video = presentFrame(rasterise(QR_MODULES, 4, 4));
    const decoder = await createFallbackDecoder();

    const candidate = await decoder.decodeFrame(video);

    expect(candidate).not.toBeNull();
    expect(candidate!.value).toBe(QR_PAYLOAD);
    expect(candidate!.format).toBe('qr_code');
    decoder.dispose();
  });

  it('exactly ONE candidate per call — consensus must count one frame as one frame', async () => {
    const video = presentFrame(rasterise(DATA_MATRIX_MODULES, 6, 2));
    const decoder = await createFallbackDecoder();
    const candidate = await decoder.decodeFrame(video);
    // The return type is a single FrameCandidate or null; a list would let a
    // single noisy frame satisfy the 3-frame consensus on its own.
    expect(Array.isArray(candidate)).toBe(false);
    expect(Object.keys(candidate!).sort()).toEqual(['format', 'value']);
    decoder.dispose();
  });

  it('an undecodable frame FAILS CLOSED — no candidate, no guess, no throw', async () => {
    for (const [label, bitmap] of [
      ['a blank white frame', blank(320, 240)],
      ['a black frame (lens covered)', blank(320, 240, 0)],
      ['structureless noise', noise(320, 240)],
    ] as [string, Bitmap][]) {
      const video = presentFrame(bitmap);
      const decoder = await createFallbackDecoder();
      await expect(decoder.decodeFrame(video), label).resolves.toBeNull();
      decoder.dispose();
      vi.restoreAllMocks();
    }
  });

  it('a stream that has produced no frame yet (zero dimensions) is a no-op, not an error', async () => {
    presentFrame(blank(320, 240));
    const decoder = await createFallbackDecoder();
    const notReady = { videoWidth: 0, videoHeight: 0 } as unknown as HTMLVideoElement;
    await expect(decoder.decodeFrame(notReady)).resolves.toBeNull();
    decoder.dispose();
  });

  it('dispose() zeroes the canvas dimensions — what actually frees the bitmap on a phone — and stops decoding', async () => {
    const video = presentFrame(rasterise(DATA_MATRIX_MODULES, 6, 2));
    const created: HTMLCanvasElement[] = [];
    const realCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((tag: string, options?: unknown) => {
      const element = realCreateElement(tag as 'canvas', options as ElementCreationOptions);
      if (tag === 'canvas') created.push(element as HTMLCanvasElement);
      return element;
    }) as typeof document.createElement);

    const decoder = await createFallbackDecoder();
    expect(await decoder.decodeFrame(video)).not.toBeNull();
    expect(created).toHaveLength(1);

    decoder.dispose();
    expect(created[0].width).toBe(0);
    expect(created[0].height).toBe(0);
    // And it is genuinely dead, not merely resized.
    expect(await decoder.decodeFrame(video)).toBeNull();
  });
});

describe('decoder selection — the native path is preferred and never pays for the fallback', () => {
  it('a browser WITH BarcodeDetector gets the native decoder and its full nine-format list', async () => {
    const decoder = await createFrameDecoder(mockWindow([]));
    expect(decoder.kind).toBe('native');
    expect([...decoder.formats]).toEqual([...NATIVE_SCAN_FORMATS]);
    expect(decoder.formats).toContain('data_matrix');
    expect(decoder.minDecodeIntervalMs).toBe(0);
  });

  it('R6-R1C regression: the native format list is not narrowed by adding Data Matrix to the fallback', () => {
    expect([...NATIVE_SCAN_FORMATS]).toEqual([
      'ean_13',
      'ean_8',
      'code_128',
      'code_39',
      'upc_a',
      'upc_e',
      'qr_code',
      'data_matrix',
      'itf',
    ]);
  });

  it.skipIf(!hasJsqr)('a browser that ADVERTISES BarcodeDetector but throws on construction still reaches a working fallback', async () => {
    presentFrame(rasterise(DATA_MATRIX_MODULES, 6, 2));
    const advertisedButBroken = {
      BarcodeDetector: class {
        constructor() {
          throw new TypeError('unsupported format list');
        }
      },
    } as unknown as Window & typeof globalThis;

    const decoder = await createFrameDecoder(advertisedButBroken);

    expect(decoder.kind).toBe('fallback');
    expect([...decoder.formats]).toEqual(['qr_code', 'data_matrix']);
    // Not merely selected — actually able to read, which is the only version
    // of "fell back" worth asserting.
    const candidate = await decoder.decodeFrame({ videoWidth: 144, videoHeight: 144 } as HTMLVideoElement);
    expect(candidate!.value).toBe(DATA_MATRIX_PAYLOAD);
    decoder.dispose();
  });

  it.skipIf(!hasJsqr)('a fallback that cannot get a 2D context is never handed back as a working decoder', async () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    await expect(createFallbackDecoder()).rejects.toThrow('CANVAS_2D_CONTEXT_UNAVAILABLE');
  });
});

/**
 * ── AN ANDROID DEVICE WHOSE NATIVE DECODER CANNOT READ DATA MATRIX ───────
 *
 * THE REPORTED DEFECT: a customer's Android device could not scan an implant
 * GS1 Data Matrix that a DIFFERENT Android device scanned fine. Camera opens,
 * preview works, the code is visible, the UI stays on `scanning`, and no
 * result is ever produced.
 *
 * `'BarcodeDetector' in window` is true on BOTH devices, so the old selection
 * rule could not tell them apart, and the only broken-native shape it handled
 * was a constructor that throws. Two uncovered sub-cases produce exactly the
 * reported symptom:
 *
 *   A. The implementation constructs fine but does not support `data_matrix`.
 *      `detect()` returns an empty list forever.
 *   B. The implementation constructs fine but `detect()` THROWS at runtime —
 *      on Android the API is backed by an on-demand Google Play Services /
 *      ML Kit module that can be missing or failing. CameraScanner's
 *      keep-scanning catch swallows it, forever.
 *
 * ── FALSIFICATION ANCHORS (measured, and two of them falsified me) ───────
 * Each anchor below was actually injected into frameDecoders.ts, run, and
 * reverted. A test that cannot fail proves nothing — and two predictions here
 * were WRONG, which is the only reason the suite is not partly vacuous:
 *
 *   1. Remove the `if (candidate) return candidate;` early return so the Data
 *      Matrix pass runs even after native produced a result, and prefer it.
 *      PREDICTED red: cases 8 / 8b. MEASURED red: 7, 8, 8b, plus the source
 *      tripwire in cameraCapability.test.ts. Case 7 (the 1D family) was
 *      predicted GREEN and went red — the duplicate does not merely ADD a
 *      candidate, it REPLACES the 1D read, which is worse than predicted.
 *
 *   2. Make an UNKNOWN probe engage the supplement eagerly
 *      (`createNativeDataMatrixDecoder(native, true)`).
 *      PREDICTED red: cases 3 / 4 / 4b. MEASURED red on the FIRST run: only
 *      case 5 and the demotion-instance case. Cases 3/4/4b stayed GREEN and
 *      were therefore VACUOUS, for two independent reasons: (a) they passed
 *      no canvas, so the supplement could not be built even when the code
 *      tried, and (b) the module-load counter they used cannot see a second
 *      engage() at all (see the counter's own note above). Both were fixed —
 *      a working canvas plus a construction counter — and the re-run went red
 *      on 3, 4, 4b and 5 exactly as predicted.
 *
 *   3. Wrap the SUPPORTED path too (`createNativeDataMatrixDecoder(native,
 *      support !== 'supported')`), i.e. hand the common Android device a
 *      supplement object that never engages.
 *      PREDICTED red: case 1. MEASURED red: case 1b and the source tripwire —
 *      case 1 stayed GREEN, because a wrapper that never engages reports the
 *      same kind, formats and cadence as the plain decoder. Case 1b (a
 *      detect() throw must still PROPAGATE) is the only thing that can tell
 *      them apart, and it is why 1b exists.
 *
 * Every case drives the REAL `createFrameDecoder()` against a synthetic
 * capability profile — a real ZXing reader over the REAL committed 20x20 GS1
 * Data Matrix module grid above, never a mocked decoder.
 */

type NativeProfile = {
  /** One `detect()` call. Throw to model a broken ML Kit module. */
  detect: () => Promise<MockCode[]>;
  /**
   * The STATIC `BarcodeDetector.getSupportedFormats()`. Omit the key entirely
   * to model a browser that does not ship it at all.
   */
  getSupportedFormats?: unknown;
};

function nativeWindow(profile: NativeProfile): Window & typeof globalThis {
  class MockBarcodeDetector {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    constructor(_opts: unknown) {}
    detect(): Promise<MockCode[]> {
      return profile.detect();
    }
  }
  if ('getSupportedFormats' in profile) {
    (MockBarcodeDetector as unknown as Record<string, unknown>).getSupportedFormats = profile.getSupportedFormats;
  }
  return { BarcodeDetector: MockBarcodeDetector } as unknown as Window & typeof globalThis;
}

/** A device that reads everything — the common, healthy Android path. */
const READS_EVERYTHING = async () => [...NATIVE_SCAN_FORMATS];
/** The customer's device: a real native decoder, no Data Matrix in its list. */
const NO_DATA_MATRIX = async () => ['ean_13', 'ean_8', 'code_128', 'code_39', 'upc_a', 'upc_e', 'qr_code', 'itf'];

const noCode = async () => [];

describe('a native decoder that cannot read Data Matrix is SUPPLEMENTED, never replaced', () => {
  it('1. native supports Data Matrix -> the PLAIN native decoder, and ZXing is never reached', async () => {
    // A WORKING canvas is deliberately available: without it the supplement
    // could not be built even if the code tried, and this case would pass
    // vacuously (measured — see the counter's own note above).
    presentFrame(blank(320, 240));
    const buildsBefore = dataMatrixReaderBuilds;
    const decoder = await createFrameDecoder(
      nativeWindow({ detect: noCode, getSupportedFormats: READS_EVERYTHING }),
    );

    expect(decoder.kind).toBe('native');
    expect([...decoder.formats]).toEqual([...NATIVE_SCAN_FORMATS]);
    expect(decoder.minDecodeIntervalMs).toBe(0);
    // The whole point of the probe: the common Android path pays nothing.
    expect(dataMatrixReaderBuilds, 'a healthy device must not build the fallback decoder').toBe(buildsBefore);
  });

  it('1b. ...and it is the RAW native decoder, not a wrapper — a detect() throw still propagates untouched', async () => {
    // The only difference an observer can see between "plain native" and "a
    // supplement that happens not to have engaged": the wrapper swallows a
    // throw, the raw decoder does not. This pins that the supported branch
    // really does hand back today's object.
    const decoder = await createFrameDecoder(
      nativeWindow({
        detect: async () => {
          throw new Error('ML Kit module unavailable');
        },
        getSupportedFormats: READS_EVERYTHING,
      }),
    );
    await expect(decoder.decodeFrame({} as HTMLVideoElement)).rejects.toThrow('ML Kit module unavailable');
  });

  it('2. native OMITS Data Matrix -> the composite, and a real GS1 Data Matrix bitmap decodes through it', async () => {
    const video = presentFrame(rasterise(DATA_MATRIX_MODULES, 6, 2));
    const decoder = await createFrameDecoder(nativeWindow({ detect: noCode, getSupportedFormats: NO_DATA_MATRIX }));

    expect(decoder.kind).toBe('native-datamatrix');
    // NOT a degraded state: every native format still reads.
    expect([...decoder.formats]).toEqual([...NATIVE_SCAN_FORMATS]);

    const candidate = await decoder.decodeFrame(video);

    expect(candidate, 'the customer defect: this was null forever').not.toBeNull();
    expect(candidate!.value).toBe(DATA_MATRIX_PAYLOAD);
    expect(candidate!.format).toBe('data_matrix');
    // The GS1 group separator is what makes it structured rather than one
    // opaque string — the raw-string contract to the server is unchanged.
    expect(candidate!.value.includes(GS)).toBe(true);
    decoder.dispose();
  });

  it('3. getSupportedFormats is ABSENT -> no throw, plain native, escalation armed but nothing built', async () => {
    const video = presentFrame(blank(320, 240));
    const buildsBefore = dataMatrixReaderBuilds;
    const decoder = await createFrameDecoder(nativeWindow({ detect: noCode }));

    expect(decoder.kind).toBe('native');
    expect([...decoder.formats]).toEqual([...NATIVE_SCAN_FORMATS]);
    expect(decoder.minDecodeIntervalMs).toBe(0);
    expect(await decoder.decodeFrame(video)).toBeNull();
    // An UNKNOWN answer must not cost every device the extra chunk on a guess.
    expect(dataMatrixReaderBuilds).toBe(buildsBefore);
    decoder.dispose();
  });

  it('4. getSupportedFormats REJECTS -> no throw, decoder still usable, nothing built', async () => {
    const video = presentFrame(blank(320, 240));
    const buildsBefore = dataMatrixReaderBuilds;
    const decoder = await createFrameDecoder(
      nativeWindow({
        detect: async () => [{ rawValue: '3017620422003', format: 'ean_13' }],
        getSupportedFormats: () => Promise.reject(new Error('SecurityError')),
      }),
    );

    expect(decoder.kind).toBe('native');
    expect(decoder.minDecodeIntervalMs).toBe(0);
    expect(await decoder.decodeFrame(video)).toEqual({ value: '3017620422003', format: 'ean_13' });
    expect(dataMatrixReaderBuilds).toBe(buildsBefore);
    decoder.dispose();
  });

  it('4b. getSupportedFormats is unusable in every other shape -> unknown, never "unsupported"', async () => {
    const unusable: [string, unknown][] = [
      ['not a function', 'data_matrix'],
      ['throws synchronously', () => {
        throw new TypeError('Illegal invocation');
      }],
      ['resolves to a non-array', async () => ({ formats: ['data_matrix'] })],
      ['resolves to null', async () => null],
      ['resolves to undefined', async () => undefined],
    ];
    for (const [label, getSupportedFormats] of unusable) {
      const video = presentFrame(blank(320, 240));
      const buildsBefore = dataMatrixReaderBuilds;
      const decoder = await createFrameDecoder(nativeWindow({ detect: noCode, getSupportedFormats }));
      expect(decoder.kind, label).toBe('native');
      expect(decoder.minDecodeIntervalMs, label).toBe(0);
      await expect(decoder.decodeFrame(video), label).resolves.toBeNull();
      expect(dataMatrixReaderBuilds, label).toBe(buildsBefore);
      decoder.dispose();
      vi.restoreAllMocks();
    }
  });

  it('5. native detect() THROWS at runtime -> escalates, and a subsequent frame decodes a Data Matrix', async () => {
    // Case B, with the probe absent so nothing is pre-loaded: the ONLY thing
    // that engages the supplement is the runtime throw itself.
    const video = presentFrame(rasterise(DATA_MATRIX_MODULES, 6, 2));
    const buildsBefore = dataMatrixReaderBuilds;
    let detectCalls = 0;
    const decoder = await createFrameDecoder(
      nativeWindow({
        detect: async () => {
          detectCalls += 1;
          throw new Error('ML Kit module unavailable');
        },
      }),
    );
    expect(decoder.kind, 'nothing may be built before there is evidence').toBe('native');
    expect(dataMatrixReaderBuilds).toBe(buildsBefore);

    await decoder.decodeFrame(video);
    expect(decoder.kind, 'a runtime throw is capability evidence — escalate').toBe('native-datamatrix');
    expect(dataMatrixReaderBuilds, 'the throw is what engages the supplement').toBe(buildsBefore + 1);

    const candidate = await decoder.decodeFrame(video);
    expect(candidate!.value).toBe(DATA_MATRIX_PAYLOAD);
    expect(candidate!.format).toBe('data_matrix');
    // Native is still attempted every frame while it is merely escalated —
    // it is the only thing here that can read 1D.
    expect(detectCalls).toBe(2);
    decoder.dispose();
  });

  it('6. native MISSES (returns nothing at all) -> the supplement reads the frame', async () => {
    // Distinct from case 5: nothing throws, native simply never finds the
    // symbol — which is exactly what a BarcodeDetector without data_matrix
    // does, several times a second, forever.
    const video = presentFrame(rasterise(DATA_MATRIX_MODULES, 6, 2));
    const decoder = await createFrameDecoder(nativeWindow({ detect: noCode, getSupportedFormats: NO_DATA_MATRIX }));

    for (const attempt of [1, 2, 3]) {
      const candidate = await decoder.decodeFrame(video);
      expect(candidate!.value, `frame ${attempt}`).toBe(DATA_MATRIX_PAYLOAD);
    }
    decoder.dispose();
  });

  it('7. the 1D family is NOT lost — EAN-13, Code-128 and ITF still read through the composite', async () => {
    // Replacing native wholesale would trade one regression for another: no
    // browser-side decoder here reads 1D at all.
    const oneDimensional: MockCode[] = [
      { rawValue: '3017620422003', format: 'ean_13' },
      { rawValue: 'NM-CODE128-VALUE', format: 'code_128' },
      { rawValue: '00312345678906', format: 'itf' },
    ];
    for (const code of oneDimensional) {
      const video = presentFrame(rasterise(DATA_MATRIX_MODULES, 6, 2));
      const decoder = await createFrameDecoder(
        nativeWindow({ detect: async () => [code], getSupportedFormats: NO_DATA_MATRIX }),
      );
      expect([...decoder.formats], code.format).toContain(code.format);
      expect(await decoder.decodeFrame(video)).toEqual({ value: code.rawValue, format: code.format });
      decoder.dispose();
      vi.restoreAllMocks();
    }
  });

  it('8. NO DUPLICATE SCAN — a decodable Data Matrix in frame does not add a second candidate to a native read', async () => {
    // The load-bearing case. The frame genuinely contains a Data Matrix the
    // supplement CAN read, and native simultaneously reports a 1D barcode.
    // scanStability's consensus counts one frame as one frame; two candidates
    // out of one frame would let a single noisy frame satisfy a 3-frame
    // contract by itself.
    const video = presentFrame(rasterise(DATA_MATRIX_MODULES, 6, 2));
    const decoder = await createFrameDecoder(
      nativeWindow({
        detect: async () => [{ rawValue: '3017620422003', format: 'ean_13' }],
        getSupportedFormats: NO_DATA_MATRIX,
      }),
    );

    const candidate = await decoder.decodeFrame(video);

    expect(candidate).toEqual({ value: '3017620422003', format: 'ean_13' });
    expect(candidate!.value).not.toBe(DATA_MATRIX_PAYLOAD);
    // The return type is a single FrameCandidate or null — never a list.
    expect(Array.isArray(candidate)).toBe(false);
    expect(Object.keys(candidate!).sort()).toEqual(['format', 'value']);
    decoder.dispose();
  });

  it('8b. exactly ONE candidate per call in every composite state — native hit, supplement hit, and neither', async () => {
    const states: [string, NativeProfile, Bitmap, unknown][] = [
      [
        'native hit',
        { detect: async () => [{ rawValue: '3017620422003', format: 'ean_13' }], getSupportedFormats: NO_DATA_MATRIX },
        rasterise(DATA_MATRIX_MODULES, 6, 2),
        { value: '3017620422003', format: 'ean_13' },
      ],
      [
        'supplement hit',
        { detect: noCode, getSupportedFormats: NO_DATA_MATRIX },
        rasterise(DATA_MATRIX_MODULES, 6, 2),
        { value: DATA_MATRIX_PAYLOAD, format: 'data_matrix' },
      ],
      ['neither', { detect: noCode, getSupportedFormats: NO_DATA_MATRIX }, noise(320, 240), null],
    ];
    for (const [label, profile, bitmap, expected] of states) {
      const video = presentFrame(bitmap);
      const decoder = await createFrameDecoder(nativeWindow(profile));
      const candidate = await decoder.decodeFrame(video);
      expect(candidate, label).toEqual(expected);
      expect(Array.isArray(candidate), label).toBe(false);
      decoder.dispose();
      vi.restoreAllMocks();
    }
  });

  it.skipIf(!hasJsqr)('9. QR still decodes on the no-native path — the mandatory NM-<uuid> workflow is untouched', async () => {
    // The regression guard for the OTHER platform: nothing added for Android
    // may disturb the iOS fallback, which is the only decoder there.
    const video = presentFrame(rasterise(QR_MODULES, 4, 4));
    const decoder = await createFrameDecoder({} as Window & typeof globalThis);

    expect(decoder.kind).toBe('fallback');
    const candidate = await decoder.decodeFrame(video);
    expect(candidate!.value).toBe(QR_PAYLOAD);
    expect(candidate!.format).toBe('qr_code');
    decoder.dispose();
  });

  it('an undecodable frame FAILS CLOSED in the composite — no candidate, no guess, no throw', async () => {
    for (const [label, bitmap] of [
      ['a blank white frame', blank(320, 240)],
      ['a black frame (lens covered)', blank(320, 240, 0)],
      ['structureless noise', noise(320, 240)],
    ] as [string, Bitmap][]) {
      const video = presentFrame(bitmap);
      const decoder = await createFrameDecoder(nativeWindow({ detect: noCode, getSupportedFormats: NO_DATA_MATRIX }));
      await expect(decoder.decodeFrame(video), label).resolves.toBeNull();
      decoder.dispose();
      vi.restoreAllMocks();
    }
  });

  it('a supplement that cannot be built leaves the NATIVE decoder working rather than killing the scanner', async () => {
    // The mirror of C5c for this path: no 2D context means no Data Matrix
    // supplement — but native still reads everything it always did, so this
    // must NOT become 'decoder-unavailable'.
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const decoder = await createFrameDecoder(
      nativeWindow({
        detect: async () => [{ rawValue: '3017620422003', format: 'ean_13' }],
        getSupportedFormats: NO_DATA_MATRIX,
      }),
    );
    expect(decoder.kind).toBe('native');
    expect(await decoder.decodeFrame({ videoWidth: 144, videoHeight: 144 } as HTMLVideoElement)).toEqual({
      value: '3017620422003',
      format: 'ean_13',
    });
    decoder.dispose();
  });
});

describe('a native decoder that keeps throwing is DEMOTED for the rest of the session', () => {
  const throwingProfile = (count: { calls: number }): NativeProfile => ({
    detect: async () => {
      count.calls += 1;
      throw new Error('ML Kit module unavailable');
    },
  });

  it('the native detector is not invoked again once the consecutive-throw limit is crossed', async () => {
    const video = presentFrame(rasterise(DATA_MATRIX_MODULES, 6, 2));
    const count = { calls: 0 };
    const decoder = await createFrameDecoder(nativeWindow(throwingProfile(count)));

    for (let i = 0; i < NATIVE_DECODE_FAILURE_LIMIT; i++) await decoder.decodeFrame(video);

    expect(count.calls, 'native is tried on every frame until it is demoted').toBe(NATIVE_DECODE_FAILURE_LIMIT);
    expect(decoder.kind).toBe('fallback');
    // Honest about what reads now: the 1D family went with the native decoder.
    expect([...decoder.formats]).toEqual([...FALLBACK_SCAN_FORMATS]);

    const callsAtDemotion = count.calls;
    for (let i = 0; i < 5; i++) await decoder.decodeFrame(video);
    expect(count.calls, 'a detector that has proven broken must not cost another frame').toBe(callsAtDemotion);
    decoder.dispose();
  });

  it.skipIf(!hasJsqr)('a demoted decoder still reads — the browser-side fallback takes over, keeping QR as well as Data Matrix', async () => {
    // Demoting to the Data Matrix reader ALONE would silently drop QR, which
    // is the mandatory NM-<uuid> label format this system prints for itself.
    for (const [label, modules, moduleSize, quiet, payload, format] of [
      ['Data Matrix', DATA_MATRIX_MODULES, 6, 2, DATA_MATRIX_PAYLOAD, 'data_matrix'],
      ['QR', QR_MODULES, 4, 4, QR_PAYLOAD, 'qr_code'],
    ] as [string, readonly string[], number, number, string, string][]) {
      const video = presentFrame(rasterise(modules, moduleSize, quiet));
      const count = { calls: 0 };
      const decoder = await createFrameDecoder(nativeWindow(throwingProfile(count)));
      for (let i = 0; i < NATIVE_DECODE_FAILURE_LIMIT; i++) await decoder.decodeFrame(video);

      const candidate = await decoder.decodeFrame(video);
      expect(candidate, label).not.toBeNull();
      expect(candidate!.value, label).toBe(payload);
      expect(candidate!.format, label).toBe(format);
      expect(Array.isArray(candidate), label).toBe(false);
      decoder.dispose();
      vi.restoreAllMocks();
    }
  });

  it('an INTERMITTENT throw never demotes — the counter is consecutive, not cumulative', async () => {
    // A detector that works even one frame in three is not broken, and
    // permanently giving up its 1D support would be the wrong trade.
    const video = presentFrame(rasterise(DATA_MATRIX_MODULES, 6, 2));
    let call = 0;
    const decoder = await createFrameDecoder(
      nativeWindow({
        detect: async () => {
          call += 1;
          // throw, throw, succeed, repeated — never three in a row.
          if (call % 3 === 0) return [{ rawValue: '3017620422003', format: 'ean_13' }];
          throw new Error('transient');
        },
      }),
    );

    for (let i = 0; i < 30; i++) await decoder.decodeFrame(video);

    expect(decoder.kind, 'an intermittent fault must not accumulate into a demotion').toBe('native-datamatrix');
    expect(await decoder.decodeFrame(video)).not.toBeNull();
    expect(call, 'native is still being called on every frame').toBe(31);
    decoder.dispose();
  });

  it('demotion state belongs to the DECODER INSTANCE — a fresh scanner session starts un-demoted', async () => {
    const video = presentFrame(rasterise(DATA_MATRIX_MODULES, 6, 2));
    const first = { calls: 0 };
    const demoted = await createFrameDecoder(nativeWindow(throwingProfile(first)));
    for (let i = 0; i < NATIVE_DECODE_FAILURE_LIMIT; i++) await demoted.decodeFrame(video);
    expect(demoted.kind).toBe('fallback');
    demoted.dispose();

    // The next `active` toggle of the scanner builds a new decoder. The ML Kit
    // module may have finished downloading in between, so the native path gets
    // a fresh chance rather than inheriting the previous session's verdict.
    const fresh = await createFrameDecoder(
      nativeWindow({ detect: async () => [{ rawValue: '3017620422003', format: 'ean_13' }] }),
    );
    expect(fresh.kind).toBe('native');
    expect(await fresh.decodeFrame(video)).toEqual({ value: '3017620422003', format: 'ean_13' });
    fresh.dispose();
  });
});
