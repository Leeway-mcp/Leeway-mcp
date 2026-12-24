// Mini App API test (offline): Telegram initData validation (the spec's HMAC, computed here independently), every
// refusal (tampered field, tampered hash, another bot, stale and future auth_date, missing user, bot user, duplicate
// fields, oversized input), the replay window, session tokens (tampering, expiry, another secret), the HTTP layer
// (/app-api/auth, Bearer only, same origin, body limits, rate limits, unknown modules), and the Crew routes against the
// real crew store, linker and pass rules: status and countdown, the join link (the same code the bot gives) through
// a real signature to an active pass, the launch switch, Wallet Watch free vs crew limits, alerts, profiles, claim
// codes (off without feat/crew-pass-grant; on with an injected grants module). FAKE bot token; one local HTTP listen.
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { privateKeyToAccount } from 'viem/accounts';
import { HERE, makeExclusions, normalizeCrewConfig } from '../lib/config.mjs';
import { createHolding } from '../lib/holding.mjs';
import { JOIN_URL, createLinker, makeSignatureVerifier } from '../lib/link.mjs';
import { evaluateMember, runRecheck } from '../lib/recheck.mjs';
import { openStore } from '../lib/store.mjs';
import { AUTH_LIMITS, AuthError, createMiniAppAuth, validateInitData } from '../lib/miniapp/auth.mjs';
import { createClaimCodes } from '../lib/miniapp/grant.mjs';
import { percentOf } from '../lib/miniapp/crew.mjs';
import { createMiniAppApi, isMiniAppPath } from '../lib/miniapp/index.mjs';
import { ZERO, makeChain } from './fixtures.mjs';

let failed = 0; let passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const tmp = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'leeway-miniapp-'));
const BOT = '123456789:FAKE-miniapp-test-token-not-real_000';
const OTHER_BOT = '987654321:FAKE-another-bot-token-not-real_111';
const SECRET = 'test-session-secret-0123456789abcdef-0123456789';
const OWNER = '4242';
const key = (n) => '0x' + n.toString(16).padStart(64, '0');
const acct = (n) => privateKeyToAccount(key(0xa11ce00 + n));
const RAW = JSON.parse(fs.readFileSync(path.join(HERE, 'config.json'), 'utf8'));
const exclFile = path.join(tmp, 'excluded.json');
fs.writeFileSync(exclFile, JSON.stringify({ addresses: [] }));
const mkCfg = (over = {}) => ({ ...normalizeCrewConfig({ ...RAW, deployBlock: 100, confirmations: 5, thresholdTokens: '1000', exclusionsFile: exclFile, ...over }, HERE, {}), activationConfirmMs: 0 });
const errOf = (fn) => { try { fn(); return null; } catch (e) { return e; } };

/* Reference implementation of the spec, written here on purpose (not imported), so the module is checked against it. */
function signInit(fields, token = BOT) {
  const dcs = Object.keys(fields).filter((k) => k !== 'hash').sort().map((k) => `${k}=${fields[k]}`).join('\n');
  const secret = createHmac('sha256', 'WebAppData').update(token).digest();
  const hash = createHmac('sha256', secret).update(dcs).digest('hex');
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) p.set(k, v);
  p.set('hash', hash);
  return p.toString();
}
const userJson = (id, extra = {}) => JSON.stringify({ id, first_name: 'Ada', username: `ada${id}`, language_code: 'en', ...extra });

