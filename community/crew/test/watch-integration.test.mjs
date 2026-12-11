// Crew Pass M3 integration test (offline): Wallet Watch wired into the crew service exactly as server.mjs does it
// (createCrewWatch: same process, same store object, poller state in crew.db, alerts through @LeewayProBot).
//   1. link a wallet, /watch it, a fixture approval log -> one Telegram alert, to the member's own chat only
//   2. a native outflow goes through the real store (key native:<chain>:<from>-<to>, logIndex 0) and is deduplicated
//   3. a free member's second watch (a crew member whose pass paused) is not polled
//   4. a member who blocked the bot (403) gets their watches paused; a message to the bot resumes them
//   5. /delete stops alerts and wipes the member's data, Watch state included, from crew.db and crew.db-wal
// Fake Robinhood Chain (holding), fake Base node (watch), fake Telegram, fake clocks: no network.
// Run: cd community && node crew/test/watch-integration.test.mjs   (part of npm run test:crew-watch)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { privateKeyToAccount } from 'viem/accounts';
import { coverageLine, createCrewBot } from '../bot.mjs';
import { HERE, normalizeCrewConfig, makeExclusions } from '../lib/config.mjs';
import { createHolding } from '../lib/holding.mjs';
import { createLinker, makeSignatureVerifier } from '../lib/link.mjs';
import { evaluateMember, runRecheck } from '../lib/recheck.mjs';
import { openStore } from '../lib/store.mjs';
import { cs } from '../lib/watch/format.mjs';
import { makeNotifier } from '../lib/watch/notifier.mjs';
import { memoryStateStore } from '../lib/watch/state.mjs';
import { createCrewWatch } from '../server.mjs';
import { ZERO, makeChain } from './fixtures.mjs';
import { addrTopic, approvalLog, fakeChain, transferLog } from './watch-fakes.mjs';

let failed = 0; let passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const tmp = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'leeway-crew-m3-'));
const BOT_TOKEN = '987654321:CREW-SECRET-BOT-TOKEN-never-log';
const acct = (n) => privateKeyToAccount('0x' + (0xc0de00 + n).toString(16).padStart(64, '0'));
const RAW = JSON.parse(fs.readFileSync(path.join(HERE, 'config.json'), 'utf8'));
const exclFile = path.join(tmp, 'excluded.json');
fs.writeFileSync(exclFile, JSON.stringify({ addresses: [] }));
const cfg = normalizeCrewConfig({ ...RAW, deployBlock: 100, confirmations: 5, thresholdTokens: '1000', exclusionsFile: exclFile }, HERE, {});

const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const SPENDER = '0x5000000000000000000000000000000000000001';
const SINK = '0x000000000000000000000000000000000000a11c';
const MAX = 2n ** 256n - 1n;
const lc = (s) => String(s).toLowerCase();

/* ---------- the world: crew core + Wallet Watch, wired like server.mjs ---------- */
const chain = makeChain(); // Robinhood Chain, for the pass
const DB = path.join(tmp, 'data', 'crew.db');
const store = openStore(DB, { cfg, now: () => chain.nowMs() });
const exclusions = makeExclusions(cfg);
const holding = createHolding({ rpc: { request: chain.request }, cfg, cacheDir: null, now: () => chain.nowMs(), snapshotMaxAgeMs: 0 });
const linker = createLinker({ store, cfg, verifier: makeSignatureVerifier({ rpcUrl: 'http://rpc.test', fetchImpl: chain.fetch }), exclusions, now: () => chain.nowMs() });
const logs = []; const log = (m) => logs.push(String(m));

// Telegram: one fake for the bot and the Watch notifier (the same @LeewayProBot token). Chats in `blocked` answer 403.
const tg = { sent: [], blocked: new Set(), urls: [] };
tg.fetch = async (url, init) => {
  tg.urls.push(url);
  const method = url.split('/').pop(); const body = JSON.parse(init.body);
  if (method === 'sendMessage' && tg.blocked.has(String(body.chat_id))) return { status: 403, json: async () => ({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }) };
  if (method === 'sendMessage') tg.sent.push(body);
  const result = method === 'getMe' ? { id: 1, is_bot: true, username: 'LeewayProBot' } : method === 'getUpdates' ? [] : { message_id: tg.sent.length };
  return { status: 200, json: async () => ({ ok: true, result }) };
};
const to = (chatId) => tg.sent.filter((m) => String(m.chat_id) === String(chatId));
const alertsTo = (chatId) => to(chatId).filter((m) => /^<b>Leeway Watch/.test(m.text));

