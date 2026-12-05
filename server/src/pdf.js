// A minimal PDF writer (PDF 1.4, no dependencies): pages of text and lines in the standard Helvetica and Courier fonts
// (never embedded: every PDF reader has them), WinAnsi encoding, uncompressed content streams and a byte-exact xref
// table. Enough for a readable report (ledger export); not a general-purpose PDF library.
//
//   const doc = createPdf({ title, width: 842, height: 595 });  // A4 landscape, in points
//   doc.addPage(); doc.text(36, 550, 'Hello', { font: 'bold', size: 18 }); doc.line(36, 540, 806, 540);
//   const buf = doc.toBuffer({ footer: (i, n) => `page ${i} of ${n}` });
const FONTS = { regular: ['F1', 'Helvetica'], bold: ['F2', 'Helvetica-Bold'], mono: ['F3', 'Courier'], monobold: ['F4', 'Courier-Bold'] };
// Helvetica advance widths (1/1000 em) for printable ASCII, from the standard AFM metrics; Courier is 600 throughout
const HELV = [278, 278, 355, 556, 556, 889, 667, 191, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 278, 278, 584, 584, 584, 556, 1015, 667, 667, 722, 722, 667, 611, 778, 722, 278, 500, 667, 556, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 278, 278, 278, 469, 556, 333, 556, 556, 500, 556, 556, 278, 556, 556, 222, 222, 500, 222, 833, 556, 556, 556, 556, 333, 500, 278, 556, 500, 722, 500, 500, 500, 334, 260, 334, 584];
const HELV_BOLD = [278, 333, 474, 556, 556, 889, 722, 238, 333, 333, 389, 584, 278, 333, 278, 278, 556, 556, 556, 556, 556, 556, 556, 556, 556, 556, 333, 333, 584, 584, 584, 611, 975, 722, 722, 722, 722, 667, 611, 778, 722, 278, 556, 722, 611, 833, 722, 778, 667, 778, 722, 667, 611, 722, 667, 944, 667, 667, 611, 333, 278, 333, 584, 556, 333, 556, 611, 556, 611, 556, 333, 611, 611, 278, 278, 556, 278, 889, 611, 611, 611, 611, 389, 556, 333, 611, 556, 778, 556, 556, 500, 389, 280, 389, 584];
const MIDDLE_DOT = String.fromCharCode(0xb7); // WinAnsi periodcentered: the only character above ASCII kept

/** Text as printable ASCII plus the middle dot (shown the same in every reader): common punctuation mapped, anything else '?'. */
export function ascii(s) {
  let out = '';
  for (const ch of String(s ?? '')) {
    const c = ch.codePointAt(0);
    if (c >= 0x20 && c <= 0x7e) out += ch;
    else if (c === 0xb7) out += MIDDLE_DOT;
    else if (c === 0x2026) out += '...';
    else if (c === 0x2013 || c === 0x2014) out += '-';
    else if (c === 0x2018 || c === 0x2019) out += "'";
    else if (c === 0x201c || c === 0x201d) out += '"';
    else if (c === 0x09 || c === 0xa0) out += ' ';
    else out += '?';
  }
  return out;
}
const esc = (s) => ascii(s).replace(/[\\()]/g, (c) => `\\${c}`);
const num = (n) => (Math.round(n * 100) / 100).toString();

/** Width of `s` in points in `font` at `size`. */
export function textWidth(s, font = 'regular', size = 10) {
  const t = ascii(s);
  if (font === 'mono' || font === 'monobold') return t.length * 0.6 * size;
  const table = font === 'bold' ? HELV_BOLD : HELV;
  let w = 0;
  for (const ch of t) w += table[ch.charCodeAt(0) - 32] ?? 278;
  return (w / 1000) * size;
}

export function createPdf({ title = 'Document', author = '', width = 842, height = 595, now = new Date() } = {}) {
  const pages = [];
  let cur = null;
  const doc = {
    width, height,
    get pageCount() { return pages.length; },
    addPage() { cur = []; pages.push(cur); return doc; },
    text(x, y, s, { font = 'regular', size = 10, gray = 0 } = {}) {
      if (!cur) doc.addPage();
      const [f] = FONTS[font] ?? FONTS.regular;
      cur.push(`BT ${num(gray)} g /${f} ${num(size)} Tf ${num(x)} ${num(y)} Td (${esc(s)}) Tj ET`);
      return doc;
    },
    line(x1, y1, x2, y2, { width: w = 0.5, gray = 0.6 } = {}) {
      if (!cur) doc.addPage();
      cur.push(`${num(gray)} G ${num(w)} w ${num(x1)} ${num(y1)} m ${num(x2)} ${num(y2)} l S`);
      return doc;
    },
    rect(x, y, w, h, { gray = 0.93 } = {}) {
      if (!cur) doc.addPage();
      cur.push(`${num(gray)} g ${num(x)} ${num(y)} ${num(w)} ${num(h)} re f`);
      return doc;
    },
    /**
     * The file. `footer(i, n)` (optional) is drawn at the bottom of every page, when the page count is known.
     * @returns {Buffer}
     */
    toBuffer({ footer } = {}) {
      if (!pages.length) doc.addPage();
      const n = pages.length;
      const objs = []; // index = object number - 1
      const add = (body) => { objs.push(body); return objs.length; };
      const catalog = add(null), pagesObj = add(null);
      const fontIds = Object.fromEntries(Object.values(FONTS).map(([f, base]) => [f, add(`<< /Type /Font /Subtype /Type1 /BaseFont /${base} /Encoding /WinAnsiEncoding >>`)]));
      const d = new Date(now);
      const pdfDate = `D:${d.toISOString().replace(/[-:T]/g, '').slice(0, 14)}Z`;
      const info = add(`<< /Title (${esc(title)})${author ? ` /Author (${esc(author)})` : ''} /Producer (leeway-mcp) /CreationDate (${pdfDate}) >>`);
      const kids = [];
      pages.forEach((ops, i) => {
        const all = [...ops];
        if (footer) all.push(`BT 0.45 g /F1 7 Tf 36 18 Td (${esc(footer(i + 1, n))}) Tj ET`);
        const stream = all.join('\n');
        const content = add(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
        kids.push(add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 ${num(width)} ${num(height)}] /Resources << /Font << ${Object.entries(fontIds).map(([f, id]) => `/${f} ${id} 0 R`).join(' ')} >> >> /Contents ${content} 0 R >>`));
      });
      objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
      objs[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
      // a binary comment on the second line marks the file as binary for transfer tools
      const chunks = [`%PDF-1.4\n%${String.fromCharCode(0xe2, 0xe3, 0xcf, 0xd3)}\n`];
      const offsets = [];
      let pos = Buffer.byteLength(chunks[0], 'latin1');
      objs.forEach((body, i) => {
        offsets.push(pos);
        const s = `${i + 1} 0 obj\n${body}\nendobj\n`;
        chunks.push(s);
        pos += Buffer.byteLength(s, 'latin1');
      });
      const xref = `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
      const trailer = `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R /Info ${info} 0 R >>\nstartxref\n${pos}\n%%EOF\n`;
      chunks.push(xref, trailer);
      return Buffer.from(chunks.join(''), 'latin1');
    },
  };
  return doc;
}
