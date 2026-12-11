import { PDFDocument, StandardFonts, type PDFFont, type PDFPage } from 'pdf-lib';

/** Small DSL for building test PDFs with precisely positioned text (y measured from the top). */
export interface PageBuilder {
  text(str: string, x: number, top: number, size?: number): PageBuilder;
  /** Right-aligns `str` so it ends at `right`. */
  textRight(str: string, right: number, top: number, size?: number): PageBuilder;
  /** Draws lines of body text starting at `top`, with the given line height. Returns the next top. */
  lines(strs: string[], x: number, top: number, size?: number, lineHeight?: number): number;
}

export async function buildPdf(pages: Array<(p: PageBuilder) => void>): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const draw of pages) {
    const page = doc.addPage([612, 792]);
    draw(builder(page, font));
  }
  return doc.save();
}

function builder(page: PDFPage, font: PDFFont): PageBuilder {
  const H = page.getHeight();
  const b: PageBuilder = {
    text(str, x, top, size = 11) {
      page.drawText(str, { x, y: H - top, size, font });
      return b;
    },
    textRight(str, right, top, size = 11) {
      page.drawText(str, { x: right - font.widthOfTextAtSize(str, size), y: H - top, size, font });
      return b;
    },
    lines(strs, x, top, size = 11, lineHeight = size * 1.35) {
      strs.forEach((s, i) => page.drawText(s, { x, y: H - top - i * lineHeight, size, font }));
      return top + strs.length * lineHeight;
    },
  };
  return b;
}

/** A PDF whose trailer references an /Encrypt dictionary that no empty password can open. */
export function encryptedPdf(): Uint8Array {
  return new Uint8Array(
    Buffer.from(
      [
        '%PDF-1.4',
        '1 0 obj <</Type /Catalog /Pages 2 0 R>> endobj',
        '2 0 obj <</Type /Pages /Kids [3 0 R] /Count 1>> endobj',
        '3 0 obj <</Type /Page /Parent 2 0 R /MediaBox [0 0 612 792]>> endobj',
        `4 0 obj <</Filter /Standard /V 1 /R 2 /O <${'ab'.repeat(32)}> /U <${'cd'.repeat(32)}> /P -4>> endobj`,
        `trailer <</Root 1 0 R /Encrypt 4 0 R /ID [<${'01'.repeat(16)}> <${'01'.repeat(16)}>]>>`,
        '%%EOF',
      ].join('\n'),
      'latin1',
    ),
  );
}
