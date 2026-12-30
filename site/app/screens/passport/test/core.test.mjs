// Agent Passport screen, offline (node, no network):
//   - passport-core.js is server/src/passport-core.js byte for byte (compared with the file when this checkout has it,
//     else with the SHA-256 of the version this copy was taken from);
//   - the 269 test vectors (server/scripts/passport-vectors.mjs: valid, stale, expired, not yet valid, wrong key,
//     tampered, 120 random passports and a tampered copy of each) give server/src's verdict, checks, fingerprint, pin
//     and stale flag through WebCrypto (crypto.js, as in the browser) and through the engine's plain-JS Ed25519
//     (the fallback for web views without Ed25519);
//   - crypto.js does not trust a WebCrypto that accepts a bad signature;
//   - model.js: keeping, pinning ("same owner as before"), the Owner Console report and the stale verdict ("the owner
//     has changed the policy since"), bridge.js; the screen's files (no innerHTML, scoped CSS).
import '../../../core/test/webcrypto.mjs'; // Node 18: WebCrypto as a global, as in the browser
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dir = path.resolve(here, '..');
const repo = path.resolve(dir, '../../../..');
const core = await import(pathToFileURL(path.join(dir, 'passport-core.js')).href);
const C = await import(pathToFileURL(path.join(dir, 'crypto.js')).href);
const M = await import(pathToFileURL(path.join(dir, 'model.js')).href);
const B = await import(pathToFileURL(path.join(dir, 'bridge.js')).href);

let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { if (ok) passed++; else failed++; console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${String(extra).slice(0, 400)}` : ''}`); };
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const mem = (init = {}) => { const m = new Map(Object.entries(init)); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), get size() { return m.size; } }; };

/* ---------------- the copy is server/src's file ---------------- */
// SHA-256 of server/src/passport-core.js on next/1.10-passport when this copy was taken; when both are in one checkout
// the files are compared directly
const SOURCE_SHA256 = 'e81a246c5b6ea5297ab3f1c7687324f0dab9c0e92132d4861fa035ff8c3f6de6';
const copy = fs.readFileSync(path.join(dir, 'passport-core.js'));
const server = path.join(repo, 'server', 'src', 'passport-core.js');
if (fs.existsSync(server)) check('passport-core.js is server/src/passport-core.js byte for byte', fs.readFileSync(server).equals(copy));
else check('passport-core.js is the server/src/passport-core.js it was copied from (SHA-256)', sha(copy) === SOURCE_SHA256, sha(copy));
const site = path.join(repo, 'site', 'js', 'passport-core.js');
// sync-site (1.10) writes the site copy with one GENERATED line on top; below it, the same bytes
if (fs.existsSync(site)) check('and site/js/passport-core.js (sync-site) is the same file under its GENERATED line', Buffer.from(fs.readFileSync(site, 'utf8').replace(/^\/\/ GENERATED from server\/src\/passport-core\.js[^\n]*\n/, '')).equals(copy));