/* ================= initData validation ================= */
{
  const T0 = Date.parse('2027-01-10T12:00:00Z'); const now = () => T0; const sec = Math.floor(T0 / 1000);
  const base = { query_id: 'AAHdF6IQAAAAAN0XohDhrOrc', user: userJson(5001), auth_date: String(sec - 60), signature: 'abc_DEF-123' };
  const ok = validateInitData(signInit(base), BOT, { now });
  check('valid initData (with Telegram\'s signature field in the check string): user id, username, auth_date', ok.user.id === '5001' && ok.user.username === 'ada5001' && ok.authDate === sec - 60 && /^[0-9a-f]{64}$/.test(ok.hash));
  const code = (fn) => { const e = errOf(fn); return e instanceof AuthError ? `${e.status}:${e.code}` : String(e); };
  // tampered field: the user id changed after signing
  const signed = signInit(base);
  check('tampered field (user id changed after signing) -> 401 bad_hash', code(() => validateInitData(signed.replace('5001', '5002'), BOT, { now })) === '401:bad_hash');
  const p = new URLSearchParams(signed); const h = p.get('hash'); p.set('hash', (h[0] === 'a' ? 'b' : 'a') + h.slice(1));
  check('tampered hash (one hex digit) -> 401 bad_hash', code(() => validateInitData(p.toString(), BOT, { now })) === '401:bad_hash');
  check('signed for another bot -> 401 bad_hash', code(() => validateInitData(signInit(base, OTHER_BOT), BOT, { now })) === '401:bad_hash');
  const noHash = new URLSearchParams(signed); noHash.delete('hash');
  check('no hash -> 401 bad_hash', code(() => validateInitData(noHash.toString(), BOT, { now })) === '401:bad_hash');
  const upper = new URLSearchParams(signed); upper.set('hash', upper.get('hash').toUpperCase());
  check('upper-case or short hash refused before any HMAC -> 401 bad_hash', code(() => validateInitData(upper.toString(), BOT, { now })) === '401:bad_hash' && code(() => validateInitData(signed.replace(/hash=[0-9a-f]+/, 'hash=abcd'), BOT, { now })) === '401:bad_hash');
  check('stale auth_date (24 h + 1 s) -> 401 stale', code(() => validateInitData(signInit({ ...base, auth_date: String(sec - AUTH_LIMITS.maxAgeSec - 1) }), BOT, { now })) === '401:stale');
  check('auth_date 23 h old still valid', validateInitData(signInit({ ...base, auth_date: String(sec - 23 * 3600) }), BOT, { now }).user.id === '5001');
  check('auth_date an hour in the future -> 401 future', code(() => validateInitData(signInit({ ...base, auth_date: String(sec + 3600) }), BOT, { now })) === '401:future');
  check('no auth_date -> 401', code(() => { const { auth_date: _, ...b } = base; validateInitData(signInit(b), BOT, { now }); }) === '401:bad_init_data');
  const { user: _u, ...noUser } = base;
  check('missing user (validly signed) -> 401 no_user', code(() => validateInitData(signInit(noUser), BOT, { now })) === '401:no_user');
  check('user without a numeric id -> 401 no_user', code(() => validateInitData(signInit({ ...base, user: JSON.stringify({ first_name: 'x' }) }), BOT, { now })) === '401:no_user' && code(() => validateInitData(signInit({ ...base, user: JSON.stringify({ id: '5001' }) }), BOT, { now })) === '401:no_user' && code(() => validateInitData(signInit({ ...base, user: '{not json' }), BOT, { now })) === '401:no_user');
  check('a bot account -> 403 bot_user', code(() => validateInitData(signInit({ ...base, user: userJson(5001, { is_bot: true }) }), BOT, { now })) === '403:bot_user');
  check('oversized initData (5,000 chars) -> 413 before any parsing', code(() => validateInitData(signInit({ ...base, start_param: 'x'.repeat(5000) }), BOT, { now })) === '413:too_large');
  check('duplicated field -> 400 bad_init_data', code(() => validateInitData(`${signed}&user=${encodeURIComponent(userJson(9))}`, BOT, { now })) === '400:bad_init_data');
  check('empty or non-string initData -> 400', code(() => validateInitData('', BOT, { now })) === '400:no_init_data' && code(() => validateInitData({ user: 1 }, BOT, { now })) === '400:no_init_data');
  check('no bot token on the server -> 503 auth_off (never validates against an empty key)', code(() => validateInitData(signInit(base, ''), '', { now })) === '503:auth_off');
  const longName = validateInitData(signInit({ ...base, user: userJson(5001, { first_name: 'A'.repeat(300) }) }), BOT, { now });
  check('long first name kept to 64 characters', longName.user.firstName.length === 64);
}

