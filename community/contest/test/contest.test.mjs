// Contest test: bot logic against a fake Telegram API (injected fetch), the draw math, verify and the
// payout manifest. Offline except one read-only live check of Robinhood Chain that skips on network failure.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBot, RATE_LIMIT } from '../bot.mjs';
import { computeDraw, runCommit, runDraw, runRecheck, verifyAll } from '../draw.mjs';
import {
  GENESIS, canonical, commitHashFromCommit, excludedSet, readJson, computeSeed, hashOf, listHashOf, loadConfig, makePrng, makeRpc, pickWinners, sha256Hex, verifyEvents,
} from '../lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-contest-'));

/* ---------- config ---------- */
const OWNER = 1000;
const cfg = loadConfig(path.join(HERE, '..', 'config.json'), { CONTEST_OWNER_CHAT_ID: String(OWNER) });
cfg.opensAt = '2026-12-10T12:00:00Z'; cfg.closesAt = '2026-12-24T12:00:00Z'; cfg.winners = 3; cfg.prizeTokens = '1000';
check('config: env CONTEST_OWNER_CHAT_ID overrides ownerChatId, _ keys dropped, token checksummed',
  cfg.ownerChatId === '1000' && !('_PLACEHOLDER' in cfg) && cfg.token === '0x5Be29Ba60B02e87E50c50b7A75b28Cba204AB986' && cfg.chainId === 4663);

/* ---------- fake Telegram ---------- */
const TOKEN = '123456:SECRET-TOKEN-never-logged';
const sent = []; const calls = []; let updatesQueue = []; const membership = new Map();
const fakeFetch = async (url, init) => {
  const method = url.split('/').pop(); const body = JSON.parse(init.body); calls.push({ method, body });
  const ok = (result) => ({ ok: true, status: 200, json: async () => ({ ok: true, result }) });
  if (method === 'sendMessage') { sent.push(body); return ok({ message_id: sent.length }); }
  if (method === 'getChatMember') {
    const s = membership.get(body.user_id) ?? 'left';
    if (s === 'error') return { ok: false, status: 400, json: async () => ({ ok: false, description: 'Bad Request: chat not found' }) };
    if (s === 'throw') throw new TypeError('fetch failed');
    return ok({ status: s, user: { id: body.user_id } });
  }
  if (method === 'getUpdates') { const u = updatesQueue.filter((x) => x.update_id >= (body.offset || 0)); updatesQueue = []; return ok(u); }
  if (method === 'getMe') return ok({ username: 'leeway_contest_bot' });
  return { ok: false, status: 404, json: async () => ({ ok: false, description: 'not found' }) };
};
const logs = [];
let clock = Date.parse('2026-12-12T10:00:00Z');
const dataDir = path.join(tmp, 'data', cfg.id);
const botSite = path.join(tmp, 'bot-site');
const exclFile = path.join(tmp, 'exclusions.json');
fs.writeFileSync(exclFile, JSON.stringify({ addresses: [{ address: '0x3333333333333333333333333333333333333333', why: 'team' }] }));
cfg.exclusionsFile = exclFile;
const mk = () => createBot({ cfg, dataDir, siteDir: botSite, token: TOKEN, fetchImpl: fakeFetch, now: () => clock, log: (s) => logs.push(s) });
let bot = mk();
let uid = 0;
// Telegram's msg.date is the send time in seconds; by default "sent now".
const msg = (from, text, chatType = 'private', username = `user${from}`, sentAt = clock) => ({ update_id: ++uid, message: { message_id: uid, date: Math.floor(sentAt / 1000), chat: { id: from, type: chatType }, from: { id: from, username }, text } });
const readStatus = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'status.json'), 'utf8'));
const say = (from, text, chatType) => bot.handleUpdate(msg(from, text, chatType));
const W1 = '0x1111111111111111111111111111111111111111'; const W2 = '0x2222222222222222222222222222222222222222';
const W3 = '0x52908400098527886E0F7030069857D2E4169EE7'; // valid EIP-55
const advance = (ms) => { clock += ms; };

/* ---------- bot ---------- */
membership.set(1, 'member'); membership.set(2, 'administrator'); membership.set(3, 'left'); membership.set(4, 'error'); membership.set(5, 'creator'); membership.set(6, 'throw');

await bot.start();
let s0 = readStatus(botSite);
check('bot start writes site status.json (id, dates, winners, prize, botUrl from getMe)', s0.id === cfg.id && s0.botUrl === 'https://t.me/leeway_contest_bot' && s0.closesAt === '2026-12-24T12:00:00.000Z'
  && s0.opensAt === '2026-12-10T12:00:00.000Z' && s0.winners === 3 && s0.prizeTokens === '1000' && !('commitHash' in s0), JSON.stringify(s0));
