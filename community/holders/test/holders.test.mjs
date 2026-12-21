// Holders test: wallet proof (signature, quests reuse), on-chain balance gate, exclusions, personal short-lived invite
// links that only create join requests (approved for the intended user alone), unapproved joins removed, chat-safety
// gate, recheck with a grace period and continuous-hold check (kick = ban + unban), one wallet per Telegram user,
// store lock, privacy (counts only). Fully offline: fake Telegram API, fake JSON-RPC over a Transfer-log fixture.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { privateKeyToAccount } from 'viem/accounts';
import { createBot } from '../../contest/bot.mjs';
import { loadConfig as loadContestConfig, verifyEvents } from '../../contest/lib.mjs';
import { acquireLock } from '../../rewards/lib.mjs';
import { openStore } from '../../quests/lib.mjs';
import { linkMessage } from '../../quests/bot-module.mjs';
import { HHERE, linkHash, loadHoldersConfig, makeBalanceReader, normalizeHoldersConfig, openHolderStore, runRecheck } from '../lib.mjs';
import { createHoldersModule, holderMessage } from '../bot-module.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-holders-'));
const E18 = 10n ** 18n; const tok = (n) => BigInt(n) * E18;
const addr = (n) => '0x' + n.toString(16).padStart(40, '0');
const key = (n) => '0x' + n.toString(16).padStart(64, '0');
const acct = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8, 9].map((i) => [i, privateKeyToAccount(key(0x3000 + i))]));
const W = Object.fromEntries(Object.entries(acct).map(([i, a]) => [i, a.address]));
const TEAM = addr(0x7ea); const ZERO = addr(0); const SINK = addr(0x5151);
const CHAT = '-1001234567890';

/* ---------- config ---------- */
const rawCfg = JSON.parse(fs.readFileSync(path.join(HHERE, 'config.json'), 'utf8'));
const real = loadHoldersConfig(path.join(HHERE, 'config.json'), {});
check('config.json loads: $LEEWAY 4663, PLACEHOLDER minimum / chat / grace, chat not set until the owner sets it, short invite TTL',
  real.chainId === 4663 && /PLACEHOLDER/.test(rawCfg._minHoldTokens) && /PLACEHOLDER/.test(rawCfg._chatId) && /PLACEHOLDER/.test(rawCfg._graceHours)
  && real.chatReady === false && real.inviteTtlSeconds <= 3600 && real.minWei === tok(rawCfg.minHoldTokens));
check('config: env HOLDERS_CHAT_ID sets the chat', loadHoldersConfig(path.join(HHERE, 'config.json'), { HOLDERS_CHAT_ID: CHAT }).chatReady === true);
{
  let bad = 0;
  for (const m of [(c) => { c.inviteTtlSeconds = 7 * 86400; }, (c) => { c.token = addr(1); }, (c) => { c.minHoldTokens = '0'; }, (c) => { c.maxInvitesPerDay = 0; }, (c) => { c.recheck = { messagesPerSecond: 100 }; }]) {
    const c = structuredClone(rawCfg); m(c); try { normalizeHoldersConfig(c, HHERE); } catch { bad++; }
  }
  check('config validation: long-lived links, wrong token, zero minimum, no invites, too-fast recheck refused', bad === 5);
}
const exclFile = path.join(tmp, 'excl.json');
fs.writeFileSync(exclFile, JSON.stringify({ exclude: [{ address: TEAM, reason: 'team' }], treasury: addr(0x7777) }));
const hcfgRaw = { ...structuredClone(rawCfg), chatId: CHAT, exclusionsFile: exclFile, minHoldTokens: '10000', graceHours: 48, inviteTtlSeconds: 900, maxInvitesPerDay: 3 };
const hcfg = normalizeHoldersConfig(hcfgRaw, HHERE);

