// Agent Passport in headless Chromium, inside the real app shell, OUTSIDE Telegram (no telegram.org script, no session):
// phone size 390x844 @2x, DevTools protocol over Node's own WebSocket (merchants/test/_cdp.mjs), site/ served locally.
// Passports are signed here with the test vectors' throwaway owner key and today's dates. Checks:
//   - parity: every test vector, verified IN THE BROWSER (passport-core.js + crypto.js, WebCrypto Ed25519), gives
//     server/src's verdict, checks, fingerprint, pin and stale flag
//   - #/passport/verify?p=<link token>: Valid, the card, what it proves and what not, "Not pinned here"; pin ->
//     "Same owner as before" after a reload; keep -> #/passport shows the card, the QR code, a ticking time left;
//     Home shows the passport card; More lists Agent Passport
//   - tampered (Invalid), expired (Expired), the Owner Console reporting another policy hash (Stale: "the owner has
//     changed the policy since"), a hostile label stays text
//   - no uncaught error, no CSP violation, no request off the page's origin
// Run: node site/app/screens/passport/test/browser.smoke.mjs [--shots <dir>]   (LEEWAY_CHROME=<chrome>; skipped without)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const arg = (k) => { const i = process.argv.indexOf(k); return i > 0 ? path.resolve(process.argv[i + 1]) : null; };
const shots = arg('--shots');
const chrome = process.env.LEEWAY_CHROME || (process.platform === 'win32' ? 'C:/Program Files/Google/Chrome/Application/chrome.exe' : '');
if (!chrome || !fs.existsSync(chrome)) { console.log('- passport browser smoke skipped (set LEEWAY_CHROME)'); process.exit(0); }
if (typeof WebSocket !== 'function') { console.error('needs Node 22+ (global WebSocket)'); process.exit(2); }
const { startBrowser, sleep } = await import(pathToFileURL(path.join(here, '../../merchants/test/_cdp.mjs')).href);
const core = await import(pathToFileURL(path.join(here, '..', 'passport-core.js')).href);

let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${String(extra).slice(0, 400)}` : ''}`); };

/* ---------------- passports for today ---------------- */
const V = JSON.parse(fs.readFileSync(path.join(here, 'vectors.json'), 'utf8'));
const PKCS8 = '302e020100300506032b657004220420';
const priv = crypto.createPrivateKey({ key: Buffer.from(PKCS8 + V.keys.owner.seed_hex, 'hex'), format: 'der', type: 'pkcs8' });
const base = core.decodeToken(V.vectors.find((v) => v.name === 'valid token').input).passport;
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const sha = async (b) => crypto.createHash('sha256').update(b).digest('hex');
async function make(over = {}, limits = {}) {
  const t = Math.floor(Date.now() / 1000) * 1000;
  const p = JSON.parse(JSON.stringify(base));
  Object.assign(p, { issued_at: iso(t - 3600e3), expires_at: iso(t + 7 * 86400e3 - 3600e3), id: `lp_${crypto.randomBytes(8).toString('hex')}`, nonce: crypto.randomBytes(16).toString('base64url') }, over);
  Object.assign(p.limits, limits);
  p.policy_hash = await core.policyHash(p.limits, sha);
  return core.envelopeOf(p, crypto.sign(null, Buffer.from(core.signingBytes(p)), priv).toString('base64'));
}
const good = await make();
const goodTok = core.encodeToken(good);
const tampered = JSON.parse(JSON.stringify(good)); tampered.passport.limits.daily_usd = 3000;
const expired = await make({ issued_at: iso(Date.now() - 9 * 86400e3), expires_at: iso(Date.now() - 2 * 86400e3) });
const hostile = await make({ agent: { ...base.agent, label: '<img src=x onerror=alert(1)>' } });
const fp = (await core.fingerprint(core.spkiOf(good.passport.owner.public_key), sha));

const b = await startBrowser({ shots });
const watchdog = setTimeout(async () => { console.log('✕ smoke timed out'); try { await b.close(); } catch { /* gone */ } process.exit(1); }, 240_000);
const SET = `try { localStorage.setItem('lw:intro-seen', '1'); } catch {}`;
await b.send('Page.addScriptToEvaluateOnNewDocument', { source: SET }, b.S);
const shot = async (name) => {
  if (!shots) return;
  const { data } = await b.send('Page.captureScreenshot', { format: 'png' }, b.S);
  fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, 'base64'));
};
// a later part of the screen: scroll the element to the top of the viewport, then shoot
const at = async (name, sel) => {
  if (!shots) return;
  await b.ev(`(() => { const el = document.querySelector(${JSON.stringify(`.scr-passport ${sel}`)}); if (el) el.scrollIntoView({ block: 'start' }); return true; })()`);
  await sleep(600);
  await shot(name);
};
const txt = (sel) => b.ev(`(document.querySelector(${JSON.stringify(`.scr-passport ${sel}`)}) || {}).textContent || ''`);
let loads = 0;
// a new document each time (a hash change alone keeps the page)
const openApp = async (hash) => { await b.open(`/app/index.html?n=${++loads}${hash}`); await b.waitFor('document.querySelector(".scr-passport .pp-hero, .scr-passport .pp-card, .scr-passport .lw-empty, .scr-passport .pp-pastebox")', 20000); await sleep(700); };

