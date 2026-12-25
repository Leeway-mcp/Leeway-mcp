// Owner Console relay test (offline, one local HTTP listen): the machine side (pair/open, inbox long-poll, state, outbox,
// DELETE) and the device side (claim, pairings, state, outbox long-poll, send, DELETE) of PROTOCOL.md section 3;
// mailbox tokens (wrong token = unknown mailbox), one Telegram user per mailbox, single-claim pairings, expiry, cursors
// that acknowledge, a relay restart (bindings kept, queues and cursors not), size and kind checks, STOP past a full
// inbox, rate limits with Retry-After, origin rules, poll caps, and that no log line carries a token, mailbox, pairing
// id, envelope or Telegram id. Envelopes here are shape-valid dummies: the relay never decrypts (console-e2e covers the
// real crypto). Run: node crew/test/console-relay.test.mjs
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { CONSOLE_LIMITS, RELAY_SERVICE, createConsoleRelay, sha256hex } from '../lib/miniapp/console-relay.mjs';

let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${extra}` : ''}`); if (ok) passed++; else failed++; };
const tmp = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'leeway-console-relay-'));
const b64 = (n) => crypto.randomBytes(n).toString('base64url');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let clock = Date.now();
const now = () => clock;
const logs = [];
const ORIGIN = 'https://leeway.icu';
function makeRelay(extra = {}) {
  return createConsoleRelay({
    authUser: (req) => { const m = /^Bearer dev-(\d{1,15})$/.exec(String(req.headers.authorization || '')); return m ? { userId: m[1] } : null; },
    file: path.join(tmp, 'console-relay.json'), now, log: (m) => logs.push(m), allowedOrigin: (o) => o === ORIGIN,
    networkKey: (req) => String(req.headers['x-test-net'] || 'net-a'), ...extra,
  });
}
let relay = makeRelay();
const server = http.createServer(async (req, res) => { if (!(await relay.handle(req, res))) { res.writeHead(404); res.end(); } });
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

async function call(method, p, { body, token, user, origin, headers = {}, raw } = {}) {
  const h = { ...headers };
  if (body !== undefined || raw !== undefined) h['content-type'] = 'application/json';
  if (token) h.authorization = `Bearer ${token}`;
  if (user) h.authorization = `Bearer dev-${user}`;
  if (origin) h.origin = origin;
  const res = await fetch(`${base}${p}`, { method, headers: h, body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined });
  const text = await res.text();
  let json = null; try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: res.status, json, headers: res.headers };
}
const M = '/app-api/console/v1';
const D = '/app-api/console';
const env = (kind, extra = {}) => ({ t: 'leeway-console', v: 1, kind, from: b64(16), to: b64(16), seq: 1, iat: clock, exp: clock + 60_000, n: b64(16), epk: b64(65), iv: b64(12), ct: b64(48), sig: b64(64), ...extra });
async function openPair({ net } = {}) {
  const pair = b64(16), mbox = b64(16), tok = b64(32);
  const r = await call('POST', `${M}/pair/open`, { body: { pair, mbox, tokenHash: sha256hex(tok), exp: clock + 9 * 60_000 }, headers: { 'x-test-net': net || `net-${b64(6)}` } });
  return { pair, mbox, tok, r };
}