/* ---------- offline chain: Transfer-log fixture behind a JSON-RPC ---------- */
const TT = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const T = (a) => '0x' + a.toLowerCase().slice(2).padStart(64, '0');
const fx = { head: 1000, logs: [], fail: false, calls: 0 };
const move = (from, to, n) => { fx.head++; fx.logs.push({ blockNumber: '0x' + fx.head.toString(16), logIndex: '0x0', transactionHash: '0x' + fx.head.toString(16).padStart(64, '0'), topics: [TT, T(from), T(to)], data: '0x' + tok(n).toString(16), removed: false }); };
const balAt = (a, block) => fx.logs.filter((l) => Number(l.blockNumber) <= block).reduce((s, l) => s + (l.topics[2] === T(a) ? BigInt(l.data) : 0n) - (l.topics[1] === T(a) ? BigInt(l.data) : 0n), 0n);
const balNow = (a) => balAt(a, fx.head);
/** set the current balance of `a` to n tokens (mint from zero / send to a sink) */
const setBal = (a, n) => { const d = tok(n) - balNow(a); if (d > 0n) move(ZERO, a, Number(d / E18)); else if (d < 0n) move(a, SINK, Number(-d / E18)); };
const rpcFetch = async (url, init) => {
  fx.calls++;
  const { method, params, id } = JSON.parse(init.body);
  const out = (result) => ({ ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id, result }) });
  if (fx.fail) return { ok: false, status: 503, json: async () => ({}) };
  if (method === 'eth_chainId') return out('0x' + (4663).toString(16));
  if (method === 'eth_blockNumber') return out('0x' + fx.head.toString(16));
  if (method === 'eth_call') {
    const { to, data } = params[0]; const tag = params[1];
    if (to.toLowerCase() !== hcfg.token.toLowerCase() || !data.startsWith('0x70a08231')) return out('0x');
    const block = tag === 'latest' ? fx.head : Number(BigInt(tag));
    return out('0x' + balAt('0x' + data.slice(-40), block).toString(16).padStart(64, '0'));
  }
  if (method === 'eth_getLogs') {
    const f = params[0]; const lo = Number(BigInt(f.fromBlock)); const hi = Number(BigInt(f.toBlock));
    return out(fx.logs.filter((l) => { const b = Number(l.blockNumber); return b >= lo && b <= hi && (!f.topics[1] || l.topics[1] === f.topics[1]) && (!f.topics[2] || l.topics[2] === f.topics[2]); }));
  }
  return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id, error: { message: 'method not allowed in test' } }) };
};
const chain = makeBalanceReader({ rpcUrl: 'https://rpc.test', token: hcfg.token, chainId: 4663, fetchImpl: rpcFetch });
{
  const sends = []; const wrong = makeBalanceReader({ rpcUrl: 'x', fetchImpl: async (u, i) => { sends.push(JSON.parse(i.body).method); return { ok: true, json: async () => ({ result: '0x1' }) }; } });
  let msg = ''; try { await wrong.balanceOf(W[1]); } catch (e) { msg = e.message; }
  check('balance reader: refuses an RPC on another chain; only read methods are used', /chainId 1 != 4663/.test(msg) && sends.every((m) => m === 'eth_chainId' || m === 'eth_call'));
  const A = W[9]; setBal(A, 50_000); const from = fx.head; setBal(A, 2_000); setBal(A, 60_000);
  const r = await chain.minBalanceSince(A, from);
  check('minBalanceSince: lowest balance since a block replayed from Transfer logs (50k → 2k → 60k: min 2k, now 60k)', r.min === tok(2_000) && r.balance === tok(60_000) && r.head === fx.head);
  const p = await chain.minBalanceSince(A, null);
  check('minBalanceSince(null): point-in-time', p.min === tok(60_000));
  // The Robinhood Chain RPC refuses eth_getLogs over more than 10,000,000 blocks: the reader reads in windows of logSpan
  // blocks. Here a fake cap of 2 blocks and logSpan 2: the replay over 3 blocks takes two windows and gives the same answer.
  const spans = []; let refused = 0;
  const capped = async (url, init) => {
    const { method, params } = JSON.parse(init.body);
    if (method === 'eth_getLogs') {
      const n = Number(BigInt(params[0].toBlock)) - Number(BigInt(params[0].fromBlock)) + 1; spans.push(n);
      if (n > 2) { refused++; return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id: 1, error: { message: `query spans ${n} blocks, only 2 are allowed` } }) }; }
    }
    return rpcFetch(url, init);
  };
  const B = addr(0xb0b0); setBal(B, 40_000); const fromB = fx.head; setBal(B, 1_000); setBal(B, 70_000); setBal(B, 30_000);
  const windowed = makeBalanceReader({ rpcUrl: 'https://rpc.test', token: hcfg.token, chainId: 4663, fetchImpl: capped, logSpan: 2 });
  const w = await windowed.minBalanceSince(B, fromB);
  check('minBalanceSince: Transfer logs read in windows of logSpan blocks, none over the RPC cap, same answer (min 1k, now 30k)', refused === 0 && spans.length === 4 && spans.every((n) => n <= 2) && w.min === tok(1_000) && w.balance === tok(30_000), JSON.stringify({ spans, refused, min: String(w.min) }));
  const wide = makeBalanceReader({ rpcUrl: 'https://rpc.test', token: hcfg.token, chainId: 4663, fetchImpl: capped, logSpan: 3 });
  let wideMsg = ''; try { await wide.minBalanceSince(B, fromB); } catch (e) { wideMsg = e.message; }
  check('minBalanceSince: a window the RPC refuses fails the check (never a partial replay)', /query spans 3 blocks/.test(wideMsg), wideMsg);
}

