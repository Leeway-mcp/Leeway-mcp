import './webcrypto.mjs';
// Leeway Guard 0.4 "Guarded by Leeway" badge: a page linking https://leeway.icu/agent/<slug> gets the profile document
// (https://leeway.icu/agent/<slug>.json, contract docs/specs/agent-profile-v1.md) fetched, and its signed Leeway
// Verified statement verified locally with the approved key pinned (lib/badge.js over lib/verified-core.js, the
// server's verifier). Offline: statements are signed here with Node's Ed25519; the fetch is mocked. Section 5 runs the
// shared vectors (docs/specs/vectors/agent-profile-v1.json), the same file the Crew service and the site are tested
// against. Usage: node test/badge.test.mjs
// Node 18 has no global WebCrypto (the browser has): give the test the same API from node:crypto
if (!globalThis.crypto?.subtle) { const { webcrypto } = await import("node:crypto"); Object.defineProperty(globalThis, "crypto", { value: webcrypto, configurable: true }); }
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SLUG_RE, PROFILE_RE, PROFILE_TYPE, MAX_SLUGS, MAX_PROFILE_BYTES, profileSlugs, profileUrl, fetchProfile, verifyBadge, NO_PROFILE } from '../lib/badge.js';
import { signingBytes, fingerprintFromHex, STATEMENT_TYPE } from '../lib/verified-core.js';

// Node 18 has no Ed25519 in WebCrypto (browsers and Node 20+ do): there the same checks run with node:crypto.
const subtleHasEd25519 = await (async () => { try { await crypto.webcrypto.subtle.importKey('raw', new Uint8Array(32), { name: 'Ed25519' }, false, ['verify']); return true; } catch (e) { return e?.name !== 'NotSupportedError' && !/Unrecognized|not supported/i.test(String(e?.message)); } })();
const nodeAdapters = {
  verifyEd25519: async (spki, msg, sig) => { try { return crypto.verify(null, Buffer.from(msg), crypto.createPublicKey({ key: Buffer.from(spki), format: 'der', type: 'spki' }), Buffer.from(sig)); } catch { return false; } },
  sha256Hex: async (bytes) => crypto.createHash('sha256').update(Buffer.from(bytes)).digest('hex'),
};
const vb = (profile, slug, opts = {}) => verifyBadge(profile, slug, subtleHasEd25519 ? opts : { adapters: nodeAdapters, ...opts });
if (!subtleHasEd25519) console.log('note: this Node has no Ed25519 in WebCrypto; verifying with node:crypto');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const ext = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NOW = Date.parse('2026-12-06T12:00:00Z');
const DAY = 86_400_000;

const newKey = () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  return { privateKey, spki, fingerprint: fingerprintFromHex(crypto.createHash('sha256').update(spki).digest('hex')) };
};
/** A statement signed by an owner key, as `leeway-mcp verified issue` writes it (spec v1 shape). */
function statement({ key = newKey(), agent = 'demo', issued = NOW - DAY, expires = NOW + 7 * DAY, edit = null } = {}) {
  const payload = {
    type: STATEMENT_TYPE, version: 1, id: 'lv_' + crypto.randomBytes(8).toString('hex'), issued_at: new Date(issued).toISOString(), expires_at: new Date(expires).toISOString(),
    issuer: { alg: 'Ed25519', public_key: key.spki.toString('base64'), fingerprint: key.fingerprint, role: 'owner' },
    subject: { agent_id: agent, mode: 'single-agent' },
    limits: { currency: 'USD', per_tx_usd: 25, daily_usd: 50, hard_cap_usd: 500, micro_allowance_usd: 1, velocity: { max_tx_per_hour: 20, max_micro_per_hour: 60 } },
    approval: { mode: 'above-micro-allowance', required_above_usd: 1, denied_above_usd: 500, owner_signature_required: true, channels: ['telegram'] },
    lists: {}, policy_file: null, ledger: { seq: 41, head: 'e3'.repeat(32) }, disclosed: [],
  };
  const value = crypto.sign(null, signingBytes(payload), key.privateKey).toString('base64');
  const env = { payload, signature: { alg: 'Ed25519', value, public_key: key.spki.toString('base64') } };
  if (edit) edit(env); // after signing: a tampered statement
  return { env, key, fingerprint: key.fingerprint };
}
/** The profile document the Crew service publishes at /agent/<slug>.json (profiles.mjs writeFiles). */
const profile = (st, { slug = 'demo-agent', name = 'Demo Agent', fingerprint = st.fingerprint, edit = null } = {}) => {
  const d = { type: PROFILE_TYPE, version: 1, slug, name, issuer_fingerprint: fingerprint, published_at: new Date(NOW - 3 * DAY).toISOString(), updated_at: new Date(NOW - DAY).toISOString(), reviewed_at: new Date(NOW - 3 * DAY).toISOString(), statement: st.env };
  if (edit) edit(d);
  return d;
};

