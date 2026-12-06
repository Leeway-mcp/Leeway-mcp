// "Guarded by Leeway" agent profile claims for check-site-claims.mjs (Crew Pass M5, offline, no network):
//   - site/agent/index.html: a strict Content-Security-Policy (default-src 'none', script-src 'self', connect-src
//     'self', no unsafe-inline or unsafe-eval), no external script or stylesheet, no inline script or event handler,
//     robots noindex, and it loads /agent/agent.js;
//   - site/agent/agent.js verifies in the browser with verified-core (imports verifyStatement from
//     /js/verified-core.js and calls it with the approved key pinned), labels expired statements EXPIRED, and never
//     turns file content into HTML (no innerHTML, outerHTML, insertAdjacentHTML, document.write, eval, new Function);
//   - no yield words ("yield", "earn", "returns", APY, APR, passive income) and no $LEEWAY amounts in the page text or
//     the script's strings;
//   - site/js/verified-core.js is the generated copy of server/src/verified-core.js (page and bot run the same code);
//   - profiles only from verified statements: any profile file committed under site/agent/ (normally none: the crew
//     service writes them to CREW_PROFILES_DIR, and site/agent/*.json is gitignored) must be a leeway.agent.profile
//     whose statement passes format, signature, issuer (pinned to its issuer_fingerprint) and consistency; an expired
//     one is allowed (the page shows it as expired). Every committed badge must belong to such a profile.
// checkAgentPages() returns [name, ok, extra] rows so it can be tested without touching the real files.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { verifyStatement } from '../src/verified-core.js';
import { AMOUNT, BANNED, jsStrings, textOf } from './crew-claims.mjs';

