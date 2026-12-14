// Rule 11d of check-site-claims.mjs: a "npm publish pending" or "not on npm yet" label must go once npm has the version
// it labels (or a later one). The label is found in the text a reader sees (tags removed, so a label wrapped in a
// <span> or in parentheses counts), in any shape: after its version ("New in 1.5.0 (not on npm yet)"), before it
// ("not on npm yet (1.5.0)") or around it ("(1.5.0, not on npm yet: available from 1.5.0)"). The version a label speaks
// of is the one right after it (within AFTER_NEAR characters), else the nearest one before it (within BEFORE
// characters), else the first one after it (within AFTER characters); never across a table cell or a Markdown line.
// Checked on every site page and on both READMEs (hands-on review 1.5.0, N2). Used by check-site-claims.mjs and
// test/npm-label-claims.js.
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

/**
 * Every pending-npm label in `text` with the version it speaks of (null when none is near it).
 * @returns {{label: string, version: string|null, context: string}[]}
 */
export function npmLabels(text) {
  const t = String(text);
  const out = [];
  for (const m of t.matchAll(LABEL_RE)) {
    const s = m.index, e = s + m[0].length;
    const near = versions(cutAfter(t.slice(e, e + AFTER_NEAR)))[0];
    const before = versions(cutBefore(t.slice(Math.max(0, s - BEFORE), s))).at(-1);
    const after = versions(cutAfter(t.slice(e, e + AFTER)))[0];
    out.push({ label: m[0], version: near ?? before ?? after ?? null, context: t.slice(Math.max(0, s - 50), e + 30).replace(/\s+/g, ' ').trim() });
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
  return npmLabels(html ? plainText(text) : text).filter((l) => l.version && publishedOrLater(l.version, npmVersions));
}

/** The files rule 11d reads: every site page and the two READMEs ({ name, text, html }). */
export function npmLabelFiles(root) {
  const out = [];
  for (const f of fs.readdirSync(path.join(root, 'site')).filter((x) => x.endsWith('.html')).sort()) out.push({ name: f, text: fs.readFileSync(path.join(root, 'site', f), 'utf8'), html: true });
  for (const f of ['README.md', 'server/README.md']) { try { out.push({ name: f, text: fs.readFileSync(path.join(root, f), 'utf8'), html: false }); } catch { /* not in this checkout */ } }
  return out;
}
