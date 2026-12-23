// Lab claims for check-site-claims.mjs (offline; the caller says whether npm has a release with them).
// The 1.6.0, 1.7.0 and 1.8.0 work (the MCP spend firewall and its wallet presets, owner-signed portable mandates and ledger
// head anchors, ledger reservations for authorized maximums, the MCP Apps budget card and session offer) reaches npm in
// 1.9.0: 1.6.0, 1.7.0 and 1.8.0 are never published separately. While no published leeway-mcp version is 1.9.0 or later, every
// part of a site page that names one of them (the text between two <section>, <h2> or <h3> openings, as for the 1.5.0
// rule) says "available from 1.9.0", and no page calls them released.
// Merchant statements have their own rule (merchant-claims.mjs, MERCHANT_RELEASE).
// checkLabClaims() returns [name, ok, extra] rows so it can be tested without touching the real files.
import fs from 'node:fs';
import path from 'node:path';

export const LAB_VERSION = '1.9.0';
export const LAB_LABEL = `available from ${LAB_VERSION}`;
/** Names that only the 1.6.0 to 1.8.0 work uses on a page (commands, settings, ledger kinds, tool and card names). */
export const LAB_NAMES = /leeway\.mandate\b|LEEWAY_MANDATES\b|\blist_mandates\b|\bledger anchor\b|\bmandate (?:issue|verify|revoke)\b|leeway-mcp gateway\b|\bupstreams\.json\b|LEEWAY_UPSTREAMS_FILE\b|\bupstream (?:add|test|presets)\b|\breservation_(?:opened|released)\b|\breserved_at_risk\b|LEEWAY_RESERVATION_TTL_SECONDS\b|\bbudget card\b|\bsession offer\b|\bMCP spend firewall\b|\bportable mandates?\b|\bledger head anchors?\b/i;
// a lab feature described as shipped (the label itself, "not released" and "not on npm" are fine)
const SHIPPED = /\b(?:now live|shipped in|released in|out now|available now|is on npm|now on npm)\b/i;

const parts = (html) => String(html).split(/(?=<section\b|<h[23]\b)/);
const text = (html) => String(html).replace(/<script\b[\s\S]*?<\/script>/gi, ' ').replace(/<[^>]+>/g, ' ').replace(/&[a-z]+;|&#\d+;/gi, ' ').replace(/\s+/g, ' ').trim();

/**
 * @param {{pages?: Record<string,string>, published?: boolean}} o  pages: file name → HTML; published: true once a
 *        leeway-mcp release at or above LAB_VERSION is on npm (then labels may go, and nothing is checked).
 */
export function checkLabClaims({ pages = {}, published = false } = {}) {
  const rows = [];
  for (const [f, html] of Object.entries(pages)) {
    if (!LAB_NAMES.test(String(html))) continue;
    if (published) { rows.push([`${f}: ${LAB_VERSION} lab features`, true, 'published']); continue; }
    const named = parts(html).filter((p) => LAB_NAMES.test(p));
    const unlabelled = named.filter((p) => !p.includes(LAB_LABEL));
    rows.push([`${f}: ${LAB_VERSION} lab features (spend firewall, portable mandates, anchors, reservations, budget card) are marked "${LAB_LABEL}" until it is on npm`, unlabelled.length === 0,
      unlabelled.length ? `${unlabelled.length} unlabelled: ${unlabelled.map((p) => text(p).slice(0, 50)).join(' | ')}` : '']);
    const shipped = named.map(text).flatMap((t) => t.split(/(?<=[.;!?])\s+/)).filter((s) => LAB_NAMES.test(s) && SHIPPED.test(s));
    rows.push([`${f}: no ${LAB_VERSION} lab feature is described as released`, shipped.length === 0, shipped.map((s) => s.slice(0, 60)).join(' | ')]);
  }
  return rows;
}

/** Every site/*.html page. */
export function readLabPages(root) {
  const dir = path.join(root, 'site');
  return Object.fromEntries(fs.readdirSync(dir).filter((f) => f.endsWith('.html')).map((f) => [f, fs.readFileSync(path.join(dir, f), 'utf8')]));
}

/** True when a published (non-prerelease) leeway-mcp version is LAB_VERSION or later, from the npm registry document. */
export function labPublished(versions) {
  const [lx, ly] = LAB_VERSION.split('.').map(Number);
  return Object.keys(versions ?? {}).some((v) => { if (/-/.test(v)) return false; const [x, y] = v.split('.').map(Number); return x > lx || (x === lx && y >= ly); });
}