/* ---------------- vectors ---------------- */
const V = JSON.parse(fs.readFileSync(path.join(here, 'vectors.json'), 'utf8'));
const docVectors = path.join(repo, 'docs', 'specs', 'vectors', 'passport-v1.json');
// line endings aside: docs/specs/vectors is LF by .gitattributes, this copy follows the checkout's setting
const lf = (f) => fs.readFileSync(f, 'utf8').replace(/\r\n/g, '\n');
if (fs.existsSync(docVectors)) check('test/vectors.json is docs/specs/vectors/passport-v1.json', lf(docVectors) === lf(path.join(here, 'vectors.json')));
check(`the vectors: ${V.vectors.length}, at least 120 random passports, every verdict`, V.vectors.length >= 260 && V.vectors.filter((v) => /^random \d+$/.test(v.name)).length >= 120 && ['valid', 'stale', 'expired', 'not-yet-valid', 'invalid'].every((x) => V.vectors.some((v) => v.expect.verdict === x)));
check('the token dictionary is the one the vectors were made with', sha(core.tokenDictionary()) === V.token_dictionary_sha256);
async function run(adapters, label) {
  const bad = [];
  for (const v of V.vectors) {
    const r = await core.verifyPassport(v.input, { now: Date.parse(v.now), verifyEd25519: adapters.verifyEd25519, sha256Hex: adapters.sha256Hex, ...v.options });
    const got = { verdict: r.verdict, fingerprint: r.fingerprint, pin: r.pin, stale: r.stale, checks: r.checks.map((c) => `${c.id}:${c.status}`) };
    if (JSON.stringify(got) !== JSON.stringify(v.expect)) bad.push(`${v.name}: ${got.verdict} vs ${v.expect.verdict}`);
  }
  check(`${label}: every vector gives server/src's verdict, checks, fingerprint, pin and stale flag (${V.vectors.length})`, bad.length === 0, bad.slice(0, 4).join('; '));
}
const web = await C.adapters({ subtle: globalThis.crypto.subtle, fresh: true });
check('crypto.js picks WebCrypto where it verifies RFC 8032 test 1', web.via === 'webcrypto');
await run(web, 'WebCrypto Ed25519');
const eng = await C.adapters({ subtle: null, fresh: true });
check('crypto.js falls back to the engine\'s plain-JS Ed25519 without WebCrypto', eng.via === 'engine');
await run(eng, 'plain-JS Ed25519 (engine/runtime.js)');
const liar = { importKey: async () => ({}), verify: async () => true, digest: (a, b) => globalThis.crypto.subtle.digest(a, b) };
check('a WebCrypto that accepts any signature is not used', (await C.webCryptoWorks(liar)) === false && (await C.adapters({ subtle: liar, fresh: true })).via === 'engine');
const noEd = { importKey: async () => { throw Object.assign(new Error('x'), { name: 'NotSupportedError' }); }, verify: async () => false, digest: (a, b) => globalThis.crypto.subtle.digest(a, b) };
check('a WebCrypto without Ed25519 falls back too', (await C.adapters({ subtle: noEd, fresh: true })).via === 'engine');

/* ---------------- 1.10 F4: verifyPassport never throws (the fuzz crash inputs, test/fuzz/) ---------------- */
// four inputs that made the pre-1.10 verifier throw (a RangeError from String() of an array nested ~5,000 deep): each one,
// as the text a paste gives and as the parsed object, through both crypto adapters, is an "invalid" verdict, never a throw
{
  const fuzz = fs.readdirSync(path.join(here, 'fuzz')).filter((f) => /^verify-threw-\d+\.json$/.test(f)).sort();
  const bad = [];
  for (const [label, a] of [['WebCrypto', web], ['plain JS', eng]]) {
    for (const f of fuzz) {
      const text = fs.readFileSync(path.join(here, 'fuzz', f), 'utf8');
      for (const [form, input] of [['text', text], ['object', JSON.parse(text)]]) {
        try {
          const r = await core.verifyPassport(input, { now: Date.parse('2026-12-25T12:00:00Z'), verifyEd25519: a.verifyEd25519, sha256Hex: a.sha256Hex });
          if (r?.verdict !== 'invalid') bad.push(`${label} ${f} ${form}: ${r?.verdict}`);
        } catch (e) { bad.push(`${label} ${f} ${form}: threw ${e?.name}`); }
      }
    }
  }
  check(`the ${fuzz.length} fuzz crash inputs: every one is "invalid" (text and object, both adapters), none throws`, fuzz.length === 4 && bad.length === 0, bad.join('; '));
  // an adapter that throws is an invalid verdict too, not an exception
  let thrown = null, r = null;
  try { r = await core.verifyPassport(V.vectors.find((v) => v.expect.verdict === 'valid').input, { now: Date.parse('2026-12-25T12:00:00Z'), verifyEd25519: async () => { throw new Error('boom'); }, sha256Hex: web.sha256Hex }); } catch (e) { thrown = e; }
  check('a crypto adapter that throws gives an invalid verdict, not an exception', !thrown && r?.verdict === 'invalid', String(thrown || r?.verdict));
}