/* ---------- fake Telegram ---------- */
const calls = []; const membership = new Map(); let linkN = 0; const tg = { canInvite: false, admins: new Set([1]) };
const tgFetch = async (url, init) => {
  const method = url.split('/').pop(); const body = JSON.parse(init.body);
  calls.push({ method, body });
  const ok = (result) => ({ ok: true, status: 200, json: async () => ({ ok: true, result }) });
  if (method === 'getChat') return ok({ id: Number(CHAT), type: 'supergroup', permissions: { can_send_messages: true, can_invite_users: tg.canInvite } });
  if (method === 'getChatMember') return ok({ status: tg.admins.has(body.user_id) ? 'administrator' : membership.get(body.user_id) || 'left', user: { id: body.user_id } });
  if (method === 'createChatInviteLink') return ok({ invite_link: `https://t.me/+inv${++linkN}x`, creates_join_request: body.creates_join_request, expire_date: body.expire_date, creator: { id: 1 } });
  if (method === 'approveChatJoinRequest') { membership.set(body.user_id, 'member'); return ok(true); }
  if (method === 'banChatMember') { membership.set(body.user_id, 'kicked'); return ok(true); }
  if (method === 'unbanChatMember') { if (membership.get(body.user_id) === 'kicked') membership.set(body.user_id, 'left'); return ok(true); }
  if (method === 'getMe') return ok({ username: 'leeway_bot', id: 1 });
  return ok(true);
};
const callsOf = (m) => calls.filter((c) => c.method === m);