/* ---------- 1. profile links ---------- */
check('PROFILE_RE: https leeway.icu/agent/<slug>, with or without a trailing slash, query or fragment', ['https://leeway.icu/agent/demo-agent', 'https://leeway.icu/agent/demo-agent/', 'https://leeway.icu/agent/demo-agent?ref=x', 'https://leeway.icu/agent/demo-agent#top'].every((u) => PROFILE_RE.test(u)));
check('PROFILE_RE: not http, not another host or path, not the .json file, not upper case, _ or ., not a slug the site cannot serve', ['http://leeway.icu/agent/demo', 'https://evil.example/agent/demo', 'https://leeway.icu/agents/demo', 'https://leeway.icu/agent/', 'https://leeway.icu/agent/demo.json', 'https://leeway.icu/agent/Demo-Agent', 'https://leeway.icu/agent/demo_agent', 'https://leeway.icu/agent/demo.agent', 'https://leeway.icu/agent/de--mo', 'https://leeway.icu/agent/' + 'a'.repeat(33), 'https://leeway.icu.evil.example/agent/demo'].every((u) => !PROFILE_RE.test(u)));
check('profileSlugs: distinct slugs in order, duplicates dropped, at most MAX_SLUGS', (() => { const s = profileSlugs(['https://x.example/', 'https://leeway.icu/agent/a-1', 'https://leeway.icu/agent/a-1/', 'https://leeway.icu/agent/b-2?x', 'https://leeway.icu/agent/c-3', 'https://leeway.icu/agent/d-4']); return s.join() === 'a-1,b-2,c-3' && s.length === MAX_SLUGS; })());
check('profileUrl: the profile document /agent/<slug>.json (not a statement.json path)', profileUrl('demo-agent') === 'https://leeway.icu/agent/demo-agent.json');
{
  const src = fs.readFileSync(path.join(ext, 'content.js'), 'utf8');
  const m = /const PROFILE_RE = (\/.+\/[a-z]*);/.exec(src);
  check('content.js uses the same profile link pattern as lib/badge.js (content scripts cannot import)', m && m[1] === String(PROFILE_RE), m?.[1]);
}

