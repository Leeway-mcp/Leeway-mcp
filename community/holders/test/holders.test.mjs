// Holders test: wallet proof (signature, quests reuse), on-chain balance gate, exclusions, single-use short-lived
// invite links, foreign joins undone, recheck with a grace period (kick = ban + unban), one wallet per Telegram user,
// privacy (counts only). Fully offline: fake Telegram API, fake JSON-RPC serving balanceOf from a fixture.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { privateKeyToAccount } from 'viem/accounts';
import { createBot } from '../../contest/bot.mjs';
import { loadConfig as loadContestConfig, verifyEvents } from '../../contest/lib.mjs';
import { openStore } from '../../quests/lib.mjs';
import { linkMessage } from '../../quests/bot-module.mjs';
import { HHERE, linkHash, loadHoldersConfig, makeBalanceReader, normalizeHoldersConfig, openHolderStore, runRecheck } from '../lib.mjs';
import { holderMessage } from '../bot-module.mjs';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-holders-'));
const E18 = 10n ** 18n; const tok = (n) => BigInt(n) * E18;
const addr = (n) => '0x' + n.toString(16).padStart(40, '0');
const key = (n) => '0x' + n.toString(16).padStart(64, '0');
const acct = Object.fromEntries([1, 2, 3, 4, 5, 6, 7, 8].map((i) => [i, privateKeyToAccount(key(0x3000 + i))]));
const W = Object.fromEntries(Object.entries(acct).map(([i, a]) => [i, a.address]));
const TEAM = addr(0x7ea);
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

/* ---------- offline chain: JSON-RPC serving balanceOf ---------- */
const balances = new Map(); const rpc = { calls: 0, fail: false, chainId: 4663 };
const setBal = (a, n) => balances.set(a.toLowerCase(), tok(n));
const rpcFetch = async (url, init) => {
  rpc.calls++;
  const { method, params, id } = JSON.parse(init.body);
  const out = (result) => ({ ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id, result }) });
  if (rpc.fail) return { ok: false, status: 503, json: async () => ({}) };
  if (method === 'eth_chainId') return out('0x' + rpc.chainId.toString(16));
  if (method === 'eth_call') {
    const { to, data } = params[0];
    if (to.toLowerCase() !== hcfg.token.toLowerCase() || !data.startsWith('0x70a08231')) return out('0x');
    const who = '0x' + data.slice(-40);
    return out('0x' + (balances.get(who) ?? 0n).toString(16).padStart(64, '0'));
  }
  return { ok: true, status: 200, json: async () => ({ jsonrpc: '2.0', id, error: { message: 'method not allowed in test' } }) };
};
const chain = makeBalanceReader({ rpcUrl: 'https://rpc.test', token: hcfg.token, chainId: 4663, fetchImpl: rpcFetch });
{
  const sends = []; const wrong = makeBalanceReader({ rpcUrl: 'x', fetchImpl: async (u, i) => { sends.push(JSON.parse(i.body).method); return { ok: true, json: async () => ({ result: '0x1' }) }; } });
  let msg = ''; try { await wrong.balanceOf(W[1]); } catch (e) { msg = e.message; }
  check('balance reader: refuses an RPC on another chain; only eth_chainId / eth_call are ever used (read-only)', /chainId 1 != 4663/.test(msg) && sends.every((m) => m === 'eth_chainId' || m === 'eth_call'));
}