/* ---------- bot with the holders module ---------- */
const OWNER = 1000;
const contestCfg = loadContestConfig(path.join(HHERE, '..', 'contest', 'config.json'), { CONTEST_OWNER_CHAT_ID: String(OWNER) });
const qData = path.join(tmp, 'qdata'); const hData = path.join(tmp, 'hdata');
const qstore = openStore(qData);
qstore.saveParticipants({ users: {
  450: { userId: 450, wallet: { address: W[5], proof: 'signature', linkedAt: '2027-01-01T00:00:00Z' } },
  405: { userId: 405, wallet: { address: W[6], proof: 'signature', linkedAt: '2027-01-01T00:00:00Z' } },
  406: { userId: 406, wallet: { address: W[7], proof: 'none', linkedAt: '2027-01-01T00:00:00Z' } },
} });
let clock = Date.parse('2027-02-01T00:00:00Z');
const logs = [];
const bot = createBot({
  cfg: contestCfg, dataDir: path.join(tmp, 'contest'), siteDir: null, token: '1:SECRET', fetchImpl: tgFetch, now: () => clock, log: (s) => logs.push(s),
  holders: { hcfg, dataDir: hData, chain, questsStore: qstore },
});
let uid = 0;
const say = async (from, text) => { clock += 13_000; return bot.handleUpdate({ update_id: ++uid, message: { message_id: uid, date: Math.floor(clock / 1000), chat: { id: from, type: 'private' }, from: { id: from }, text } }); };
const request = (userId, link) => bot.handleUpdate({ update_id: ++uid, chat_join_request: { chat: { id: Number(CHAT), type: 'supergroup' }, from: { id: userId }, user_chat_id: userId, date: Math.floor(clock / 1000), ...(link && { invite_link: { invite_link: link, creator: { id: 1 }, creates_join_request: true } }) } });
const memberUpdate = (userId, { by = userId, from = 'left', to = 'member', link = null } = {}) => bot.handleUpdate({ update_id: ++uid, chat_member: { chat: { id: Number(CHAT), type: 'supergroup' }, from: { id: by }, date: Math.floor(clock / 1000), old_chat_member: { status: from, user: { id: userId } }, new_chat_member: { status: to, user: { id: userId } }, ...(link && { invite_link: { invite_link: link } }) } });
/** request with the link, then the chat_member update Telegram sends after an approval */
const joinVia = async (userId, link) => { await request(userId, link); if (membership.get(userId) === 'member') await memberUpdate(userId, { by: 1 }); };
const hstore = openHolderStore(hData);
const H = () => hstore.load().users;
const lastLink = (u) => H()[String(u)].invites.at(-1).link;
async function prove(from, i, { via = acct[i] } = {}) {
  await say(from, `/holder ${W[i]}`);
  const code = H()[String(from)].pending.code;
  return say(from, `/holder ${W[i]} ${await via.signMessage({ message: holderMessage(W[i], code, from) })}`);
}

let r = await say(401, '/holder');
check('/holder without a wallet: explains the flow, the minimum and the signature safety notice', /\/holder 0xYourWallet/.test(r) && /10,000 \$LEEWAY/.test(r) && /not a transaction/.test(r) && /never ask for a seed phrase/.test(r));
r = await say(401, '/holder 0x123');
const rDead = await say(401, '/holder 0x000000000000000000000000000000000000dEaD');
const rTeam = await say(401, `/holder ${TEAM}`); const rTok = await say(401, `/holder ${hcfg.token}`);
check('/holder: invalid address; dEaD, team (rewards exclusions) and the token cannot qualify', /not a valid EVM address/.test(r) && [rDead, rTeam, rTok].every((x) => /cannot qualify/.test(x)));
r = await say(401, `/holder ${W[1]}`);
const code401 = H()['401'].pending.code;
check('/holder 0x…: asks to sign "Leeway holders chat: I own 0x… · code XXXXXX · telegram <id>"', r.includes(`Leeway holders chat: I own ${W[1]} · code ${code401} · telegram 401`) && !H()['401'].wallet);
const badSigs = [
  ['signed by another wallet', await acct[2].signMessage({ message: holderMessage(W[1], code401, 401) }), /does not match/],
  ['signed for another Telegram id', await acct[1].signMessage({ message: holderMessage(W[1], code401, 999) }), /does not match/],
  ['other code', await acct[1].signMessage({ message: holderMessage(W[1], 'AAAAAA', 401) }), /does not match/],
  ['the quests /link message replayed here (same code)', await acct[1].signMessage({ message: linkMessage('s1', W[1], code401, 401) }), /does not match/],
  ['malformed', '0xdeadbeef', /does not look right/],
];
const badRes = [];
for (const [name, sig, re] of badSigs) { const x = await say(401, `/holder ${W[1]} ${sig}`); if (!re.test(x) || H()['401'].wallet) badRes.push(`${name}: ${x}`); }
check(`/holder: ${badSigs.length} bad signatures refused (wrong wallet, other Telegram id, other code, quests message replay, malformed)`, badRes.length === 0, badRes.join(' || '));
check('bad signatures: no invite link was ever created', callsOf('createChatInviteLink').length === 0);

