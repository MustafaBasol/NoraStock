// Ported from NoraMedi server/src/utils/ooxmlArchiveGuard.ts @35fe2b53 — unchanged logic (zip-bomb/OOXML pre-parse guard).
/**
 * ooxmlArchiveGuard.ts — NORA-SEC-APPSEC-005 (NORA-SEC-001 F-16): pre-parse safety gate for .xlsx (OOXML) uploads.
 *
 * Every spreadsheet library this server uses (ExcelJS via JSZip, SheetJS) inflates EVERY archive entry fully into memory before a
 * single row is visible to our code. Row/cell limits applied after `wb.xlsx.load()` therefore come too late: a 5 MB upload whose
 * entries inflate to gigabytes (a "zip bomb"), or whose sheet XML holds millions of cells, exhausts the process first.
 *
 * This module decides BEFORE any library sees the bytes, with bounded memory and bounded CPU:
 *   1. archive signature + End-Of-Central-Directory (ZIP64 aware) + central-directory walk — entry count, declared sizes, per-entry
 *      compression ratio, total declared size, encryption / unsupported methods, unsafe or duplicate names;
 *   2. OOXML shape — `[Content_Types].xml` + `xl/workbook.xml` present, worksheet count;
 *   3. a STREAMING inflate of every entry that counts the real output and discards it (a 16 KiB working window per chunk). An
 *      entry whose real size exceeds its declared size (a lying header), the per-entry cap or the running total is aborted the
 *      moment the limit is crossed, so the guard itself can never be bombed;
 *   4. while inflating worksheet / shared-string XML, a tokenizer counts `<row>`, `<c>` and `<si>` element starts and reads the
 *      `<dimension ref=...>` of each sheet — real, pre-parse row / cell / shared-string bounds.
 *
 * Errors are a closed code set (`SpreadsheetArchiveRejectedError.code`) and NEVER carry file content, entry names or cell values.
 * The guard does not replace the importers' own row limits (e.g. MAX_IMPORT_ROWS) — it is the outer bound that makes reaching them safe.
 */
import zlib from 'node:zlib';

export type SpreadsheetArchiveRejectCode =
  | 'ARCHIVE_TOO_LARGE'
  | 'NOT_ZIP'
  | 'ZIP_MALFORMED'
  | 'ZIP_MULTI_DISK'
  | 'ZIP_ENCRYPTED'
  | 'ZIP_UNSUPPORTED_METHOD'
  | 'ZIP_TOO_MANY_ENTRIES'
  | 'ZIP_UNSAFE_ENTRY_NAME'
  | 'ZIP_DUPLICATE_ENTRY'
  | 'ZIP_ENTRY_TOO_LARGE'
  | 'ZIP_TOTAL_TOO_LARGE'
  | 'ZIP_RATIO_EXCEEDED'
  | 'ZIP_SIZE_MISMATCH'
  | 'NOT_OOXML_SPREADSHEET'
  | 'TOO_MANY_WORKSHEETS'
  | 'SHEET_DIMENSION_EXCEEDED'
  | 'TOO_MANY_ROWS'
  | 'TOO_MANY_CELLS'
  | 'TOO_MANY_SHARED_STRINGS';

/** Codes that mean "too big" (HTTP 413) rather than "malformed / not allowed" (HTTP 400). */
const SIZE_CODES = new Set<SpreadsheetArchiveRejectCode>([
  'ARCHIVE_TOO_LARGE',
  'ZIP_TOO_MANY_ENTRIES',
  'ZIP_ENTRY_TOO_LARGE',
  'ZIP_TOTAL_TOO_LARGE',
  'ZIP_RATIO_EXCEEDED',
  'TOO_MANY_WORKSHEETS',
  'SHEET_DIMENSION_EXCEEDED',
  'TOO_MANY_ROWS',
  'TOO_MANY_CELLS',
  'TOO_MANY_SHARED_STRINGS',
]);