// Base, the watched chain
const base = fakeChain({ head: 1000 });
base.codes.set(SPENDER, { code: '0x6080604052', createdAt: 0 });
let clock = Date.parse('2027-01-20T12:00:00Z');
const wnow = () => clock; const wsleep = async (ms) => { clock += ms; };
const getJSON = async (url) => {
  if (url.startsWith('https://coins.llama.fi/prices/current/')) {
    const keys = decodeURIComponent(url.split('/').pop()).split(',');
    const P = { [`base:${USDC}`]: 1, 'coingecko:ethereum': 3000 };
    return { coins: Object.fromEntries(keys.filter((k) => P[k] !== undefined).map((k) => [k, { price: P[k] }])) };
  }
  return {};
};
const watch = createCrewWatch({
  store, token: BOT_TOKEN, log,
  notifier: makeNotifier({ token: BOT_TOKEN, fetchImpl: tg.fetch, sleep: wsleep, now: wnow }),
  chains: ['base'], chainOverrides: { base: { rpc: 'https://rpc.invalid', scope: 'full', minRequestGapMs: 0, confirmations: 3, rescanBlocks: 6 } },
  fetchImpl: base.fetch, addressSecurity: async () => ({ phishing_activities: '0' }), getJSON, blocklist: () => new Map(), now: wnow, sleep: wsleep, env: {},
});
const bot = createCrewBot({ token: BOT_TOKEN, store, cfg, linker, holding, exclusions, now: () => chain.nowMs(), log, fetchImpl: tg.fetch, watch, launched: () => true });
const recheck = () => runRecheck({ store, holding, cfg, exclusions, notify: bot.notify, now: () => chain.nowMs(), log, sleep: async () => {} });
let uid = 0;
const say = (from, text) => { chain.head++; return bot.handleUpdate({ update_id: ++uid, message: { message_id: uid, chat: { id: from, type: 'private' }, from: { id: from }, text } }); };
/** The join page flow: code from the bot, nonce, personal_sign, link, immediate pass check (as the API does). */
async function link(tgId, account) {
  const { code } = linker.issueCode(tgId, tgId);
  const n = linker.nonce({ code, address: account.address });
  const r = await linker.link({ code, address: account.address, message: n.message, signature: await account.signMessage({ message: n.message }) });
  await evaluateMember({ store, holding, cfg, exclusions, memberId: r.memberId, reason: 'link', now: () => chain.nowMs(), log });
  // activation takes a second consistent read at least 15 minutes later (red team AO P2-2), as the due sweep does
  chain.head += Math.ceil(cfg.activationConfirmMs / 1000 / chain.blockSec);
  await evaluateMember({ store, holding, cfg, exclusions, memberId: r.memberId, reason: 'recheck', now: () => chain.nowMs(), log });
  return r;
}
const poll = async () => { const r = await watch.pollOnce('base'); return r; };
const mine = (logs = [], blocks = 10) => { base.head += blocks; for (const l of logs) base.logs.push(l); };
const nextBlock = () => base.head + 1;
const watchIdIn = (out) => Number(/id <b>(\d+)<\/b>/.exec(out || '')?.[1]);
const filterHas = (f, a) => (f.topics || []).some((t) => (Array.isArray(t) ? t : [t]).map(lc).includes(addrTopic(a)));