setBal(W[1], 9_999);
r = await prove(401, 1);
check('/holder: valid signature but 9,999 < 10,000 $LEEWAY → no invite, wallet kept so no re-signing', /holds <b>9,999<\/b>/.test(r) && /at least <b>10,000<\/b>/.test(r) && H()['401'].wallet.address === W[1] && H()['401'].wallet.proof === 'signature' && callsOf('createChatInviteLink').length === 0, r);

/* chat safety gate (B-H2) */
setBal(W[1], 10_000);
tg.canInvite = true; clock += 11 * 60_000; // past the safety cache
const rUnsafe = await say(401, '/holder');
check('chat-safety gate: while members can add people (getChat permissions.can_invite_users !== false) no invite is created', /closed to new members/.test(rUnsafe) && callsOf('createChatInviteLink').length === 0 && callsOf('getChat').length >= 1, rUnsafe);
tg.canInvite = false; clock += 11 * 60_000;
const tInvite = clock + 13_000;
r = await say(401, '/holder');
const inv1 = callsOf('createChatInviteLink')[0]?.body;
check('/holder: balance ≥ minimum → createChatInviteLink with creates_join_request (approval required) and a short expiry',
  inv1 && inv1.chat_id === CHAT && inv1.creates_join_request === true && inv1.expire_date - Math.floor(tInvite / 1000) === 900 && inv1.member_limit === undefined, JSON.stringify(inv1));
check('/holder: the personal link is DMed in the private chat only, status "invited"', r.includes('https://t.me/+inv1x') && /Request to join/.test(r) && H()['401'].status === 'invited'
  && callsOf('sendMessage').filter((c) => String(c.body.text).includes('+inv1x')).every((c) => c.body.chat_id === 401));
r = await say(401, '/holder');
check('/holder again while the link is live → same link, no new link created', r.includes('https://t.me/+inv1x') && callsOf('createChatInviteLink').length === 1);

/* join requests (B-H2) */
await request(999, 'https://t.me/+inv1x');
check('join request with 401\'s link by another user → declined, never approved, and the leaked link revoked',
  callsOf('declineChatJoinRequest').some((c) => c.body.user_id === 999) && !callsOf('approveChatJoinRequest').length && callsOf('revokeChatInviteLink').some((c) => c.body.invite_link === 'https://t.me/+inv1x') && H()['401'].invites[0].revoked === true);
await request(998, null);
check('join request without any link (or a link that is not ours) → declined', callsOf('declineChatJoinRequest').some((c) => c.body.user_id === 998));
r = await say(401, '/holder');
const link2 = lastLink(401);
setBal(W[1], 5_000);
await request(401, link2);
check('join request by the intended user whose wallet dropped below the minimum → declined', callsOf('declineChatJoinRequest').some((c) => c.body.user_id === 401) && !callsOf('approveChatJoinRequest').length && H()['401'].status === 'invited');
setBal(W[1], 10_000);
clock += 901_000;
await request(401, link2);
check('join request with an expired link → declined', callsOf('declineChatJoinRequest').filter((c) => c.body.user_id === 401).length === 2 && !callsOf('approveChatJoinRequest').length);
r = await say(401, '/holder');
const link3 = lastLink(401);
await joinVia(401, link3);
check('join request by the intended user with a live link and a qualifying wallet → approved, status "member", link marked used',
  callsOf('approveChatJoinRequest').some((c) => c.body.user_id === 401 && c.body.chat_id === CHAT) && H()['401'].status === 'member' && H()['401'].invites.at(-1).usedAt && H()['401'].invites.at(-1).linkHash === linkHash(link3));
