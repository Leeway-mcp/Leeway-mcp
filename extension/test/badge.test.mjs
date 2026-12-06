// Leeway Guard 0.4 "Guarded by Leeway" badge: a page linking https://leeway.icu/agent/<slug> gets the profile's signed
// Leeway Verified statement verified locally (lib/badge.js over lib/verified-core.js, the server's verifier). Offline:
// statements are signed here with Node's Ed25519; the fetch is mocked. Usage: node test/badge.test.mjs
import crypto from 'node:crypto';
import { PROFILE_RE, MAX_SLUGS, MAX_STATEMENT_BYTES, profileSlugs, statementUrl, fetchStatement, verifyBadge } from '../lib/badge.js';
import { signingBytes, fingerprintFromHex, STATEMENT_TYPE } from '../lib/verified-core.js';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const NOW = Date.parse('2026-12-06T12:00:00Z');
const DAY = 86_400_000;

/** A statement signed by a fresh owner key, as `leeway-mcp verified issue` writes it (spec v1 shape). */
function statement({ agent = 'demo-agent', issued = NOW - DAY, expires = NOW + 7 * DAY, edit = null } = {}) {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const fingerprint = fingerprintFromHex(crypto.createHash('sha256').update(spki).digest('hex'));
  const payload = {
    type: STATEMENT_TYPE, version: 1, id: 'lv_' + crypto.randomBytes(8).toString('hex'), issued_at: new Date(issued).toISOString(), expires_at: new Date(expires).toISOString(),
    issuer: { alg: 'Ed25519', public_key: spki.toString('base64'), fingerprint, role: 'owner' },
    subject: { agent_id: agent, mode: 'single-agent' },
    limits: { currency: 'USD', per_tx_usd: 25, daily_usd: 50, hard_cap_usd: 500, micro_allowance_usd: 1, velocity: { max_tx_per_hour: 20, max_micro_per_hour: 60 } },
    approval: { mode: 'above-micro-allowance', required_above_usd: 1, denied_above_usd: 500, owner_signature_required: true, channels: ['telegram'] },
    lists: {}, policy_file: null, ledger: { seq: 41, head: 'e3'.repeat(32) }, disclosed: [],
  };
  const value = crypto.sign(null, signingBytes(payload), privateKey).toString('base64');
  const env = { payload, signature: { alg: 'Ed25519', value, public_key: spki.toString('base64') } };
  if (edit) edit(env); // after signing: a tampered statement
  return { env, fingerprint };
}

/* ---------- 1. profile links ---------- */
check('PROFILE_RE: https leeway.icu/agent/<slug>, with or without a trailing slash, query or fragment', ['https://leeway.icu/agent/demo-agent', 'https://leeway.icu/agent/demo-agent/', 'https://leeway.icu/agent/demo-agent?ref=x', 'https://leeway.icu/agent/Demo.Agent_1#top'].every((u) => PROFILE_RE.test(u)));
check('PROFILE_RE: not http, not another host, not another path, not a slug over 32 characters', ['http://leeway.icu/agent/demo', 'https://evil.example/agent/demo', 'https://leeway.icu/agents/demo', 'https://leeway.icu/agent/', 'https://leeway.icu/agent/' + 'a'.repeat(33), 'https://leeway.icu.evil.example/agent/demo'].every((u) => !PROFILE_RE.test(u)));
check('profileSlugs: distinct slugs in order, case-insensitive duplicates dropped, at most MAX_SLUGS', (() => { const s = profileSlugs(['https://x.example/', 'https://leeway.icu/agent/a1', 'https://leeway.icu/agent/A1/', 'https://leeway.icu/agent/b2?x', 'https://leeway.icu/agent/c3', 'https://leeway.icu/agent/d4']); return s.join() === 'a1,b2,c3' && s.length === MAX_SLUGS; })());
check('statementUrl: statement.json next to the profile, slug encoded', statementUrl('demo-agent') === 'https://leeway.icu/agent/demo-agent/statement.json');