export class SpreadsheetArchiveRejectedError extends Error {
  readonly code: SpreadsheetArchiveRejectCode;
  readonly httpStatus: 400 | 413;
  /** Numbers only (observed/allowed); never file content. Safe to log. */
  readonly detail: string;
  constructor(code: SpreadsheetArchiveRejectCode, detail = '') {
    super(`Spreadsheet rejected: ${code}`);
    this.name = 'SpreadsheetArchiveRejectedError';
    this.code = code;
    this.detail = detail;
    this.httpStatus = SIZE_CODES.has(code) ? 413 : 400;
  }
}

export function isSpreadsheetArchiveRejectedError(err: unknown): err is SpreadsheetArchiveRejectedError {
  return err instanceof SpreadsheetArchiveRejectedError;
}

export interface OoxmlArchiveLimits {
  maxArchiveBytes: number;
  maxEntries: number;
  maxEntryUncompressedBytes: number;
  maxTotalUncompressedBytes: number;
  /** uncompressed / compressed, enforced only for entries whose uncompressed size is >= ratioFloorBytes. */
  maxCompressionRatio: number;
  ratioFloorBytes: number;
  maxWorksheets: number;
  maxRowsPerSheet: number;
  maxColumnsPerSheet: number;
  maxCellsPerSheet: number;
  maxTotalCells: number;
  maxSharedStrings: number;
}

/**
 * Clinic-facing imports (patients, users, inventory, price lists). The importers accept 5 MB and at most MAX_IMPORT_ROWS (500) data
 * rows; these bounds sit well above that so the importers' own friendly "too many rows" answer stays reachable, while the absolute
 * memory a request can make the parser allocate is capped (~64 MiB of XML).
 */
export const CLINIC_IMPORT_ARCHIVE_LIMITS: Readonly<OoxmlArchiveLimits> = Object.freeze({
  maxArchiveBytes: 5 * 1024 * 1024,
  maxEntries: 512,
  maxEntryUncompressedBytes: 48 * 1024 * 1024,
  maxTotalUncompressedBytes: 64 * 1024 * 1024,
  maxCompressionRatio: 200,
  ratioFloorBytes: 1024 * 1024,
  maxWorksheets: 32,
  maxRowsPerSheet: 20_000,
  maxColumnsPerSheet: 256,
  maxCellsPerSheet: 1_000_000,
  maxTotalCells: 1_500_000,
  maxSharedStrings: 1_000_000,
});

/**
 * Platform Admin data migration (32 MB uploads). Mirrors the BIFF8 reader's documented limits (biff8Reader.limits.ts) so .xls and
 * .xlsx sources are bounded the same way.
 */
export const MIGRATION_ARCHIVE_LIMITS: Readonly<OoxmlArchiveLimits> = Object.freeze({
  maxArchiveBytes: 32 * 1024 * 1024,
  maxEntries: 4_096,
  maxEntryUncompressedBytes: 512 * 1024 * 1024,
  maxTotalUncompressedBytes: 768 * 1024 * 1024,
  maxCompressionRatio: 200,
  ratioFloorBytes: 4 * 1024 * 1024,
  maxWorksheets: 64,
  maxRowsPerSheet: 200_000,
  maxColumnsPerSheet: 1_024,
  maxCellsPerSheet: 5_000_000,
  maxTotalCells: 5_000_000,
  maxSharedStrings: 2_000_000,
});

export interface OoxmlArchiveReport {
  entries: number;
  compressedBytes: number;
  uncompressedBytes: number;
  maxObservedRatio: number;
  worksheets: number;
  rows: number;
  cells: number;
  sharedStrings: number;
  zip64: boolean;
}

// ─── ZIP structure constants ──────────────────────────────────────────────────
const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const EOCD_MIN = 22;
const MAX_COMMENT = 0xffff;
const MAX_NAME_BYTES = 1_024;

interface CentralEntry {
  name: string;
  flags: number;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

const reject = (code: SpreadsheetArchiveRejectCode, detail = ''): never => {
  throw new SpreadsheetArchiveRejectedError(code, detail);
};

function u64(buf: Buffer, off: number): number {
  if (off + 8 > buf.length) reject('ZIP_MALFORMED', 'u64-oob');
  const v = buf.readBigUInt64LE(off);
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) reject('ZIP_MALFORMED', 'u64-overflow');
  return Number(v);
}