const banBefore0 = callsOf('banChatMember').length;
await request(401, link3);
check('a used link cannot be approved twice', callsOf('approveChatJoinRequest').length === 1 && callsOf('declineChatJoinRequest').filter((c) => c.body.user_id === 401).length === 3 && callsOf('banChatMember').length === banBefore0);
r = await say(401, '/holder');
check('/holder when already in the chat → no new link', /already in the holders chat/.test(r));

/* unapproved joins (B-H2) */
await memberUpdate(777, { by: 401 });
check('someone added by a member (no approval by the bot) is removed: ban + unban', callsOf('banChatMember').some((c) => c.body.user_id === 777) && callsOf('unbanChatMember').some((c) => c.body.user_id === 777 && c.body.only_if_banned === true) && membership.get(777) === 'left');
await memberUpdate(778, { link: 'https://t.me/+someadminlink' });
check('someone who joined by themselves through a link the bot did not approve is removed', callsOf('banChatMember').some((c) => c.body.user_id === 778));
await memberUpdate(12345, { by: 1 });
check('a person added by an admin is left alone (the owner\'s decision)', !callsOf('banChatMember').some((c) => c.body.user_id === 12345));

/* invites per day */
setBal(W[2], 50_000);
await prove(402, 2);
for (let i = 0; i < 3; i++) { clock += 901_000; await say(402, '/holder'); }
const n402 = callsOf('createChatInviteLink').length;
check('max invites per day: after 3 links in 24 h a 4th is refused; older unused links are revoked', /already received 3 invite links/.test(await say(402, '/holder')) && callsOf('createChatInviteLink').length === n402
  && H()['402'].invites.slice(0, -1).every((i) => i.revoked));

/* one wallet ↔ one Telegram user */
r = await say(403, `/holder ${W[1]}`);
const rq = await say(404, `/holder ${W[5]}`);
check('one wallet per Telegram user: a wallet proven by another user here, or linked by another user in the quests bot, is refused', /already used by another Telegram account/.test(r) && /already used by another Telegram account/.test(rq) && !H()['403']?.pending && !H()['404']?.pending);

/* quests proof reuse */
setBal(W[6], 20_000); setBal(W[7], 20_000);
r = await say(405, '/holder');
check('quests reuse: a wallet the user proved with a signature in /link is used directly (no second signature)', /\+inv\d+x/.test(r) && H()['405'].wallet.address === W[6] && H()['405'].wallet.proof === 'quests-signature');
await joinVia(405, lastLink(405));
r = await say(406, '/holder');
check('quests reuse: a quests wallet without signature proof is NOT reused', /\/holder 0xYourWallet/.test(r) && !H()['406']?.wallet);

/* failures */
fx.fail = true;
r = await prove(407, 8);
fx.fail = false;
check('RPC down: no invite, clear message (never treated as a zero balance or as a pass)', /could not read Robinhood Chain/.test(r) && !H()['407'].invites.length);
{
  const closedCfg = normalizeHoldersConfig({ ...hcfgRaw, chatId: 'PLACEHOLDER_SET_HOLDERS_CHAT_ID' }, HHERE);
  const b2 = createBot({ cfg: contestCfg, dataDir: path.join(tmp, 'contest2'), siteDir: null, token: '1:S', fetchImpl: tgFetch, now: () => clock, log: () => {}, holders: { hcfg: closedCfg, dataDir: path.join(tmp, 'h2'), chain, questsStore: qstore } });
  const before = callsOf('createChatInviteLink').length;
  const out = await b2.handleUpdate({ update_id: 1, message: { message_id: 1, chat: { id: 405, type: 'private' }, from: { id: 405 }, text: '/holder' } });
  check('chat id still a PLACEHOLDER → "not open yet", no invite call', /not open yet/.test(out) && callsOf('createChatInviteLink').length === before);
}

/* owner view: counts only */
r = await say(OWNER, '/holders');
const rNo = await say(401, '/holders');
check('/holders (owner): counts only, no Telegram ids or wallets; refused for others', /Members: <b>2<\/b>/.test(r) && !/40[1-7]/.test(r) && !/0x[0-9a-fA-F]{6}/.test(r) && /owner only/.test(rNo), r);

