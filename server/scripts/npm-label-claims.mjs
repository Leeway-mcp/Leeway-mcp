// Rule 11d of check-site-claims.mjs: a "npm publish pending" or "not on npm yet" label must go once npm has the version
// it labels (or a later one). The label is found in the text a reader sees (tags removed, so a label wrapped in a
// <span> or in parentheses counts), in any shape: after its version ("New in 1.5.0 (not on npm yet)"), before it
// ("not on npm yet (1.5.0)") or around it ("(1.5.0, not on npm yet: available from 1.5.0)"). The version a label speaks
// of is the one right after it (within AFTER_NEAR characters), else the nearest one before it (within BEFORE
// characters), else the first one after it (within AFTER characters); never across a table cell or a Markdown line.
// In Markdown (the READMEs) two more shapes count (hands-on review 1.5.1, P3-C): a list item wrapped onto indented
// continuation lines is read as one line, and a label in a table cell with no version of its own speaks of the version
// in another cell of the same row (the nearest one before it, else the first one after it). Checked on every site page
// and on both READMEs (hands-on review 1.5.0, N2). Used by check-site-claims.mjs and test/npm-label-claims.js.
import fs from 'node:fs';
import path from 'node:path';

const LABEL_RE = /npm publish pending|not on npm yet/gi;
// a release version, never a piece of a longer dotted number (an IPv4 address such as 127.0.0.1)
const VERSION_RE = /(?<![\d.])v?(\d+\.\d+\.\d+)(?!\.?\d)/g;
const AFTER_NEAR = 16, BEFORE = 80, AFTER = 60;

/** The text of an HTML page as a reader sees it: comments and tags removed, whitespace collapsed. */
export const plainText = (html) => String(html).replace(/<!--[\s\S]*?-->/g, ' ').replace(/<[^>]*>/g, ' ').replace(/&nbsp;|&#160;/g, ' ').replace(/\s+/g, ' ');

const versions = (s) => [...s.matchAll(VERSION_RE)].map((m) => m[1]);
// a window that stops at a table cell or a line: a version there belongs to another cell or line
const cutBefore = (s) => s.slice(Math.max(s.lastIndexOf('|'), s.lastIndexOf('\n')) + 1);
const cutAfter = (s) => { const i = s.search(/[|\n]/); return i < 0 ? s : s.slice(0, i); };
const lineBefore = (s) => s.slice(s.lastIndexOf('\n') + 1);
const lineAfter = (s) => { const i = s.indexOf('\n'); return i < 0 ? s : s.slice(0, i); };
const ROW = 300; // characters of a Markdown table row read on each side of a label

/**
 * Markdown as a reader sees its lines: a list item's continuation line (a line break followed by indentation that does
 * not start another list item, a table row or a code fence) is joined to the line before it, as Markdown renders it.
 */
export const markdownLines = (md) => String(md).replace(/\r\n?/g, '\n').replace(/\n[ \t]+(?![ \t]|[-*+][ \t]|\d{1,9}[.)][ \t]|[|`~>]|\n|$)/g, ' ');
// whether the label at `s` sits in a Markdown table row (its line starts with a pipe)
const inTableRow = (t, s) => /^[ \t]*\|/.test(lineBefore(t.slice(Math.max(0, s - ROW * 4), s)));

/**
 * Every pending-npm label in `text` with the version it speaks of (null when none is near it).
 * @returns {{label: string, version: string|null, context: string}[]}
 */
export function npmLabels(text, { markdown = false } = {}) {
  const t = markdown ? markdownLines(text) : String(text);
  const out = [];
  for (const m of t.matchAll(LABEL_RE)) {
    const s = m.index, e = s + m[0].length;
    const near = versions(cutAfter(t.slice(e, e + AFTER_NEAR)))[0];
    const before = versions(cutBefore(t.slice(Math.max(0, s - BEFORE), s))).at(-1);
    const after = versions(cutAfter(t.slice(e, e + AFTER)))[0];
    let version = near ?? before ?? after ?? null;
    // a Markdown table cell with no version of its own: the row's version ("| 1.5.0 | not on npm yet |")
    if (!version && markdown && inTableRow(t, s)) version = versions(lineBefore(t.slice(Math.max(0, s - ROW), s))).at(-1) ?? versions(lineAfter(t.slice(e, e + ROW)))[0] ?? null;
    out.push({ label: m[0], version, context: t.slice(Math.max(0, s - 50), e + 30).replace(/\s+/g, ' ').trim() });
  }
  return out;
}

/** Whether npm (its `versions` object) has version `v` or a later release (prereleases do not count). */
export function publishedOrLater(v, npmVersions) {
  const [a, b, c] = String(v).split('.').map(Number);
  return Object.keys(npmVersions ?? {}).some((p) => {
    if (/-/.test(p)) return false;
    const [x, y, z] = p.split('.').map(Number);
    return x > a || (x === a && (y > b || (y === b && z >= c)));
  });
}

/** The labels in `text` whose version npm already has (or a later one). `html`: read it as an HTML page. */
export function staleNpmLabels(text, npmVersions, { html = false } = {}) {
  return npmLabels(html ? plainText(text) : text, { markdown: !html }).filter((l) => l.version && publishedOrLater(l.version, npmVersions));
}

/** The files rule 11d reads: every site page and the two READMEs ({ name, text, html }). */
export function npmLabelFiles(root) {
  const out = [];
  for (const f of fs.readdirSync(path.join(root, 'site')).filter((x) => x.endsWith('.html')).sort()) out.push({ name: f, text: fs.readFileSync(path.join(root, 'site', f), 'utf8'), html: true });
  for (const f of ['README.md', 'server/README.md']) { try { out.push({ name: f, text: fs.readFileSync(path.join(root, f), 'utf8'), html: false }); } catch { /* not in this checkout */ } }
  return out;
}