/* ---------- 2. verification ---------- */
const good = statement();
let r = await verifyBadge(good.env, 'demo-agent', { now: NOW });
check('a current, well-formed, signed statement for the profile → VALID with the agent, fingerprint, expiry and summary', r.status === 'VALID' && r.agent === 'demo-agent' && r.fingerprint === good.fingerprint && r.expires_at === good.env.payload.expires_at && /^Agent demo-agent is guarded: \$50\/day, per-tx \$25/.test(r.summary), `${r.status} · ${r.reason ?? ''} · ${r.summary}`);
check('the slug is matched case-insensitively and as JSON text', (await verifyBadge(JSON.stringify(good.env), 'Demo-Agent', { now: NOW })).status === 'VALID');
r = await verifyBadge(statement({ issued: NOW - 10 * DAY, expires: NOW - DAY }).env, 'demo-agent', { now: NOW });
check('a statement whose time has passed → EXPIRED (everything else verified)', r.status === 'EXPIRED' && /expired at/.test(r.reason) && r.fingerprint, `${r.status} · ${r.reason}`);
r = await verifyBadge(statement({ edit: (e) => { e.payload.limits.daily_usd = 5000; } }).env, 'demo-agent', { now: NOW });
check('a payload changed after signing → INVALID (signature), no summary', r.status === 'INVALID' && /signature/.test(r.reason) && r.summary === null, r.reason.slice(0, 80));
r = await verifyBadge(statement({ edit: (e) => { e.payload.issuer.fingerprint = 'AA:' + e.payload.issuer.fingerprint.slice(3); } }).env, 'demo-agent', { now: NOW });
check('a fingerprint that does not match the key → INVALID (issuer)', r.status === 'INVALID' && /issuer/.test(r.reason), r.reason.slice(0, 80));
r = await verifyBadge(statement({ agent: 'other-agent' }).env, 'demo-agent', { now: NOW });
check('a valid statement for another agent than the profile → INVALID, naming both', r.status === 'INVALID' && /for agent other-agent, the profile is demo-agent/.test(r.reason), r.reason);
r = await verifyBadge(statement({ edit: (e) => { e.payload.extra = 1; } }).env, 'demo-agent', { now: NOW });
check('an unknown payload field → INVALID (format)', r.status === 'INVALID' && /format/.test(r.reason));
r = await verifyBadge('not json', 'demo-agent', { now: NOW });
check('text that is not JSON → INVALID', r.status === 'INVALID' && /not JSON/.test(r.reason));
r = await verifyBadge({ hello: 'world' }, 'demo-agent', { now: NOW });
check('an object that is not a statement → INVALID, no agent', r.status === 'INVALID' && r.agent === null);
r = await verifyBadge(statement({ edit: (e) => { e.payload.expires_at = new Date(NOW - DAY).toISOString(); } }).env, 'demo-agent', { now: NOW });
check('an expiry edited after signing is INVALID, not EXPIRED (the signature fails too)', r.status === 'INVALID');

/* ---------- 3. fetching the statement ---------- */
const json = (body, status = 200, headers = {}) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const got = (impl) => fetchStatement('demo-agent', { fetchImpl: impl, timeoutMs: 500 }).then((t) => ({ ok: true, text: t }), (e) => ({ ok: false, reason: e.message }));
let seen = null;
let f = await got(async (url, init) => { seen = { url, init }; return json(good.env); });
check('fetch: the profile URL, no redirects, no credentials, no cache, a timeout', f.ok && seen.url === 'https://leeway.icu/agent/demo-agent/statement.json' && seen.init.redirect === 'error' && seen.init.credentials === 'omit' && seen.init.cache === 'no-store' && seen.init.signal instanceof AbortSignal);
f = await got(async () => json({ detail: 'Not found.' }, 404));
check('fetch: 404 → "publishes no statement"', !f.ok && /publishes no statement/.test(f.reason), f.reason);
f = await got(async () => { throw new TypeError('fetch failed: unexpected redirect'); });
check('fetch: a redirect is refused', !f.ok && /redirect/.test(f.reason), f.reason);
f = await got(async () => json({}, 200, { 'content-length': String(MAX_STATEMENT_BYTES + 1) }));
check('fetch: too large by content-length', !f.ok && /too large/.test(f.reason));
f = await got(async () => json('x'.repeat(MAX_STATEMENT_BYTES + 1)));
check('fetch: too large by body', !f.ok && /too large/.test(f.reason));
f = await got(async () => json({}, 503));
check('fetch: another status is named', !f.ok && /503/.test(f.reason));

/* ---------- 4. background: the badge message, cached per slug ---------- */
const store = {};
let onMessage, fetches = 0, answer = () => json(good.env);
globalThis.fetch = async (url) => { fetches++; return answer(url); };
globalThis.chrome = {
  storage: { local: { get: async (keys) => { const ks = keys == null ? Object.keys(store) : Array.isArray(keys) ? keys : [keys]; return Object.fromEntries(ks.filter((k) => k in store).map((k) => [k, structuredClone(store[k])])); }, set: async (o) => { Object.assign(store, structuredClone(o)); }, remove: async (k) => { delete store[k]; } } },
  runtime: { onMessage: { addListener: (fn) => { onMessage = fn; } }, onInstalled: { addListener: () => {} }, onStartup: { addListener: () => {} } },
  contextMenus: { onClicked: { addListener: () => {} }, removeAll: async () => {}, create: () => {} },
  tabs: { sendMessage: async () => {} },
};
await import('../background.js');
const send = (msg) => new Promise((res) => onMessage(msg, {}, res));
let b = await send({ type: 'badge', slug: 'demo-agent' });
check('background: badge → VALID with agent, fingerprint, expiry and summary, without the check list', b.status === 'VALID' && b.agent === 'demo-agent' && b.fingerprint === good.fingerprint && b.summary && !('checks' in b) && fetches === 1, `${b.status} ${b.reason ?? ''}`);
b = await send({ type: 'badge', slug: 'demo-agent' });
check('background: the second check of the same profile is served from the cache (one fetch)', b.status === 'VALID' && fetches === 1);
answer = () => json({ detail: 'Not found.' }, 404);
b = await send({ type: 'badge', slug: 'nobody' });
check('background: no statement → UNAVAILABLE with the reason', b.status === 'UNAVAILABLE' && /publishes no statement/.test(b.reason), b.reason);
b = await send({ type: 'badge', slug: '../etc' });
check('background: a bad slug is refused without a fetch', b.status === 'INVALID' && fetches === 2);

console.log(failed ? `\n${failed} check(s) failed` : '\nall badge checks passed');
process.exit(failed ? 1 : 0);
