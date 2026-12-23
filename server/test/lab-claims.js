// Lab claims (server/scripts/lab-claims.mjs): offline, no files touched. Every part of a site page that names a 1.6.0 to
// 1.8.0 lab feature says "available from 1.9.0" (the first npm release with them: 1.6.0, 1.7.0 and 1.8.0 are never
// published separately) until a release at or above it is on npm, and none is called released.
// Also runs the check on the real site pages, as check-site-claims.mjs does before npm is asked.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkLabClaims, readLabPages, labPublished, LAB_LABEL, LAB_NAMES } from '../scripts/lab-claims.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const ok = (rows) => rows.every(([, k]) => k);
const why = (rows) => rows.filter(([, k]) => !k).map(([n, , e]) => `${n}: ${e}`).join(' / ');

check('the label is "available from 1.9.0"', LAB_LABEL === 'available from 1.9.0');
for (const n of ['leeway.mandate', 'LEEWAY_MANDATES', 'list_mandates', 'ledger anchor', 'mandate issue', 'mandate verify', 'leeway-mcp gateway', 'upstreams.json', 'LEEWAY_UPSTREAMS_FILE', 'upstream add', 'reservation_opened', 'reserved_at_risk', 'LEEWAY_RESERVATION_TTL_SECONDS', 'budget card', 'session offer', 'MCP spend firewall', 'portable mandate', 'ledger head anchors']) check(`"${n}" is a lab name`, LAB_NAMES.test(n));
for (const n of ['intent mandate', 'propose_intent', 'proxy --upstream https://rpc', 'budget session', 'ledger export', 'verify_ledger']) check(`"${n}" is not a lab name (released features)`, !LAB_NAMES.test(n));

const page = (body) => ({ 'p.html': `<html><body>${body}</body></html>` });
check('a page without lab names gives no rows', checkLabClaims({ pages: page('<section><h2>Budget sessions</h2><p>x402 only.</p></section>') }).length === 0);
const good = page(`<section><h2>In the lab <span>(${LAB_LABEL})</span></h2><p>Intro.</p>
  <h3>MCP spend firewall</h3><p><code>leeway-mcp gateway</code> in front of other MCP servers, ${LAB_LABEL}, not released.</p>
  <h3>Portable mandates</h3><p>${LAB_LABEL}: <code>leeway-mcp mandate issue</code> signs one.</p></section>`);
check('every lab part labelled: passes', ok(checkLabClaims({ pages: good })), why(checkLabClaims({ pages: good })));
const one = page(`<section><h2>Lab (${LAB_LABEL})</h2><p>Intro.</p><h3>MCP spend firewall</h3><p><code>leeway-mcp gateway</code> sits in front.</p></section>`);
check('a label in another part does not count (per <h3> part)', !ok(checkLabClaims({ pages: one })));
check('… and the failure names the part', /leeway-mcp gateway/.test(why(checkLabClaims({ pages: one }))), why(checkLabClaims({ pages: one })));
const other = page(`<section><h2>Reservations</h2><p><code>reserved_at_risk</code> alerts, available from 1.5.0.</p></section>`);
check('another version\'s label does not count', !ok(checkLabClaims({ pages: other })));
const shipped = page(`<section><h2>Spend firewall</h2><p>The MCP spend firewall is now live (${LAB_LABEL}).</p></section>`);
check('"now live" next to a lab feature fails even with the label', !ok(checkLabClaims({ pages: shipped })) && /now live/.test(why(checkLabClaims({ pages: shipped }))));
check('once published, nothing is checked', ok(checkLabClaims({ pages: one, published: true })));

check('labPublished: nothing published', !labPublished({}) && !labPublished(undefined));
check('labPublished: 1.4.0, 1.5.3, 1.5.4, 1.6.0, 1.7.0 and 1.8.0 are not enough', !labPublished({ '1.4.0': {}, '1.5.3': {}, '1.5.4': {}, '1.6.0': {}, '1.7.0': {}, '1.8.0': {} }));
check('labPublished: a 1.9.0 prerelease is not a release', !labPublished({ '1.9.0-rc.1': {} }));
check('labPublished: 1.9.0, 1.9.2, 1.10.0 or 2.0.0 is', labPublished({ '1.9.0': {} }) && labPublished({ '1.9.2': {} }) && labPublished({ '1.10.0': {} }) && labPublished({ '2.0.0': {} }));

// the real pages, unpublished (the state before the 1.9.0 publish)
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const real = checkLabClaims({ pages: readLabPages(root), published: false });
check('site/*.html: every lab part is labelled and none is called released', ok(real), why(real));
check('site/*.html: the lab names appear on at least verify.html and developers.html', ['verify.html', 'developers.html'].every((f) => real.some(([n]) => n.startsWith(`${f}:`))), real.map(([n]) => n.split(':')[0]).join(', '));

if (failed) { console.log(`\n${failed} lab claim check(s) failed`); process.exit(1); }
console.log('\nall lab claim checks passed');