/** Returns true when the buffer starts like a ZIP archive (the only container an .xlsx can be). */
export function looksLikeZipArchive(buffer: Buffer): boolean {
  return buffer.length >= 4 && buffer.readUInt32LE(0) === SIG_LOCAL;
}

function findEocd(buf: Buffer): number {
  const lowest = Math.max(0, buf.length - EOCD_MIN - MAX_COMMENT);
  for (let i = buf.length - EOCD_MIN; i >= lowest; i -= 1) {
    if (buf.readUInt32LE(i) === SIG_EOCD) {
      // The comment length must reach exactly the end of the file; otherwise this is a signature inside data.
      const commentLength = buf.readUInt16LE(i + 20);
      if (i + EOCD_MIN + commentLength === buf.length) return i;
    }
  }
  return reject('ZIP_MALFORMED', 'no-eocd');
}

function readDirectory(buf: Buffer, limits: OoxmlArchiveLimits): { entries: CentralEntry[]; cdOffset: number; zip64: boolean } {
  const eocd = findEocd(buf);
  const diskNumber = buf.readUInt16LE(eocd + 4);
  const cdDisk = buf.readUInt16LE(eocd + 6);
  let declaredEntries = buf.readUInt16LE(eocd + 10);
  let cdSize = buf.readUInt32LE(eocd + 12);
  let cdOffset = buf.readUInt32LE(eocd + 16);
  let zip64 = false;
  if (declaredEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const locator = eocd - 20;
    if (locator < 0 || buf.readUInt32LE(locator) !== SIG_ZIP64_LOCATOR) reject('ZIP_MALFORMED', 'zip64-locator');
    if (buf.readUInt32LE(locator + 4) !== 0 || buf.readUInt32LE(locator + 16) > 1) reject('ZIP_MULTI_DISK');
    const record = u64(buf, locator + 8);
    if (record + 56 > locator || buf.readUInt32LE(record) !== SIG_ZIP64_EOCD) reject('ZIP_MALFORMED', 'zip64-eocd');
    if (buf.readUInt32LE(record + 16) !== 0 || buf.readUInt32LE(record + 20) !== 0) reject('ZIP_MULTI_DISK');
    declaredEntries = u64(buf, record + 32);
    cdSize = u64(buf, record + 40);
    cdOffset = u64(buf, record + 48);
    zip64 = true;
  } else if (diskNumber !== 0 || cdDisk !== 0) {
    reject('ZIP_MULTI_DISK');
  }
  if (declaredEntries === 0) reject('NOT_OOXML_SPREADSHEET', 'empty-archive');
  if (declaredEntries > limits.maxEntries) reject('ZIP_TOO_MANY_ENTRIES', `declared=${declaredEntries} allowed=${limits.maxEntries}`);
  // The central directory must end before the (ZIP64) end-of-central-directory record that describes it.
  if (cdOffset + cdSize > eocd) reject('ZIP_MALFORMED', 'cd-bounds');

  const entries: CentralEntry[] = [];
  const seen = new Set<string>();
  let p = cdOffset;
  const cdEnd = cdOffset + cdSize;
  while (p < cdEnd) {
    if (entries.length >= limits.maxEntries) reject('ZIP_TOO_MANY_ENTRIES', `observed>${limits.maxEntries}`);
    if (p + 46 > cdEnd || buf.readUInt32LE(p) !== SIG_CENTRAL) reject('ZIP_MALFORMED', 'cd-entry');
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    let compressedSize = buf.readUInt32LE(p + 20);
    let uncompressedSize = buf.readUInt32LE(p + 24);
    const nameLength = buf.readUInt16LE(p + 28);
    const extraLength = buf.readUInt16LE(p + 30);
    const commentLength = buf.readUInt16LE(p + 32);
    const diskStart = buf.readUInt16LE(p + 34);
    let localHeaderOffset = buf.readUInt32LE(p + 42);
    const nameStart = p + 46;
    const next = nameStart + nameLength + extraLength + commentLength;
    if (next > cdEnd) reject('ZIP_MALFORMED', 'cd-entry-bounds');
    if (nameLength === 0 || nameLength > MAX_NAME_BYTES) reject('ZIP_UNSAFE_ENTRY_NAME', 'name-length');
    if (diskStart !== 0 && diskStart !== 0xffff) reject('ZIP_MULTI_DISK');

    // ZIP64 extended information extra field: present values replace the 0xFFFFFFFF placeholders, in this fixed order.
    if (compressedSize === 0xffffffff || uncompressedSize === 0xffffffff || localHeaderOffset === 0xffffffff) {
      let e = nameStart + nameLength;
      const extraEnd = e + extraLength;
      let found = false;
      while (e + 4 <= extraEnd) {
        const id = buf.readUInt16LE(e);
        const size = buf.readUInt16LE(e + 2);
        if (e + 4 + size > extraEnd) break;
        if (id === 0x0001) {
          let q = e + 4;
          const end = q + size;
          if (uncompressedSize === 0xffffffff) { if (q + 8 > end) reject('ZIP_MALFORMED', 'zip64-extra'); uncompressedSize = u64(buf, q); q += 8; }
          if (compressedSize === 0xffffffff) { if (q + 8 > end) reject('ZIP_MALFORMED', 'zip64-extra'); compressedSize = u64(buf, q); q += 8; }
          if (localHeaderOffset === 0xffffffff) { if (q + 8 > end) reject('ZIP_MALFORMED', 'zip64-extra'); localHeaderOffset = u64(buf, q); q += 8; }
          found = true;
          break;
        }
        e += 4 + size;
      }
      if (!found) reject('ZIP_MALFORMED', 'zip64-extra-missing');
      zip64 = true;
    }

    // Names: OOXML part names are UTF-8 (bit 11) or ASCII; latin1 decoding of the raw bytes keeps the check byte-exact either way.
    const name = buf.toString('latin1', nameStart, nameStart + nameLength);
    if (name.startsWith('/') || name.includes('\\') || name.includes('\0') || /(^|\/)\.\.(\/|$)/.test(name) || /^[A-Za-z]:/.test(name)) {
      reject('ZIP_UNSAFE_ENTRY_NAME');
    }
    // Two entries with the same (case-folded) name are a parser-differential vector: libraries disagree which one wins.
    const folded = name.toLowerCase();
    if (seen.has(folded)) reject('ZIP_DUPLICATE_ENTRY');
    seen.add(folded);

    if (flags & 0x0001 || flags & 0x0040) reject('ZIP_ENCRYPTED');
    if (method !== 0 && method !== 8) reject('ZIP_UNSUPPORTED_METHOD', `method=${method}`);
    entries.push({ name, flags, method, compressedSize, uncompressedSize, localHeaderOffset });
    p = next;
  }
  if (entries.length !== declaredEntries) reject('ZIP_MALFORMED', `entries observed=${entries.length} declared=${declaredEntries}`);
  return { entries, cdOffset, zip64 };
}

