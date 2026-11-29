// Ported from NoraMedi server/src/services/inventory/custodyLabelPdf.ts @35fe2b53 — qrcode-generator → qrcode (module matrix), brand norastock.
/**
 * custodyLabelPdf.ts — EPIC-05-TRACE-UNIT-001, printable parcel labels.
 *
 * Renders an A4 sheet of adhesive labels for physical tracked
 * InventoryCustodyRecord rows: a QR carrying the parcel's ALREADY-PERSISTED
 * `qrCode`, plus a small block of human-readable inventory metadata.
 *
 * ── THE HARD INVARIANT ───────────────────────────────────────────────────
 * THIS FILE IS PURE RENDERING. It takes rows the caller already read and
 * returns a Buffer. It imports no Prisma client and is given none, so it
 * CANNOT increase currentStock, write an InventoryTransaction, make an
 * InventoryBatch, make an InventoryCustodyRecord, mint an identifier, move
 * custody, or change a quantity — the "printing a label is not a stock
 * operation" rule is enforced by this module's shape, not by a reviewer
 * remembering it.
 *
 * A record exists whether or not a label was ever printed, and REPRINT means
 * "render the same persisted identifier again". There is no
 * regenerate-the-code path anywhere in this file: `qrCode` is an input.
 *
 * ── WHAT GOES IN THE MACHINE-READABLE PAYLOAD ────────────────────────────
 * EXACTLY the persisted `qrCode` string, and nothing else. No site id, no
 * organization id, no patient, no practitioner, no site name, no JSON
 * envelope, no URL. A printed label is photographed, left on a bench, and
 * carried between buildings; anything encoded into it is disclosed to whoever
 * holds it. The scan resolver already treats the code as an opaque literal
 * scoped to the CALLER's site (scanResolver.ts#resolveScan step 1), so an
 * identifier is all a scanner ever needs — and a leaked one is useless to
 * another tenant, because the lookup is by site and code together.
 *
 * Human-readable text is deliberately limited to NON-SENSITIVE inventory
 * metadata a warehouse operator needs to pick the right box off a shelf:
 * product name, lot number, serial number, expiry, quantity. No patient or
 * practitioner ever appears — a custody parcel can be linked to a patient
 * through a CONSUME event, and that linkage is exactly what
 * inventoryPermissions.ts#mayViewSubjectLinkage keeps away from warehouse
 * roles. It must not leak back in through a printed sheet.
 *
 * ── TYPEFACE: Noto Sans, NEVER a PDF built-in ────────────────────────────
 * EPIC-05-TRACE-UNIT-001-R1, production finding A. This module shipped using
 * PDFKit's built-in Helvetica/Courier, which are AFM fonts with WinAnsi
 * (CP1252) encoding. CP1252 covers Ü Ö Ç ü ö ç but has NO codepoint for
 * İ ı Ş ş Ğ ğ, so a Turkish product name printed as mojibake on the physical
 * label — silently, because PDFKit substitutes rather than throwing. The
 * repository already solved this once for treatment proposals and report
 * exports: it bundles Noto Sans (OFL-1.1) under ../../assets/fonts and every
 * other PDF writer registers it. This one now does too, from the SAME bundled
 * asset — never a host/OS font path, so local dev, CI and the production
 * container all render identical bytes.
 *
 * ── WHY pdfkit + qrcode ────────────────────────────────────────
 * pdfkit is already a project dependency (services/treatmentProposalPdf.ts,
 * services/reportExport/pdfBuilder.ts), so the PDF half adds nothing.
 * `qrcode` is the one new dependency: MIT, ZERO runtime
 * dependencies of its own, ships its own TypeScript declarations, and exposes
 * a module matrix (isDark(row, col)) rather than an image encoder — so the
 * modules are drawn as vector rectangles straight into the PDF at whatever
 * size the layout wants, with no raster resampling and no PNG round-trip.
 * The alternative, `qrcode`, pulls pngjs + yargs + dijkstrajs for a CLI this
 * server will never run. Hand-rolling was rejected: a QR encoder is
 * Reed-Solomon error correction plus mask evaluation, and a subtly wrong one
 * produces labels that look right and do not scan.
 */

