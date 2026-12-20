// Leeway holder-gated chat: shared helpers (config, read-only balance reads, private store, recheck).
// Private data (Telegram ids, wallets, invite links) lives in holders/data/ (gitignored) and is never published:
// nobody outside the owner's machine learns who is in the chat.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getAddress } from 'viem';
import { appendEvent, excludedSet, readJson, writeJsonAtomic } from '../contest/lib.mjs';
import { TRANSFER_TOPIC, toUnits, lc, isAddr, fmtUnits, withLock } from '../rewards/lib.mjs';
import { LOG_SPAN, logWindows } from '../burns/snapshot.mjs';

export const HHERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_HCONFIG = path.join(HHERE, 'config.json');
export const DEFAULT_HDATA = path.join(HHERE, 'data');
export const EXPECTED = Object.freeze({ token: '0x5be29ba60b02e87e50c50b7a75b28cba204ab986', chainId: 4663, decimals: 18 });
const stripMeta = (o) => Object.fromEntries(Object.entries(o).filter(([k]) => !k.startsWith('_')));

/* ---------- config ---------- */

export function loadHoldersConfig(file = DEFAULT_HCONFIG, env = process.env) {
  return normalizeHoldersConfig(JSON.parse(fs.readFileSync(file, 'utf8')), path.dirname(path.resolve(file)), env);
}
export function normalizeHoldersConfig(raw, baseDir = HHERE, env = {}) {
  const c = stripMeta(raw);
  if (lc(c.token) !== EXPECTED.token || c.chainId !== EXPECTED.chainId || c.decimals !== EXPECTED.decimals) throw new Error('holders config: token/chainId/decimals must be $LEEWAY on Robinhood Chain');
  if (env.HOLDERS_CHAT_ID) c.chatId = env.HOLDERS_CHAT_ID;
  const minWei = toUnits(c.minHoldTokens, c.decimals);
  if (minWei <= 0n) throw new Error('holders config: minHoldTokens must be positive');
  for (const k of ['inviteTtlSeconds', 'maxInvitesPerDay', 'codeTtlHours']) if (!(Number.isInteger(c[k]) && c[k] > 0)) throw new Error(`holders config: ${k} must be a positive integer`);
  if (c.inviteTtlSeconds > 86_400) throw new Error('holders config: inviteTtlSeconds must be at most one day (short-lived links)');
  if (!(Number.isFinite(c.graceHours) && c.graceHours >= 0)) throw new Error('holders config: graceHours must be >= 0');
  c.recheck = { messagesPerSecond: 10, notify: true, ...(c.recheck || {}) };
  if (!(c.recheck.messagesPerSecond > 0 && c.recheck.messagesPerSecond <= 25)) throw new Error('holders config: recheck.messagesPerSecond must be in (0, 25]');
  return { ...c, token: getAddress(lc(c.token)), minWei, chatReady: /^-?\d+$/.test(String(c.chatId)), baseDir, rpc: c.rpc || 'https://rpc.mainnet.chain.robinhood.com' };
}
export const holdersExcluded = (cfg) => excludedSet({ token: cfg.token, excludedAddresses: cfg.excludedAddresses, exclusionsFile: cfg.exclusionsFile }, cfg.baseDir || HHERE);
export const fmtTokens = (wei) => fmtUnits(BigInt(wei), 18, 0).replace(/\.$/, '');

/* ---------- chain: read-only balance reads over JSON-RPC ---------- */

const hex = (n) => '0x' + BigInt(n).toString(16);
const topicOf = (a) => '0x' + lc(a).slice(2).padStart(64, '0');
/**
 * Read-only $LEEWAY reads (eth_chainId, eth_blockNumber, eth_call, eth_getLogs). Checks the RPC chain id once.
 * minBalanceSince(owner, fromBlock) returns { min, balance, head }: the balance at `head` and the LOWEST balance the
 * wallet had at any point since fromBlock, replayed backwards from its Transfer logs. A bag moved between wallets
 * between two checks therefore fails the check of every wallet it left. fromBlock null = point-in-time (min = balance).
 * The logs are read in windows of logSpan blocks (the Robinhood Chain RPC refuses one query over 10,000,000 blocks,
 * which a wallet not checked for about two weeks would need).
 */