/* ---------------- model ---------------- */
const PKCS8 = '302e020100300506032b657004220420';
const key = (seed) => { const priv = crypto.createPrivateKey({ key: Buffer.from(PKCS8 + seed, 'hex'), format: 'der', type: 'pkcs8' }); return { priv, pub: crypto.createPublicKey(priv).export({ format: 'der', type: 'spki' }).toString('base64') }; };
const K = key(V.keys.owner.seed_hex), K2 = key(V.keys.other.seed_hex);
const NOW = Date.parse('2026-12-25T12:00:00Z');
const valid = V.vectors.find((v) => v.name === 'valid token');
const env = core.decodeToken(valid.input);
const P = env.passport;
const sign = (p, k) => core.envelopeOf(p, crypto.sign(null, Buffer.from(core.signingBytes(p)), k.priv).toString('base64'));
const local = mem(), session = mem();
const r0 = await M.verify(valid.input, { adapters: web, storage: local, session, now: NOW });
check('verify: valid, a new owner key here, the machine not compared (no console report), with the reason', r0.verdict === 'valid' && r0.pin === 'new' && r0.stale === null && /Open the Console tab paired with this machine/.test(r0.consoleNote));
check('keepMine: a valid passport is kept with its summary', M.keepMine(local, r0, NOW) && M.readStore(local).mine.token === valid.input && M.readStore(local).mine.label === 'Research bot' && M.readStore(local).mine.fingerprint === core.normFingerprint(r0.fingerprint));
check('keepMine: an invalid one is not', !M.keepMine(local, { ...r0, verdict: 'invalid' }, NOW) && M.readStore(local).mine.token === valid.input);
check('pin: then the same owner key says "same owner as before"', M.pin(local, r0.fingerprint, 'Research bot', NOW) && (await M.verify(valid.input, { adapters: web, storage: local, session, now: NOW })).checks.find((c) => c.id === 'pin').detail.includes('same owner as before'));
check('pins: stored upper-case hex, de-duplicated, unpin removes', M.pin(local, r0.fingerprint.toLowerCase(), null, NOW) && M.readStore(local).pins.length === 1 && M.unpin(local, r0.fingerprint) && M.readStore(local).pins.length === 0);
// the Owner Console's report
check('bridge: a state without a policy hash records the machine id only', B.publishConsoleState({ pending: [] }, P.machine.id, { storage: session, now: NOW }) && M.readConsoleReport(session, NOW).policy_hash === null);
check('verify: the console reports no hash: says it needs a newer Leeway', /does not report a policy hash/.test((await M.verify(valid.input, { adapters: web, storage: local, session, now: NOW })).consoleNote));
B.publishConsoleState({ passport: { policy_hash: P.policy_hash } }, P.machine.id, { storage: session, now: NOW });
const same = await M.verify(valid.input, { adapters: web, storage: local, session, now: NOW });
check('verify: the console reports the same policy hash: valid, compared', same.verdict === 'valid' && same.stale === false && same.consoleNote === null && /from your Owner Console/.test(same.checks.find((c) => c.id === 'machine').detail));
B.publishConsoleState({ passport: { policy_hash: 'ab'.repeat(32) } }, P.machine.id, { storage: session, now: NOW });
const st = await M.verify(valid.input, { adapters: web, storage: local, session, now: NOW });
check('verify: the console reports another hash: stale, "the owner has changed the policy since"', st.verdict === 'stale' && st.stale === true && /the owner has changed the policy since this passport was issued/.test(st.checks.find((c) => c.id === 'machine').detail));
B.publishConsoleState({ passport: { policy_hash: 'ab'.repeat(32) } }, 'AnotherMachine0000000x', { storage: session, now: NOW });
const other = await M.verify(valid.input, { adapters: web, storage: local, session, now: NOW });
check('verify: a console paired with another machine is not compared', other.verdict === 'valid' && /paired with another machine/.test(other.consoleNote));
check('the console report is ignored after 10 minutes', M.readConsoleReport(session, NOW + 11 * 60_000) === null);
check('bridge: a malformed machine id is not recorded', B.publishConsoleState({}, '../x', { storage: mem() }) === false);
// expired, wrong key, tampered through the model
check('verify: expired after the date', (await M.verify(valid.input, { adapters: web, now: Date.parse(P.expires_at) + 1 })).verdict === 'expired');
const t = JSON.parse(JSON.stringify(env)); t.passport.limits.daily_usd = 9999;
check('verify: a tampered card is invalid', (await M.verify(core.encodeToken(t), { adapters: web, now: NOW })).verdict === 'invalid');
const foreign = sign({ ...P, owner: { public_key: K2.pub } }, K2);
const fr = await M.verify(core.encodeToken(foreign), { adapters: web, now: NOW, expectKey: r0.fingerprint });
check('verify: signed by another owner key while this one is expected: invalid', fr.verdict === 'invalid' && fr.checks.some((c) => c.id === 'owner_key' && c.status === 'fail'));
const fileForm = await M.verify(JSON.stringify(env, null, 2), { adapters: web, now: NOW });
check('verify: the .json file form gives the token back (for the link)', fileForm.verdict === 'valid' && fileForm.token === valid.input);
check('the signing key in this test is the vectors\' owner', env.passport.owner.public_key === K.pub);
// display helpers
check('leftText', M.leftText(6 * 86400e3 + 5 * 3600e3) === '6d 5h' && M.leftText(3 * 3600e3 + 120e3) === '3h 2m' && M.leftText(65e3) === '1m 5s' && M.leftText(-1) === 'expired');
const mrz = M.mrzOf(P, r0.fingerprint);
check('the MRZ lines come from signed fields only', mrz[0].startsWith('P<LEEWAY<<RESEARCH<BOT') && mrz[1].startsWith(r0.fingerprint.replace(/:/g, '').slice(0, 20)) && /CONTAINE/.test(mrz[1]));
check('headline limits', JSON.stringify(M.headline(P.limits).map((x) => x.v)) === JSON.stringify(['$5', '$30', '$1', '$500']));
check('the store survives junk', M.readStore(mem({ [M.STORE_KEY]: '{"v":1,"mine":{"token":"x"},"pins":[{"fp":"zz"}]}' })).mine === null && M.readStore(mem({ [M.STORE_KEY]: 'not json' })).pins.length === 0);