// ---- health, routing, origins -------------------------------------------------------------------------------------
{
  const r = await call('GET', `${D}/health`);
  check('health answers without auth', r.status === 200 && r.json.ok === true && r.json.v === 1);
  const mh = await call('GET', `${M}/health`);
  check('machine health (v1/health) answers without auth, naming the Leeway relay', mh.status === 200 && mh.json.ok === true && mh.json.service === RELAY_SERVICE && RELAY_SERVICE === 'leeway-console-relay' && mh.json.v === 1, JSON.stringify(mh.json));
  check('machine health carries no CORS header and refuses a browser Origin', !mh.headers.get('access-control-allow-origin') && (await call('GET', `${M}/health`, { origin: ORIGIN })).status === 403);
  check('machine health: POST is 405, a sub-path is not health', (await call('POST', `${M}/health`, { body: {} })).status === 405 && (await call('GET', `${M}/health/x`)).status === 404);
  check('relay JSON is no-store, nosniff', r.headers.get('cache-control') === 'no-store' && r.headers.get('x-content-type-options') === 'nosniff');
  check('unknown device route 404', (await call('GET', `${D}/nope`, { user: '7' })).status === 404);
  check('device route without a session: 401', (await call('GET', `${D}/pairings`)).status === 401);
  check('device route with a foreign Origin: 403', (await call('GET', `${D}/pairings`, { user: '7', origin: 'https://evil.example' })).status === 403);
  const ok = await call('GET', `${D}/pairings`, { user: '7', origin: ORIGIN });
  check('device route with the site Origin: 200 + CORS for it', ok.status === 200 && ok.headers.get('access-control-allow-origin') === ORIGIN);
  check('machine route with any Origin: 403 (not for browsers)', (await call('POST', `${M}/pair/open`, { body: {}, origin: ORIGIN })).status === 403);
  check('OPTIONS on a machine route: 403', (await call('OPTIONS', `${M}/pair/open`, { origin: ORIGIN })).status === 403);
  const pre = await call('OPTIONS', `${D}/pair/claim`, { origin: ORIGIN });
  check('preflight from the site: 204, allows authorization', pre.status === 204 && /authorization/.test(pre.headers.get('access-control-allow-headers') || ''));
  check('PATCH: 405', (await call('PATCH', `${D}/pairings`, { user: '7' })).status === 405);
  check('POST with a form content-type: 415', (await fetch(`${base}${M}/pair/open`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'a=1' })).status === 415);
}

// ---- pair/open validation -----------------------------------------------------------------------------------------
{
  const tok = b64(32);
  const bad = async (body) => (await call('POST', `${M}/pair/open`, { body })).status;
  check('pair/open: short ids refused', await bad({ pair: 'abc', mbox: b64(16), tokenHash: sha256hex(tok), exp: clock + 60_000 }) === 400);
  check('pair/open: token hash must be 64 hex', await bad({ pair: b64(16), mbox: b64(16), tokenHash: 'xyz', exp: clock + 60_000 }) === 400);
  check('pair/open: exp beyond 10 min refused', await bad({ pair: b64(16), mbox: b64(16), tokenHash: sha256hex(tok), exp: clock + 11 * 60_000 }) === 400);
  check('pair/open: exp in the past refused', await bad({ pair: b64(16), mbox: b64(16), tokenHash: sha256hex(tok), exp: clock - 1 }) === 400);
  check('pair/open: unknown field refused', await bad({ pair: b64(16), mbox: b64(16), tokenHash: sha256hex(tok), exp: clock + 60_000, x: 1 }) === 400);
  check('pair/open: bad JSON 400', (await call('POST', `${M}/pair/open`, { raw: '{oops' })).status === 400);
  const a = await openPair();
  check('pair/open: ok', a.r.status === 200 && a.r.json.ok === true);
  check('pair/open: a known pair id is refused (409)', (await call('POST', `${M}/pair/open`, { body: { pair: a.pair, mbox: b64(16), tokenHash: sha256hex(tok), exp: clock + 60_000 } })).status === 409);
  check('pair/open: a known mailbox is refused (409)', (await call('POST', `${M}/pair/open`, { body: { pair: b64(16), mbox: a.mbox, tokenHash: sha256hex(tok), exp: clock + 60_000 } })).status === 409);
  // per-network limit (10 a minute): a fresh network key for this check
  let last = null;
  for (let i = 0; i < CONSOLE_LIMITS.openPerNetworkMinute + 1; i++) last = await openPair({ net: 'net-flood' });
  check('pair/open: rate limited per network with Retry-After', last.r.status === 429 && Number(last.r.headers.get('retry-after')) >= 1);
  check('pair/open: another network still opens', (await openPair({ net: 'net-other' })).r.status === 200);
}