import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import { fileURLToPath } from 'node:url';

// ── Typeface ────────────────────────────────────────────────────────────────

/**
 * The bundled Unicode faces, resolved relative to THIS module rather than to
 * a working directory or an OS font directory. Deterministic everywhere the
 * server runs: the files travel with the source tree.
 */
export const LABEL_FONT_FILES = {
  regular: fileURLToPath(new URL('../../assets/fonts/NotoSans-Regular.ttf', import.meta.url)),
  bold: fileURLToPath(new URL('../../assets/fonts/NotoSans-Bold.ttf', import.meta.url)),
} as const;

/** PDF-internal font names. Nothing outside this module needs them. */
const FONT = 'NotoSans';
const FONT_BOLD = 'NotoSans-Bold';

/**
 * Every non-ASCII letter the product's four UI locales (tr / en / fr / de)
 * can put on a label, deduplicated. Exported so the test suite asserts
 * coverage against the SAME list the renderer is documented to support,
 * rather than a copy that can drift.
 *
 * Turkish first, because it is the one that broke: CP1252 — the encoding of
 * PDFKit's built-in faces — has Ü Ö Ç but no İ ı Ş ş Ğ ğ at all.
 */
export const LABEL_REQUIRED_CHARACTERS = Array.from(
  new Set('İıŞşĞğÜüÖöÇçÂâÎîÛûÀÁÉÈÊËÄÑÓÚàáéèêëïîôöùûüÿœßäñóú'),
).join('');

// ── Geometry ────────────────────────────────────────────────────────────────

/** PDF user-space units per millimetre (72dpi / 25.4). */
const MM = 72 / 25.4;

/**
 * A4 3x8 grid — 24 labels per sheet at 63.5 x 33.9 mm, the most common
 * off-the-shelf European address-label pitch (Avery L7159 / 3423 and every
 * generic equivalent). Chosen so the first version prints correctly on stock
 * a site can already buy, rather than shipping a bespoke template nobody
 * has paper for.
 */
export const LABEL_SHEET = {
  pageWidth: 210 * MM,
  pageHeight: 297 * MM,
  marginX: 7 * MM,
  // (297 - 8 x 33.9) / 2 = 12.9mm. Derived, not rounded to 13: eight 33.9mm
  // rows plus two 13mm margins is 297.2mm, which overflows A4 by 0.2mm and
  // pushes the last row of every sheet off the page.
  marginY: 12.9 * MM,
  columns: 3,
  rows: 8,
  labelWidth: 63.5 * MM,
  labelHeight: 33.9 * MM,
  columnGap: 2.5 * MM,
  /** Inner padding inside one label so nothing prints into the die-cut edge. */
  padding: 2 * MM,
} as const;

export const LABELS_PER_PAGE = LABEL_SHEET.columns * LABEL_SHEET.rows;

/**
 * Height of the strip along the BOTTOM of the label that carries the
 * identifier in human-readable form.
 *
 * R1 made this strip span the label's FULL inner width instead of only the
 * QR's. The code used to be squeezed into the ~25mm under the symbol, where a
 * 39-character identifier had to be truncated to 26 characters with an
 * ellipsis — which quietly destroyed the one thing the text is FOR, namely
 * being typed into the manual-code fallback when the symbol is scuffed or
 * there is no camera. Running it the full width costs the QR only 0.6mm
 * (25.9mm -> 25.3mm, still ~0.87mm per module for a version-3 symbol, far
 * above what any handheld imager needs) and prints the whole code at a
 * readable size.
 */
const CODE_STRIP_HEIGHT = 4.6 * MM;

/** Never render the identifier smaller than this; wrap to a second line first. */
const MIN_CODE_FONT_SIZE = 3.6;
const MAX_CODE_FONT_SIZE = 5;

// ── Input ───────────────────────────────────────────────────────────────────

/**
 * One parcel to print. Every field is READ from persisted rows; this module
 * never derives an identifier and never has a default for `qrCode`.
 */