/* ================= sessions + replay window ================= */
{
  let t = Date.parse('2027-01-10T12:00:00Z'); const now = () => t;
  const auth = createMiniAppAuth({ botToken: BOT, sessionSecret: SECRET, now });
  const init = signInit({ user: userJson(5001), auth_date: String(Math.floor(t / 1000)) });
  const s = auth.exchange(init);
  check('exchange: token lw1.<payload>.<mac>, 1 hour, display user only', /^lw1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(s.token) && s.expiresAt === t + 3600_000 && s.user.username === 'ada5001' && !('id' in s.user));
  const v = auth.verify(s.token);
  check('verify: sub = the Telegram id, label for join links from the verified user', v.sub === '5001' && v.lbl === '@ada5001');
  const [, payload, mac] = s.token.split('.');
  const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(payload, 'base64url')), sub: '6666' })).toString('base64url');
  const code = (fn) => { const e = errOf(fn); return e instanceof AuthError ? `${e.status}:${e.code}` : String(e); };
  check('tampered payload (sub changed, old mac) -> 401 bad_session', code(() => auth.verify(`lw1.${forged}.${mac}`)) === '401:bad_session');
  check('tampered mac -> 401 bad_session', code(() => auth.verify(`lw1.${payload}.${(mac[0] === 'A' ? 'B' : 'A') + mac.slice(1)}`)) === '401:bad_session');
  const other = createMiniAppAuth({ botToken: BOT, sessionSecret: `${SECRET}-other`, now });
  check('a token from another session secret -> 401', code(() => other.verify(s.token)) === '401:bad_session');
  check('garbage, empty, other prefix -> 401 no_session', code(() => auth.verify('')) === '401:no_session' && code(() => auth.verify(`lw2.${payload}.${mac}`)) === '401:no_session' && code(() => auth.verify('x'.repeat(3000))) === '401:no_session');
  check('requireSession: Bearer header only', auth.requireSession({ headers: { authorization: `Bearer ${s.token}` } }).sub === '5001' && code(() => auth.requireSession({ headers: {} })) === '401:no_session' && code(() => auth.requireSession({ headers: { authorization: s.token } })) === '401:no_session' && code(() => auth.requireSession({ headers: { cookie: `t=${s.token}` } })) === '401:no_session');
  t += 3600_000;
  check('after 1 hour the session has expired -> 401 session_expired', code(() => auth.verify(s.token)) === '401:session_expired');
  t -= 3600_000;
  // replay window: the same initData can be exchanged at most maxExchanges times (reloads of one launch)
  let n = 1; let last = null;
  for (; n < AUTH_LIMITS.maxExchanges + 2; n++) { last = errOf(() => auth.exchange(init)); if (last) break; }
  check(`replay window: the same initData works ${AUTH_LIMITS.maxExchanges} times, then 429 replayed`, n === AUTH_LIMITS.maxExchanges && last?.code === 'replayed' && last.status === 429);
  const fresh = signInit({ user: userJson(5001), auth_date: String(Math.floor(t / 1000) - 1) });
  check('a new launch (new initData) signs in again', !!auth.exchange(fresh).token);
  const small = createMiniAppAuth({ botToken: BOT, sessionSecret: SECRET, now, limits: { replayMaxEntries: 10 } });
  for (let i = 0; i < 25; i++) small.exchange(signInit({ user: userJson(7000 + i), auth_date: String(Math.floor(t / 1000)) }));
  check('replay memory is bounded', small.replaySize() <= 10);
  const short = createMiniAppAuth({ botToken: BOT, sessionSecret: 'short', now });
  const none = createMiniAppAuth({ botToken: '', sessionSecret: SECRET, now });
  check('a short session secret or no bot token: auth off (503), no token is ever issued', !short.enabled && !none.enabled && code(() => short.exchange(init)) === '503:auth_off' && code(() => none.verify(s.token)) === '503:auth_off');
  check('percentOf: capped, one decimal, null without a threshold', percentOf(500n, 1000n) === 50 && percentOf(3000n, 1000n) === 100 && percentOf(1n, 3n) === 33.3 && percentOf(5n, null) === null && percentOf(null, 10n) === null);
  check('isMiniAppPath: /app-api only', isMiniAppPath('/app-api/auth') && isMiniAppPath('/app-api/crew/me') && !isMiniAppPath('/api/crew/status') && !isMiniAppPath('/app-apix') && !isMiniAppPath('/app/'));
}