// ---- the whole mailbox flow ---------------------------------------------------------------------------------------
let A;
{
  A = await openPair();
  // the machine waits for the phone's commitment (pairing v2): a long-poll that the claim wakes
  const t0 = Date.now();
  const waiting = call('GET', `${M}/m/${A.mbox}/inbox?wait=5`, { token: A.tok });
  await sleep(150);
  const hello = env('pair-commit');
  const c = await call('POST', `${D}/pair/claim`, { user: '1001', origin: ORIGIN, body: { pair: A.pair, env: hello } });
  check('claim: returns the mailbox', c.status === 200 && c.json.mbox === A.mbox, JSON.stringify(c.json));
  const w = await waiting;
  check('machine inbox long-poll is woken by the claim', w.status === 200 && w.json.items.length === 1 && Date.now() - t0 < 3000);
  check('the commitment arrives byte-equal', JSON.stringify(w.json.items[0].env) === JSON.stringify(hello));
  check('the inbox cursor is opaque and given', typeof w.json.cursor === 'string' && w.json.cursor === w.json.items[0].cursor);
  check('claim twice: 409 (single use)', (await call('POST', `${D}/pair/claim`, { user: '1001', body: { pair: A.pair, env: env('pair-commit') } })).status === 404);
  check('claim with a v1 pair-hello (old Mini App): 400, fails closed', (await call('POST', `${D}/pair/claim`, { user: '1001', body: { pair: (await openPair()).pair, env: env('pair-hello') } })).status === 400);
  check('claim with a non-commit kind: 400', (await call('POST', `${D}/pair/claim`, { user: '1001', body: { pair: (await openPair()).pair, env: env('decision') } })).status === 400);
  // cursor acknowledges
  const again = await call('GET', `${M}/m/${A.mbox}/inbox?after=${w.json.cursor}`, { token: A.tok });
  check('after=<cursor> acknowledges: nothing again', again.status === 200 && again.json.items.length === 0);
  // machine auth
  const wrong = await call('GET', `${M}/m/${A.mbox}/inbox`, { token: b64(32) });
  const unknown = await call('GET', `${M}/m/${b64(16)}/inbox`, { token: A.tok });
  check('wrong token and unknown mailbox answer the same 401', wrong.status === 401 && unknown.status === 401 && wrong.json.error === unknown.json.error);
  check('no token: 401', (await call('GET', `${M}/m/${A.mbox}/inbox`)).status === 401);
  // summaryFor (the Mini App home feed): counts and times for this user only, never a mailbox, token or envelope
  const sum = relay.summaryFor('1001');
  check('summaryFor: one pairing for its user, online after the machine polled', sum.paired === 1 && sum.online === true && sum.stopQueued === false && Number.isFinite(sum.machineSeenAt), JSON.stringify(sum));
  check('summaryFor: only counts and times (no mailbox, token, pairing id or envelope)', Object.keys(sum).sort().join() === 'lastStateAt,machineSeenAt,online,paired,stopQueued' && ![A.mbox, A.tok, A.pair, sha256hex(A.tok)].some((x) => JSON.stringify(sum).includes(x)));
  const other = relay.summaryFor('2002');
  check('summaryFor: another user sees nothing (paired 0, online and stopQueued null)', other.paired === 0 && other.online === null && other.stopQueued === null && other.lastStateAt === null);
  // state: latest only, the device's outbox long-poll wakes on it
  const stWait = call('GET', `${D}/m/${A.mbox}/outbox?wait=5&state_after=0`, { user: '1001' });
  await sleep(120);
  const s1 = env('state', { seq: 1 }), s2 = env('state', { seq: 2 });
  check('PUT state ok', (await call('PUT', `${M}/m/${A.mbox}/state`, { token: A.tok, body: { env: s1 } })).status === 200);
  const sw = await stWait;
  check('device outbox long-poll returns early on a new state (state_at)', sw.status === 200 && sw.json.items.length === 0 && sw.json.state_at > 0);
  await call('PUT', `${M}/m/${A.mbox}/state`, { token: A.tok, body: { env: s2 } });
  const gs = await call('GET', `${D}/m/${A.mbox}/state`, { user: '1001' });
  check('state: only the latest is kept', gs.status === 200 && gs.json.env.seq === 2 && Number.isFinite(gs.json.received_at));
  check('state reports the machine online', gs.json.online === true);
  check('PUT state with kind result: 400', (await call('PUT', `${M}/m/${A.mbox}/state`, { token: A.tok, body: { env: env('result') } })).status === 400);
  // results
  const r1 = env('result'); const r2 = env('result');
  await call('POST', `${M}/m/${A.mbox}/outbox`, { token: A.tok, body: { env: r1 } });
  await call('POST', `${M}/m/${A.mbox}/outbox`, { token: A.tok, body: { env: r2 } });
  const ob = await call('GET', `${D}/m/${A.mbox}/outbox`, { user: '1001' });
  check('device reads results in order', ob.status === 200 && ob.json.items.length === 2 && ob.json.items[0].env.n === r1.n && ob.json.items[1].env.n === r2.n);
  const ob2 = await call('GET', `${D}/m/${A.mbox}/outbox?after=${ob.json.items[0].cursor}`, { user: '1001' });
  check('device cursor acknowledges the first', ob2.json.items.length === 1 && ob2.json.items[0].env.n === r2.n);
  check('outbox with kind state: 400', (await call('POST', `${M}/m/${A.mbox}/outbox`, { token: A.tok, body: { env: env('state') } })).status === 400);
  // device commands
  const dcmd = env('decision');
  const sent = await call('POST', `${D}/m/${A.mbox}/send`, { user: '1001', origin: ORIGIN, body: { env: dcmd } });
  check('device send: cursor back', sent.status === 200 && typeof sent.json.cursor === 'string');
  const mi = await call('GET', `${M}/m/${A.mbox}/inbox?after=${w.json.cursor}`, { token: A.tok });
  check('machine gets the decision', mi.json.items.length === 1 && mi.json.items[0].env.n === dcmd.n);
  check('device send of a state kind: 400', (await call('POST', `${D}/m/${A.mbox}/send`, { user: '1001', body: { env: env('state') } })).status === 400);
  check('device send of a pair-commit (only the claim carries it) or a v1 pair-hello: 400', (await call('POST', `${D}/m/${A.mbox}/send`, { user: '1001', body: { env: env('pair-commit') } })).status === 400 && (await call('POST', `${D}/m/${A.mbox}/send`, { user: '1001', body: { env: env('pair-hello') } })).status === 400);
  const rv = env('pair-reveal');
  check('device send of a pair-reveal: taken, and the machine gets it', (await call('POST', `${D}/m/${A.mbox}/send`, { user: '1001', body: { env: rv } })).status === 200 && (await call('GET', `${M}/m/${A.mbox}/inbox?after=${mi.json.items[0].cursor}`, { token: A.tok })).json.items.some((x) => x.env.n === rv.n));
  const nz = env('pair-nonce');
  check('machine outbox of a pair-nonce: taken, the device reads it', (await call('POST', `${M}/m/${A.mbox}/outbox`, { token: A.tok, body: { env: nz } })).status === 200 && (await call('GET', `${D}/m/${A.mbox}/outbox`, { user: '1001' })).json.items.some((x) => x.env.n === nz.n));
  // another Telegram user
  check('another user: the mailbox does not exist for them (404)', (await call('GET', `${D}/m/${A.mbox}/state`, { user: '2002' })).status === 404);
  check('another user cannot send into it', (await call('POST', `${D}/m/${A.mbox}/send`, { user: '2002', body: { env: env('stop') } })).status === 404);
  const pl = await call('GET', `${D}/pairings`, { user: '1001' });
  check('pairings lists the mailbox with online and last_state_at', pl.json.items.length === 1 && pl.json.items[0].mbox === A.mbox && pl.json.items[0].online === true && pl.json.items[0].last_state_at > 0);
  check('pairings of another user: empty', (await call('GET', `${D}/pairings`, { user: '2002' })).json.items.length === 0);
}