/* ---------- recheck ---------- */
membership.set(402, 'left');
const quiet = () => {};
const recheck = (extra = {}) => runRecheck({ cfg: hcfg, store: hstore, chain, api: bot.api, now: () => clock, sleep: async () => {}, log: quiet, ...extra });
{
  tg.canInvite = true; let msg = '';
  try { await recheck(); } catch (e) { msg = e.message; }
  tg.canInvite = false;
  check('recheck refuses to run while members can add people to the chat', /not safe to gate/.test(msg));
}
setBal(W[1], 9_000);
const banBefore = callsOf('banChatMember').length;
const t0 = clock;
let rr = await recheck();
check('recheck: member below the minimum → warned (DM) with the grace deadline, not removed', rr.warned === 1 && rr.removed === 0 && H()['401'].belowSince === new Date(t0).toISOString() && H()['401'].status === 'member'
  && callsOf('banChatMember').length === banBefore && callsOf('sendMessage').some((c) => c.body.chat_id === 401 && /Heads-up/.test(c.body.text)), JSON.stringify(rr));
check('recheck: an invited user who never joined and whose link expired becomes "left", and the link is revoked', rr.left >= 1 && H()['402'].status === 'left' && H()['402'].invites.every((i) => i.revoked || i.usedAt));

/* B-H1: re-proving a wallet (or /holder) never resets the grace timer */
{
  const since = H()['401'].belowSince;
  clock = t0 + 40 * 3_600_000;
  setBal(W[3], 0);
  const rp = await prove(401, 3); // an EMPTY second wallet
  const rh = await say(401, '/holder');
  check('B-H1: proving another (empty) wallet or sending /holder keeps the grace timer', H()['401'].belowSince === since && H()['401'].wallet.address === W[3] && /holds <b>0<\/b>|already in/.test(rp + rh), rp);
  rr = await recheck();
  check('recheck at +40 h (after the re-prove): still in grace, not removed', rr.removed === 0 && H()['401'].status === 'member');
  clock = t0 + 48 * 3_600_000 + 1;
  rr = await recheck();
  check('B-H1: at +48 h the member who sold is removed despite re-proving wallets', H()['401'].status === 'removed' && callsOf('banChatMember').at(-1).body.user_id === 401 && callsOf('unbanChatMember').at(-1).body.only_if_banned === true && membership.get(401) === 'left');
  check('recheck removal: told by DM, not banned', callsOf('sendMessage').some((c) => c.body.chat_id === 401 && /removed from the Leeway holders chat/.test(c.body.text)));
}