/* ================= 1. link, watch, approval -> one alert to the right chat ================= */
const A_TG = 70001; const B_TG = 70002;
const A = acct(1); const B = acct(2);
const W1 = '0x' + '1a'.repeat(20); const W2 = '0x' + '2b'.repeat(20);
{
  const ra = await link(A_TG, A); await link(B_TG, B);
  check('(setup) both members linked a wallet through the join flow', store.walletOwner(A.address) === ra.memberId && store.walletOwner(B.address));
  const outA = await say(A_TG, `/watch ${W1} base`);
  const outB = await say(B_TG, `/watch ${W2} base`);
  check('/watch: saved, and the reply says what Base covers in this run', watchIdIn(outA) > 0 && watchIdIn(outB) > 0 && /Base covers: every token and NFT approval/.test(outA), outA);
  check('wiring: the store gives Wallet Watch both watches (one active watch per free member)', store.listActiveWatches('base').map((w) => w.address).sort().join() === [W1, W2].sort().join());

  const first = await poll();
  check('first poll: a starting snapshot, no history, no alert', first.first === true && alertsTo(A_TG).length === 0);
  check('wiring: Watch state lives in crew.db (watch_state), not in files next to it', store.db.prepare('SELECT COUNT(*) AS n FROM watch_state').get().n >= 1 && !fs.existsSync(path.join(tmp, 'data', 'watch')));

  const TX1 = '0x' + 'a1'.repeat(32);
  mine([approvalLog({ token: USDC, owner: W1, spender: SPENDER, value: MAX, block: nextBlock(), tx: TX1, logIndex: 2 })]);
  const r = await poll();
  const got = alertsTo(A_TG);
  check('an unlimited USDC approval on W1 produces one Telegram alert', r.sent === 1 && got.length === 1 && /New unlimited approval/.test(got[0].text) && /USDC/.test(got[0].text), JSON.stringify(r));
  check('the alert goes to the watching member\'s private chat only', alertsTo(B_TG).length === 0 && String(got[0].chat_id) === String(A_TG));
  check('the alert carries the revoke.cash button for W1 on Base', JSON.stringify(got[0].reply_markup || {}).includes(`https://revoke.cash/address/${W1}?chainId=8453`));
  const row = store.db.prepare('SELECT kind, chain, tx_hash, log_index FROM alerts').all();
  check('the store recorded the alert (approval, base, tx hash, log index)', row.length === 1 && row[0].kind === 'approval' && row[0].chain === 'base' && row[0].tx_hash === TX1 && row[0].log_index === 2);
  mine([]);
  const again = await poll();
  check('the rescan of the same blocks sends nothing twice', again.sent === 0 && alertsTo(A_TG).length === 1);
}

/* ================= 2. native outflow through the real store ================= */
{
  base.balances.set(W1, 10n ** 18n); // 1 ETH, snapshot first
  mine([]); await poll();
  base.balances.set(W1, 0n); // 1 ETH = $3,000 left between polls (threshold $1,000)
  mine([]);
  const r = await poll();
  const nat = store.db.prepare("SELECT tx_hash, log_index FROM alerts WHERE kind = 'native_outflow'").all();
  check('a native outflow is accepted by the store: key native:base:<from>-<to>, logIndex 0', r.sent === 1 && nat.length === 1 && /^native:base:\d+-\d+$/.test(nat[0].tx_hash) && nat[0].log_index === 0, JSON.stringify({ r, nat }));
  check('the native outflow alert reaches the member', /Large ETH outflow/.test(alertsTo(A_TG).at(-1)?.text || ''));
}

/* ================= 3. a free member's second watch is not polled ================= */
const C_TG = 70003; const C = acct(3);
const X1 = '0x' + '3c'.repeat(20); const X2 = '0x' + '4d'.repeat(20);
{
  chain.transfer(ZERO, C.address, 3000); chain.advanceHours(80);
  await link(C_TG, C);
  check('(setup) a holder over the threshold for 72 hours is crew', store.getMemberByTg(C_TG).state === 'active');
  const o1 = await say(C_TG, `/watch ${X1} base`);
  const o2 = await say(C_TG, `/watch ${X2} base`);
  check('(setup) crew can watch two wallets on Base', watchIdIn(o1) > 0 && watchIdIn(o2) > 0);
  chain.transfer(C.address, SINK, 3000); await recheck();
  chain.advanceHours(49); await recheck();
  const m = store.getMemberByTg(C_TG);
  check('(setup) the pass paused after the grace period: free tier now', m.state === 'paused' && store.allowanceOf(m).tier === 'free');
  const ws = store.listWatches(m.id);
  check('both watches are kept; the second is marked paused (beyond the free tier)', ws.length === 2 && ws[0].address === X1 && ws[0].active && ws[1].address === X2 && !ws[1].active && ws[1].pausedBy === 'tier');
  check('listActiveWatches gives Watch only the first one', store.listActiveWatches('base').some((w) => w.address === X1) && !store.listActiveWatches('base').some((w) => w.address === X2));
  base.getLogsFilters.length = 0;
  mine([approvalLog({ token: USDC, owner: X1, spender: SPENDER, value: MAX, block: nextBlock(), logIndex: 0 }), approvalLog({ token: USDC, owner: X2, spender: SPENDER, value: MAX, block: nextBlock(), logIndex: 1 })]);
  const r = await poll();
  const cAlerts = alertsTo(C_TG);
  check('the poll\'s log filters name X1 and never X2', base.getLogsFilters.length > 0 && base.getLogsFilters.some((f) => filterHas(f, X1)) && !base.getLogsFilters.some((f) => filterHas(f, X2)));
  check('only the first watch alerts; the second wallet\'s approval is not seen', r.sent === 1 && cAlerts.length === 1 && cAlerts[0].text.includes(cs(X1).slice(0, 6)) && !store.db.prepare('SELECT 1 FROM alerts a JOIN watches w ON w.id = a.watch_id WHERE w.address = ?').get(X2));
  const free2 = await say(B_TG, `/watch ${'0x' + '5e'.repeat(20)} base`);
  check('a free member cannot add a second watch at all (limit message)', /Not added\. Free tier: 1 wallet on 1 chain/.test(free2) && store.listWatches(store.getMemberByTg(B_TG).id).length === 1);
}