export const SITE_CORE_BANNER = '// GENERATED from server/src/verified-core.js by `npm run sync-site`. Do not edit here.\n';
const SLUG_RE = /^(?!.*--)[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
const nodeAdapters = {
  verifyEd25519: async (spki, msg, sig) => {
    try {
      const key = crypto.createPublicKey({ key: Buffer.from(spki), format: 'der', type: 'spki' });
      return key.asymmetricKeyType === 'ed25519' && crypto.verify(null, Buffer.from(msg), key, Buffer.from(sig));
    } catch { return false; }
  },
  sha256Hex: async (bytes) => crypto.createHash('sha256').update(Buffer.from(bytes)).digest('hex'),
};

/** One committed profile file -> null when it is a profile built from a verified statement, else the reason. */
export async function profileProblem(name, text) {
  const slug = name.replace(/\.json$/, '');
  if (!SLUG_RE.test(slug)) return 'the file name is not a profile name';
  let doc;
  try { doc = JSON.parse(text); } catch { return 'not JSON'; }
  // the profile check of docs/specs/agent-profile-v1.md section 5 (the same as site/agent/agent.js and Leeway Guard)
  if (!doc || typeof doc !== 'object' || Array.isArray(doc) || doc.type !== 'leeway.agent.profile' || doc.version !== 1 || doc.slug !== slug || typeof doc.name !== 'string' || !doc.name || doc.name.length > 80 || typeof doc.issuer_fingerprint !== 'string' || !doc.issuer_fingerprint || !doc.statement || typeof doc.statement !== 'object' || Array.isArray(doc.statement)) return 'not a leeway.agent.profile v1 for this name';
  const r = await verifyStatement(doc.statement, { ...nodeAdapters, pinnedKey: doc.issuer_fingerprint, now: Date.now() });
  const bad = r.checks.filter((c) => c.status === 'fail' && c.id !== 'time');
  return bad.length ? bad.map((c) => `${c.id}: ${String(c.detail).slice(0, 120)}`).join('; ') : null;
}

export async function checkAgentPages({ indexHtml = '', agentJs = '', coreSrc = '', siteCoreSrc = '', profileFiles = [], badgeFiles = [] }) {
  const rows = [];
  const add = (name, ok, extra = '') => rows.push([name, Boolean(ok), extra]);
  const csp = /http-equiv="Content-Security-Policy"\s+content="([^"]*)"/i.exec(indexHtml)?.[1] || '';
  add('agent/index.html: a strict CSP (default-src \'none\', script-src \'self\', connect-src \'self\', no unsafe-*)', /default-src 'none'/.test(csp) && /script-src 'self'(;|$)/.test(csp) && /connect-src 'self'(;|$)/.test(csp) && !/unsafe-|https?:|\*/.test(csp), csp);
  const scripts = [...indexHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)];
  add('agent/index.html: no external scripts', !scripts.some((m) => /\bsrc\s*=\s*["']?(?:https?:)?\/\//i.test(m[1])));
  add('agent/index.html: no inline scripts', !scripts.some((m) => !/\bsrc\s*=/.test(m[1]) && m[2].trim()));
  add('agent/index.html: no inline event handlers or style attributes', !/<[^>]+\s(on[a-z]+|style)\s*=/i.test(indexHtml));
  add('agent/index.html: no external stylesheets or fonts', ![...indexHtml.matchAll(/<link\b[^>]*>/gi)].some((m) => /href\s*=\s*["']?(?:https?:)?\/\//i.test(m[0]) && /stylesheet|preconnect|font/i.test(m[0])));
  add('agent/index.html: robots noindex', /<meta name="robots" content="noindex/.test(indexHtml));
  add('agent/index.html: loads /agent/agent.js as a module', /<script type="module" src="\/agent\/agent\.js"><\/script>/.test(indexHtml));
  add('agent/agent.js: verifies with verified-core in the browser (imports and calls verifyStatement)', /import\s*\{[^}]*\bverifyStatement\b[^}]*\}\s*from\s*'\/js\/verified-core\.js'/.test(agentJs) && /verifyStatement\(doc\.statement,\s*\{[^}]*pinnedKey:\s*doc\.issuer_fingerprint/.test(agentJs));
  add('agent/agent.js: an expired statement is labelled EXPIRED, never VERIFIED', /expired: 'EXPIRED'/.test(agentJs) && /\^expired at \//.test(agentJs));
  const htmlSinks = /\.(innerHTML|outerHTML)\s*=|insertAdjacentHTML|document\.write|\beval\s*\(|new\s+Function\s*\(|createContextualFragment|DOMParser/.exec(agentJs);
  add('agent/agent.js: never turns file content into HTML (textContent only)', !htmlSinks, htmlSinks?.[0] || '');
  const text = textOf(indexHtml); const strings = jsStrings(agentJs).join('\n');
  for (const [where, s] of [['agent/index.html', text], ['agent/agent.js strings', strings]]) {
    const b = BANNED.exec(s);
    add(`${where}: no "yield", "earn", "returns" (or APY, APR, passive income)`, !b, b ? `"${b[0]}"` : '');
    const amounts = [...s.matchAll(AMOUNT)].map((m) => m[0]);
    add(`${where}: no $LEEWAY amounts`, amounts.length === 0, amounts.join(' | '));
  }
  add('site/js/verified-core.js is the generated copy of server/src/verified-core.js', !!coreSrc && siteCoreSrc === SITE_CORE_BANNER + coreSrc);
  const slugs = new Set();
  for (const f of profileFiles) {
    const why = await profileProblem(f.name, f.text);
    add(`site/agent/${f.name}: a profile built from a verified statement`, !why, why || '');
    if (!why) slugs.add(f.name.replace(/\.json$/, ''));
  }
  const orphans = badgeFiles.filter((n) => !slugs.has(n.replace(/\.svg$/, '')));
  add('site/agent/badge/: every badge belongs to a verified profile', orphans.length === 0, orphans.join(', '));
  return rows;
}

export function readAgentFiles(root) {
  const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
  const dir = path.join(root, 'site', 'agent');
  const list = (d, re) => { try { return fs.readdirSync(d).filter((n) => re.test(n)); } catch { return []; } };
  return {
    indexHtml: read('site/agent/index.html'), agentJs: read('site/agent/agent.js'),
    coreSrc: read('server/src/verified-core.js'), siteCoreSrc: read('site/js/verified-core.js'),
    profileFiles: list(dir, /\.json$/).map((name) => ({ name, text: fs.readFileSync(path.join(dir, name), 'utf8') })),
    badgeFiles: list(path.join(dir, 'badge'), /\.svg$/),
  };
}