export function makeBalanceReader({ rpcUrl, token = EXPECTED.token, chainId = EXPECTED.chainId, fetchImpl = globalThis.fetch, logSpan = LOG_SPAN }) {
  let id = 0; let verified = false;
  const call = async (method, params) => {
    const r = await fetchImpl(rpcUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }), signal: AbortSignal.timeout(20_000) });
    if (!r.ok) throw new Error(`rpc ${method}: HTTP ${r.status}`);
    const j = await r.json();
    if (j.error) throw new Error(`rpc ${method}: ${j.error.message || 'error'}`);
    return j.result;
  };
  const verify = async () => {
    if (verified) return;
    const cid = Number(BigInt(await call('eth_chainId', [])));
    if (cid !== chainId) throw new Error(`RPC chainId ${cid} != ${chainId}`);
    verified = true;
  };
  const balanceAt = async (owner, tag) => {
    const res = await call('eth_call', [{ to: token, data: '0x70a08231' + lc(owner).slice(2).padStart(64, '0') }, tag]);
    if (!/^0x[0-9a-fA-F]*$/.test(String(res))) throw new Error('balanceOf: bad result');
    return BigInt(res === '0x' ? 0 : res);
  };
  const reader = {
    async balanceOf(owner) {
      if (!isAddr(owner)) throw new Error('balanceOf: bad address');
      await verify();
      return balanceAt(owner, 'latest');
    },
    async head() { await verify(); return Number(BigInt(await call('eth_blockNumber', []))); },
    async minBalanceSince(owner, fromBlock) {
      if (!isAddr(owner)) throw new Error('balanceOf: bad address');
      const head = await reader.head();
      const balance = await balanceAt(owner, hex(head));
      if (!Number.isInteger(fromBlock) || fromBlock >= head) return { min: balance, balance, head };
      const outs = []; const ins = [];
      for (const [a, b] of logWindows(fromBlock + 1, head, logSpan)) {
        const range = { address: token, fromBlock: hex(a), toBlock: hex(b) };
        const [o, i] = await Promise.all([
          call('eth_getLogs', [{ ...range, topics: [TRANSFER_TOPIC, topicOf(owner)] }]),
          call('eth_getLogs', [{ ...range, topics: [TRANSFER_TOPIC, null, topicOf(owner)] }]),
        ]);
        if (!Array.isArray(o) || !Array.isArray(i)) throw new Error('rpc eth_getLogs: bad result');
        outs.push(...o); ins.push(...i);
      }
      const seen = new Map();
      for (const l of [...outs, ...ins]) if (!l.removed) seen.set(`${lc(l.transactionHash)}:${Number(BigInt(l.logIndex))}`, l);
      const logs = [...seen.values()].sort((a, b) => Number(BigInt(b.blockNumber) - BigInt(a.blockNumber)) || Number(BigInt(b.logIndex) - BigInt(a.logIndex)));
      let b = balance; let min = balance;
      for (const l of logs) { // walk back in time: undo each transfer
        const v = BigInt(l.data === '0x' ? 0 : l.data);
        if ('0x' + lc(l.topics[1]).slice(26) === lc(owner)) b += v;
        if ('0x' + lc(l.topics[2]).slice(26) === lc(owner)) b -= v;
        if (b < min) min = b;
      }
      return { min: min < 0n ? 0n : min, balance, head };
    },
  };
  return reader;
}
/** { min, balance, head } with any reader: the continuous-hold check when the reader supports it, else point-in-time. */
export async function readHold(chain, owner, fromBlock) {
  if (typeof chain.minBalanceSince === 'function') return chain.minBalanceSince(owner, fromBlock ?? null);
  const balance = BigInt(await chain.balanceOf(owner));
  return { min: balance, balance, head: null };
}

/* ---------- private store ---------- */