let r = await say(1, '/start');
check('/start replies with rules, no purchase necessary, never DMs first', /No purchase necessary/.test(r) && /never DMs you first/.test(r) && r.includes(cfg.rulesUrl));
r = await say(1, `/enter ${W1}`);
let e = bot.loadEntries().entries['1'];
check('valid entry accepted, short address in reply', /You are in!/.test(r) && r.includes('0x1111…1111') && e?.wallet === W1 && e.username === 'user1');
r = await say(2, '/enter 0x123');
check('invalid address rejected', /not a valid EVM address/.test(r) && !bot.loadEntries().entries['2']);
r = await say(2, '/enter 0x52908400098527886e0f7030069857d2e4169eE7');
check('bad EIP-55 checksum rejected', /not a valid EVM address/.test(r));
r = await say(2, '/enter 0x0000000000000000000000000000000000000000');
check('zero address rejected', /zero address/.test(r));
r = await say(2, `/enter ${cfg.token.toLowerCase()}`);
check('token contract rejected', /token contract/.test(r));
advance(61_000);
r = await say(2, '/enter 0x000000000000000000000000000000000000dead');
check('0x…dEaD burn address rejected', /cannot take part/.test(r));
r = await say(2, '/enter 0x8366a39cc670b4001a1121b8f6a443a643e40951');
check('Pons pool address rejected', /cannot take part/.test(r));
r = await say(2, '/enter 0x3333333333333333333333333333333333333333');
check('address from the exclusions file rejected', /cannot take part/.test(r) && !bot.loadEntries().entries['2']);
advance(61_000);
r = await say(3, `/enter ${W2}`);
check('not a channel member rejected', /join @leewaymcp first/.test(r) && !bot.loadEntries().entries['3']);
r = await say(4, `/enter ${W2}`);
check('membership check API error → retry message, not accepted', /try again/.test(r) && !bot.loadEntries().entries['4']);
r = await say(6, `/enter ${W2}`);
check('membership check network error → retry message, not accepted', /try again/.test(r) && !bot.loadEntries().entries['6']);
r = await say(1, `/enter ${W1.toLowerCase()}`);
check('duplicate: same user, same wallet → already entered, still one entry', /already entered/.test(r) && Object.keys(bot.loadEntries().entries).length === 1);
r = await say(2, `/enter ${W1}`);
check('wallet reused by another user rejected', /already registered by another participant/.test(r) && !bot.loadEntries().entries['2']);
const firstAt = bot.loadEntries().entries['1'].enteredAt;
advance(3600_000);
r = await say(1, `/enter ${W3.toLowerCase()}`);
e = bot.loadEntries().entries['1'];
check('wallet change before close keeps the original entry time', /Wallet updated/.test(r) && e.wallet === W3 && e.enteredAt === firstAt && e.updatedAt !== firstAt && Object.keys(bot.loadEntries().entries).length === 1);
r = await say(2, `/enter ${W1}`);
check('old wallet is free again after a change', /You are in!/.test(r) && bot.loadEntries().entries['2'].wallet === W1);
r = await say(1, '/status');
check('/status shows short address, entry time and time left', r.includes('0x5290…9EE7') && r.includes('2026-12-12 10:00 UTC') && /Time left: \d+d \d+h/.test(r), r.replace(/\n/g, ' | '));
r = await say(9, '/status');
check('/status for a non-entrant explains how to enter', /not entered yet/.test(r));
r = await say(5, `/enter ${W2}`, 'supergroup');
check('group chats are ignored', r === null && !bot.loadEntries().entries['5']);

for (const c of ['/stats', '/close', '/export']) {
  r = await say(2, c);
  check(`owner-only ${c} refused for others`, /owner only/.test(r));
}
check('contest still open after refused /close', bot.isOpen());

// rate limit: user 7 sends 7 commands within a minute
membership.set(7, 'member'); sent.length = 0;
const outs = []; for (let i = 0; i < RATE_LIMIT.max + 2; i++) outs.push(await say(7, '/rules'));
const warned = sent.filter((m) => m.chat_id === 7 && /Too many/.test(m.text)).length;
check(`rate limit: ${RATE_LIMIT.max} per minute, then one warning, then silence`, outs.slice(0, RATE_LIMIT.max).every(Boolean) && outs.slice(RATE_LIMIT.max).every((x) => x === null) && warned === 1 && sent.length === RATE_LIMIT.max + 1);
advance(61_000);
check('rate limit resets after a minute', Boolean(await say(7, '/status')));