export type CustodyLabelInput = {
  /** The persisted InventoryCustodyRecord.qrCode. THE machine payload. */
  qrCode: string;
  itemName: string;
  /** InventoryItem.unit — the display unit for `quantity`. */
  unitLabel: string | null;
  quantity: number;
  lotNo: string | null;
  serialNo: string | null;
  expiryDate: Date | null;
};

export type CustodyLabelOptions = {
  /**
   * Rendered in the sheet footer so a reprint is distinguishable from the
   * original ON PAPER, without persisting any print metadata. Defaults to now.
   */
  printedAt?: Date;
};

// ── QR rendering ────────────────────────────────────────────────────────────

/**
 * Draws `payload` as a QR of exactly `size` units, top-left at (x, y).
 *
 * Error-correction level M (~15%) is the right trade for a small adhesive
 * label that will be smudged and peeled but is scanned from ~10cm: L is too
 * fragile once the surface is scuffed, and H would inflate the module count
 * (and therefore shrink each module below what a phone camera resolves at
 * this physical size) for redundancy that a 39-character identifier does not
 * need. Type number 0 lets the library pick the smallest version that fits.
 *
 * Modules are painted as filled rectangles with a deliberate half-unit
 * overdraw, because adjacent vector rects at fractional coordinates can
 * otherwise leave hairline white seams in some PDF rasterizers — which reads
 * to a scanner as a broken module.
 */
function drawQr(doc: PDFKit.PDFDocument, payload: string, x: number, y: number, size: number): void {
  // `qrcode`'s synchronous matrix API (NoraStock dependency) replaces NoraMedi's qrcode: same EC level M,
  // smallest version that fits, modules still drawn as vector rectangles.
  const qr = QRCode.create(payload, { errorCorrectionLevel: 'M' });

  const count = qr.modules.size;
  const moduleSize = size / count;

  doc.save();
  doc.fillColor('#000000');
  for (let row = 0; row < count; row += 1) {
    for (let col = 0; col < count; col += 1) {
      if (!qr.modules.get(row, col)) continue;
      doc.rect(
        x + col * moduleSize,
        y + row * moduleSize,
        moduleSize + 0.2,
        moduleSize + 0.2,
      );
    }
  }
  doc.fill();
  doc.restore();
}

// ── Text helpers ────────────────────────────────────────────────────────────

/** ISO date, timezone-free — a label is a physical object, not a timestamp. */
function formatExpiry(date: Date | null): string | null {
  if (!date) return null;
  const iso = date.toISOString();
  return iso.slice(0, 10);
}

/**
 * Trims `value` to whatever fits `maxWidth` at the font and size CURRENTLY
 * selected on `doc`, appending an ellipsis when it had to cut.
 *
 * R1 replaced a fixed character count with a real measurement. A character
 * budget is only correct for one typeface at one size: "İmplant Komponenti
 * Vidası" and "MMMMMMMMMMMMMMMMMM" are the same 18 characters and nowhere
 * near the same width in a proportional face, so a budget tuned for one
 * either wrapped the other over the QR or wasted half the cell. Measuring
 * means the truncation is visible and deliberate at every width.
 */
function fitText(doc: PDFKit.PDFDocument, value: string, maxWidth: number): string {
  if (doc.widthOfString(value) <= maxWidth) return value;
  let cut = value.length;
  while (cut > 0 && doc.widthOfString(`${value.slice(0, cut)}…`) > maxWidth) cut -= 1;
  return cut > 0 ? `${value.slice(0, cut)}…` : '';
}

/**
 * Greedy word wrap into at most `maxLines` lines at the doc's current font,
 * with the last line ellipsized if the text still does not fit. A word longer
 * than the column (a part number, say) is broken mid-word rather than allowed
 * to run past the die-cut edge.
 */
function wrapText(doc: PDFKit.PDFDocument, value: string, maxWidth: number, maxLines: number): string[] {
  const words = value.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];

  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (doc.widthOfString(candidate) <= maxWidth) {
      current = candidate;
      continue;
    }
    if (current) lines.push(current);
    if (lines.length === maxLines) return finishWrap(doc, lines, maxLines, `${current} ${word}`, maxWidth);
    current = doc.widthOfString(word) <= maxWidth ? word : fitText(doc, word, maxWidth);
  }
  if (current) lines.push(current);
  return lines.slice(0, maxLines);
}