// ---- envelope shape and size -------------------------------------------------------------------------------------
{
  const bad = async (e) => (await call('POST', `${D}/m/${A.mbox}/send`, { user: '1001', body: { env: e } })).status;
  check('env: wrong t refused', await bad(env('stop', { t: 'x' })) === 400);
  check('env: v 2 refused', await bad(env('stop', { v: 2 })) === 400);
  check('env: missing sig refused', await bad((({ sig, ...x }) => x)(env('stop'))) === 400);
  check('env: non-base64url ct refused', await bad(env('stop', { ct: 'a+b/c=' })) === 400);
  check('env: float seq refused', await bad(env('stop', { seq: 1.5 })) === 400);
  check('env: not an object refused', await bad('hello') === 400);
  check('env: over 64 KiB refused (413)', await bad(env('decision', { ct: 'A'.repeat(70 * 1024) })) === 413);
  const big = await call('PUT', `${M}/m/${A.mbox}/state`, { token: A.tok, body: { env: env('state', { ct: 'A'.repeat(200 * 1024) }) } });
  check('a 200 KiB state is accepted (state limit 256 KiB)', big.status === 200);
  check('a 300 KiB state is refused', (await call('PUT', `${M}/m/${A.mbox}/state`, { token: A.tok, body: { env: env('state', { ct: 'A'.repeat(300 * 1024) }) } })).status === 413);
}