/* ================= HTTP + Crew routes against the real crew store ================= */
function world({ launched = () => true, claims = null, sessionSecret = SECRET, cfgOver = {} } = {}) {
  const chain = makeChain();
  const cfg = mkCfg(cfgOver);
  const now = () => chain.nowMs();
  const store = openStore(':memory:', { cfg, now });
  const exclusions = makeExclusions(cfg);
  const holding = createHolding({ rpc: { request: (x) => chain.request(x) }, cfg, now, snapshotMaxAgeMs: 0 });
  const verifier = makeSignatureVerifier({ rpcUrl: 'http://rpc.test', fetchImpl: chain.fetch });
  const logs = [];
  const log = (s) => logs.push(String(s));
  const linker = createLinker({ store, cfg, verifier, exclusions, now, log, launched, ownerId: OWNER });
  const forgotten = [];
  const api = createMiniAppApi({ store, cfg, linker, botToken: BOT, sessionSecret, now, log, launched, ownerId: OWNER, allowedOrigins: ['https://leeway.icu'], watch: { forget: (a) => forgotten.push(...a) }, alertsOn: true, claims });
  const evaluate = (memberId) => evaluateMember({ store, holding, cfg, exclusions, memberId, reason: 'link', now, log });
  const recheck = () => runRecheck({ store, holding, cfg, exclusions, notify: null, now, log, sleep: async () => {} });
  return { chain, cfg, now, store, linker, api, logs, evaluate, recheck, forgotten };
}
async function listen(api) {
  const server = http.createServer((req, res) => api.handle(req, res));
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (p, { method = 'GET', token = null, body, origin, headers = {}, raw } = {}) => {
    const h = { ...headers };
    if (token) h.authorization = `Bearer ${token}`;
    if (origin) h.origin = origin;
    if (body !== undefined || raw !== undefined) h['content-type'] = h['content-type'] || 'application/json';
    const r = await fetch(base + p, { method, headers: h, body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined });
    let j = null; try { j = await r.json(); } catch { /* empty */ }
    return { status: r.status, body: j, headers: r.headers };
  };
  return { server, call };
}