/* ================= 4. blocked the bot (403) -> watches paused, a message resumes them ================= */
{
  tg.blocked.add(String(B_TG));
  mine([approvalLog({ token: USDC, owner: W2, spender: SPENDER, value: MAX, block: nextBlock(), logIndex: 0 }), approvalLog({ token: USDC, owner: W2, spender: SPENDER, value: 5n, block: nextBlock(), logIndex: 1 })]);
  const r = await poll();
  const mb = store.getMemberByTg(B_TG);
  check('Telegram 403 on an alert: the member is reported blocked, nothing is retried', r.blocked.length === 1 && r.blocked[0] === mb.id && r.sent === 0 && r.failed === 2);
  check('their watches are paused: out of listActiveWatches, kept and marked "blocked"', mb.botBlockedAt !== null && !store.listActiveWatches('base').some((w) => w.memberId === mb.id) && store.listWatches(mb.id)[0]?.pausedBy === 'blocked');
  base.getLogsFilters.length = 0;
  mine([approvalLog({ token: USDC, owner: W2, spender: SPENDER, value: MAX, block: nextBlock(), logIndex: 0 })]);
  await poll();
  check('a paused member\'s wallet is no longer polled', !base.getLogsFilters.some((f) => filterHas(f, W2)));
  check('logs say how many were paused, never who', logs.some((l) => /1 member\(s\) blocked the bot/.test(l)) && !logs.some((l) => l.includes(String(B_TG)) || l.toLowerCase().includes(W2.slice(2))));
  tg.blocked.delete(String(B_TG));
  const back = await say(B_TG, '/watches');
  check('a message to the bot resumes the watches and says so', /Wallet Watch is back on/.test(back) && store.getMemberByTg(B_TG).botBlockedAt === null && store.listActiveWatches('base').some((w) => w.address === W2));
  tg.blocked.add(String(B_TG));
  await bot.notify(B_TG, 'pass notice');
  check('a 403 on a bot notice (pass re-check) pauses the watches too', store.getMemberByTg(B_TG).botBlockedAt !== null);
  tg.blocked.delete(String(B_TG)); await say(B_TG, '/status');
}

/* ================= 5. /delete stops alerts and wipes data ================= */
{
  const R = '0x' + '6f'.repeat(20); // a counterparty W1 pays: remembered for the look-alike rule (Watch memory)
  mine([transferLog({ token: USDC, from: W1, to: R, value: 50n * 10n ** 6n, block: nextBlock(), logIndex: 0 })]);
  await poll();
  store.checkpoint();
  const bytes = () => Buffer.concat([fs.readFileSync(DB), fs.existsSync(`${DB}-wal`) ? fs.readFileSync(`${DB}-wal`) : Buffer.alloc(0)]);
  const mA = store.getMemberByTg(A_TG);
  const needles = { 'Telegram id': String(A_TG), 'linked wallet': lc(A.address).slice(2), 'watched wallet': W1.slice(2), 'remembered counterparty': R.slice(2), 'member id': mA.id };
  const before = Object.entries(needles).filter(([, s]) => bytes().includes(Buffer.from(s))).map(([k]) => k);
  const state = store.db.prepare("SELECT v FROM watch_state WHERE k IN ('memory', 'chain:base')").all().map((x) => x.v).join(' ');
  check('(precondition) W1 is in Watch state (balance snapshot and counterparty memory) and every needle is in the files', state.includes(W1) && state.includes(R.slice(2)) && before.length === Object.keys(needles).length, before.join(', '));

  await say(A_TG, '/delete');
  const out = await say(A_TG, '/delete confirm');
  check('/delete confirm: deleted', /Deleted/.test(out) && !store.getMemberByTg(A_TG));
  const leftNow = Object.entries(needles).filter(([, s]) => bytes().includes(Buffer.from(s))).map(([k]) => k);
  check('/delete wipes the member, wallets, watches, alerts and Watch state from crew.db and crew.db-wal at once', leftNow.length === 0, leftNow.join(', '));

  const sentBefore = alertsTo(A_TG).length;
  mine([approvalLog({ token: USDC, owner: W1, spender: SPENDER, value: MAX, block: nextBlock(), logIndex: 0 })]);
  base.getLogsFilters.length = 0;
  const r = await poll();
  check('after /delete: W1 is not polled and no alert goes to the old chat', !base.getLogsFilters.some((f) => filterHas(f, W1)) && alertsTo(A_TG).length === sentBefore && r.sent === 0);
  store.checkpoint();
  const leftLater = Object.entries(needles).filter(([, s]) => bytes().includes(Buffer.from(s))).map(([k]) => k);
  check('after the next poll the engine wrote nothing about the deleted member back', leftLater.length === 0, leftLater.join(', '));
  const kept = [String(B_TG), W2.slice(2)].filter((s) => bytes().includes(Buffer.from(s)));
  check('the scan is real: the other members are still in the files', kept.length === 2, kept.join(','));
}