// ─── Streaming XML token counting ─────────────────────────────────────────────
const ROW_RE = /<(?:[A-Za-z_][\w.-]{0,15}:)?row[\s>/]/g;
const CELL_RE = /<(?:[A-Za-z_][\w.-]{0,15}:)?c[\s>/]/g;
const SI_RE = /<(?:[A-Za-z_][\w.-]{0,15}:)?si[\s>/]/g;
const DIMENSION_RE = /<(?:[A-Za-z_][\w.-]{0,15}:)?dimension\s+ref\s*=\s*["']\$?([A-Za-z]{1,3})\$?(\d{1,7})(?::\$?([A-Za-z]{1,3})\$?(\d{1,7}))?["']/;
const CARRY = 40;
const DIMENSION_SCAN_BYTES = 64 * 1024;

/** Counts element starts across chunk boundaries without double counting (see countIn). */
class XmlTokenCounter {
  private tail = '';
  rows = 0;
  cells = 0;
  sharedStrings = 0;
  private head = '';
  constructor(private readonly kind: 'sheet' | 'sst') {}

  private countIn(text: string, re: RegExp): number {
    // A match lying entirely inside the carried tail was counted with the previous chunk; one that straddles it was not.
    let n = 0;
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      if (m.index + m[0].length > this.tail.length) n += 1;
    }
    return n;
  }

  push(chunk: Buffer): void {
    const text = this.tail + chunk.toString('latin1');
    if (this.kind === 'sheet') {
      this.rows += this.countIn(text, ROW_RE);
      this.cells += this.countIn(text, CELL_RE);
      if (this.head.length < DIMENSION_SCAN_BYTES) this.head += text.slice(this.tail.length, this.tail.length + DIMENSION_SCAN_BYTES - this.head.length);
    } else {
      this.sharedStrings += this.countIn(text, SI_RE);
    }
    this.tail = text.slice(-CARRY);
  }

  dimension(): { rows: number; columns: number } | null {
    const m = DIMENSION_RE.exec(this.head);
    if (!m) return null;
    const col = (letters: string) => letters.toUpperCase().split('').reduce((acc, ch) => acc * 26 + (ch.charCodeAt(0) - 64), 0);
    const r1 = parseInt(m[2], 10);
    const c1 = col(m[1]);
    const r2 = m[4] ? parseInt(m[4], 10) : r1;
    const c2 = m[3] ? col(m[3]) : c1;
    return { rows: Math.abs(r2 - r1) + 1, columns: Math.abs(c2 - c1) + 1 };
  }
}