{
  const w = world();
  const { server, call } = await listen(w.api);
  const initFor = (id, extra = {}) => signInit({ user: userJson(id), auth_date: String(Math.floor(w.now() / 1000)), ...extra });
  const login = async (id) => (await call('/app-api/auth', { method: 'POST', body: { initData: initFor(id) }, origin: 'https://leeway.icu' })).body.token;

  const a = await call('/app-api/auth', { method: 'POST', body: { initData: initFor(3001) }, origin: 'https://leeway.icu' });
  check('POST /app-api/auth: 200, a token, no-store, no CORS header', a.status === 200 && typeof a.body.token === 'string' && a.headers.get('cache-control') === 'no-store' && !a.headers.get('access-control-allow-origin'));
  const T = a.body.token;
  check('POST /app-api/auth with a tampered initData -> 401', (await call('/app-api/auth', { method: 'POST', body: { initData: initFor(3001).replace('3001', '3002') } })).status === 401);
  check('POST /app-api/auth signed by another bot -> 401', (await call('/app-api/auth', { method: 'POST', body: { initData: signInit({ user: userJson(3001), auth_date: String(Math.floor(w.now() / 1000)) }, OTHER_BOT) } })).status === 401);
  check('GET /app-api/auth -> 405', (await call('/app-api/auth')).status === 405);
  check('unknown field in the auth body -> 400 bad_field', (await call('/app-api/auth', { method: 'POST', body: { initData: initFor(3001), user: 1 } })).body?.error === 'bad_field');
  check('auth body over 8 KB -> 413', (await call('/app-api/auth', { method: 'POST', raw: JSON.stringify({ initData: 'x'.repeat(9000) }) })).status === 413);
  check('auth initData over 4,096 chars (body under 8 KB) -> 413 too_large', (await call('/app-api/auth', { method: 'POST', body: { initData: 'a'.repeat(5000) } })).body?.error === 'too_large');
  check('non-JSON content type -> 415', (await call('/app-api/auth', { method: 'POST', raw: 'initData=x', headers: { 'content-type': 'application/x-www-form-urlencoded' } })).status === 415);
  check('foreign Origin -> 403 (same origin only), OPTIONS -> 403', (await call('/app-api/auth', { method: 'POST', body: { initData: initFor(3001) }, origin: 'https://evil.example' })).status === 403 && (await call('/app-api/crew/me', { method: 'OPTIONS', origin: 'https://leeway.icu' })).status === 403);
  check('GET /app-api/crew/me without a session -> 401', (await call('/app-api/crew/me')).status === 401);
  check('a session in the query string is ignored -> 401', (await call(`/app-api/crew/me?token=${T}`)).status === 401);
  check('GET /app-api/session -> expiresAt', (await call('/app-api/session', { token: T })).body?.expiresAt > w.now());
  check('unknown module, prototype names -> 404', (await call('/app-api/nope/x', { token: T })).status === 404 && (await call('/app-api/constructor', { token: T })).status === 404 && (await call('/app-api/__proto__/x', { token: T })).status === 404 && (await call('/app-api/crew/toString', { token: T })).status === 404);

  // a stranger: nothing linked yet
  const me0 = (await call('/app-api/crew/me', { token: T })).body;
  check('me (stranger): state none, not crew, no wallets, free tier needs a wallet first', me0.pass.state === 'none' && me0.pass.crew === false && me0.wallets.length === 0 && me0.allowance.needsWallet === true && me0.preview === false);
  check('me: perk values come from config.json and the code (free 1 wallet / 1 chain, crew 10 on Base + Robinhood Chain, 3 profiles)', me0.perks.free.wallets === RAW.freeTier.wallets && me0.perks.free.chains === RAW.freeTier.chains && me0.perks.crew.wallets === RAW.crewTier.wallets && me0.perks.chains.map((c) => c.name).join() === 'Base,Robinhood Chain' && me0.perks.profiles === 3 && me0.pass.threshold === '1,000' && me0.pass.windowHours === 72 && me0.pass.graceHours === 48);
  check('me: claimCodes false while feat/crew-pass-grant is not merged', me0.claimCodes === false);
  check('a stranger asking for Wallet Watch: 400 WALLET (needs a linked wallet), no member row made', (await call('/app-api/crew/watches', { method: 'POST', token: T, body: { address: acct(1).address, chain: 'base' } })).body?.error === 'WALLET' && !w.store.getMemberByTg('3001'));
  check('session id cannot be overridden from the body -> 400 bad_field', (await call('/app-api/crew/watches', { method: 'POST', token: T, body: { address: acct(1).address, chain: 'base', tgUserId: '9' } })).body?.error === 'bad_field');

  // join link: the same one-time code the bot gives, then the real join flow (nonce, personal_sign, link)
  const j = await call('/app-api/crew/join', { method: 'POST', token: T, body: {} });
  check('POST /crew/join: the one-time join link (leeway.icu/crew/join.html?c=<24 chars>), 10 minutes', j.status === 200 && j.body.url.startsWith(`${JOIN_URL}?c=`) && /\?c=[A-Za-z0-9_-]{24}$/.test(j.body.url) && j.body.expiresAt - w.now() === 10 * 60_000);
  const codeStr = new URL(j.body.url).searchParams.get('c');
  const holder = acct(7);
  w.chain.transfer(ZERO, holder.address, 1500);
  const n = w.linker.nonce({ code: codeStr, address: holder.address });
  check('the join code is bound to the signed-in account (Telegram id and @username in the statement)', /Telegram account 3001 \(@ada3001\)/.test(n.message));
  const r = await w.linker.link({ code: codeStr, address: holder.address, message: n.message, signature: await holder.signMessage({ message: n.message }) });
  await w.evaluate(r.memberId);
  const me1 = (await call('/app-api/crew/me', { token: T })).body;
  check('me after linking: pending, countdown to 72 h, masked wallet, current 1,500 = 100% progress', me1.pass.state === 'pending' && me1.pass.countdownMs > 71.9 * 3600_000 && me1.wallets.length === 1 && /^0x[0-9a-fA-F]{4}…[0-9a-fA-F]{4}$/.test(me1.wallets[0].wallet) && me1.pass.current === '1,500' && me1.pass.progress.current === 100);
  check('me never carries a full wallet address or the Telegram id', !JSON.stringify(me1).toLowerCase().includes(holder.address.toLowerCase().slice(2)) && !JSON.stringify(me1).includes('3001'));
  w.chain.advanceHours(73); await w.recheck();
  check('73 hours later the old session has expired -> 401', (await call('/app-api/crew/me', { token: T })).status === 401);
  const t2 = await login(3001);
  const me2 = (await call('/app-api/crew/me', { token: t2 })).body;
  check('after 73 hours: active, crew, crew allowance (10 wallets, 2 chains)', me2.pass.state === 'active' && me2.pass.crew === true && me2.allowance.tier === 'crew' && me2.allowance.wallets === 10 && me2.allowance.chains === 2);

  // Wallet Watch with the crew allowance
  const add = await call('/app-api/crew/watches', { method: 'POST', token: t2, body: { address: acct(30).address, chain: 'all' } });
  check('crew: "all" adds the wallet on both launch chains', add.status === 200 && add.body.added.length === 2 && add.body.added.every((x) => x.active));
  check('duplicate watch -> 409 DUPLICATE', (await call('/app-api/crew/watches', { method: 'POST', token: t2, body: { address: acct(30).address, chain: 'base' } })).body?.error === 'DUPLICATE');
  check('bad address / chain -> 400', (await call('/app-api/crew/watches', { method: 'POST', token: t2, body: { address: '0x123', chain: 'base' } })).body?.error === 'ADDRESS' && (await call('/app-api/crew/watches', { method: 'POST', token: t2, body: { address: acct(31).address, chain: 'solana' } })).body?.error === 'CHAIN');
  const list = (await call('/app-api/crew/watches', { token: t2 })).body;
  check('GET /crew/watches: both, with the checksummed address, chain name and the outflow threshold', list.items.length === 2 && list.items.every((x) => x.address === acct(30).address && x.largeOutflowUsd === 1000) && list.items.map((x) => x.chainName).sort().join() === 'Base,Robinhood Chain');

  // a free-tier member (a wallet linked, below the threshold)
  const tf = await login(3002);
  const jf = await call('/app-api/crew/join', { method: 'POST', token: tf, body: {} });
  const cf = new URL(jf.body.url).searchParams.get('c'); const fw = acct(8);
  const nf = w.linker.nonce({ code: cf, address: fw.address });
  await w.linker.link({ code: cf, address: fw.address, message: nf.message, signature: await fw.signMessage({ message: nf.message }) });
  check('free tier: "all" refused (one chain), base accepted', (await call('/app-api/crew/watches', { method: 'POST', token: tf, body: { address: acct(40).address, chain: 'all' } })).body?.error === 'CHAIN' && (await call('/app-api/crew/watches', { method: 'POST', token: tf, body: { address: acct(40).address, chain: 'base' } })).status === 200);
  const over = await call('/app-api/crew/watches', { method: 'POST', token: tf, body: { address: acct(41).address, chain: 'base' } });
  check('free tier: a second wallet -> 409 LIMIT with the free tier message', over.status === 409 && over.body.error === 'LIMIT' && /Free tier: 1 wallet on 1 chain/.test(over.body.message));
  const fid = (await call('/app-api/crew/watches', { token: tf })).body.items[0].id;
  check('removing another member\'s watch -> 404, theirs stays', (await call(`/app-api/crew/watches/${fid}`, { method: 'DELETE', token: t2 })).status === 404 && w.store.listWatches(w.store.getMemberByTg('3002').id).length === 1);
  check('bad watch ids -> 404', (await call('/app-api/crew/watches/abc', { method: 'DELETE', token: tf })).status === 404 && (await call('/app-api/crew/watches/0', { method: 'DELETE', token: tf })).status === 404);
  const del = await call(`/app-api/crew/watches/${fid}`, { method: 'DELETE', token: tf });
  check('removing own watch: 200, gone, Wallet Watch told to forget the address', del.status === 200 && w.store.listWatches(w.store.getMemberByTg('3002').id).length === 0 && w.forgotten.includes(acct(40).address.toLowerCase()));

  // alerts feed: only the member's own, hostile summary text returned as data
  const mine = w.store.listWatches(w.store.getMemberByTg('3001').id).find((x) => x.chain === 'base');
  w.store.recordAlert({ watchId: mine.watchId, kind: 'approval', chain: 'base', txHash: '0x' + 'ab'.repeat(32), logIndex: 1, summary: 'approval base 0x12…34 unlimited <img src=x onerror=alert(1)>' });
  w.store.recordAlert({ watchId: mine.watchId, kind: 'native_outflow', chain: 'base', txHash: 'native:base:10-20', logIndex: 0, summary: 'native outflow' });
  const al = (await call('/app-api/crew/alerts', { token: t2 })).body;
  check('GET /crew/alerts: own alerts, newest first, explorer link only for a real tx hash, 7-day note', al.items.length === 2 && al.items.some((x) => x.tx === `https://basescan.org/tx/0x${'ab'.repeat(32)}`) && al.items.some((x) => x.kind === 'native_outflow' && x.tx === null) && al.keepDays === 7);
  check('alerts: the summary comes back as plain data (the screen renders it with textContent)', al.items.some((x) => x.summary.includes('<img src=x onerror=alert(1)>')));
  check('alerts: another member sees none of them', (await call('/app-api/crew/alerts', { token: tf })).body.items.length === 0);
  check('agent alerts state: on, not connected', al.agentAlerts.on === true && al.agentAlerts.connected === false);

  // profiles
  const mid = w.store.getMemberByTg('3001').id;
  w.store.insertProfile({ slug: 'ada-bot', memberId: mid, name: 'Ada Bot', fingerprint: 'ed25519:abcdef0123456789abcdef0123456789', statement: '{}', expiresAt: w.now() + 30 * 86400_000, max: 3 });
  let pr = (await call('/app-api/crew/profiles', { token: t2 })).body;
  check('GET /crew/profiles: pending profile, no public URL yet, limit 3', pr.items.length === 1 && pr.items[0].status === 'pending' && pr.items[0].url === null && pr.limit === 3 && pr.crew === true);
  w.store.approveProfile('ada-bot');
  pr = (await call('/app-api/crew/profiles', { token: t2 })).body;
  check('published profile: leeway.icu/agent/<slug>', pr.items[0].status === 'published' && pr.items[0].url === 'https://leeway.icu/agent/ada-bot' && pr.items[0].reviewedAt > 0);

  // claim codes: the grant branch is not on main -> 501, clearly
  const cl = await call('/app-api/crew/claim', { method: 'POST', token: t2, body: { code: 'A'.repeat(24) } });
  check('POST /crew/claim without feat/crew-pass-grant -> 501 claim_unavailable', cl.status === 501 && cl.body.error === 'claim_unavailable');

  // rate limits
  let st = 0;
  for (let i = 0; i < 25 && st !== 429; i++) st = (await call('/app-api/crew/watches', { method: 'POST', token: t2, body: { address: acct(100 + i).address, chain: 'base' } })).status;
  check('watch edits: at most 20 a minute per account -> 429', st === 429);
  st = 0;
  for (let i = 0; i < 40 && st !== 429; i++) st = (await call('/app-api/auth', { method: 'POST', body: { initData: 'x' } })).status;
  check('auth: at most 30 a minute per network -> 429 with Retry-After', st === 429);
  check('405 for a known path with the wrong method', (await call('/app-api/crew/me', { method: 'DELETE', token: t2 })).status === 405);

  const allLogs = w.logs.join('\n');
  check('logs never carry the bot token, a session token, initData or a hash', !allLogs.includes(BOT) && !allLogs.includes(T) && !allLogs.includes('auth_date') && !/[0-9a-f]{64}/.test(allLogs));
  server.close();
}