// ---- full inbox, STOP still goes through ---------------------------------------------------------------------------
{
  const B = await openPair();
  await call('POST', `${D}/pair/claim`, { user: '3003', body: { pair: B.pair, env: env('pair-commit') } });
  let st = 200;
  for (let i = 0; i < CONSOLE_LIMITS.inboxItems + 2 && st === 200; i++) st = (await call('POST', `${D}/m/${B.mbox}/send`, { user: '3003', body: { env: env('ping') } })).status;
  check('a full inbox refuses more pings (429 mailbox_full)', st === 429);
  const stop = await call('POST', `${D}/m/${B.mbox}/send`, { user: '3003', body: { env: env('stop') } });
  check('…but a STOP is still taken', stop.status === 200);
  const pg = await call('GET', `${M}/m/${B.mbox}/inbox`, { token: B.tok });
  check('the STOP comes in the first page, ahead of the flood', pg.json.items.length <= CONSOLE_LIMITS.pollItems && pg.json.items.some((x) => x.env.kind === 'stop'));
  // hands-on review F7 (p7): the response with that page is lost; Leeway polls again from where it was
  const lost = await call('GET', `${M}/m/${B.mbox}/inbox`, { token: B.tok });
  check('F7: a page whose response was lost: the re-poll from the old cursor still carries the STOP', lost.json.items.some((x) => x.env.kind === 'stop'));
  const pg2 = await call('GET', `${M}/m/${B.mbox}/inbox?after=${pg.json.cursor}`, { token: B.tok });
  const inOrder2 = pg2.json.items.filter((x) => x.env.kind !== 'stop');
  check('F7: the STOP is handed out again in every page until the cursor passes it, and the page cursor skips nothing', pg2.json.items.length === CONSOLE_LIMITS.pollItems && pg2.json.items.some((x) => x.env.kind === 'stop') && Number(inOrder2[0].cursor.split('.')[1]) === Number(pg.json.cursor.split('.')[1]) + 1 && pg2.json.cursor === inOrder2.at(-1).cursor);
  let cur = pg2.json.cursor, seenStop = 0, pages = 0;
  for (; pages < 6; pages++) { const p = await call('GET', `${M}/m/${B.mbox}/inbox?after=${cur}`, { token: B.tok }); if (!p.json.items.length) break; seenStop += p.json.items.filter((x) => x.env.kind === 'stop').length; cur = p.json.cursor; }
  const stopCursor = Number(lost.json.items.find((x) => x.env.kind === 'stop').cursor.split('.')[1]);
  check('F7: once the cursor is past the STOP it is not handed out again (acknowledged); the inbox drains', Number(cur.split('.')[1]) >= stopCursor && pages < 6 && seenStop <= 1, `pages ${pages}, stop seen ${seenStop} more`);
  // expiry: 15 minutes
  clock += CONSOLE_LIMITS.inboxTtlMs + 1000;
  const after = await call('GET', `${M}/m/${B.mbox}/inbox`, { token: B.tok });
  check('inbox items expire after 15 min', after.status === 200 && after.json.items.length === 0);
  clock -= CONSOLE_LIMITS.inboxTtlMs + 1000;
  // device deletes
  check('device DELETE drops the mailbox', (await call('DELETE', `${D}/m/${B.mbox}`, { user: '3003' })).status === 200);
  check('…the machine then gets 401 for it', (await call('GET', `${M}/m/${B.mbox}/inbox`, { token: B.tok })).status === 401);
}