try {
  /* parity in the browser */
  await b.open('/app/index.html#/more');
  await b.waitFor('document.querySelector(".lw-row")', 20000);
  const parity = await b.ev(`(async () => {
    const core = await import('/app/screens/passport/passport-core.js');
    const C = await import('/app/screens/passport/crypto.js');
    const V = await (await fetch('/app/screens/passport/test/vectors.json')).json();
    const a = await C.adapters({ fresh: true });
    const bad = [];
    for (const v of V.vectors) {
      const r = await core.verifyPassport(v.input, { now: Date.parse(v.now), verifyEd25519: a.verifyEd25519, sha256Hex: a.sha256Hex, ...v.options });
      const got = { verdict: r.verdict, fingerprint: r.fingerprint, pin: r.pin, stale: r.stale, checks: r.checks.map((c) => c.id + ':' + c.status) };
      if (JSON.stringify(got) !== JSON.stringify(v.expect)) bad.push(v.name);
    }
    return { n: V.vectors.length, bad, via: a.via };
  })()`);
  check(`browser parity: every vector verified in Chromium gives server/src's result (${parity.n}, ${parity.via})`, parity.bad.length === 0 && parity.n >= 260 && parity.via === 'webcrypto', parity.bad.slice(0, 5).join('; '));
  check('More lists Agent Passport under Tools', await b.ev(`[...document.querySelectorAll('.lw-row[data-nav="#/passport"]')].some((r) => /Agent Passport/.test(r.textContent))`));

  /* the public verify view, outside Telegram */
  await openApp(`#/passport/verify?p=${goodTok}`);
  check('verify view outside Telegram: Valid, with the card', (await txt('.pp-hero__w')) === 'Valid' && (await b.ev('Boolean(document.querySelector(".scr-passport .pp-card"))')), await txt('.pp-hero'));
  check('it names what it proves and what it does not', /What this proves/.test(await txt('.pp-proves')) && /same OS user/.test(await txt('.pp-proves')) && !/guarantee|certified|partner/i.test(await b.ev('document.body.innerText')));
  check('the owner key is new on this device: "Not pinned here"; the policy is not compared (no console)', /Not pinned here/.test(await txt('.pp-owner')) && /Open the Console tab/.test(await txt('.pp-note')));
  check('the card shows the signed limits ($5 per payment, $30 a day) and the short owner key', /\$5/.test(await txt('.pp-card__grid')) && /\$30/.test(await txt('.pp-card__grid')) && (await txt('.pp-card__fp b')) === core.shortFingerprint(fp));
  check('checked with WebCrypto in this browser', /WebCrypto/.test(await txt('.pp-hero__via')));
  await shot('01-verify-valid');
  await at('02-verify-owner-checks', '.pp-owner');
  await at('02b-verify-proves', '.pp-proves');
  await at('02c-verify-limits', '.pp-kv');
  await b.ev(`[...document.querySelectorAll('.scr-passport .pp-owner button')].find((x) => /Pin this owner/.test(x.textContent)).click()`);
  await sleep(600);
  check('pin: "Same owner as before"', /Same owner as before/.test(await txt('.pp-owner')));
  await openApp(`#/passport/verify?p=${goodTok}`);
  check('after a reload the pin holds: the pin check says "same owner as before"', /same owner as before/.test(await b.ev(`document.querySelector('.scr-passport').innerText`)));
  await b.ev(`[...document.querySelectorAll('.scr-passport button')].find((x) => /Keep it on this device/.test(x.textContent)).click()`);
  await sleep(600);
  check('keep: stored on this device', await b.ev(`JSON.parse(localStorage.getItem('leeway.passport.v1')).mine.token === ${JSON.stringify(goodTok)}`));

  /* mine */
  await openApp('#/passport');
  check('#/passport: the kept passport, Valid, with a QR code of the link', /Valid/.test(await txt('.pp-chip')) && (await b.ev('Boolean(document.querySelector(".scr-passport .pp-qr__svg path.pp-qr__fg"))')));
  const t1 = await txt('.pp-left__v'); await sleep(1500); const t2 = await txt('.pp-left__v');
  check('the time left ticks (6d …)', /^6d \d+h$/.test(t1) && t2.length > 0, `${t1} / ${t2}`);
  await shot('03-mine');
  await at('04-mine-share', '.pp-share');

  /* Home */
  await b.open('/app/index.html#/home');
  await b.waitFor('document.querySelector(\'[data-card="passport"]\')', 20000);
  await sleep(900);
  check('Home: the passport card, with the label and the time left', /Research bot/.test(await b.ev(`document.querySelector('[data-card="passport"]').textContent`)) && /left/.test(await b.ev(`document.querySelector('[data-card="passport"]').textContent`)));
  await b.ev(`document.querySelector('[data-card="passport"]').scrollIntoView({ block: 'center' })`); await sleep(500);
  await shot('05-home-card');

  /* tampered, expired, stale, hostile */
  await openApp(`#/passport/verify?p=${core.encodeToken(tampered)}`);
  check('tampered: Invalid, the signature check fails, no card, no owner or limits (even for a pinned key)', (await txt('.pp-hero__w')) === 'Invalid' && !/Research bot/.test(await txt('.pp-hero')) && !(await b.ev('Boolean(document.querySelector(".scr-passport .pp-proves"))')) && /Fail/.test(await txt('.lw-list')) && !(await b.ev('Boolean(document.querySelector(".scr-passport .pp-card, .scr-passport .pp-owner, .scr-passport .pp-kv"))')) && !/Same owner as before/.test(await b.ev(`document.querySelector('.scr-passport').innerText`)));
  await shot('06-verify-tampered');
  await openApp(`#/passport/verify?p=${core.encodeToken(expired)}`);
  check('expired: Expired', (await txt('.pp-hero__w')) === 'Expired');
  await shot('07-verify-expired');
  await b.ev(`sessionStorage.setItem('lw:passport:console', JSON.stringify({ v: 1, machine_id: ${JSON.stringify(good.passport.machine.id)}, policy_hash: '${'ab'.repeat(32)}', at: Date.now() }))`);
  await openApp(`#/passport/verify?p=${goodTok}`);
  check('the Owner Console reports another policy hash: Stale, "the owner has changed the policy since"', (await txt('.pp-hero__w')) === 'Stale' && /the owner has changed the policy since/.test(await b.ev(`document.querySelector('.scr-passport').innerText`)));
  await shot('08-verify-stale');
  await b.ev(`sessionStorage.removeItem('lw:passport:console')`);
  await openApp(`#/passport/verify?p=${core.encodeToken(hostile)}`);
  check('a hostile label stays text (no element from it)', (await txt('.pp-card__name')) === '<img src=x onerror=alert(1)>' && !(await b.ev('Boolean(document.querySelector(".scr-passport img"))')));
  await openApp('#/passport/verify');
  check('verify without a token: the paste box', await b.ev('Boolean(document.querySelector(".scr-passport .pp-paste"))'));
  await b.ev(`(() => { const t = document.querySelector('.scr-passport .pp-paste'); t.value = ${JSON.stringify(JSON.stringify(good, null, 2))}; [...document.querySelectorAll('.scr-passport button')].find((x) => /Check it/.test(x.textContent)).click(); })()`);
  await b.waitFor('document.querySelector(".scr-passport .pp-hero")', 10000); await sleep(500);
  check('pasting the .json file: Valid, and the address carries its token', (await txt('.pp-hero__w')) === 'Valid' && (await b.ev('location.hash')).includes('lp1_'));
  await shot('09-paste-file');

  // 1.10 F4: the fuzz crash inputs pasted into the verify view: "Invalid", and the screen keeps working (no throw)
  for (const f of fs.readdirSync(path.join(here, 'fuzz')).filter((x) => /^verify-threw-\d+\.json$/.test(x)).sort()) {
    const text = fs.readFileSync(path.join(here, 'fuzz', f), 'utf8');
    await openApp('#/passport/verify');
    await b.ev(`(() => { const t = document.querySelector('.scr-passport .pp-paste'); t.value = ${JSON.stringify(text)}; [...document.querySelectorAll('.scr-passport button')].find((x) => /Check it/.test(x.textContent)).click(); })()`);
    await b.waitFor('document.querySelector(".scr-passport .pp-hero__w") || document.querySelector(".scr-passport .lw-empty")', 10000).catch(() => null); await sleep(300);
    const errs = await b.ev('window.__errs');
    check(`fuzz crash input ${f} pasted: Invalid, no uncaught error`, (await txt('.pp-hero__w')) === 'Invalid' && errs.length === 0, `${await txt('.pp-hero__w')} ${JSON.stringify(errs)}`);
  }
  await shot('10-paste-fuzz-invalid');

  // a second link while the verify view is up: same path, another query
  await openApp(`#/passport/verify?p=${goodTok}`);
  await b.ev(`location.hash = '#/passport/verify?p=${core.encodeToken(tampered)}'`);
  await b.waitFor(`document.querySelector('.scr-passport .pp-hero__w') && document.querySelector('.scr-passport .pp-hero__w').textContent === 'Invalid'`, 8000).catch(() => null);
  check('another passport link opened while the verify view is up: the new one is checked', (await txt('.pp-hero__w')) === 'Invalid');
  const errs = await b.ev('window.__errs'), csp = await b.ev('window.__csp');
  check('no uncaught error, no CSP violation', errs.length === 0 && csp.length === 0, JSON.stringify([errs, csp]));
  check('no request off the page\'s origin', b.foreign.length === 0, b.foreign.slice(0, 3).join(' '));
} catch (e) {
  check(`smoke ran to the end (${e.message})`, false);
} finally {
  clearTimeout(watchdog);
  // a graceful close takes the renderer processes with it (a kill of the main process alone can leave them a while)
  try { await Promise.race([b.send('Browser.close'), sleep(3000)]); } catch { /* closed */ }
  await b.close();
}
console.log(`\npassport browser smoke: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