// HTML escaping: nothing user-supplied is echoed raw
sent.length = 0;
await say(8, '/enter <b>pwn</b>&<script>'); await say(8, '<i>hello</i> & "x"'); await say(8, '/enter@leeway_contest_bot <a href=x>');
check('HTML: user text never echoed unescaped', sent.every((m) => !/<script>|<i>hello|<a href|pwn/.test(m.text)) && sent.every((m) => m.parse_mode === 'HTML'));
check('HTML: sent markup is only the bot\'s own tags', sent.every((m) => (m.text.match(/<\/?([a-z]+)/g) || []).every((t) => /^<\/?(b|code)$/.test(t))));
check('token never appears in logs', logs.every((l) => !l.includes('SECRET')) && logs.length > 0, `${logs.length} log lines`);

// owner commands
r = await say(OWNER, '/stats');
check('owner /stats shows the count', /Entries: <b>2<\/b>/.test(r));
r = await say(OWNER, '/export');
const pubPrev = JSON.parse(fs.readFileSync(path.join(dataDir, 'entries-public.json'), 'utf8'));
check('owner /export (open) writes a preview list with its SHA-256', r.includes(sha256Hex(canonical(pubPrev))) && /preview/.test(r) && pubPrev.closedAt === null);
// user 12 enters now, leaves the channel before close (removed by recheck later)
membership.set(12, 'member');
r = await say(12, '/enter 0x4444444444444444444444444444444444444444');
check('user 12 entered (will leave the channel before close)', /You are in!/.test(r));

// offset persistence
updatesQueue = [msg(1, '/status'), msg(2, '/status')];
const lastId = uid;
await bot.pollOnce({ timeout: 0 });
const st = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
bot = mk(); calls.length = 0;
await bot.pollOnce({ timeout: 0 });
check('offset persisted after each update and reused after restart', st.offset === lastId + 1 && calls.find((c) => c.method === 'getUpdates')?.body.offset === lastId + 1);

// close
const sentBeforeClose = clock - 5_000; // a message sent 5 s before /close, processed after it
membership.set(13, 'member');
r = await say(OWNER, '/close');
const closedIso = new Date(clock).toISOString();
check('owner /close closes early', /Closed early/.test(r) && !bot.isOpen() && bot.loadState().closedAt === closedIso);
check('/close updates status.json closesAt to the effective close time', readStatus(botSite).closesAt === closedIso && readStatus(botSite).botUrl === 'https://t.me/leeway_contest_bot');
advance(30_000);
r = await bot.handleUpdate(msg(13, '/enter 0x5555555555555555555555555555555555555555', 'private', 'user13', sentBeforeClose));
check('window uses send time (msg.date): sent before close, processed after → accepted', /You are in!/.test(r) && bot.loadEntries().entries['13']);
membership.set(11, 'member');
r = await say(11, `/enter ${W2}`);
check('entry after close refused', /closed/.test(r) && !bot.loadEntries().entries['11']);
r = await say(2, `/enter ${W2}`);
check('wallet change after close refused', /closed/.test(r) && bot.loadEntries().entries['2'].wallet === W1);
r = await bot.handleUpdate(msg(11, `/enter ${W2}`, 'private', 'user11', Date.parse('2026-12-24T13:00:00Z')));
check('message sent after close refused (send time)', /closed/.test(r) && !bot.loadEntries().entries['11']);
r = await say(OWNER, '/export');
const pub = JSON.parse(fs.readFileSync(path.join(dataDir, 'entries-public.json'), 'utf8'));
const expectWallets = [W1, W3, '0x4444444444444444444444444444444444444444', '0x5555555555555555555555555555555555555555'].map((w) => w.toLowerCase()).sort();
check('export after close: no Telegram data, sorted lowercase wallets, hash in reply',
  pub.count === 4 && pub.closedAt && canonical(pub.wallets) === canonical(expectWallets) && !/user1|"userId"|username/.test(JSON.stringify(pub)) && r.includes(listHashOf(pub)));