/* ---------- fake Telegram ---------- */
const calls = []; const membership = new Map(); let linkN = 0;
const tgFetch = async (url, init) => {
  const method = url.split('/').pop(); const body = JSON.parse(init.body);
  calls.push({ method, body });
  const ok = (result) => ({ ok: true, status: 200, json: async () => ({ ok: true, result }) });
  if (method === 'getChatMember') return ok({ status: membership.get(body.user_id) || 'left', user: { id: body.user_id } });
  if (method === 'createChatInviteLink') return ok({ invite_link: `https://t.me/+inv${++linkN}x`, member_limit: body.member_limit, expire_date: body.expire_date, creator: { id: 1 } });
  if (method === 'banChatMember') { membership.set(body.user_id, 'kicked'); return ok(true); }
  if (method === 'unbanChatMember') { if (membership.get(body.user_id) === 'kicked') membership.set(body.user_id, 'left'); return ok(true); }
  if (method === 'getMe') return ok({ username: 'leeway_bot' });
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
const join = (userId, link, { from = 'left', to = 'member' } = {}) => bot.handleUpdate({ update_id: ++uid, chat_member: { chat: { id: Number(CHAT), type: 'supergroup' }, from: { id: userId }, date: Math.floor(clock / 1000), old_chat_member: { status: from, user: { id: userId } }, new_chat_member: { status: to, user: { id: userId } }, ...(link && { invite_link: { invite_link: link, creator: { id: 1 }, member_limit: 1 } }) } });
const hstore = openHolderStore(hData);
const H = () => hstore.load().users;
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
check('/holder: valid signature but 9,999 < 10,000 $LEEWAY → no invite, wallet kept so no re-signing', /holds <b>9,999<\/b>/.test(r) && /at least <b>10,000<\/b>/.test(r) && H()['401'].wallet.address === W[1] && H()['401'].wallet.proof === 'signature' && callsOf('createChatInviteLink').length === 0);
setBal(W[1], 10_000);
const tInvite = clock + 13_000;
r = await say(401, '/holder');
const inv1 = callsOf('createChatInviteLink')[0]?.body;
check('/holder: balance ≥ minimum → createChatInviteLink on the holders chat with member_limit 1 and a short expiry',
  inv1 && inv1.chat_id === CHAT && inv1.member_limit === 1 && inv1.expire_date - Math.floor(tInvite / 1000) === 900 && inv1.creates_join_request === undefined);
check('/holder: the single-use link is DMed in the private chat only, status "invited"', r.includes('https://t.me/+inv1x') && /works once/.test(r) && H()['401'].status === 'invited'
  && callsOf('sendMessage').filter((c) => String(c.body.text).includes('+inv1x')).every((c) => c.body.chat_id === 401));
r = await say(401, '/holder');
check('/holder again while the link is live → same link, no new link created', r.includes('https://t.me/+inv1x') && callsOf('createChatInviteLink').length === 1);

/* foreign join through 401's link */
await join(999, 'https://t.me/+inv1x');
check('a different user joining with 401\'s link is removed (ban + unban, no lasting ban) and the link revoked',
  callsOf('banChatMember').some((c) => c.body.user_id === 999 && c.body.chat_id === CHAT) && callsOf('unbanChatMember').some((c) => c.body.user_id === 999 && c.body.only_if_banned === true)
  && callsOf('revokeChatInviteLink').some((c) => c.body.invite_link === 'https://t.me/+inv1x') && H()['401'].invites[0].revoked === true && H()['401'].status === 'invited');
r = await say(401, '/holder');
check('after the revoked link, /holder issues a fresh one', r.includes('https://t.me/+inv2x') && callsOf('createChatInviteLink').length === 2);
await join(401, 'https://t.me/+inv2x');
check('the intended user joins with their link → status "member", link marked used', H()['401'].status === 'member' && H()['401'].invites.at(-1).usedAt && H()['401'].invites.at(-1).linkHash === linkHash('https://t.me/+inv2x'));
membership.set(401, 'member');
r = await say(401, '/holder');
check('/holder when already in the chat → no new link', /already in the holders chat/.test(r) && callsOf('createChatInviteLink').length === 2);
await join(12345, null);
check('a join without one of our links (added by an admin) is left alone', !callsOf('banChatMember').some((c) => c.body.user_id === 12345));

/* invites per day */
setBal(W[2], 50_000);
await prove(402, 2);
for (let i = 0; i < 3; i++) { clock += 901_000; await say(402, '/holder'); }
const n402 = callsOf('createChatInviteLink').length;
check('max invites per day: after 3 links in 24 h a 4th is refused; expired unused links are revoked', /already received 3 invite links/.test(await say(402, '/holder')) && n402 === 5 && callsOf('createChatInviteLink').length === 5
  && H()['402'].invites.slice(0, -1).every((i) => i.revoked));

/* one wallet ↔ one Telegram user */
r = await say(403, `/holder ${W[1]}`);
const rq = await say(404, `/holder ${W[5]}`);
check('one wallet per Telegram user: a wallet proven by another user here, or linked by another user in the quests bot, is refused', /already used by another Telegram account/.test(r) && /already used by another Telegram account/.test(rq) && !H()['403']?.pending && !H()['404']?.pending);

/* quests proof reuse */
setBal(W[6], 20_000); setBal(W[7], 20_000);
r = await say(405, '/holder');
check('quests reuse: a wallet the user proved with a signature in /link is used directly (no second signature)', r.includes('+inv6x') && H()['405'].wallet.address === W[6] && H()['405'].wallet.proof === 'quests-signature');
r = await say(406, '/holder');
check('quests reuse: a quests wallet without signature proof is NOT reused', /\/holder 0xYourWallet/.test(r) && !H()['406']?.wallet);

/* failures */
rpc.fail = true;
r = await prove(407, 8);
rpc.fail = false;
check('RPC down: no invite, clear message (never treated as a zero balance or as a pass)', /could not read Robinhood Chain/.test(r) && !H()['407'].invites.length);
{
  const closedCfg = normalizeHoldersConfig({ ...hcfgRaw, chatId: 'PLACEHOLDER_SET_HOLDERS_CHAT_ID' }, HHERE);
  const b2 = createBot({ cfg: contestCfg, dataDir: path.join(tmp, 'contest2'), siteDir: null, token: '1:S', fetchImpl: tgFetch, now: () => clock, log: () => {}, holders: { hcfg: closedCfg, dataDir: path.join(tmp, 'h2'), chain, questsStore: qstore } });
  const out = await b2.handleUpdate({ update_id: 1, message: { message_id: 1, chat: { id: 405, type: 'private' }, from: { id: 405 }, text: '/holder' } });
  check('chat id still a PLACEHOLDER → "not open yet", no invite call', /not open yet/.test(out) && callsOf('createChatInviteLink').length === 6);
}

/* owner view: counts only */
r = await say(OWNER, '/holders');
const rNo = await say(401, '/holders');
check('/holders (owner): counts only, no Telegram ids or wallets; refused for others', /Members: <b>1<\/b>/.test(r) && !/40[1-7]/.test(r) && !/0x[0-9a-fA-F]{6}/.test(r) && /owner only/.test(rNo));

/* ---------- recheck ---------- */
membership.set(405, 'member'); membership.set(402, 'left');
const quiet = () => {};
const recheck = (extra = {}) => runRecheck({ cfg: hcfg, store: hstore, chain, api: bot.api, now: () => clock, sleep: async () => {}, log: quiet, ...extra });
setBal(W[1], 9_000);
const banBefore = callsOf('banChatMember').length;
const t0 = clock;
let rr = await recheck();
check('recheck: member below the minimum → warned (DM) with the grace deadline, not removed', rr.warned === 1 && rr.removed === 0 && H()['401'].belowSince === new Date(t0).toISOString() && H()['401'].status === 'member'
  && callsOf('banChatMember').length === banBefore && callsOf('sendMessage').some((c) => c.body.chat_id === 401 && /Heads-up/.test(c.body.text)));
check('recheck: an invited user who never joined and whose link expired becomes "left" (nothing to remove)', rr.left >= 1 && H()['402'].status === 'left');
clock = t0 + 47 * 3_600_000;
setBal(W[6], 1); rr = await recheck();
check('recheck at +47 h: still in grace → not removed; another member newly below is warned', rr.removed === 0 && rr.inGrace === 2 && H()['401'].status === 'member' && H()['405'].belowSince);
setBal(W[6], 20_000); clock += 3_600_000; rpc.fail = true;
rr = await recheck();
rpc.fail = false;
check('recheck: a failed balance read never removes anyone, even past the grace period', rr.removed === 0 && rr.errors === 2 && H()['401'].status === 'member');
const dry = await recheck({ dryRun: true });
check('recheck --dry-run: reports the removal it would do, changes nothing', dry.removed === 1 && H()['401'].status === 'member' && callsOf('banChatMember').length === banBefore);
rr = await recheck();
check('recheck at +48 h: removed with banChatMember then unbanChatMember(only_if_banned) = kicked, not banned; told by DM',
  rr.removed === 1 && H()['401'].status === 'removed' && callsOf('banChatMember').at(-1).body.user_id === 401 && callsOf('unbanChatMember').at(-1).body.user_id === 401
  && callsOf('unbanChatMember').at(-1).body.only_if_banned === true && membership.get(401) === 'left' && callsOf('sendMessage').some((c) => c.body.chat_id === 401 && /removed from the Leeway holders chat/.test(c.body.text)));
check('recheck: a member back above the minimum within the grace period is cleared', rr.recovered === 1 && !H()['405'].belowSince && H()['405'].status === 'member');
{
  const exCfg = normalizeHoldersConfig({ ...hcfgRaw, excludedAddresses: [...hcfgRaw.excludedAddresses, W[6]] }, HHERE);
  const rx = await runRecheck({ cfg: exCfg, store: hstore, chain, api: bot.api, now: () => clock, sleep: async () => {}, log: quiet });
  check('recheck: a wallet that becomes excluded is removed at once (no grace)', rx.removed === 1 && H()['405'].status === 'removed');
}
setBal(W[1], 15_000); membership.set(401, 'left');
r = await say(401, '/holder');
check('a removed holder (not banned) gets a new link once the balance qualifies again', /\+inv\d+x/.test(r) && H()['401'].status === 'invited');
await join(401, H()['401'].invites.at(-1).link);
await join(401, null, { from: 'member', to: 'left' });
check('leaving the chat → status "left"', H()['401'].status === 'left');

/* ---------- log + privacy ---------- */
const v = verifyEvents(hstore.files.events);
const types = fs.readFileSync(hstore.files.events, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).type);
check('events: hash chain intact; invites, joins, foreign joins, warnings, removals and rechecks are logged', v.ok && ['holder-invite', 'holder-join', 'holder-join-foreign', 'holder-below', 'holder-removed', 'holders-recheck', 'holder-recovered', 'holder-left'].every((t) => types.includes(t)));
const written = fs.readdirSync(tmp);
check('privacy: the module writes only to its private data dir (no site export of members)', !written.includes('site') && fs.readdirSync(hData).sort().join() === 'events.jsonl,holders.json');
check('the bot token never appears in logs', !logs.some((l) => l.includes('SECRET')));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall holders checks passed');
process.exit(failed ? 1 : 0);