/** The overflow half of wrapText: re-ellipsize the last line it kept. */
function finishWrap(
  doc: PDFKit.PDFDocument,
  lines: string[],
  maxLines: number,
  overflow: string,
  maxWidth: number,
): string[] {
  const kept = lines.slice(0, maxLines);
  const last = kept.length - 1;
  if (last >= 0 && overflow) kept[last] = fitText(doc, `${kept[last]}…`, maxWidth);
  return kept;
}

/**
 * Quantity, trimmed of a pointless `.0`. Stock is a Float column, so a
 * whole-unit parcel reads back as `1` and a partial one as `2.5`.
 */
function formatQuantity(quantity: number): string {
  return Number.isInteger(quantity) ? String(quantity) : String(Number(quantity.toFixed(3)));
}

// ── The sheet ───────────────────────────────────────────────────────────────

/**
 * Renders every supplied parcel onto as many A4 pages as it takes, in the
 * order given, and resolves with the finished PDF bytes.
 *
 * ORDER IS THE CALLER'S. The route resolves the requested ids and hands them
 * over already ordered; this function does not sort, deduplicate or filter,
 * because "print these 6 labels" must produce exactly 6 labels — silently
 * collapsing a duplicated id would give the operator fewer stickers than the
 * boxes they are standing in front of.
 */