const ev = verifyEvents(path.join(dataDir, 'events.jsonl'));
check('events.jsonl hash chain verifies', ev.ok && ev.entries >= 5, `${ev.entries} events`);
const evLines = fs.readFileSync(path.join(dataDir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean);
const tampered = evLines.map((l, i) => (i === 0 ? l.replace('"type":"enter"', '"type":"change"') : l)).join('\n');
fs.writeFileSync(path.join(tmp, 'ev-bad.jsonl'), `${tampered}\n`);
check('events.jsonl tampering detected', !verifyEvents(path.join(tmp, 'ev-bad.jsonl')).ok);
// not-yet-open
const early = createBot({ cfg, dataDir: path.join(tmp, 'early'), token: TOKEN, fetchImpl: fakeFetch, now: () => Date.parse('2026-12-01T00:00:00Z'), log: () => {} });
r = await early.handleUpdate(msg(1, `/enter ${W1}`, 'private', 'user1', Date.parse('2026-12-01T00:00:00Z')));
check('entry before opensAt refused', /opens/.test(r));

/* ---------- draw ---------- */
const wallets = Array.from({ length: 25 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, 'a')}`).sort();
const list = { contest: cfg.id, closedAt: '2026-12-24T12:00:00.000Z', count: wallets.length, wallets };
const BH1 = `0x${'ab'.repeat(32)}`; const BH2 = `0x${'ac'.repeat(32)}`;
const mkCommit = (l, over = {}) => {
  const c = { contest: cfg.id, listHash: listHashOf(l), drawBlock: 1000, confirmations: 10, winners: 3, prizeTokens: '1000', token: cfg.token, decimals: 18, chainId: 4663, ...over };
  return { ...c, commitHash: commitHashFromCommit(c), entries: l.count, headAtCommit: 100 };
};
const commit = mkCommit(list);
const commitHash = commit.commitHash;
check('commitHash binds the parameters: SHA-256(canonical {contest,listHash,drawBlock,confirmations,winners,prizeTokens,token,decimals,chainId})',
  commitHash === sha256Hex(canonical({ contest: cfg.id, listHash: listHashOf(list), drawBlock: 1000, confirmations: 10, winners: 3, prizeTokens: '1000', token: cfg.token, decimals: 18, chainId: 4663 }))
  && mkCommit(list, { drawBlock: 1001 }).commitHash !== commitHash && mkCommit(list, { winners: 4 }).commitHash !== commitHash && mkCommit(list, { prizeTokens: '2000' }).commitHash !== commitHash);
const a = computeDraw(cfg, list, commit, BH1); const b = computeDraw(cfg, list, commit, BH1); const c2 = computeDraw(cfg, list, commit, BH2);
check('determinism: same inputs → same winners', canonical(a.payout) === canonical(b.payout) && a.winners.length === 3);
check('different block hash → different winners', canonical(a.winners) !== canonical(c2.winners), `${a.winners.map((w) => w.slice(-3))} vs ${c2.winners.map((w) => w.slice(-3))}`);
check('seed = SHA-256(commitHash bytes || blockHash bytes)', a.seed === sha256Hex(Buffer.from(commitHash + 'ab'.repeat(32), 'hex')));
check('winners are distinct entries', new Set(a.winners).size === 3 && a.winners.every((w) => wallets.includes(w)));
check('input order does not matter (list is re-sorted)', canonical(pickWinners([...wallets].reverse(), a.seed, 3)) === canonical(a.winners));
const few = computeDraw(cfg, { ...list, wallets: wallets.slice(0, 2), count: 2 }, { ...commit, winners: 5 }, BH1);
check('fewer entries than winners → everyone wins', few.winners.length === 2 && new Set(few.winners).size === 2 && few.payout.recipients.length === 2 && few.payout.total === (2000n * 10n ** 18n).toString());

// manifest / schema
const p = a.payout; const { manifest, ...rest } = p;
check('payout schema: exact fields', canonical(Object.keys(p).sort()) === canonical(['chainId', 'decimals', 'id', 'kind', 'manifest', 'meta', 'prevManifest', 'recipients', 'token', 'total'])
  && p.kind === 'contest' && p.chainId === 4663 && p.decimals === 18 && p.prevManifest === GENESIS
  && canonical(Object.keys(p.meta).sort()) === canonical(['blockHash', 'commitHash', 'drawBlock', 'entries', 'prizeWei', 'seed', 'winners'])
  && p.meta.prizeWei === (1000n * 10n ** 18n).toString() && p.meta.winners === 3 && BigInt(p.total) === BigInt(p.meta.prizeWei) * BigInt(p.recipients.length));
check('payout amounts: wei strings, total = sum, checksummed addresses', p.recipients.every((x) => x.amount === (1000n * 10n ** 18n).toString() && /^0x[0-9a-fA-F]{40}$/.test(x.address) && x.address !== x.address.toLowerCase())
  && BigInt(p.total) === p.recipients.reduce((s, x) => s + BigInt(x.amount), 0n));
check('manifest = SHA-256(canonical JSON without manifest)', manifest === sha256Hex(canonical(rest)) && /^[0-9a-f]{64}$/.test(manifest) && manifest === hashOf(rest));
check('public winners file has no Telegram data and matches the payout', a.publicWinners.manifest === manifest && a.publicWinners.winners.length === 3 && !/user|telegram/i.test(JSON.stringify(a.publicWinners)));

// verify
check('verify: honest files pass', verifyAll({ cfg, list, commit, blockHash: BH1, winners: a.payout, publicWinners: a.publicWinners }).ok);
const badList = { ...list, wallets: [...wallets.slice(0, -1), `0x${'f'.repeat(40)}`] };
const v1 = verifyAll({ cfg, list: badList, commit, blockHash: BH1, winners: a.payout });
check('verify: tampered entries list detected', !v1.ok && v1.problems.some((x) => /list was changed/.test(x)));
const movedBlock = { ...commit, drawBlock: 1500 };
const v2 = verifyAll({ cfg, list, commit: movedBlock, blockHash: BH1 });
check('verify: commit.json drawBlock changed after the fact detected', !v2.ok && v2.problems.some((x) => /bound field was changed/.test(x)));
const moreWinners = { ...commit, winners: 10 };
check('verify: commit.json winners changed after the fact detected', !verifyAll({ cfg, list, commit: moreWinners, blockHash: BH1 }).ok);
const reRolled = mkCommit(list, { drawBlock: 1500 });
const v3 = verifyAll({ cfg, list, commit: reRolled, blockHash: BH1, expectedCommitHash: commitHash });
check('verify: a re-rolled commit (fully recomputed) fails against the announced commitHash', !v3.ok && v3.problems.some((x) => /not the announced/.test(x)) && verifyAll({ cfg, list, commit, blockHash: BH1, expectedCommitHash: commitHash }).ok);
const swapped = structuredClone(a.payout); swapped.recipients[0].address = '0x52908400098527886E0F7030069857D2E4169EE7';
check('verify: tampered winners (manifest left stale) detected', !verifyAll({ cfg, list, commit, blockHash: BH1, winners: swapped }).ok);
const { manifest: _m, ...sw } = swapped; const reSigned = { ...sw, manifest: hashOf(sw) };
check('verify: tampered winners with recomputed manifest detected', !verifyAll({ cfg, list, commit, blockHash: BH1, winners: reSigned }).ok);
const pubBad = structuredClone(a.publicWinners); pubBad.winners.reverse();
check('verify: tampered public winners file detected', !verifyAll({ cfg, list, commit, blockHash: BH1, publicWinners: pubBad }).ok);
check('verify: wrong block hash detected', !verifyAll({ cfg, list, commit, blockHash: BH2, winners: a.payout }).ok);

// PRNG: rejection sampling and distribution
const rng = makePrng(a.seed); const n0 = 2 ** 31 + 1; let inRange = true;
for (let i = 0; i < 2000; i++) if (rng.below(n0) >= n0) inRange = false;
check('rejection sampling: values in range, rejections happen for awkward n', inRange && rng.stats.rejections > 1500 && rng.stats.rejections < 2500, `${rng.stats.rejections} rejections / ${rng.stats.draws} draws`);
const counts = [0, 0, 0, 0, 0]; const pos = Array.from({ length: 5 }, () => [0, 0, 0, 0, 0]); const N = 20000; const small = ['0xa', '0xb', '0xc', '0xd', '0xe'];
for (let s = 0; s < N; s++) {
  const seed = sha256Hex(`seed-${s}`);
  const order = pickWinners(small, seed, 5);
  counts[small.indexOf(order[0])]++;
  order.forEach((w, i) => pos[small.indexOf(w)][i]++);
}
const chi = (xs, exp) => xs.reduce((t, x) => t + ((x - exp) ** 2) / exp, 0);
const chiFirst = chi(counts, N / 5);
const chiAll = Math.max(...pos.map((row) => chi(row, N / 5)));
check('no modulo bias: first-place counts uniform over 20000 seeds (chi² df=4 < 18.47, p=0.001)', chiFirst < 18.47, `counts ${counts.join('/')} chi² ${chiFirst.toFixed(2)}`);
check('no modulo bias: every wallet uniform over every position', chiAll < 18.47, `max chi² ${chiAll.toFixed(2)}`);
const prng2 = makePrng(a.seed); const prng3 = makePrng(a.seed);
check('PRNG is a pure function of the seed', Array.from({ length: 50 }, () => prng2.u32()).join() === Array.from({ length: 50 }, () => prng3.u32()).join());
let threw = false; try { computeSeed('xyz', BH1); } catch { threw = true; }
check('seed rejects malformed hashes', threw);

/* ---------- commit / draw / verify CLI flow with a fake RPC ---------- */
let fakeHead = 5_000_000;
const blockHashOf = (n) => `0x${sha256Hex(`block-${n}`)}`;
const fakeRpc = { chainId: async () => 4663, blockNumber: async () => fakeHead, getBlock: async (n) => (n <= fakeHead ? { number: n, hash: blockHashOf(n), timestamp: 1_800_000_000 + Math.floor(n / 10) } : null) };
const flowDir = path.join(tmp, 'flow', cfg.id); const siteDir = botSite;
fs.mkdirSync(flowDir, { recursive: true });
fs.copyFileSync(path.join(dataDir, 'entries.json'), path.join(flowDir, 'entries.json'));
let err = '';
try { await runCommit({ cfg, dataDir: flowDir, siteDir: null, rpc: fakeRpc, now: () => Date.parse('2026-12-20T00:00:00Z'), log: () => {} }); } catch (x) { err = x.message; }
check('commit refuses while the contest is open', /still open/.test(err));
err = ''; try { await runRecheck({ cfg, dataDir: flowDir, token: TOKEN, fetchImpl: fakeFetch, now: () => Date.parse('2026-12-20T00:00:00Z'), delayMs: 0, log: () => {} }); } catch (x) { err = x.message; }
check('recheck refuses while the contest is open', /still open/.test(err));

// the real bot data dir: closed early, 4 entries (users 1, 2, 12, 13)
const T = () => clock;
const events = () => fs.readFileSync(path.join(dataDir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
err = ''; try { await runCommit({ cfg, dataDir, siteDir, rpc: fakeRpc, now: T, log: () => {} }); } catch (x) { err = x.message; }
check('commit refuses until recheck has run after close', /recheck/.test(err) && !fs.existsSync(path.join(dataDir, 'commit.json')));
membership.set(12, 'left'); membership.set(13, 'error');
const before = fs.readFileSync(path.join(dataDir, 'entries.json'), 'utf8');
err = ''; try { await runRecheck({ cfg, dataDir, token: TOKEN, fetchImpl: fakeFetch, now: T, delayMs: 0, log: () => {} }); } catch (x) { err = x.message; }
check('recheck: an API error aborts and changes nothing', /failed/.test(err) && fs.readFileSync(path.join(dataDir, 'entries.json'), 'utf8') === before && !bot.loadState().recheckedAt && !err.includes('SECRET'));
membership.set(13, 'member');
const rc = await runRecheck({ cfg, dataDir, token: TOKEN, fetchImpl: fakeFetch, now: T, delayMs: 0, log: () => {} });
const afterStore = bot.loadEntries();
const evNow = events();
check('recheck removes a member who left before close and logs it', rc.checked === 4 && rc.removed === 1 && !afterStore.entries['12'] && afterStore.removed['12']?.reason === 'not a channel member at close'
  && evNow.some((x) => x.type === 'remove' && x.userId === 12) && evNow.some((x) => x.type === 'recheck' && x.removed === 1) && verifyEvents(path.join(dataDir, 'events.jsonl')).ok, JSON.stringify(rc));
const cm = await runCommit({ cfg, dataDir, siteDir, rpc: fakeRpc, now: T, log: () => {} });
check('commit: measures block time and picks drawBlock ≈ delaySeconds ahead', cm.commit.blockTimeSec === 0.1 && cm.commit.drawBlock === fakeHead + Math.ceil(cfg.draw.delaySeconds / 0.1) && cm.commit.headAtCommit === fakeHead, `N=${cm.commit.drawBlock - fakeHead}`);
check('commit: listHash of entries-public.json, commitHash binds the parameters, files copied to site', cm.commit.listHash === listHashOf(cm.list) && cm.commit.commitHash === commitHashFromCommit(cm.commit)
  && cm.list.count === 3 && !cm.list.wallets.includes('0x4444444444444444444444444444444444444444') && fs.existsSync(path.join(siteDir, 'commit.json')) && fs.existsSync(path.join(siteDir, 'entries-public.json')));
const evC = events().pop();
check('commit is logged in events.jsonl', evC.type === 'commit' && evC.commitHash === cm.commit.commitHash && evC.drawBlock === cm.commit.drawBlock);
let st2 = readStatus(siteDir);
check('commit writes status.json with commitHash and drawBlock, keeps botUrl and effective closesAt', st2.commitHash === cm.commit.commitHash && st2.drawBlock === cm.commit.drawBlock && st2.botUrl === 'https://t.me/leeway_contest_bot' && st2.closesAt === closedIso && !st2.drawnAt);
r = await say(OWNER, '/export');
check('/export after commit refused (list frozen)', /frozen/.test(r) && listHashOf(readJson(path.join(dataDir, 'entries-public.json'))) === cm.commit.listHash);
err = ''; try { await runCommit({ cfg, dataDir, siteDir, rpc: fakeRpc, now: T, log: () => {} }); } catch (x) { err = x.message; }
check('commit refuses to re-commit (no re-rolls)', /already exists/.test(err));
fakeHead += 1000;
const cmF = await runCommit({ cfg, dataDir, siteDir, rpc: fakeRpc, now: T, force: true, log: () => {} });
const evF = events().pop();
check('--force allowed while the old draw block is still in the future: new commitHash, logged as forced', cmF.commit.commitHash !== cm.commit.commitHash && cmF.commit.drawBlock !== cm.commit.drawBlock && evF.forced === true && evF.replaces === cm.commit.commitHash);
fakeHead = cmF.commit.drawBlock;
err = ''; try { await runCommit({ cfg, dataDir, siteDir, rpc: fakeRpc, now: T, force: true, log: () => {} }); } catch (x) { err = x.message; }
check('--force refused once drawBlock <= head (no quiet re-roll)', /--force refused/.test(err) && readJson(path.join(dataDir, 'commit.json')).commitHash === cmF.commit.commitHash);
err = ''; fakeHead = cmF.commit.drawBlock - 1;
try { await runDraw({ cfg, dataDir, siteDir, rpc: fakeRpc, log: () => {} }); } catch (x) { err = x.message; }
check('draw refuses before drawBlock exists', /too early/.test(err));
err = ''; fakeHead = cmF.commit.drawBlock + cmF.commit.confirmations - 1;
try { await runDraw({ cfg, dataDir, siteDir, rpc: fakeRpc, log: () => {} }); } catch (x) { err = x.message; }
check('draw refuses until confirmations are reached', /too early/.test(err) && /1 more block/.test(err));
fakeHead += 1;
const dr = await runDraw({ cfg, dataDir, siteDir, rpc: fakeRpc, log: () => {} });
check('draw runs once confirmed: 3 entries, 3 winners → all win', dr.winners.length === 3 && dr.payout.meta.blockHash === blockHashOf(cmF.commit.drawBlock) && dr.payout.meta.drawBlock === cmF.commit.drawBlock && fs.existsSync(path.join(siteDir, 'winners.json')));
st2 = readStatus(siteDir);
check('draw writes status.json drawnAt (draw block timestamp)', st2.drawnAt === new Date((1_800_000_000 + Math.floor(cmF.commit.drawBlock / 10)) * 1000).toISOString() && st2.commitHash === cmF.commit.commitHash);
const pubW = readJson(path.join(siteDir, 'winners.json'));
check('public winners.json shape: contest, winners [{rank,address}]', pubW.contest === cfg.id && pubW.winners.every((w, i) => w.rank === i + 1 && /^0x[0-9a-fA-F]{40}$/.test(w.address) && Object.keys(w).length === 2));
const flowCommitHash = cmF.commit.commitHash;
const cli = (...args) => spawnSync(process.execPath, [path.join(HERE, '..', 'draw.mjs'), 'verify', ...args], { encoding: 'utf8' });
const bhArg = ['--block-hash', blockHashOf(cmF.commit.drawBlock), '--commit-hash', flowCommitHash, '--dir', dataDir, '--site', siteDir, '--entries', path.join(siteDir, 'entries-public.json'), '--commit', path.join(siteDir, 'commit.json')];
let out = cli(...bhArg);
check('verify CLI exits 0 on honest files', out.status === 0 && /OK: the draw reproduces/.test(out.stdout), out.stderr.trim());
const wpath = path.join(siteDir, 'winners.json'); const goodW = fs.readFileSync(wpath, 'utf8');
fs.writeFileSync(wpath, goodW.replace(/"rank": 1/, '"rank": 9'));
out = cli(...bhArg);
check('verify CLI exits non-zero on a tampered site winners file', out.status === 1 && /MISMATCH/.test(out.stdout));
fs.writeFileSync(wpath, goodW);
const epath = path.join(siteDir, 'entries-public.json'); const goodE = JSON.parse(fs.readFileSync(epath, 'utf8'));
fs.writeFileSync(epath, JSON.stringify({ ...goodE, wallets: [goodE.wallets[0]], count: 1 }));
out = cli(...bhArg);
check('verify CLI exits non-zero on a tampered entries list', out.status === 1 && /list was changed/.test(out.stdout));

/* ---------- integration with community/rewards: exclusions + pay.mjs dry-run ---------- */
{
  const realCfg = loadConfig(path.join(HERE, '..', 'config.json'), {});
  const ex = excludedSet(realCfg);
  const rewardsCfg = JSON.parse(fs.readFileSync(path.join(HERE, '..', '..', 'rewards', 'config.json'), 'utf8'));
  check('default exclusions include community/rewards/config.json exclude[] (dEaD, Pons pool, token, zero)', rewardsCfg.exclude.every((x) => ex.has(x.address.toLowerCase())) && ex.has('0x8366a39cc670b4001a1121b8f6a443a643e40951') && ex.has('0x000000000000000000000000000000000000dead'), `${ex.size} addresses`);
  const rf = path.join(tmp, 'rewards-like.json');
  fs.writeFileSync(rf, JSON.stringify({ exclude: [{ address: '0x6666666666666666666666666666666666666666', reason: 'team' }], treasury: '0x7777777777777777777777777777777777777777', includeContracts: ['0x9999999999999999999999999999999999999999'] }));
  const ex2 = excludedSet({ ...realCfg, exclusionsFile: rf });
  check('rewards-format exclusions: exclude[] and treasury excluded, includeContracts not', ex2.has('0x6666666666666666666666666666666666666666') && ex2.has('0x7777777777777777777777777777777777777777') && !ex2.has('0x9999999999999999999999999999999999999999'));

  let pay = null;
  try { pay = await import('../../rewards/pay.mjs'); } catch (x) { console.log(`○ pay.mjs integration skipped (${x.message})`); }
  if (pay) {
    const fakeChain = () => ({
      address: null, chainId: async () => 4663, tokenDecimals: async () => 18, transfersFrom: async () => [], receipt: async () => null,
      tokenBalance: async () => 0n, ethBalance: async () => 0n, estimateTransferGas: async () => 60_000n, gasPrice: async () => 10_000_000n,
    });
    const pf = path.join(tmp, 'contest-winners.json');
    fs.writeFileSync(pf, JSON.stringify(dr.payout, null, 2));
    const jd = path.join(tmp, 'journals');
    const ok = await pay.runPay({ file: pf, chain: fakeChain(), log: () => {}, journalDir: jd });
    check('contest winners.json passes pay.mjs dry-run validation (fake chain)', ok.ok && ok.mode === 'dry-run' && ok.remaining === dr.payout.recipients.length && ok.lines.some((l) => /manifest verified/.test(l)), ok.lines.filter((l) => /✕/.test(l)).join(' | '));
    check('pay.mjs scans from meta.drawBlock', pay.payoutStartBlock(dr.payout) === dr.payout.meta.drawBlock);
    const bad = structuredClone(dr.payout); bad.meta.prizeWei = '1'; const { manifest: _x, ...bb } = bad; bad.manifest = hashOf(bb);
    fs.writeFileSync(pf, JSON.stringify(bad));
    const no = await pay.runPay({ file: pf, chain: fakeChain(), log: () => {}, journalDir: path.join(tmp, 'journals2') });
    check('pay.mjs refuses a contest file whose total != prizeWei x recipients', !no.ok && no.lines.some((l) => /prizeWei/.test(l)));
  }
}

/* ---------- live, read-only: real Robinhood Chain head + recent block hash, dry draw ---------- */
try {
  const live = makeRpc(cfg.rpc);
  const [chainId, head] = [await live.chainId(), await live.blockNumber()];
  const blk = await live.getBlock(head - 10);
  const old = await live.getBlock(head - 10 - 10000);
  const bt = (blk.timestamp - old.timestamp) / 10000;
  const dry = computeDraw(cfg, list, { ...commit, drawBlock: blk.number }, blk.hash);
  const again = computeDraw(cfg, list, { ...commit, drawBlock: blk.number }, (await live.getBlock(head - 10)).hash);
  check('live: Robinhood Chain head + recent block hash, dry draw is reproducible', chainId === 4663 && /^0x[0-9a-f]{64}$/.test(blk.hash) && dry.winners.length === 3 && dry.payout.manifest === again.payout.manifest,
    `head ${head}, block ${blk.number} ${blk.hash.slice(0, 12)}…, ${bt.toFixed(3)} s/block, N(1h)≈${Math.ceil(3600 / bt)}`);
} catch (x) {
  console.log(`○ live check skipped (network: ${x.message})`);
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall contest checks passed');
process.exit(failed ? 1 : 0);