const isWorksheetPart = (name: string) => /^xl\/worksheets\/[^/]+\.xml$/i.test(name);
const isSharedStringsPart = (name: string) => /^xl\/sharedStrings\.xml$/i.test(name);

function inflateCounting(
  data: Buffer,
  entry: CentralEntry,
  limits: OoxmlArchiveLimits,
  totalSoFar: number,
  counter: XmlTokenCounter | null,
): Promise<number> {
  const entryCap = Math.min(entry.uncompressedSize, limits.maxEntryUncompressedBytes);
  if (entry.method === 0) {
    if (data.length !== entry.uncompressedSize) reject('ZIP_SIZE_MISMATCH', 'stored');
    if (counter) for (let i = 0; i < data.length; i += 16 * 1024) counter.push(data.subarray(i, i + 16 * 1024));
    return Promise.resolve(data.length);
  }
  return new Promise<number>((resolve, rejectPromise) => {
    let produced = 0;
    let settled = false;
    const inflater = zlib.createInflateRaw({ chunkSize: 16 * 1024 });
    const fail = (err: SpreadsheetArchiveRejectedError) => {
      if (settled) return;
      settled = true;
      inflater.removeAllListeners('data');
      inflater.destroy();
      rejectPromise(err);
    };
    inflater.on('data', (chunk: Buffer) => {
      produced += chunk.length;
      // Abort the instant the real output crosses ANY bound — memory stays at one chunk no matter what the archive claims.
      if (produced > entryCap) {
        fail(
          produced > limits.maxEntryUncompressedBytes
            ? new SpreadsheetArchiveRejectedError('ZIP_ENTRY_TOO_LARGE', `allowed=${limits.maxEntryUncompressedBytes}`)
            : new SpreadsheetArchiveRejectedError('ZIP_SIZE_MISMATCH', 'inflated-beyond-declared'),
        );
        return;
      }
      if (totalSoFar + produced > limits.maxTotalUncompressedBytes) {
        fail(new SpreadsheetArchiveRejectedError('ZIP_TOTAL_TOO_LARGE', `allowed=${limits.maxTotalUncompressedBytes}`));
        return;
      }
      if (counter) {
        try {
          counter.push(chunk);
        } catch (err) {
          fail(err as SpreadsheetArchiveRejectedError);
        }
      }
    });
    inflater.on('error', () => fail(new SpreadsheetArchiveRejectedError('ZIP_MALFORMED', 'inflate')));
    inflater.on('end', () => {
      if (settled) return;
      settled = true;
      if (produced !== entry.uncompressedSize) {
        rejectPromise(new SpreadsheetArchiveRejectedError('ZIP_SIZE_MISMATCH', 'inflated-below-declared'));
        return;
      }
      resolve(produced);
    });
    inflater.end(data);
  });
}