export const linkHash = (link) => createHash('sha256').update(String(link)).digest('hex');
export function openHolderStore(dataDir = DEFAULT_HDATA) {
  const f = { holders: path.join(dataDir, 'holders.json'), events: path.join(dataDir, 'events.jsonl'), lock: path.join(dataDir, 'holders.lock') };
  return {
    files: f,
    load: () => readJson(f.holders, { users: {} }),
    save: (s) => writeJsonAtomic(f.holders, s),
    event: (e) => appendEvent(f.events, e),
    /** Serialise read-modify-write of holders.json between the bot and the cron recheck. */
    lock: (fn, opts) => withLock(f.lock, fn, { waitMs: 60_000, staleMs: 120_000, ...opts }),
  };
}
/** Statuses: none (wallet proven, not invited), invited, member, left, removed. */
export const ACTIVE = new Set(['invited', 'member']);
export const counts = (users) => {
  const c = { proven: 0, invited: 0, member: 0, left: 0, removed: 0, inGrace: 0 };
  for (const u of Object.values(users)) {
    if (u.wallet) c.proven++;
    if (c[u.status] !== undefined) c[u.status]++;
    if (ACTIVE.has(u.status) && u.belowSince) c.inGrace++;
  }
  return c;
};

/* ---------- chat safety, removal ---------- */

/**
 * The gate only works if members cannot invite people themselves: the chat's default permissions must have
 * can_invite_users === false. Returns { ok } or { ok:false, why }.
 */
export async function checkChatSafe(api, chatId) {
  let chat;
  try { chat = await api('getChat', { chat_id: chatId }); } catch (e) { return { ok: false, why: `getChat failed (${String(e.message).slice(0, 100)})` }; }
  if (chat?.permissions?.can_invite_users !== false) return { ok: false, why: 'members can add people (chat permission "Add users" / can_invite_users is not off)' };
  return { ok: true };
}
const GONE = /user not found|PARTICIPANT_ID_INVALID|USER_NOT_PARTICIPANT|member not found/i;
/** ban + immediate unban (only_if_banned): removes the user from the chat but lets them rejoin later with a new invite. */
export async function kickWithoutBan(api, chatId, userId) {
  try { await api('banChatMember', { chat_id: chatId, user_id: Number(userId), revoke_messages: false }); } catch (e) {
    if (GONE.test(String(e.message))) return 'gone';
    throw e;
  }
  await api('unbanChatMember', { chat_id: chatId, user_id: Number(userId), only_if_banned: true });
  return 'kicked';
}
/** Revoke every unused, unrevoked invite of a user (on removal or when leaving). Mutates u.invites. */
export async function revokeInvites(api, chatId, u) {
  for (const i of u.invites || []) {
    if (i.usedAt || i.revoked) continue;
    i.revoked = true;
    await api('revokeChatInviteLink', { chat_id: chatId, invite_link: i.link }).catch(() => {});
  }
}
const MEMBER = new Set(['member', 'administrator', 'creator']);
export const isMemberStatus = (m) => MEMBER.has(m?.status) || (m?.status === 'restricted' && m?.is_member === true);
export const isAdminStatus = (m) => m?.status === 'administrator' || m?.status === 'creator';

/* ---------- recheck ---------- */

/**
 * For every invited/member holder: membership, then the LOWEST balance held since the previous check (continuous
 * holding, from Transfer logs). Below the minimum → warned; still below after graceHours → removed (kicked, not banned).
 * Only this function ever clears the grace timer, and only after a passing check. A failed read never removes anyone.
 * Returns counts only (never ids).
 */