/* ---------- 2. verification ---------- */
const good = statement();
let r = await vb(profile(good), 'demo-agent', { now: NOW });
check('a current profile → VALID with the reviewed name, the statement\'s agent id, the pinned fingerprint, expiry and summary', r.status === 'VALID' && r.name === 'Demo Agent' && r.agent === 'demo' && r.fingerprint === good.fingerprint && r.expires_at === good.env.payload.expires_at && /^Agent demo is guarded: \$50\/day, per-tx \$25/.test(r.summary) && r.checks.find((c) => c.id === 'issuer').status === 'pass', `${r.status} · ${r.reason ?? ''} · ${r.summary}`);
check('the profile as JSON text verifies the same', (await vb(JSON.stringify(profile(good)), 'demo-agent', { now: NOW })).status === 'VALID');
r = await vb(profile(statement({ issued: NOW - 10 * DAY, expires: NOW - DAY })), 'demo-agent', { now: NOW });
check('a statement whose time has passed → EXPIRED (everything else verified)', r.status === 'EXPIRED' && /expired at/.test(r.reason) && r.fingerprint, `${r.status} · ${r.reason}`);
r = await vb(profile(statement({ edit: (e) => { e.payload.limits.daily_usd = 5000; } })), 'demo-agent', { now: NOW });
check('a payload changed after signing → INVALID (signature), no summary', r.status === 'INVALID' && /signature/.test(r.reason) && r.summary === null, r.reason.slice(0, 80));
r = await vb(profile(statement(), { fingerprint: newKey().fingerprint }), 'demo-agent', { now: NOW });
check('a statement signed by another key than the one the profile was approved with → INVALID (issuer, pinned)', r.status === 'INVALID' && /issuer: .*not by the expected key/.test(r.reason) && r.summary === null, r.reason.slice(0, 100));
// another first byte than the key's own (a random key's fingerprint starts with AA: once in 256 runs)
r = await vb(profile(statement({ edit: (e) => { const fp = e.payload.issuer.fingerprint; e.payload.issuer.fingerprint = (fp.startsWith('AA:') ? 'BB:' : 'AA:') + fp.slice(3); } })), 'demo-agent', { now: NOW });
check('a fingerprint that does not match the key → INVALID (issuer)', r.status === 'INVALID' && /issuer/.test(r.reason), r.reason.slice(0, 80));
r = await vb(profile(good, { slug: 'other-agent' }), 'demo-agent', { now: NOW });
check('a profile document for another name than the link → INVALID before any signature check', r.status === 'INVALID' && /another name/.test(r.reason) && r.checks.length === 0, r.reason);
r = await vb(good.env, 'demo-agent', { now: NOW });
check('a bare statement (the old statement.json shape) is not a profile → INVALID', r.status === 'INVALID' && /leeway\.agent\.profile v1/.test(r.reason), r.reason);
r = await vb(profile(good, { edit: (d) => { delete d.issuer_fingerprint; } }), 'demo-agent', { now: NOW });
check('a profile without the approved key (nothing to pin) → INVALID', r.status === 'INVALID' && /issuer key/.test(r.reason), r.reason);
r = await vb(profile(statement({ edit: (e) => { e.payload.extra = 1; } })), 'demo-agent', { now: NOW });
check('an unknown payload field → INVALID (format)', r.status === 'INVALID' && /format/.test(r.reason));
r = await vb('not json', 'demo-agent', { now: NOW });
check('text that is not JSON → INVALID', r.status === 'INVALID' && /not JSON/.test(r.reason));
r = await vb({ hello: 'world' }, 'demo-agent', { now: NOW });
check('an object that is not a profile → INVALID, no agent', r.status === 'INVALID' && r.agent === null);
r = await vb(profile(statement({ edit: (e) => { e.payload.expires_at = new Date(NOW - DAY).toISOString(); } })), 'demo-agent', { now: NOW });
check('an expiry edited after signing is INVALID, not EXPIRED (the signature fails too)', r.status === 'INVALID');

