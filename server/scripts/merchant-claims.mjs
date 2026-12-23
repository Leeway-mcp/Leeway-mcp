// Merchant statement claims for check-site-claims.mjs (offline, no network).
// Merchant statements (docs/specs/merchant-statement-v1.md) are facts about what a seller signed, never an endorsement.
// While MERCHANT_RELEASE is null (no published leeway-mcp has `leeway-mcp merchant` or the merchant facts), every part of
// a site page that names merchant statements says "not in a published release yet". Any page that names them says
// "not ratings" and "not a certification", and no such part (nor the registry script) uses endorsement words.
// checkMerchantClaims() returns [name, ok, extra] rows so it can be tested without touching the real files.
import fs from 'node:fs';
import path from 'node:path';

/** The first leeway-mcp version on npm with merchant statements; null until the owner releases it. */
export const MERCHANT_RELEASE = '1.8.0';
export const PREVIEW_LABEL = 'not in a published release yet';
const NAMES = /merchant statement|leeway-merchant\.json|leeway-mcp merchant\b/i;
// endorsement and superlative words a statement must never be described with
const BANNED = /\b(?:audited|independent(?:ly)?|safe|unhackable|verified merchants?|certified|trusted|first|only)\b/i;
const PAGES = ['x402-index.html', 'developers.html'];
const SCRIPTS = ['js/x402-index.js'];

const text = (html) => String(html).replace(/<script\b[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;|&#\d+;/gi, ' ').replace(/\s+/g, ' ').trim();

export function checkMerchantClaims({ pages = {}, scripts = {}, release = MERCHANT_RELEASE } = {}) {
  const rows = [];
  const add = (name, ok, extra = '') => rows.push([name, Boolean(ok), extra]);
  for (const [f, html] of Object.entries(pages)) {
    if (!NAMES.test(text(html))) continue;
    const parts = String(html).split(/(?=<section\b|<h[23]\b|<p\b)/).map(text).filter((t) => NAMES.test(t));
    if (release == null) {
      const unlabelled = parts.filter((t) => !t.includes(PREVIEW_LABEL));
      add(`${f}: merchant statements are marked "${PREVIEW_LABEL}" until a release has them`, unlabelled.length === 0, unlabelled.map((t) => t.slice(0, 60)).join(' | '));
    }
    const all = text(html);
    add(`${f}: merchant statements are described as facts, not ratings, and not a certification`, /not ratings/i.test(all) && /not a certification/i.test(all));
    // sentence by sentence: "the first advertised option" elsewhere in a legend is not a claim about statements
    const bad = parts.flatMap((t) => t.split(/(?<=[.;!?])\s+/)).filter((t) => NAMES.test(t) || /\bstatement\b/i.test(t)).map((t) => t.match(BANNED)?.[0]).filter(Boolean);
    add(`${f}: no endorsement words next to merchant statements`, bad.length === 0, bad.join(', '));
  }
  for (const [f, js] of Object.entries(scripts)) {
    const strings = [...String(js).matchAll(/'([^'\n]*)'|`([^`\n]*)`/g)].map((m) => m[1] ?? m[2]).filter((s) => /statement/i.test(s));
    const bad = strings.map((s) => s.match(BANNED)?.[0]).filter(Boolean);
    add(`${f}: no endorsement words in the statement column`, bad.length === 0, bad.join(', '));
  }
  return rows;
}

export function readMerchantFiles(root) {
  const read = (f) => { try { return fs.readFileSync(path.join(root, 'site', f), 'utf8'); } catch { return null; } };
  const pick = (list) => Object.fromEntries(list.map((f) => [f, read(f)]).filter(([, v]) => v != null));
  return { pages: pick(PAGES), scripts: pick(SCRIPTS) };
}