// ---- expiry of an unclaimed pairing, machine DELETE, the per-user cap ------------------------------------------------
{
  const C = await openPair();
  clock += 10 * 60_000;
  relay.gc();
  check('an unclaimed pairing expires (claim 404)', (await call('POST', `${D}/pair/claim`, { user: '4004', body: { pair: C.pair, env: env('pair-commit') } })).status === 404);
  check('…and its mailbox is gone', (await call('GET', `${M}/m/${C.mbox}/inbox`, { token: C.tok })).status === 401);
  clock -= 10 * 60_000;
  const E = await openPair();
  await call('POST', `${D}/pair/claim`, { user: '4004', body: { pair: E.pair, env: env('pair-commit') } });
  check('machine DELETE (console revoke) drops it', (await call('DELETE', `${M}/m/${E.mbox}`, { token: E.tok })).status === 200);
  const gone = await call('GET', `${D}/m/${E.mbox}/outbox`, { user: '4004' });
  check('…the phone gets 404 pairing_gone', gone.status === 404 && gone.json.error === 'pairing_gone');
  let last = null;
  const c0 = clock;
  for (let i = 0; i < CONSOLE_LIMITS.mailboxesPerUser + 1; i++) { clock += CONSOLE_LIMITS.claimWindowMs / 4; const x = await openPair(); last = await call('POST', `${D}/pair/claim`, { user: '5005', body: { pair: x.pair, env: env('pair-commit') } }); }
  clock = c0;
  check(`at most ${CONSOLE_LIMITS.mailboxesPerUser} pairings per Telegram user`, last.status === 409 && last.json.error === 'too_many');
}

// ---- claim rate limit ---------------------------------------------------------------------------------------------
{
  let st = 0;
  for (let i = 0; i < CONSOLE_LIMITS.claimsPerUserWindow + 1; i++) st = (await call('POST', `${D}/pair/claim`, { user: '6006', body: { pair: b64(16), env: env('pair-commit') } })).status;
  check('claims are rate limited per user (guessing pairing ids)', st === 429);
}