/* ---------- 3. fetching the profile ---------- */
const json = (body, status = 200, headers = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const got = (impl) => fetchProfile('demo-agent', { fetchImpl: impl, timeoutMs: 500 }).then((t) => ({ ok: true, text: t }), (e) => ({ ok: false, reason: e.message, code: e.code ?? null }));
let seen = null;
let f = await got(async (url, init) => { seen = { url, init }; return json(profile(good)); });
check('fetch: /agent/<slug>.json, no redirects, no credentials, no referrer, no cache, a timeout', f.ok && seen.url === 'https://leeway.icu/agent/demo-agent.json' && seen.init.redirect === 'error' && seen.init.credentials === 'omit' && seen.init.referrerPolicy === 'no-referrer' && seen.init.cache === 'no-store' && seen.init.signal instanceof AbortSignal);
f = await got(async () => json({ detail: 'Not found.' }, 404));
check('fetch: 404 → "publishes no profile", with the NO_PROFILE code', !f.ok && /publishes no profile/.test(f.reason) && f.code === NO_PROFILE, f.reason);
f = await got(async () => { throw new TypeError('fetch failed: unexpected redirect'); });
check('fetch: a redirect is refused', !f.ok && /redirect/.test(f.reason), f.reason);
f = await got(async () => json({}, 200, { 'content-length': String(MAX_PROFILE_BYTES + 1) }));
check('fetch: too large by content-length', !f.ok && /too large/.test(f.reason));
f = await got(async () => json('x'.repeat(MAX_PROFILE_BYTES + 1)));
check('fetch: too large by body', !f.ok && /too large/.test(f.reason));
f = await got(async () => json({}, 503));
check('fetch: another status is named, without the NO_PROFILE code', !f.ok && /503/.test(f.reason) && f.code === null);
f = await got(async () => { throw new TypeError('fetch failed'); });
check('fetch: leeway.icu unreachable → no NO_PROFILE code', !f.ok && /could not reach/.test(f.reason) && f.code === null, f.reason);

/* ---------- 4. background: the badge message, cached per slug ---------- */
const store = {};
// the background checks against the real clock, so its statement is dated from now, not from NOW
const live = statement({ issued: Date.now() - DAY, expires: Date.now() + 7 * DAY });
let onMessage, fetches = 0, answer = () => json(profile(live)), lastUrl = null;
globalThis.fetch = async (url) => { fetches++; lastUrl = url; return answer(url); };
globalThis.chrome = {
  storage: { local: { get: async (keys) => { const ks = keys == null ? Object.keys(store) : Array.isArray(keys) ? keys : [keys]; return Object.fromEntries(ks.filter((k) => k in store).map((k) => [k, structuredClone(store[k])])); }, set: async (o) => { Object.assign(store, structuredClone(o)); }, remove: async (k) => { delete store[k]; } } },
  runtime: { onMessage: { addListener: (fn) => { onMessage = fn; } }, onInstalled: { addListener: () => {} }, onStartup: { addListener: () => {} } },
  contextMenus: { onClicked: { addListener: () => {} }, removeAll: async () => {}, create: () => {} },
  tabs: { sendMessage: async () => {} },
};
await import('../background.js');
const send = (msg) => new Promise((res) => onMessage(msg, {}, res));
let b = await send({ type: 'badge', slug: 'demo-agent' });
check('background: badge → VALID with name, agent, fingerprint, expiry and summary, without the check list', b.status === 'VALID' && b.name === 'Demo Agent' && b.agent === 'demo' && b.fingerprint === live.fingerprint && b.summary && !('checks' in b) && fetches === 1 && lastUrl === 'https://leeway.icu/agent/demo-agent.json', `${b.status} ${b.reason ?? ''}`);
b = await send({ type: 'badge', slug: 'demo-agent' });
check('background: the second check of the same profile is served from the cache (one fetch)', b.status === 'VALID' && fetches === 1);
answer = () => json({ detail: 'Not found.' }, 404);
b = await send({ type: 'badge', slug: 'nobody-here' });
check('background: leeway.icu answers 404 (no such profile) → NOT_FOUND with the reason (0.4.1, review P3-5)', b.status === 'NOT_FOUND' && /publishes no profile/.test(b.reason), `${b.status} ${b.reason}`);
answer = () => json({}, 503);
b = await send({ type: 'badge', slug: 'route-down' });
check('background: another status → UNAVAILABLE ("not checked"), not NOT_FOUND', b.status === 'UNAVAILABLE' && /503/.test(b.reason), `${b.status} ${b.reason}`);
answer = () => { throw new TypeError('Failed to fetch'); };
b = await send({ type: 'badge', slug: 'unreachable' });
check('background: leeway.icu unreachable → UNAVAILABLE ("not checked")', b.status === 'UNAVAILABLE' && /could not reach/.test(b.reason), `${b.status} ${b.reason}`);
{
  const src = fs.readFileSync(path.join(ext, 'content.js'), 'utf8');
  check('content.js: NOT_FOUND is a warn toast "Guarded by Leeway · no profile found" saying only "No Leeway profile found for this agent."; UNAVAILABLE stays grey "not checked"',
    src.includes("NOT_FOUND: 'warn'") && src.includes("UNAVAILABLE: 'neutral'") && src.includes("NOT_FOUND: 'no profile found'") && src.includes("UNAVAILABLE: 'not checked'") && src.includes("'No Leeway profile found for this agent.'"));
}
const refused = [];
for (const bad of ['../etc', 'Demo-Agent', 'demo_agent', 'ab']) refused.push((await send({ type: 'badge', slug: bad })).status);
check('background: a slug the site cannot serve is refused without a fetch', refused.every((s) => s === 'INVALID') && fetches === 4, refused.join());

/* ---------- 5. the shared contract vectors (docs/specs/vectors/agent-profile-v1.json) ---------- */
{
  const vec = JSON.parse(fs.readFileSync(path.join(ext, '..', 'docs', 'specs', 'vectors', 'agent-profile-v1.json'), 'utf8'));
  const WANT = { verified: 'VALID', expired: 'EXPIRED', invalid: 'INVALID' };
  const bad = [];
  for (const v of vec.vectors) {
    const res = await vb(v.profile, v.slug, { now: Date.parse(v.now ?? vec.now) });
    const e = v.expect;
    const ok = res.status === WANT[e.verdict]
      && (e.stage === 'profile' ? res.checks.length === 0 : res.checks.length > 0)
      && Object.entries(e.checks || {}).every(([id, st]) => res.checks.find((c) => c.id === id)?.status === st)
      && (!('agent' in e) || res.agent === e.agent) && (!('fingerprint' in e) || res.fingerprint === e.fingerprint) && (!('expires_at' in e) || res.expires_at === e.expires_at);
    if (!ok) bad.push(`${v.name}: ${res.status} ${res.reason ?? ''}`);
  }
  check(`vectors: all ${vec.vectors.length} profile vectors give the contract's verdict, stage and checks`, bad.length === 0, bad.join(' | '));
  check('vectors: the canonical profile_text parses to the first vector\'s profile', JSON.stringify(JSON.parse(vec.profile_text)) === JSON.stringify(vec.vectors[0].profile));
  const linkBad = vec.links.filter((l) => (profileSlugs([l.href])[0] ?? null) !== l.slug);
  check(`vectors: all ${vec.links.length} profile links parse to the contract's slug (or none)`, linkBad.length === 0, linkBad.map((l) => l.href).join(' '));
  check('vectors: every slug in a link is a SLUG_RE slug, and the profile URL is the contract\'s', vec.links.every((l) => l.slug === null || SLUG_RE.test(l.slug)) && profileUrl('research-agent') === vec.urls.profile_json);
}

/* ---------- 6. the content script: every profile link the page shows is accounted for ---------- */
// One profile is fetched per page load (spec section 7): the first one linked. Other profiles linked then or later are
// named as not checked, and a VALID check next to them is not green. content.js runs unmodified in test/fake-page.mjs.
{
  const { makeTab, until, sleep } = await import('./fake-page.mjs');
  const src = fs.readFileSync(path.join(ext, 'content.js'), 'utf8');
  check('content.js caps the profiles it names at the same MAX_SLUGS as lib/badge.js', /const MAX_SLUGS = (\d+);/.exec(src)?.[1] === String(MAX_SLUGS));
  const VALID = { status: 'VALID', summary: 'Limits $25 per payment', expires_at: '2027-01-01T00:00:00Z', fingerprint: 'AB'.repeat(32) };
  const tabOf = () => makeTab({ badge: () => VALID, timerScale: (ms) => (ms === 1000 ? 10 : ms) });
  const link = (tab, slug) => { const a = tab.document.createElement('a'); a.setAttribute('href', `https://leeway.icu/agent/${slug}`); tab.document.body.appendChild(a); };
  const toasts = (tab) => tab.hosts().filter((x) => x.isConnected).map((x) => ({ text: x.shadow.textContent, tone: x.shadow.all((n) => /\btoast\b/.test(n.attrs.class || ''))[0]?.attrs.class ?? '' }));
  const fetched = (tab) => tab.sent.filter((m) => m.type === 'badge').map((m) => m.slug);

  let tab = tabOf();
  link(tab, 'first-agent'); link(tab, 'second-agent');
  await until(() => toasts(tab).length > 0, 1000);
  let t = toasts(tab);
  check('two profiles linked: one profile fetched (the first), one card', fetched(tab).join() === 'first-agent' && t.length === 1, `${fetched(tab)} · ${t.length}`);
  check('… the card is not green and names the second profile as not checked', /t-warn/.test(t[0]?.tone) && t[0].text.includes('leeway.icu/agent/second-agent') && /not checked/.test(t[0].text), JSON.stringify(t[0]));
  tab.stop();

  tab = tabOf();
  link(tab, 'first-agent');
  await until(() => toasts(tab).length > 0, 1000);
  check('one profile linked: the VALID card is green and says the page links it', /t-good/.test(toasts(tab)[0]?.tone) && toasts(tab)[0].text.includes('This page links the profile leeway.icu/agent/first-agent'), JSON.stringify(toasts(tab)[0]));
  link(tab, 'other-agent');
  await until(() => toasts(tab).length > 1, 1000);
  t = toasts(tab);
  check('a profile link added after the check: a warning names it as not checked, nothing more is fetched', t.length === 2 && /t-warn/.test(t[1].tone) && t[1].text.includes('leeway.icu/agent/other-agent') && /not checked/.test(t[1].text) && fetched(tab).join() === 'first-agent', JSON.stringify(t.map((x) => x.text.slice(0, 120))));
  link(tab, 'third-agent');
  await sleep(80);
  check('… once: a further link adds no card', toasts(tab).length === 2);
  tab.stop();

  tab = tabOf();
  await sleep(50);
  link(tab, 'late-agent');
  await until(() => toasts(tab).length > 0, 1000);
  check('the first profile link appears only after the page loaded: it is checked', fetched(tab).join() === 'late-agent' && toasts(tab).length === 1, `${fetched(tab)} · ${toasts(tab).length}`);
  tab.stop();
}

console.log(failed ? `\n${failed} check(s) failed` : '\nall badge checks passed');
process.exit(failed ? 1 : 0);
