// Contest test: bot logic against a fake Telegram API (injected fetch), the draw math, verify and the
// payout manifest. Offline except one read-only live check of Robinhood Chain that skips on network failure.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBot, RATE_LIMIT } from '../bot.mjs';
import { computeDraw, runCommit, runDraw, verifyAll } from '../draw.mjs';
import {
  GENESIS, canonical, commitHashOf, computeSeed, hashOf, loadConfig, makePrng, makeRpc, pickWinners, sha256Hex, verifyEvents,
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
const mk = () => createBot({ cfg, dataDir, token: TOKEN, fetchImpl: fakeFetch, now: () => clock, log: (s) => logs.push(s) });
let bot = mk();
let uid = 0;
const msg = (from, text, chatType = 'private', username = `user${from}`) => ({ update_id: ++uid, message: { message_id: uid, chat: { id: from, type: chatType }, from: { id: from, username }, text } });
const say = (from, text, chatType) => bot.handleUpdate(msg(from, text, chatType));
const W1 = '0x1111111111111111111111111111111111111111'; const W2 = '0x2222222222222222222222222222222222222222';
const W3 = '0x52908400098527886E0F7030069857D2E4169EE7'; // valid EIP-55
const advance = (ms) => { clock += ms; };

/* ---------- bot ---------- */
membership.set(1, 'member'); membership.set(2, 'administrator'); membership.set(3, 'left'); membership.set(4, 'error'); membership.set(5, 'creator'); membership.set(6, 'throw');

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

// offset persistence
updatesQueue = [msg(1, '/status'), msg(2, '/status')];
const lastId = uid;
await bot.pollOnce({ timeout: 0 });
const st = JSON.parse(fs.readFileSync(path.join(dataDir, 'state.json'), 'utf8'));
bot = mk(); calls.length = 0;
await bot.pollOnce({ timeout: 0 });
check('offset persisted after each update and reused after restart', st.offset === lastId + 1 && calls.find((c) => c.method === 'getUpdates')?.body.offset === lastId + 1);

// close
r = await say(OWNER, '/close');
check('owner /close closes early', /Closed early/.test(r) && !bot.isOpen() && bot.loadState().closedAt === new Date(clock).toISOString());
membership.set(11, 'member');
r = await say(11, `/enter ${W2}`);
check('entry after close refused', /closed/.test(r) && !bot.loadEntries().entries['11']);
r = await say(2, `/enter ${W2}`);
check('wallet change after close refused', /closed/.test(r) && bot.loadEntries().entries['2'].wallet === W1);
r = await say(OWNER, '/export');
const pub = JSON.parse(fs.readFileSync(path.join(dataDir, 'entries-public.json'), 'utf8'));
check('export after close: no Telegram data, sorted lowercase wallets, hash in reply',
  pub.count === 2 && pub.closedAt && canonical(pub.wallets) === canonical([W1.toLowerCase(), W3.toLowerCase()].sort()) && !/user1|"userId"|username/.test(JSON.stringify(pub)) && r.includes(commitHashOf(pub)));
const ev = verifyEvents(path.join(dataDir, 'events.jsonl'));
check('events.jsonl hash chain verifies', ev.ok && ev.entries >= 5, `${ev.entries} events`);
const evLines = fs.readFileSync(path.join(dataDir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean);
const tampered = evLines.map((l, i) => (i === 0 ? l.replace('"type":"enter"', '"type":"change"') : l)).join('\n');
fs.writeFileSync(path.join(tmp, 'ev-bad.jsonl'), `${tampered}\n`);
check('events.jsonl tampering detected', !verifyEvents(path.join(tmp, 'ev-bad.jsonl')).ok);
// not-yet-open
const early = createBot({ cfg, dataDir: path.join(tmp, 'early'), token: TOKEN, fetchImpl: fakeFetch, now: () => Date.parse('2026-12-01T00:00:00Z'), log: () => {} });
r = await early.handleUpdate(msg(1, `/enter ${W1}`));
check('entry before opensAt refused', /opens/.test(r));

/* ---------- draw ---------- */
const wallets = Array.from({ length: 25 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, 'a')}`).sort();
const list = { contest: cfg.id, closedAt: '2026-12-24T12:00:00.000Z', count: wallets.length, wallets };
const commitHash = commitHashOf(list);
const BH1 = `0x${'ab'.repeat(32)}`; const BH2 = `0x${'ac'.repeat(32)}`;
const commit = { id: cfg.id, commitHash, entries: list.count, winners: 3, prizeTokens: '1000', chainId: 4663, headAtCommit: 100, drawBlock: 1000, confirmations: 10 };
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
  && canonical(Object.keys(p.meta).sort()) === canonical(['blockHash', 'commitHash', 'drawBlock', 'entries', 'seed']));
check('payout amounts: wei strings, total = sum, checksummed addresses', p.recipients.every((x) => x.amount === (1000n * 10n ** 18n).toString() && /^0x[0-9a-fA-F]{40}$/.test(x.address) && x.address !== x.address.toLowerCase())
  && BigInt(p.total) === p.recipients.reduce((s, x) => s + BigInt(x.amount), 0n));
check('manifest = SHA-256(canonical JSON without manifest)', manifest === sha256Hex(canonical(rest)) && /^[0-9a-f]{64}$/.test(manifest) && manifest === hashOf(rest));
check('public winners file has no Telegram data and matches the payout', a.publicWinners.manifest === manifest && a.publicWinners.winners.length === 3 && !/user|telegram/i.test(JSON.stringify(a.publicWinners)));

// verify
check('verify: honest files pass', verifyAll({ cfg, list, commit, blockHash: BH1, winners: a.payout, publicWinners: a.publicWinners }).ok);
const badList = { ...list, wallets: [...wallets.slice(0, -1), `0x${'f'.repeat(40)}`] };
const v1 = verifyAll({ cfg, list: badList, commit, blockHash: BH1, winners: a.payout });
check('verify: tampered entries list detected', !v1.ok && v1.problems.some((x) => /commitHash/.test(x)));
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
const flowDir = path.join(tmp, 'flow', cfg.id); const siteDir = path.join(tmp, 'site');
fs.mkdirSync(flowDir, { recursive: true });
fs.copyFileSync(path.join(dataDir, 'entries.json'), path.join(flowDir, 'entries.json'));
let err = '';
try { await runCommit({ cfg, dataDir: flowDir, siteDir, rpc: fakeRpc, now: () => Date.parse('2026-12-20T00:00:00Z'), log: () => {} }); } catch (x) { err = x.message; }
check('commit refuses while the contest is open', /still open/.test(err));
const cm = await runCommit({ cfg, dataDir: flowDir, siteDir, rpc: fakeRpc, now: () => Date.parse('2026-12-25T00:00:00Z'), log: () => {} });
check('commit: measures block time and picks drawBlock ≈ delaySeconds ahead', cm.commit.blockTimeSec === 0.1 && cm.commit.drawBlock === fakeHead + Math.ceil(cfg.draw.delaySeconds / 0.1) && cm.commit.headAtCommit === fakeHead, `N=${cm.commit.drawBlock - fakeHead}`);
check('commit: commitHash = SHA-256 of canonical entries-public.json, files copied to site', cm.commit.commitHash === commitHashOf(cm.list) && fs.existsSync(path.join(siteDir, 'commit.json')) && fs.existsSync(path.join(siteDir, 'entries-public.json')));
err = ''; try { await runCommit({ cfg, dataDir: flowDir, siteDir, rpc: fakeRpc, now: () => Date.parse('2026-12-25T00:00:00Z'), log: () => {} }); } catch (x) { err = x.message; }
check('commit refuses to re-commit (no re-rolls)', /already exists/.test(err));
err = ''; fakeHead = cm.commit.drawBlock - 1;
try { await runDraw({ cfg, dataDir: flowDir, siteDir, rpc: fakeRpc, log: () => {} }); } catch (x) { err = x.message; }
check('draw refuses before drawBlock exists', /too early/.test(err));
err = ''; fakeHead = cm.commit.drawBlock + cm.commit.confirmations - 1;
try { await runDraw({ cfg, dataDir: flowDir, siteDir, rpc: fakeRpc, log: () => {} }); } catch (x) { err = x.message; }
check('draw refuses until confirmations are reached', /too early/.test(err) && /1 more block/.test(err));
fakeHead += 1;
const dr = await runDraw({ cfg, dataDir: flowDir, siteDir, rpc: fakeRpc, log: () => {} });
check('draw runs once confirmed: 2 entries, 3 winners configured → both win', dr.winners.length === 2 && dr.payout.meta.blockHash === blockHashOf(cm.commit.drawBlock) && fs.existsSync(path.join(siteDir, 'winners.json')));
const cli = (...args) => spawnSync(process.execPath, [path.join(HERE, '..', 'draw.mjs'), 'verify', ...args], { encoding: 'utf8' });
const bhArg = ['--block-hash', blockHashOf(cm.commit.drawBlock), '--dir', flowDir, '--site', siteDir, '--entries', path.join(siteDir, 'entries-public.json'), '--commit', path.join(siteDir, 'commit.json')];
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