/* ---------------- the screen's files ---------------- */
const src = ['index.js', 'model.js', 'crypto.js', 'bridge.js'].map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
check('no innerHTML, no eval, no inline style attribute in the screen\'s files', !/innerHTML|outerHTML|insertAdjacentHTML|\beval\(|new Function\(|style=/.test(src));
check('no fetch, no network: the check runs in this browser', !/\bfetch\(|XMLHttpRequest|WebSocket|sendBeacon/.test(src + copy.toString()));
check('copy rules: no "guarantee", "certified", "partner"', !/guarantee|certif|partner/i.test(src + core.PROVEN.join(' ') + core.NOT_PROVEN.join(' ')));
const css = fs.readFileSync(path.join(dir, 'passport.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/@keyframes[^{]+\{(?:[^{}]*\{[^}]*\})*[^}]*\}/g, '');
const sels = [...css.matchAll(/(^|[{}])\s*([^{}@]+)\{/g)].map((m) => m[2].trim()).filter(Boolean);
check('passport.css: every rule is scoped under .scr-passport', sels.every((s) => s.split(',').every((x) => x.trim().startsWith('.scr-passport'))), sels.filter((s) => !s.startsWith('.scr-passport')).slice(0, 3).join(' | '));

// the empty state's sample (sample.js) is what make-sample.mjs writes from the one sample world (review 18ba F8), and it
// checks out as valid at its own moment
{
  const S = await import(pathToFileURL(path.join(dir, 'sample.js')).href);
  const G = await import(pathToFileURL(path.join(here, 'make-sample.mjs')).href);
  check('sample passport: sample.js is what make-sample.mjs writes (token, moment, fingerprint)', (await G.build()) === fs.readFileSync(path.join(dir, 'sample.js'), 'utf8').replace(/\r\n/g, '\n'));
  const W = (await import(pathToFileURL(path.join(dir, '../../core/sample-world.js')).href)).SAMPLE_WORLD;
  const P = core.decodeToken(S.SAMPLE_TOKEN).passport;
  check('sample passport: the sample world\'s agent and limits (the Console preview\'s Research agent, $10 a payment, $50 a day)', P.agent.id === W.agents.research.id && P.agent.label === W.agents.research.name && P.limits.per_payment_usd === W.perPaymentUsd && P.limits.daily_usd === W.dailyLimitUsd && P.limits.approval.above_usd === W.perPaymentUsd && P.limits.micro_allowance_usd === W.microAllowanceUsd, JSON.stringify({ agent: P.agent, per: P.limits.per_payment_usd, day: P.limits.daily_usd }));
  const a = C.adapters ? await C.adapters() : null;
  if (a) {
    const r = await core.verifyPassport(S.SAMPLE_TOKEN, { now: Date.parse(S.SAMPLE_AT), verifyEd25519: a.verifyEd25519, sha256Hex: a.sha256Hex, pinned: [], machine: null, expectKey: null });
    check('sample passport: valid at SAMPLE_AT (signature, policy hash and time pass)', r.verdict === 'valid' && r.checks.find((c) => c.id === 'signature')?.status === 'pass', r.verdict);
  }
}

console.log(`\npassport screen: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