/* B-M5: one bag cannot keep two accounts in */
{
  setBal(W[4], 0);
  await prove(408, 4); setBal(W[4], 12_000);
  const rr4 = await say(408, '/holder');
  await joinVia(408, lastLink(408));
  rr = await recheck(); // both pass a check now (W[6] holds 20,000)
  const ok0 = H()['408'].status === 'member' && !H()['408'].belowSince && !H()['405'].belowSince;
  // the same bag hops between the two wallets before the next check
  move(W[4], W[6], 12_000); move(W[6], W[4], 12_000);
  move(W[6], W[4], 20_000); move(W[4], W[6], 20_000);
  clock += 3_600_000;
  rr = await recheck();
  check('B-M5: a bag moved between two members\' wallets between checks fails BOTH continuous-hold checks (warned), though each wallet holds the minimum right now',
    /\+inv\d+x/.test(rr4) && ok0 && balNow(W[4]) === tok(12_000) && balNow(W[6]) === tok(20_000) && H()['408'].belowSince && H()['405'].belowSince && rr.warned === 2, JSON.stringify(rr));
  clock += 3_600_000;
  rr = await recheck();
  check('recheck: holding continuously again since the last check clears the timer (recovered)', rr.recovered === 2 && !H()['408'].belowSince && !H()['405'].belowSince, JSON.stringify(rr));
}
setBal(W[6], 1);
clock += 49 * 3_600_000;
fx.fail = true;
rr = await recheck();
fx.fail = false;
check('recheck: a failed balance read never removes anyone, even past the grace period', rr.removed === 0 && rr.errors >= 1 && H()['405'].status === 'member');
const dry = await recheck({ dryRun: true });
check('recheck --dry-run: reports, changes nothing', dry.warned >= 1 && !H()['405'].belowSince);
{
  const exCfg = normalizeHoldersConfig({ ...hcfgRaw, excludedAddresses: [...hcfgRaw.excludedAddresses, W[6]] }, HHERE);
  const u = hstore.load(); u.users['405'].invites.push({ link: 'https://t.me/+unused405', linkHash: linkHash('https://t.me/+unused405'), issuedAt: new Date(clock).toISOString(), expiresAt: new Date(clock + 600_000).toISOString() }); hstore.save(u);
  const rx = await runRecheck({ cfg: exCfg, store: hstore, chain, api: bot.api, now: () => clock, sleep: async () => {}, log: quiet });
  check('recheck: a wallet that becomes excluded is removed at once (no grace); B-L3: its unused invite links are revoked via the API',
    rx.removed === 1 && H()['405'].status === 'removed' && callsOf('revokeChatInviteLink').some((c) => c.body.invite_link === 'https://t.me/+unused405') && H()['405'].invites.every((i) => i.usedAt || i.revoked));
}
setBal(W[3], 15_000); membership.set(401, 'left');
r = await say(401, '/holder');
check('a removed holder (not banned) gets a new link once the balance qualifies again', /\+inv\d+x/.test(r) && H()['401'].status === 'invited');
await joinVia(401, lastLink(401));
await memberUpdate(401, { by: 401, from: 'member', to: 'left' });
check('leaving the chat → status "left"', H()['401'].status === 'left');

/* B-L4: bot and cron recheck serialise on holders.json */
{
  const release = acquireLock(hstore.files.lock, { staleMs: 120_000 });
  let done = false; let reply = '';
  const p = say(409, '/holder').then((x) => { done = true; reply = x; });
  await new Promise((ok) => setTimeout(ok, 150));
  const blocked = !done;
  release(); await p;
  check('B-L4: a command waits while the recheck holds the holders.json lock, then runs', blocked && done && /\/holder 0xYourWallet/.test(reply));
  const r2 = acquireLock(hstore.files.lock, { staleMs: 120_000 });
  let msg = ''; try { acquireLock(hstore.files.lock, { staleMs: 120_000 }); } catch (e) { msg = e.message; }
  r2();
  check('B-L4: the lock is exclusive', /^locked:/.test(msg));
}

/* ---------- log + privacy ---------- */
const v = verifyEvents(hstore.files.events);
const types = fs.readFileSync(hstore.files.events, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).type);
check('events: hash chain intact; invites, approvals, declines, unapproved joins, warnings, removals and rechecks are logged', v.ok && ['holder-invite', 'holder-approve', 'holder-decline', 'holder-join-unapproved', 'holder-join-by-admin', 'holder-below', 'holder-removed', 'holders-recheck', 'holder-recovered', 'holder-left'].every((t) => types.includes(t)), types.join(','));
const written = fs.readdirSync(tmp);
check('privacy: the module writes only to its private data dir (no site export of members)', !written.includes('site') && fs.readdirSync(hData).filter((f) => f !== 'holders.lock').sort().join() === 'events.jsonl,holders.json');
check('the bot token never appears in logs', !logs.some((l) => l.includes('SECRET')));
{
  const unsafeLogs = []; tg.canInvite = true;
  const m = createHoldersModule({ api: bot.api, now: () => clock, log: (s) => unsafeLogs.push(s), hcfg, dataDir: path.join(tmp, 'h3'), chain });
  await m.start(); tg.canInvite = false;
  check('startup: an unsafe chat is reported loudly by start()', unsafeLogs.some((l) => /NOT safe/.test(l)));
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall holders checks passed');
process.exit(failed ? 1 : 0);
