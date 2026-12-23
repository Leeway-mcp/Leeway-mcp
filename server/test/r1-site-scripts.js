// Break Leeway Round 1, site reports 56 and 65 (offline: the page modules run from a temporary copy with small stubs):
//   56  site/js/sod-replay.js replaced globalThis.fetch for good, so the quiz page's own requests (feedback tickets, the
//       opt-in pageview) went to the replay tape after the first answer. Now the page's fetch is back after every analysis.
//   65  site/js/consent.js threw on a malformed consent cookie (decodeURIComponent), which stopped the banner.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SITE = path.resolve(HERE, '..', '..', 'site');
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-r1-site-'));
fs.cpSync(path.join(SITE, 'js', 'guard'), path.join(tmp, 'guard'), { recursive: true });
for (const f of ['sod-replay.js', 'sod-cases.js', 'consent.js', 'i18n.js']) fs.copyFileSync(path.join(SITE, 'js', f), path.join(tmp, f));
fs.writeFileSync(path.join(tmp, 'package.json'), '{"type":"module"}');
try {
  // 56: the page's fetch is the page's again once Guard loaded and after each analysis
  const pageFetch = async () => new Response('{"page":true}');
  const nodeFetch = globalThis.fetch;
  globalThis.fetch = pageFetch;
  const R = await import(pathToFileURL(path.join(tmp, 'sod-replay.js')).href);
  const S = await import(pathToFileURL(path.join(tmp, 'sod-cases.js')).href);
  const NOW = Math.floor(Date.now() / 1000);
  const built = (i) => S.buildCase(S.CASES[i], NOW);
  const guard = await R.bootGuard(() => import(pathToFileURL(path.join(tmp, 'guard', 'background.js')).href));
  check('56: after Guard loads, globalThis.fetch is the page\'s own again', globalThis.fetch === pageFetch);
  const verdict = await guard.analyze(built(0));
  check('56: an analysis still runs on the replay (a verdict comes back)', verdict && typeof verdict === 'object', JSON.stringify(verdict).slice(0, 120));
  check('56: after an analysis, globalThis.fetch is the page\'s own again (feedback tickets reach the site)', globalThis.fetch === pageFetch);
  await Promise.all([guard.analyze(built(1)), guard.analyze(built(2))]);
  check('56: also after two queued analyses', globalThis.fetch === pageFetch);
  globalThis.fetch = nodeFetch;

  // 65: a malformed consent cookie reads as "no choice", it does not throw
  const listeners = [];
  const stubs = {
    document: { cookie: 'other=1; leeway_consent=%E0%A4%A; x=2', readyState: 'loading', addEventListener: (...a) => listeners.push(a), documentElement: { lang: 'en' } },
    window: { dispatchEvent() {}, addEventListener() {} },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
  };
  const saved = {};
  for (const [k, v] of Object.entries(stubs)) { saved[k] = Object.getOwnPropertyDescriptor(globalThis, k); Object.defineProperty(globalThis, k, { value: v, configurable: true, writable: true }); }
  const navSaved = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true, writable: true });
  try {
    const C = await import(pathToFileURL(path.join(tmp, 'consent.js')).href);
    let got, err = null;
    try { got = C.getConsent(); } catch (e) { err = e; }
    check('65: a malformed leeway_consent cookie reads as no choice (the banner can still ask)', !err && got && got.decided === false, err ? String(err) : JSON.stringify(got));
    stubs.document.cookie = `leeway_consent=${encodeURIComponent('v1:analytics')}`;
    check('65: a well-formed cookie is still read', C.getConsent().decided === true && C.getConsent().analytics === true);
  } finally {
    for (const [k, d] of Object.entries(saved)) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; }
    if (navSaved) Object.defineProperty(globalThis, 'navigator', navSaved); else delete globalThis.navigator;
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall site script checks pass');
process.exit(failed ? 1 : 0);