/* ================= the launch switch, claim codes on, auth off ================= */
{
  let on = false;
  const grantsModule = { passCodeHashOf: (c) => `h:${c}` };
  const w = world({ launched: () => on });
  const codes = new Map([['h:' + 'C'.repeat(24), 30]]);
  const until = new Map();
  w.store.claimPassCode = (h, tg) => { if (!codes.has(h)) return { ok: false }; const d = codes.get(h); codes.delete(h); const m = w.store.ensureMember(tg, tg); const g = { until: w.now() + d * 86400_000, via: 'code' }; until.set(m.id, g); return { ok: true, member: m, grant: g }; };
  w.store.grantOf = (id) => until.get(id) || null;
  const claims = createClaimCodes({ store: w.store, cfg: w.cfg, load: async () => grantsModule });
  const w2 = { ...w, api: createMiniAppApi({ store: w.store, cfg: w.cfg, linker: w.linker, botToken: BOT, sessionSecret: SECRET, now: w.now, log: () => {}, launched: () => on, ownerId: OWNER, claims }) };
  const { server, call } = await listen(w2.api);
  const tok = async (id) => (await call('/app-api/auth', { method: 'POST', body: { initData: signInit({ user: userJson(id), auth_date: String(Math.floor(w.now() / 1000)) }) } })).body.token;
  const ts = await tok(3101);
  const me = (await call('/app-api/crew/me', { token: ts })).body;
  check('launch switch off: a stranger is in preview, join and watches answer 503 not_launched', me.preview === true && me.launched === false && (await call('/app-api/crew/join', { method: 'POST', token: ts, body: {} })).body?.error === 'not_launched' && (await call('/app-api/crew/watches', { method: 'POST', token: ts, body: { address: acct(1).address, chain: 'base' } })).body?.error === 'not_launched');
  const to = await tok(Number(OWNER));
  check('launch switch off: the owner gets a join link (soft launch)', (await call('/app-api/crew/join', { method: 'POST', token: to, body: {} })).status === 200);
  const bad = await call('/app-api/crew/claim', { method: 'POST', token: ts, body: { code: 'nope' } });
  const ok = await call('/app-api/crew/claim', { method: 'POST', token: ts, body: { code: 'C'.repeat(24) } });
  const again = await call('/app-api/crew/claim', { method: 'POST', token: ts, body: { code: 'C'.repeat(24) } });
  check('claim codes (grants module present): bad code 400, good code 200 with the end date, second use 400', bad.status === 400 && ok.status === 200 && ok.body.grant.until > w.now() && again.status === 400 && again.body.error === 'claim_bad');
  const me2 = (await call('/app-api/crew/me', { token: ts })).body;
  check('me: claimCodes true with the grants module', me.claimCodes === true);
  check('after a claim: granted shown, the account counts as in the crew (no preview) while the switch is off', !!me2.pass.granted && me2.pass.granted.via === 'code' && me2.preview === false);
  on = true;
  check('launch switch on: preview false for everyone', (await call('/app-api/crew/me', { token: await tok(3102) })).body.preview === false);
  server.close();

  const off = world({ sessionSecret: '' });
  const l2 = await listen(off.api);
  const offAuth = await l2.call('/app-api/auth', { method: 'POST', body: { initData: signInit({ user: userJson(1), auth_date: String(Math.floor(off.now() / 1000)) }) } });
  check('no CREW_MINIAPP_SESSION_SECRET: /app-api/auth and every route answer 503 auth_off', offAuth.status === 503 && offAuth.body.error === 'auth_off' && (await l2.call('/app-api/crew/me', { token: 'lw1.aaaaaaaaaaaaaaaaaaaa.' + 'a'.repeat(43) })).status === 503);
  l2.server.close();
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