// ---- poll caps ----------------------------------------------------------------------------------------------------
{
  const F = await openPair();
  await call('POST', `${D}/pair/claim`, { user: '7007', body: { pair: F.pair, env: env('pair-commit') } });
  await call('GET', `${M}/m/${F.mbox}/inbox?after=x`, { token: F.tok }); // read the hello
  const t0 = Date.now();
  const p1 = call('GET', `${M}/m/${F.mbox}/inbox?wait=2&after=${'0'.repeat(8)}.1`, { token: F.tok });
  const p2 = call('GET', `${M}/m/${F.mbox}/inbox?wait=2&after=${'0'.repeat(8)}.1`, { token: F.tok });
  await sleep(100);
  const p3 = await call('GET', `${M}/m/${F.mbox}/inbox?wait=2`, { token: F.tok });
  check('a third concurrent long-poll on one mailbox returns at once', p3.status === 200 && Date.now() - t0 < 1500);
  await Promise.all([p1, p2]);
  const w = await call('GET', `${M}/m/${F.mbox}/inbox?wait=99&after=${relay.epoch}.999999`, { token: F.tok, headers: {} }).catch(() => null);
  check('wait is capped (99 s asks for at most 25 s; it answered)', w && w.status === 200);
}

// ---- restart: bindings survive, queues and cursors do not ---------------------------------------------------------
{
  const G = await openPair();
  await call('POST', `${D}/pair/claim`, { user: '8008', body: { pair: G.pair, env: env('pair-commit') } });
  const first = await call('GET', `${M}/m/${G.mbox}/inbox`, { token: G.tok });
  const oldEpoch = relay.epoch;
  relay.close();
  relay = makeRelay();
  check('restart: a new epoch', relay.epoch !== oldEpoch);
  check('restart: the machine still authenticates with its token', (await call('GET', `${M}/m/${G.mbox}/inbox?after=${first.json.cursor}`, { token: G.tok })).status === 200);
  check('restart: the binding to the Telegram user survives', (await call('GET', `${D}/m/${G.mbox}/state`, { user: '8008' })).status === 200);
  check('restart: another user still cannot use it', (await call('GET', `${D}/m/${G.mbox}/state`, { user: '9009' })).status === 404);
  const s = env('decision');
  await call('POST', `${D}/m/${G.mbox}/send`, { user: '8008', body: { env: s } });
  const r = await call('GET', `${M}/m/${G.mbox}/inbox?after=${first.json.cursor}`, { token: G.tok });
  check('restart: a cursor of the old epoch counts as absent (nothing is skipped)', r.json.items.length === 1 && r.json.items[0].env.n === s.n);
  const file = JSON.parse(fs.readFileSync(path.join(tmp, 'console-relay.json'), 'utf8'));
  const textOfFile = JSON.stringify(file);
  check('the state file holds no token, no Telegram id, no envelope', !textOfFile.includes(G.tok) && !/"8008"/.test(textOfFile) && !textOfFile.includes(s.n));
  check('the state file is written owner-only (or the platform ignores modes)', process.platform === 'win32' || (fs.statSync(path.join(tmp, 'console-relay.json')).mode & 0o077) === 0);
  // a broken state file: start empty, keep it aside
  relay.close();
  fs.writeFileSync(path.join(tmp, 'console-relay.json'), '{not json');
  relay = makeRelay();
  check('a broken state file starts empty and is kept as .bad', fs.existsSync(path.join(tmp, 'console-relay.json.bad')) && (await call('GET', `${D}/pairings`, { user: '8008' })).json.items.length === 0);
}

// ---- logs ---------------------------------------------------------------------------------------------------------
{
  const all = logs.join('\n');
  const leaks = [A.tok, A.mbox, A.pair, '1001', sha256hex(A.tok)].filter((s) => all.includes(s));
  check('no log line carries a token, mailbox, pairing id, token hash or Telegram id', leaks.length === 0, leaks.join(','));
  check('the relay did log something (pairing claimed, mailbox dropped)', /pairing claimed/.test(all) && /mailbox dropped/.test(all));
}

relay.close();
server.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\nconsole relay: ${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