/**
 * Inspects an .xlsx buffer and returns its bounded statistics, or throws SpreadsheetArchiveRejectedError. Never inflates more than
 * `limits.maxTotalUncompressedBytes` in total and never holds more than one inflate chunk of an entry in memory.
 */
export async function inspectOoxmlArchive(buffer: Buffer, limits: Readonly<OoxmlArchiveLimits>): Promise<OoxmlArchiveReport> {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) reject('NOT_ZIP', 'empty');
  if (buffer.length > limits.maxArchiveBytes) reject('ARCHIVE_TOO_LARGE', `observed=${buffer.length} allowed=${limits.maxArchiveBytes}`);
  if (buffer.length < EOCD_MIN + 30 || !looksLikeZipArchive(buffer)) reject('NOT_ZIP');

  const { entries, cdOffset, zip64 } = readDirectory(buffer, limits);

  // Declared-size pass first: cheap rejection of the obvious bombs before a single byte is inflated.
  let declaredTotal = 0;
  let maxObservedRatio = 0;
  let worksheets = 0;
  let hasContentTypes = false;
  let hasWorkbook = false;
  for (const entry of entries) {
    if (entry.uncompressedSize > limits.maxEntryUncompressedBytes) {
      reject('ZIP_ENTRY_TOO_LARGE', `declared=${entry.uncompressedSize} allowed=${limits.maxEntryUncompressedBytes}`);
    }
    declaredTotal += entry.uncompressedSize;
    if (declaredTotal > limits.maxTotalUncompressedBytes) reject('ZIP_TOTAL_TOO_LARGE', `allowed=${limits.maxTotalUncompressedBytes}`);
    if (entry.method === 8 && entry.uncompressedSize >= limits.ratioFloorBytes) {
      const ratio = entry.compressedSize > 0 ? entry.uncompressedSize / entry.compressedSize : Number.POSITIVE_INFINITY;
      maxObservedRatio = Math.max(maxObservedRatio, ratio);
      if (ratio > limits.maxCompressionRatio) reject('ZIP_RATIO_EXCEEDED', `allowed=${limits.maxCompressionRatio}`);
    }
    if (entry.localHeaderOffset + 30 > cdOffset) reject('ZIP_MALFORMED', 'local-offset');
    if (entry.name === '[Content_Types].xml') hasContentTypes = true;
    if (entry.name.toLowerCase() === 'xl/workbook.xml') hasWorkbook = true;
    if (isWorksheetPart(entry.name)) worksheets += 1;
  }
  if (!hasContentTypes || !hasWorkbook) reject('NOT_OOXML_SPREADSHEET');
  if (worksheets === 0) reject('NOT_OOXML_SPREADSHEET', 'no-worksheets');
  if (worksheets > limits.maxWorksheets) reject('TOO_MANY_WORKSHEETS', `observed=${worksheets} allowed=${limits.maxWorksheets}`);

  // Real-size pass: inflate (streaming, discarding) and count XML tokens. Declared sizes are verified, never trusted.
  let actualTotal = 0;
  let compressedTotal = 0;
  let totalRows = 0;
  let totalCells = 0;
  let sharedStrings = 0;
  for (const entry of entries) {
    const lh = entry.localHeaderOffset;
    if (buffer.readUInt32LE(lh) !== SIG_LOCAL) reject('ZIP_MALFORMED', 'local-signature');
    const localFlags = buffer.readUInt16LE(lh + 6);
    const localMethod = buffer.readUInt16LE(lh + 8);
    if (localFlags & 0x0001 || localFlags & 0x0040) reject('ZIP_ENCRYPTED');
    if (localMethod !== entry.method) reject('ZIP_MALFORMED', 'method-mismatch');
    const dataStart = lh + 30 + buffer.readUInt16LE(lh + 26) + buffer.readUInt16LE(lh + 28);
    const dataEnd = dataStart + entry.compressedSize;
    if (dataEnd > cdOffset) reject('ZIP_MALFORMED', 'data-bounds');
    compressedTotal += entry.compressedSize;

    const counter = isWorksheetPart(entry.name) ? new XmlTokenCounter('sheet') : isSharedStringsPart(entry.name) ? new XmlTokenCounter('sst') : null;
    actualTotal += await inflateCounting(buffer.subarray(dataStart, dataEnd), entry, limits, actualTotal, counter);

    if (counter && isWorksheetPart(entry.name)) {
      const dim = counter.dimension();
      if (dim && (dim.rows > limits.maxRowsPerSheet || dim.columns > limits.maxColumnsPerSheet)) {
        reject('SHEET_DIMENSION_EXCEEDED', `rows=${dim.rows} cols=${dim.columns}`);
      }
      if (counter.rows > limits.maxRowsPerSheet) reject('TOO_MANY_ROWS', `observed=${counter.rows} allowed=${limits.maxRowsPerSheet}`);
      if (counter.cells > limits.maxCellsPerSheet) reject('TOO_MANY_CELLS', `observed=${counter.cells} allowed=${limits.maxCellsPerSheet}`);
      totalRows += counter.rows;
      totalCells += counter.cells;
      if (totalCells > limits.maxTotalCells) reject('TOO_MANY_CELLS', `observed=${totalCells} allowed=${limits.maxTotalCells}`);
    } else if (counter) {
      sharedStrings += counter.sharedStrings;
      if (sharedStrings > limits.maxSharedStrings) reject('TOO_MANY_SHARED_STRINGS', `allowed=${limits.maxSharedStrings}`);
    }
  }

  return {
    entries: entries.length,
    compressedBytes: compressedTotal,
    uncompressedBytes: actualTotal,
    maxObservedRatio: Number.isFinite(maxObservedRatio) ? Math.round(maxObservedRatio * 10) / 10 : -1,
    worksheets,
    rows: totalRows,
    cells: totalCells,
    sharedStrings,
    zip64,
  };
}