export async function buildCustodyLabelSheet(
  labels: CustodyLabelInput[],
  options: CustodyLabelOptions = {},
): Promise<Buffer> {
  const printedAt = options.printedAt ?? new Date();

  return new Promise<Buffer>((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: 'A4',
        margin: 0,
        autoFirstPage: false,
        info: {
          Title: 'NoraStock inventory labels',
          // Deliberately no Author/Subject: PDF metadata travels with the file
          // and must not carry a site or user identity.
        },
      });

      // Registered ONCE per document, before any text is drawn. Every
      // doc.font() call below names one of these two — a built-in AFM face is
      // never selected, which is the whole of the Turkish-glyph fix.
      doc.registerFont(FONT, LABEL_FONT_FILES.regular);
      doc.registerFont(FONT_BOLD, LABEL_FONT_FILES.bold);

      const chunks: Buffer[] = [];
      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const pageCount = Math.max(1, Math.ceil(labels.length / LABELS_PER_PAGE));

      for (let page = 0; page < pageCount; page += 1) {
        doc.addPage({ size: 'A4', margin: 0 });

        const pageLabels = labels.slice(page * LABELS_PER_PAGE, (page + 1) * LABELS_PER_PAGE);
        pageLabels.forEach((label, index) => {
          const column = index % LABEL_SHEET.columns;
          const row = Math.floor(index / LABEL_SHEET.columns);
          const x = LABEL_SHEET.marginX + column * (LABEL_SHEET.labelWidth + LABEL_SHEET.columnGap);
          const y = LABEL_SHEET.marginY + row * LABEL_SHEET.labelHeight;
          drawLabel(doc, label, x, y);
        });

        // Sheet footer. Carries the print time and the page position so a
        // stack of reprints can be told apart on paper — the deliberate
        // alternative to persisting printCount/lastPrintedAt on the record
        // (see the route's own comment). No site or user identity.
        doc
          .font(FONT)
          .fontSize(6)
          .fillColor('#888888')
          .text(
            `${printedAt.toISOString().slice(0, 16).replace('T', ' ')} UTC  ·  ${page + 1}/${pageCount}`,
            LABEL_SHEET.marginX,
            LABEL_SHEET.pageHeight - 8 * MM,
            { width: LABEL_SHEET.pageWidth - 2 * LABEL_SHEET.marginX, align: 'right' },
          );
      }

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

/**
 * Draws the identifier in human-readable form under the QR, IN FULL.
 *
 * A scanner that cannot read the symbol (damaged label, no camera) can still
 * have this typed into the manual-code fallback every scan surface already
 * offers — which only works if the whole code is there. So the code is never
 * truncated: it is shrunk to fit on one line, and only if that would take it
 * below MIN_CODE_FONT_SIZE is it split across two lines instead.
 */
function drawCodeText(doc: PDFKit.PDFDocument, code: string, x: number, y: number, width: number): void {
  doc.font(FONT).fillColor('#000000');

  let size = MAX_CODE_FONT_SIZE;
  doc.fontSize(size);
  while (size > MIN_CODE_FONT_SIZE && doc.widthOfString(code) > width) {
    size -= 0.1;
    doc.fontSize(size);
  }

  if (doc.widthOfString(code) <= width) {
    doc.text(code, x, y, { width, align: 'center', lineBreak: false });
    return;
  }

  // Still too wide at the floor: two lines at the floor size, split at the
  // midpoint, so both halves are drawn and the whole code survives.
  //
  // This branch is a safety net, not a normal path: at 3.6pt across the
  // label's full inner width roughly 88 characters fit on ONE line, and every
  // code this system mints (`NM-`/`PI-` + a UUID) is 39. Only a pathological
  // `SA-<requestId>` of ~176 characters could still overflow a HALF, and only
  // then is anything ellipsized — the last resort, chosen over printing past
  // the die-cut edge.
  doc.fontSize(MIN_CODE_FONT_SIZE);
  const mid = Math.ceil(code.length / 2);
  const rows = [code.slice(0, mid), code.slice(mid)];
  rows.forEach((row, index) => {
    doc.text(fitText(doc, row, width), x, y + index * (MIN_CODE_FONT_SIZE + 0.6), {
      width,
      align: 'center',
      lineBreak: false,
    });
  });
}

/**
 * One label cell: QR top-left, human-readable block to its right, and the
 * identifier as text across the full width underneath both.
 */
function drawLabel(doc: PDFKit.PDFDocument, label: CustodyLabelInput, x: number, y: number): void {
  const pad = LABEL_SHEET.padding;
  const qrSize = LABEL_SHEET.labelHeight - 2 * pad - CODE_STRIP_HEIGHT;
  /** Top of the code strip — also the hard floor for the metadata column. */
  const codeStripTop = y + pad + qrSize + 1.2 * MM;

  drawQr(doc, label.qrCode, x + pad, y + pad, qrSize);
  drawCodeText(doc, label.qrCode, x + pad, codeStripTop, LABEL_SHEET.labelWidth - 2 * pad);

  const textX = x + pad + qrSize + 2.5 * MM;
  const textWidth = LABEL_SHEET.labelWidth - (textX - x) - pad;
  // Every drawn row advances this cursor by its OWN measured height, so a
  // one-line product name leaves the details higher up the cell instead of
  // stranding a fixed gap, and a two-line one can never be overdrawn by the
  // row beneath it.
  let cursorY = y + pad + 0.5 * MM;

  const nameSize = 7.5;
  doc.font(FONT_BOLD).fontSize(nameSize).fillColor('#000000');
  const nameLines = wrapText(doc, label.itemName, textWidth, 2);
  for (const line of nameLines) {
    doc.text(line, textX, cursorY, { width: textWidth, lineBreak: false });
    cursorY += nameSize * 1.18;
  }
  cursorY += 1 * MM;

  const details: string[] = [];
  if (label.lotNo) details.push(`LOT ${label.lotNo}`);
  if (label.serialNo) details.push(`SN ${label.serialNo}`);
  const expiry = formatExpiry(label.expiryDate);
  if (expiry) details.push(`SKT ${expiry}`);
  details.push(
    label.unitLabel
      ? `${formatQuantity(label.quantity)} ${label.unitLabel}`
      : formatQuantity(label.quantity),
  );

  const detailSize = 6.5;
  const detailStep = 3.4 * MM;
  // The metadata column's floor is the code strip, not the die-cut edge: a
  // detail row that would print past it is dropped rather than overprinting
  // the identifier — which is the one line on the label that must stay
  // readable, because it is the manual fallback for an unscannable symbol.
  const bottom = codeStripTop;
  doc.font(FONT).fontSize(detailSize).fillColor('#222222');
  for (const line of details) {
    if (cursorY + detailSize > bottom) break;
    doc.text(fitText(doc, line, textWidth), textX, cursorY, { width: textWidth, lineBreak: false });
    cursorY += detailStep;
  }
}