export async function runRecheck({ cfg, store, chain, api, now = Date.now, log = () => {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), dryRun = false, excluded = holdersExcluded(cfg) }) {
  if (!cfg.chatReady) throw new Error('holders chatId is not set (config chatId or env HOLDERS_CHAT_ID)');
  const safe = await checkChatSafe(api, cfg.chatId);
  if (!safe.ok) throw new Error(`holders chat is not safe to gate: ${safe.why}. Turn off "Add users" for members, then re-run`);
  const res = { checked: 0, ok: 0, warned: 0, inGrace: 0, removed: 0, left: 0, recovered: 0, errors: 0 };
  const graceMs = cfg.graceHours * 3_600_000;
  const gap = Math.ceil(1000 / cfg.recheck.messagesPerSecond);
  const ids = Object.keys(store.load().users).sort((a, b) => Number(a) - Number(b));
  const one = async (key) => {
    const s = store.load(); const u = s.users[key];
    if (!u || !ACTIVE.has(u.status) || !u.wallet) return;
    res.checked++;
    const t = now(); const at = new Date(t).toISOString();
    let m;
    try { m = await api('getChatMember', { chat_id: cfg.chatId, user_id: Number(key) }); } catch (e) { res.errors++; log(`membership check failed: ${String(e.message).slice(0, 120)}`); return; }
    if (!isMemberStatus(m)) {
      if (u.status === 'member' || (u.status === 'invited' && !(u.invites || []).some((i) => !i.usedAt && !i.revoked && Date.parse(i.expiresAt) > t))) {
        res.left++;
        if (!dryRun) { await revokeInvites(api, cfg.chatId, u); u.status = 'left'; delete u.belowSince; store.save(s); store.event({ at, type: 'holder-left', userId: Number(key) }); }
      }
      return;
    }
    if (u.status === 'invited' && !dryRun) u.status = 'member';
    const isExcluded = excluded.has(lc(u.wallet.address));
    let hold = null;
    if (!isExcluded) {
      try { hold = await readHold(chain, u.wallet.address, Number.isInteger(u.checkedBlock) ? u.checkedBlock : null); } catch (e) { res.errors++; log(`balance read failed: ${String(e.message).slice(0, 120)}`); if (!dryRun) store.save(s); return; }
    }
    const qualifies = !isExcluded && hold.min >= cfg.minWei;
    if (!dryRun) {
      u.lastBalance = hold ? hold.balance.toString() : null; u.lastMin = hold ? hold.min.toString() : null; u.lastCheckedAt = at;
      if (hold && Number.isInteger(hold.head)) u.checkedBlock = hold.head;
    }
    if (qualifies) {
      res.ok++;
      if (u.belowSince) { res.recovered++; if (!dryRun) { delete u.belowSince; delete u.warnedAt; store.event({ at, type: 'holder-recovered', userId: Number(key) }); } }
      if (!dryRun) store.save(s);
      return;
    }
    const since = u.belowSince ? Date.parse(u.belowSince) : t;
    if (isExcluded || t - since >= graceMs) {
      res.removed++;
      if (dryRun) return;
      let how;
      try { how = await kickWithoutBan(api, cfg.chatId, key); } catch (e) { res.errors++; res.removed--; log(`remove failed: ${String(e.message).slice(0, 120)}`); store.save(s); return; }
      await revokeInvites(api, cfg.chatId, u);
      u.status = 'removed'; u.removedAt = at; delete u.belowSince; delete u.warnedAt;
      store.save(s);
      store.event({ at, type: 'holder-removed', userId: Number(key), reason: isExcluded ? 'excluded' : 'below-minimum', balance: hold ? hold.balance.toString() : null, min: hold ? hold.min.toString() : null, how });
      if (cfg.recheck.notify) {
        await api('sendMessage', { chat_id: Number(key), parse_mode: 'HTML', disable_web_page_preview: true, text: `You were removed from the Leeway holders chat: your linked wallet ${isExcluded ? 'cannot qualify' : `did not hold at least ${fmtTokens(cfg.minWei)} $LEEWAY the whole time`}. Nothing was banned: send /holder to rejoin once it qualifies.` }).catch(() => {});
      }
      return;
    }
    res.inGrace++;
    if (!u.belowSince) {
      res.warned++;
      if (!dryRun) {
        u.belowSince = at; u.warnedAt = at;
        store.event({ at, type: 'holder-below', userId: Number(key), balance: hold.balance.toString(), min: hold.min.toString() });
        if (cfg.recheck.notify) {
          const until = new Date(t + graceMs).toISOString().slice(0, 16).replace('T', ' ');
          await api('sendMessage', { chat_id: Number(key), parse_mode: 'HTML', disable_web_page_preview: true, text: `Heads-up: your linked wallet held less than the ${fmtTokens(cfg.minWei)} $LEEWAY needed for the holders chat at some point since the last check (lowest ${fmtTokens(hold.min)}, now ${fmtTokens(hold.balance)}). Keep at least the minimum in it continuously: if a recheck after ${until} UTC still finds it below, you will be removed (not banned; you can rejoin later).` }).catch(() => {});
        }
      }
    }
    if (!dryRun) store.save(s);
  };
  for (const key of ids) {
    await store.lock(() => one(key));
    await sleep(gap);
  }
  if (!dryRun) store.event({ at: new Date(now()).toISOString(), type: 'holders-recheck', ...res });
  return res;
}