/** Throws SpreadsheetArchiveRejectedError unless the buffer is a bounded, well-formed .xlsx archive. */
export async function assertSafeOoxmlArchive(buffer: Buffer, limits: Readonly<OoxmlArchiveLimits>): Promise<void> {
  await inspectOoxmlArchive(buffer, limits);
}

/** User-facing (Turkish, matching the importers) message for a rejection. Contains no file content. */
export function spreadsheetRejectionMessage(err: SpreadsheetArchiveRejectedError): string {
  switch (err.code) {
    case 'ARCHIVE_TOO_LARGE':
      return 'Dosya boyutu sınırı aşıldı.';
    case 'TOO_MANY_ROWS':
    case 'SHEET_DIMENSION_EXCEEDED':
    case 'TOO_MANY_CELLS':
    case 'TOO_MANY_SHARED_STRINGS':
    case 'TOO_MANY_WORKSHEETS':
      return 'Dosya içe aktarma sınırlarını aşıyor (satır/hücre/sayfa sayısı). Dosyayı bölerek tekrar deneyin.';
    case 'ZIP_ENTRY_TOO_LARGE':
    case 'ZIP_TOTAL_TOO_LARGE':
    case 'ZIP_RATIO_EXCEEDED':
    case 'ZIP_TOO_MANY_ENTRIES':
      return 'Dosya içeriği güvenli işleme sınırlarını aşıyor.';
    case 'ZIP_ENCRYPTED':
      return 'Parola korumalı Excel dosyaları desteklenmiyor.';
    default:
      return 'Geçerli bir .xlsx dosyası değil veya dosya bozuk.';
  }
}