/* ================= 6. coverage: the Base fallback is never overstated ================= */
{
  const node = fakeChain({ head: 5000 });
  node.requireAddress = true; // like base-rpc.publicnode.com: eth_getLogs needs a contract address
  const rows = [];
  const mstore = { listActiveWatches: async () => rows.map((w) => ({ ...w })), recordAlert: async () => true, memberChat: async () => 1 };
  const eng = createCrewWatch({
    store: { ...mstore, watchState: memoryStateStore(), setBotBlocked: () => false }, token: BOT_TOKEN, log: () => {},
    notifier: { send: async () => ({ ok: true }) }, chains: ['base'], opsChatId: null,
    chainOverrides: { base: { minRequestGapMs: 0, confirmations: 3, rescanBlocks: 6 } },
    fetchImpl: node.fetch, addressSecurity: async () => ({}), getJSON: async () => ({}), blocklist: () => new Map(), now: wnow, sleep: wsleep, env: {},
  });
  const before = eng.coverage('base');
  check('default Base RPC, before any poll: curated scope (measured), not detected yet', before.scope === 'curated' && !before.detected && !before.customRpc);
  await eng.pollOnce('base'); node.head += 10; const idle = await eng.pollOnce('base');
  check('polls with nothing to watch never record a scope they did not probe', idle.scope === 'no watches' && eng.coverage('base').scope === 'curated' && !eng.coverage('base').detected);
  rows.push({ watchId: 1, memberId: 'm', chatId: 1, address: W2, chain: 'base', rules: { largeOutflowUsd: 1000 } });
  node.head += 10; const probed = await eng.pollOnce('base');
  check('the first real log query falls back to curated scope and coverage says so (detected)', probed.scope === 'curated' && eng.coverage('base').scope === 'curated' && eng.coverage('base').detected);
  const line = coverageLine(eng.coverage('base'), 1000);
  check('the /watch line names the curated tokens, Permit2 and what is not seen', /approvals \(Permit2 included\).*USDC, WETH, cbBTC, DAI and AERO only/.test(line) && /not seen on Base yet/.test(line) && /public Base RPC/.test(line), line);
  const custom = createCrewWatch({ store: { ...mstore, watchState: memoryStateStore(), setBotBlocked: () => false }, token: BOT_TOKEN, log: () => {}, notifier: { send: async () => ({ ok: true }) }, chains: ['base'], opsChatId: null, env: { CREW_WATCH_RPC_BASE: 'https://paid-rpc.example/key' } });
  check('CREW_WATCH_RPC_BASE: full scope expected and marked as a custom RPC (until a query says otherwise)', custom.coverage('base').scope === 'full' && custom.coverage('base').customRpc && !custom.coverage('base').detected);
}

/* ================= logs ================= */
check('no log line carries the bot token, a Telegram id or a watched address', !logs.some((l) => l.includes(BOT_TOKEN) || l.includes(BOT_TOKEN.split(':')[1]) || [A_TG, B_TG, C_TG].some((t) => l.includes(String(t))) || [W1, W2, X1, X2].some((a) => l.toLowerCase().includes(a.slice(2)))));
check('every Telegram call used the one @LeewayProBot token', tg.urls.length > 0 && tg.urls.every((u) => u.startsWith(`https://api.telegram.org/bot${BOT_TOKEN}/`)));

watch.stop(); store.close();
try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* Windows may hold the file a moment */ }
console.log(failed ? `\n${failed} crew M3 integration check(s) failed, ${passed} passed` : `\ncrew M3 integration: all ${passed} checks passed`);
process.exit(failed ? 1 : 0);
