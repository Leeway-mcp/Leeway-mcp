// Wallet Watch engine: one poller per chain. Each poll reads the confirmed blocks since the last poll (plus a rescan
// of recent blocks, deduplicated), runs the alert rules, records every alert through the store (dedup), applies the
// hourly caps and sends what is left through the notifier. Design and limits: community/crew/WATCH.md.
//
// Store interface (implemented by the crew core in community/crew/lib/store.mjs):
//   listActiveWatches(chainKey) -> [{ watchId, memberId, chatId, address, chain, rules: { largeOutflowUsd }, lang? }] (lang: the member's language, en/zh/ko)
//   recordAlert({ watchId, kind, chain, txHash, logIndex, summary }) -> false when already recorded
//   memberChat(memberId) -> chat id (used when a watch row has no chatId)
//   watchedAddresses() -> Set of every watched address (optional: memory of addresses nobody watches is dropped)
// Notifier: send(chatId, html, buttons?) -> { ok, blocked? }  (notifier.mjs: Telegram, @LeewayProBot, CREW_BOT_TOKEN)
// onBlocked(memberIds): called after a poll with the members Telegram answered 403 for (the crew core pauses them).
// onBusy(watchId): a watch with far too many alertable events in an hour; the crew core pauses it and returns
// { chatId, address, chain } so the member is told once.
//
// Load limits (red team J): one global enrichment budget per poll (lookups cost requests, and Robinhood Chain allows
// about one a second), a smaller one for approvals of unverified tokens, caps per transaction and per token across
// members (caps.mjs), and sends to different chats in parallel (notifier.mjs). Approvals of curated tokens and Permit2
// are never held back by a cap (a one-line form instead), and look-alike spam collapses to one alert per transaction.
// Outages: blocks skipped after a long outage are kept as a gap, the members are told, and the gap is read later,
// chunk by chunk, with its alerts marked late. Every processed range is read once more lateRescanMs later, so a
// load-balanced RPC whose log node lags behind its head cannot make Watch miss events for good.
import { createHash } from 'node:crypto';
import { addressSecurity as serverAddressSecurity, getJSON as serverGetJSON } from '../../../../server/src/data.js';
import { escapeHtml as esc } from '../../../contest/lib.mjs';
import { recordRecipient } from '../../../../extension/lib/poison.js';
import { createCaps } from './caps.mjs';
import { ADDRESS_RE, chainConfig, coverageOf } from './chains.mjs';
import { cs, renderAlert, renderBrief, renderCapSummary, summaryOf } from './format.mjs';
import { tr } from '../../../probot/i18n.mjs';
import { NATIVE, makePricer, makeTokenInfo } from './meta.mjs';
import { fileBlocklist, goplusFlags, makeSpenderCheck } from './reputation.mjs';
import { RpcError, cleanError, makeRpc } from './rpc.mjs';
import {
  blocklistCheck, byPriority, decodeLog, findApprovals, groupOutflows, isHuge, isUnlimited, poisoningCheck, rememberable, usdOf,
} from './rules.mjs';
import { fetchLogs, readBalances } from './scan.mjs';
import { fileStateStore } from './state.mjs';
import { PERMIT2 } from './topics.mjs';

const lc = (s) => String(s ?? '').toLowerCase();
const sha = (s) => createHash('sha256').update(String(s)).digest('hex').slice(0, 16);

export const DEFAULTS = Object.freeze({
  largeOutflowUsd: 1000, // used when a watch has no largeOutflowUsd; null or 0 turns the outflow rules off for it
  memoryPerAddress: 50, // remembered counterparties per watched address (most recent first)
  memoryTtlMs: 90 * 24 * 3600_000,
  failureAlertMs: 15 * 60_000, // a chain failing this long is reported to the owner once (CREW_OPS_CHAT_ID)
  catchUpDelayMs: 2000, // next poll delay while catching up
  enrichPerPoll: 40, // lookups (token metadata, GoPlus, spender code, outflow sender) per poll and chain, all alerts together
  unverifiedEnrichPerPoll: 5, // of those, for approvals of tokens that are not curated (anyone can deploy those)
  counterpartyLookupsPerPoll: 10, // GoPlus checks of new recipients of outgoing curated-token transfers
  lateRescanMs: 120_000, // every processed range is read again this much later (lagging log nodes)
  maxGapAgeMs: 7 * 24 * 3600_000, // gaps older than this are dropped (the members were told when it happened)
});

/**
 * @param {object} o
 * @param {object} o.store                 see the interface above
 * @param {object} o.notifier              { send(chatId, html, buttons?) }
 * @param {string} [o.opsChatId]           default env CREW_OPS_CHAT_ID: owner chat for chain failure notices
 * @param {string[]} [o.chains]            default env CREW_WATCH_CHAINS or base,robinhood
 * @param {object} [o.chainOverrides]      per chain: any chains.mjs setting (rpc, pollMs, scope, ...)
 * @param {object} [o.stateStore]          state.mjs fileStateStore() by default
 * @param {Function} [o.rpcFor]            (chainConfig) => rpc client; default makeRpc over fetchImpl
 * @param {Function} [o.addressSecurity]   GoPlus lookup; default the MCP server's (server/src/data.js)
 * @param {Function} [o.getJSON]           HTTP JSON for prices; default the MCP server's
 * @param {Function} [o.blocklist]         () => Map(address -> {label}); default the watch-blocklist.json file
 * @param {Function} [o.onBlocked]         (memberIds) => void: members whose chat answered 403 in a poll
 * @param {object} [o.appLinks]            lib/miniapp/links.mjs (CREW_MINIAPP_LINKS=1): an "Open in app" button under each
 *                                         alert (that alert's page) and each hourly-cap summary (the alerts list)
 */
export function createWatchEngine(o) {
  const {
    store, notifier, opsChatId = process.env.CREW_OPS_CHAT_ID || null, onBlocked = null, onBusy = null,
    chains = (process.env.CREW_WATCH_CHAINS || 'base,robinhood').split(',').map((s) => s.trim()).filter(Boolean),
    chainOverrides = {}, stateStore = fileStateStore(), fetchImpl = globalThis.fetch, rpcFor = null,
    addressSecurity = serverAddressSecurity, getJSON = serverGetJSON, blocklist = null, caps = createCaps({ now: o.now }),
    now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), log = (m) => console.log(m), env = process.env,
    appLinks = null,
  } = o;
  // the Mini App button (links.mjs); the text and the other buttons stay exactly as rendered
  const appButton = (buttons, param, lang) => (appLinks?.enabled ? appLinks.withButton(buttons, param, lang) : buttons);
  if (!store || typeof store.listActiveWatches !== 'function' || typeof store.recordAlert !== 'function') throw new Error('createWatchEngine: store with listActiveWatches and recordAlert required');
  if (!notifier || typeof notifier.send !== 'function') throw new Error('createWatchEngine: notifier with send() required');
  const settings = { ...DEFAULTS, ...(o.defaults || {}) };
  const currentBlocklist = blocklist || fileBlocklist(undefined, { log: (m) => log(`[watch] ${m}`) });
  const pricer = makePricer({ getJSON, now, log: (m) => log(`[watch] ${m}`) });
  const tokenInfo = makeTokenInfo();
  const spenders = makeSpenderCheck({ addressSecurity, now });
  const counterpartyCache = new Map(); // `${chain}:${address}` -> { at, flags }
  const hex = (n) => '0x' + Math.max(0, n).toString(16);

  const rt = {};
  for (const key of chains) {
    const cfg = chainConfig(key, chainOverrides[key] || {}, env);
    const clog = (m) => log(`[watch ${key}] ${m}`);
    const rpc = rpcFor ? rpcFor(cfg) : makeRpc({ url: cfg.rpc, fetchImpl, minGapMs: cfg.minRequestGapMs, sleep, now, log: clog });
    rt[key] = { key, cfg, rpc, log: clog, tuning: { maxBlockRange: cfg.maxBlockRange, addressesPerFilter: cfg.addressesPerFilter }, seen: new Map(), state: null, busy: false, last: null };
  }
  const cfgByKey = Object.fromEntries(Object.values(rt).map((r) => [r.key, r.cfg]));

  /* ---------- counterparty memory (shared by all chains) ---------- */
  let memory = null, memoryDirty = false;
  const loadMemory = () => {
    if (memory) return memory;
    const m = stateStore.loadMemory();
    memory = new Map(Object.entries(m?.byAddress || {}).filter(([a, l]) => ADDRESS_RE.test(a) && Array.isArray(l)));
    return memory;
  };
  const saveMemory = () => {
    if (!memoryDirty) return;
    const cutoff = now() - settings.memoryTtlMs;
    const byAddress = {};
    for (const [a, l] of memory) { const keep = l.filter((e) => e.lastUsed >= cutoff); if (keep.length) byAddress[a] = keep; }
    stateStore.saveMemory({ v: 1, byAddress });
    memoryDirty = false;
  };

  const ops = async (text) => {
    log(`[watch ops] ${text}`);
    if (!opsChatId) return;
    try { await notifier.send(opsChatId, esc(text)); } catch (e) { log(`[watch ops] notice not sent (${cleanError(e?.message)})`); }
  };
  const threshold = (w) => {
    const v = w.rules?.largeOutflowUsd;
    if (v === undefined) return settings.largeOutflowUsd;
    const n = Number(v);
    return v === null || !Number.isFinite(n) || n <= 0 ? null : n;
  };

  async function poll(r) {
    const { cfg: c, rpc, key } = r;
    const st = r.state;
    spenders.newPoll();
    const rpcKey = sha(c.rpc);
    if (st.rpcKey !== rpcKey) { st.rpcKey = rpcKey; st.scope = null; st.notices = {}; } // another RPC: detect its scope again

    // watches, grouped by address
    const rows = await store.listActiveWatches(key);
    const byAddr = new Map(), own = new Map();
    let invalid = 0;
    for (const w of rows || []) {
      const a = lc(w?.address);
      if (!w || !ADDRESS_RE.test(a) || (w.chain && w.chain !== key) || w.watchId === undefined || w.memberId === undefined) { invalid++; continue; }
      const watch = { ...w, address: a, chain: key };
      if (!byAddr.has(a)) byAddr.set(a, []);
      byAddr.get(a).push(watch);
      if (!own.has(String(w.memberId))) own.set(String(w.memberId), new Set());
      own.get(String(w.memberId)).add(a);
    }
    const addresses = [...byAddr.keys()].sort();
    const watched = new Set(addresses);

    const head = Number(BigInt(await rpc.call('eth_blockNumber')));
    const safe = head - c.confirmations;
    const nativeAddrs = addresses.filter((a) => byAddr.get(a).some((w) => threshold(w) !== null));

    if (st.lastProcessed === null || st.lastProcessed === undefined) {
      // first run: start at the confirmed head (no history), take the first balance snapshot
      if (nativeAddrs.length) {
        const bals = await readBalances(rpc, nativeAddrs, safe, { perCall: c.balancesPerCall, log: r.log });
        st.balances = Object.fromEntries([...bals].map(([a, v]) => [a, { wei: v.toString(), block: safe }]));
      }
      st.lastProcessed = safe;
      return { first: true, head, safe, from: null, to: safe, alerts: 0 };
    }
    if (safe <= st.lastProcessed) return { idle: true, head, safe, alerts: 0 };

    if (safe - st.lastProcessed > c.maxLagBlocks) {
      const resume = safe - c.maxBlocksPerPoll;
      const gap = { from: st.lastProcessed + 1, to: resume, at: now() };
      st.gaps = [...(st.gaps || []), gap].slice(-20);
      const hours = Math.max(1, Math.round(((resume - gap.from + 1) * c.blockTimeMs) / 3600_000));
      await ops(`Leeway Watch: ${c.name} was ${safe - st.lastProcessed} blocks behind. Watching resumes from block ${resume + 1}; blocks ${gap.from}-${resume} are read again in the background, and their alerts are marked late. Members were told.`);
      // the members are told too, once per chat: an approval made in the gap is not alerted on time
      const chats = new Map((rows || []).filter((w) => w.chatId !== null && w.chatId !== undefined).map((w) => [w.chatId, w.lang]));
      await Promise.all([...chats].map(([chat, lang]) => notifier.send(chat, tr(lang)('w.gap', { chain: esc(c.name), hours, from: gap.from, to: resume })).catch(() => null)));
      st.lastProcessed = resume;
      st.balances = {};
    }
    const to = Math.min(safe, st.lastProcessed + c.maxBlocksPerPoll);
    const from = Math.max(0, st.lastProcessed + 1 - c.rescanBlocks);

    // logs, in one of two scopes
    let scope = c.scope === 'auto' ? st.scope || 'full' : c.scope;
    let logs = [];
    if (addresses.length) {
      const read = (s) => fetchLogs(rpc, { addresses, fromBlock: from, toBlock: to, scope: s, contracts: c.curatedContracts, tuning: r.tuning, log: r.log });
      try { ({ logs } = await read(scope)); } catch (e) {
        if (!(e instanceof RpcError && e.kind === 'needs_address' && scope === 'full' && c.scope === 'auto')) throw e;
        scope = 'curated';
        if (!st.notices?.curated) {
          await ops(`Leeway Watch: the ${c.name} RPC requires a contract address in eth_getLogs, so ${c.name} runs in curated scope (curated tokens and Permit2 only). Set CREW_WATCH_RPC_${key.toUpperCase()} to an RPC that allows topic-only log queries for full coverage.`);
          st.notices = { ...(st.notices || {}), curated: true };
        }
        ({ logs } = await read(scope));
      }
    }
    // only a real log query tells what the node allows: with nothing to watch, the scope stays unknown (coverage()
    // then reports what is known of the RPC instead of claiming full scope that was never probed)
    if (addresses.length) st.scope = scope;

    // read again: ranges processed lateRescanMs ago (a lagging log node), and one chunk of an outage gap (marked late)
    if (addresses.length) {
      const extra = [];
      const t = now();
      st.late = (st.late || []).filter((x) => x.to >= to - c.maxLagBlocks);
      for (const x of st.late.filter((y) => y.due <= t)) extra.push({ from: x.from, to: x.to, late: null });
      st.late = st.late.filter((y) => y.due > t);
      st.gaps = (st.gaps || []).filter((g) => t - g.at < settings.maxGapAgeMs && g.from <= g.to);
      if (st.gaps.length && safe - to <= 0) {
        const g = st.gaps[0];
        const end = Math.min(g.to, g.from + c.maxBlocksPerPoll - 1);
        extra.push({ from: g.from, to: end, late: `${g.from}-${g.to}` });
        g.from = end + 1;
        if (g.from > g.to) st.gaps.shift();
      }
      for (const x of extra) {
        const got = await fetchLogs(rpc, { addresses, fromBlock: x.from, toBlock: x.to, scope, contracts: c.curatedContracts, tuning: r.tuning, log: r.log });
        for (const l of got.logs) logs.push(x.late ? { ...l, __late: x.late } : l);
      }
      st.late.push({ from, to, due: t + settings.lateRescanMs });
      if (st.late.length > 64) st.late.splice(0, st.late.length - 64);
    }

    // decode; skip what an earlier poll in this process already evaluated (the rescan overlap)
    const events = [];
    const newKeys = [];
    const pollKeys = new Set();
    for (const l of logs) {
      const e = decodeLog(l);
      if (!e) continue;
      if (l.__late) e.late = l.__late;
      const k = `${e.txHash}:${e.logIndex}`;
      if (r.seen.has(k) || pollKeys.has(k)) continue;
      pollKeys.add(k);
      newKeys.push([k, e.block]);
      events.push(e);
    }

    // native balances at the end of the window
    let bals = new Map();
    if (nativeAddrs.length) bals = await readBalances(rpc, nativeAddrs, to, { perCall: c.balancesPerCall, log: r.log });

    // prices: one request for every curated token involved (plus the native coin when a balance fell)
    const need = new Set();
    for (const e of events) {
      if (e.type === 'erc20_transfer' && watched.has(e.from) && c.tokens.has(e.contract)) need.add(e.contract);
      if ((e.type === 'erc20_approval' || e.type.startsWith('permit2')) && watched.has(e.owner)) { const t = e.type === 'erc20_approval' ? e.contract : e.token; if (c.tokens.has(t)) need.add(t); }
    }
    if (nativeAddrs.some((a) => st.balances?.[a] && bals.has(a) && BigInt(st.balances[a].wei) > bals.get(a))) need.add(NATIVE);
    const px = need.size ? await pricer.prices(c, [...need]) : new Map();

    const blocklistNow = currentBlocklist();
    const candidates = [];
    const fanout = (address, alert) => { for (const w of byAddr.get(address) || []) candidates.push({ ...alert, watch: w, address }); };

    // Rules run on what the logs, the balances and one price request already say. Lookups that cost requests (token
    // metadata, GoPlus, spender code and age, the sender of an outflow) run in enrich(), only for alerts that are new
    // (store dedup) and within the caps, so a flood of events can never turn into a flood of requests.
    const memo = new Map();
    const once = (k, fn) => { if (!memo.has(k)) memo.set(k, fn()); return memo.get(k); };

    // (a) approvals
    for (const ap of findApprovals(events, watched)) {
      const permit2 = ap.approvalType === 'permit2' || ap.approvalType === 'permit2_permit';
      const fungible = ap.approvalType === 'erc20' || permit2;
      const unlimited = fungible && isUnlimited(ap.amount, permit2);
      const curated = c.tokens.has(ap.token);
      const usd = fungible && !unlimited && curated ? usdOf(ap.amount, c.tokens.get(ap.token).decimals, px.get(ap.token)) : null;
      const big = (unlimited || ap.approvalType === 'all' || (fungible && isHuge(ap.amount, { usd }))) && ap.spender !== PERMIT2;
      fanout(ap.owner, {
        kind: 'approval', severity: big || blocklistNow.has(ap.spender) ? 'high' : 'medium', curated, txHash: ap.txHash, logIndex: ap.logIndex, block: ap.block, late: ap.late ?? null,
        token: ap.token, spendOf: ap.spendOf ?? null, permit2Spender: ap.spender === PERMIT2, unverified: !curated && !permit2,
        approvalType: ap.approvalType, spender: ap.spender, amount: ap.amount ?? null, unlimited, huge: false, usd, tokenId: ap.tokenId ?? null, expiration: ap.expiration ?? null,
        enrich: () => once(`a:${ap.txHash}:${ap.logIndex}`, async () => {
          const info = await tokenInfo(c, rpc, ap.token, { withSupply: fungible && !unlimited && !curated });
          const huge = fungible && !unlimited && isHuge(ap.amount, { totalSupply: info.totalSupply ?? null, usd });
          const spenderCheck = await spenders.check(c, rpc, ap.spender, to, blocklistNow);
          const redFlag = !!spenderCheck.blocklisted || spenderCheck.goplus.status === 'flagged' || spenderCheck.kind === 'wallet' || spenderCheck.kind === 'delegated' || spenderCheck.young === true;
          const severity = redFlag || ((unlimited || huge || ap.approvalType === 'all') && ap.spender !== PERMIT2) ? 'high' : 'medium';
          return { tokenInfo: info, huge, spenderCheck, severity };
        }),
      });
    }

    // (b) large ERC-20 outflows, per transaction, curated tokens only
    for (const g of groupOutflows(events, watched)) {
      const priced = g.transfers.filter((t) => c.tokens.has(t.contract)).map((t) => {
        const cur = c.tokens.get(t.contract);
        return { ...t, tokenInfo: { address: t.contract, symbol: cur.symbol, decimals: cur.decimals, curated: true }, usd: usdOf(t.value, cur.decimals, px.get(t.contract)) };
      }).filter((t) => t.usd !== null).sort((a, b) => b.usd - a.usd);
      const totalUsd = priced.reduce((s, t) => s + t.usd, 0);
      const enrich = () => once(`o:${g.txHash}:${g.address}`, async () => {
        // who sent the transaction: not the wallet itself means an allowance was used (or a smart wallet / relayer)
        const tx = await rpc.call('eth_getTransactionByHash', [g.txHash]).catch(() => null);
        const sender = ADDRESS_RE.test(lc(tx?.from)) ? lc(tx.from) : null;
        if (!sender || sender === g.address) return { sender };
        const code = await rpc.call('eth_getCode', [g.address, '0x' + to.toString(16)]).then(lc).catch(() => null);
        if (code === '0x' || code === '') return { sender, severity: 'high' };
        return { sender, senderNote: 'your smart wallet or a relayer sent it' };
      });
      for (const w of byAddr.get(g.address) || []) {
        const t = threshold(w);
        if (t !== null && totalUsd >= t) candidates.push({ kind: 'large_outflow', severity: 'medium', curated: true, txHash: g.txHash, logIndex: g.logIndex, transfers: priced, totalUsd, threshold: t, sender: null, watch: w, address: g.address, enrich, late: g.transfers[0]?.late ?? null });
      }
    }

    // (c) poisoning and (d) blocklist, in block order so a counterparty paid earlier in the window already counts
    const mem = loadMemory();
    const poisonByTx = new Map(); // `${watchId}:${txHash}` -> the one poisoning alert of that transaction
    const recipients = []; // new recipients of outgoing curated transfers, for the GoPlus check below
    for (const e of events) {
      if (e.type !== 'erc20_transfer' && e.type !== 'nft_transfer') continue;
      for (const addr of new Set([e.from, e.to])) {
        if (!watched.has(addr)) continue;
        const bl = blocklistCheck(e, addr, blocklistNow);
        let flagged = false;
        if (!bl && e.type === 'erc20_transfer' && e.from === addr && e.value > 0n && e.to !== addr && c.tokens.has(e.contract) && !(mem.get(addr) || []).some((x) => x.address === e.to)) recipients.push({ e, addr });
        for (const w of byAddr.get(addr)) {
          const base = { txHash: e.txHash, logIndex: e.logIndex, curated: c.tokens.has(e.contract), watch: w, address: addr, contract: e.contract, late: e.late ?? null };
          if (bl) candidates.push({ ...base, kind: 'blocklist', severity: 'high', ...bl });
          const p = poisoningCheck(e, addr, mem.get(addr), [...(own.get(String(w.memberId)) || [])]);
          if (p) {
            flagged = true;
            const key = `${w.watchId}:${e.txHash}`;
            const prev = poisonByTx.get(key);
            if (prev) { prev.count++; continue; } // look-alike spam: one alert per transaction
            const alert = {
              ...base, kind: 'poisoning', severity: 'high', ...p, count: 1, value: e.type === 'erc20_transfer' ? e.value : null, nft: e.type === 'nft_transfer',
              enrich: () => once(`t:${e.contract}`, async () => ({ tokenInfo: await tokenInfo(c, rpc, e.contract) })),
            };
            poisonByTx.set(key, alert);
            candidates.push(alert);
          }
        }
        if (!flagged && !bl && rememberable(e, addr, c.tokens)) {
          mem.set(addr, recordRecipient(mem.get(addr) || [], e.to, now(), settings.memoryPerAddress));
          memoryDirty = true;
        }
      }
    }

    // new recipients of outgoing curated-token transfers: GoPlus is asked about them (budget per poll, cached), and a
    // flagged one is an alert ("spenders flagged by GoPlus or on the Leeway blocklist" covers recipients too)
    let lookups = settings.counterpartyLookupsPerPoll;
    for (const { e, addr } of recipients) {
      const ck = `${key}:${e.to}`;
      let hit = counterpartyCache.get(ck);
      if (!hit || now() - hit.at > 10 * 60_000) {
        if (lookups <= 0) continue;
        lookups--;
        try { hit = { at: now(), flags: goplusFlags(await addressSecurity(e.to)) }; } catch { hit = null; }
        if (!hit) continue;
        counterpartyCache.set(ck, hit);
        if (counterpartyCache.size > 5000) counterpartyCache.delete(counterpartyCache.keys().next().value);
      }
      if (!hit.flags.length) continue;
      const cur = c.tokens.get(e.contract);
      for (const w of byAddr.get(addr) || []) {
        candidates.push({ kind: 'flagged_counterparty', severity: 'high', curated: true, txHash: e.txHash, logIndex: e.logIndex, watch: w, address: addr, contract: e.contract, counterparty: e.to, flags: hit.flags, value: e.value, tokenInfo: { address: e.contract, symbol: cur.symbol, decimals: cur.decimals, curated: true }, late: e.late ?? null });
      }
    }

    // native outflow: balance drops between polls
    const nextBalances = {};
    for (const a of nativeAddrs) {
      const cur = bals.get(a);
      if (cur === undefined) continue;
      const prev = st.balances?.[a];
      nextBalances[a] = { wei: cur.toString(), block: to };
      if (!prev || prev.block >= to) continue;
      const drop = BigInt(prev.wei) - cur;
      if (drop <= 0n) continue;
      const usd = usdOf(drop, 18, px.get(NATIVE));
      if (usd === null) continue;
      for (const w of byAddr.get(a)) {
        const t = threshold(w);
        if (t !== null && usd >= t) candidates.push({ kind: 'native_outflow', severity: 'medium', curated: true, txHash: `native:${key}:${prev.block}-${to}`, logIndex: 0, dropWei: drop, usd, fromBlock: prev.block, toBlock: to, threshold: t, watch: w, address: a });
      }
    }

    // spend check (M1), caps across members and per member, dedup (store), lookups within budget, delivery in parallel
    candidates.sort(byPriority);
    caps.newPoll?.();
    const out = { alerts: candidates.length, sent: 0, brief: 0, duplicates: 0, suppressed: 0, unstored: 0, spends: 0, unenriched: 0, busy: 0, failed: 0, blocked: [] };
    let enrichLeft = settings.enrichPerPoll; let unverifiedLeft = settings.unverifiedEnrichPerPoll;
    const busyNow = new Set();
    const sends = [];
    // an Approval right before a Transfer from the owner is only an allowance being spent when the allowance one block
    // earlier covered both; anything else (a permit() and a 1-wei pull) is a new grant
    const isSpend = (a) => once(`s:${a.txHash}:${a.logIndex}`, async () => {
      try {
        const data = '0xdd62ed3e' + a.address.slice(2).padStart(64, '0') + a.spender.slice(2).padStart(64, '0');
        const res = await rpc.call('eth_call', [{ to: a.token, data }, hex(a.block - 1)]);
        return typeof res === 'string' && /^0x[0-9a-fA-F]{1,64}$/.test(res) && BigInt(res) >= a.amount + a.spendOf;
      } catch { return false; }
    });
    const cheapInfo = (t) => { const cur = c.tokens.get(t); return cur ? { address: t, symbol: cur.symbol, decimals: cur.decimals, curated: true } : { address: t, symbol: '?', decimals: null, curated: false }; };
    for (const a of candidates) {
      if (busyNow.has(a.watch.watchId)) { out.busy++; continue; }
      const chatId = a.watch.chatId ?? (typeof store.memberChat === 'function' ? await store.memberChat(a.watch.memberId) : null);
      if (chatId === null || chatId === undefined) { out.failed++; continue; }
      if (caps.busy?.(a, chatId) && onBusy) {
        busyNow.add(a.watch.watchId);
        let info = null;
        try { info = await onBusy(a.watch.watchId); } catch (e) { r.log(`onBusy failed (${cleanError(e?.message)})`); }
        if (info) sends.push(notifier.send(chatId, tr(langOf(a.watch))('w.busy', { id: esc(a.watch.watchId), wallet: esc(`${cs(a.address).slice(0, 6)}…${cs(a.address).slice(-4)}`), chain: esc(c.name) })).catch(() => null));
        out.busy++;
        continue;
      }
      if (a.kind === 'approval' && a.spendOf !== null && a.spendOf !== undefined && await isSpend(a)) { out.spends++; continue; }
      const decision = caps.crossCapped?.(a) ? 'suppress' : (caps.peek ? caps.peek(a, chatId) : null);
      if (decision === 'suppress' && caps.mayStoreSuppressed && !caps.mayStoreSuppressed(a, chatId)) { caps.suppress(a, chatId); out.suppressed++; out.unstored++; continue; }
      const fresh = await store.recordAlert({ watchId: a.watch.watchId, kind: a.kind, chain: key, txHash: a.txHash, logIndex: a.logIndex, summary: summaryOf(a, c) });
      if (!fresh) { out.duplicates++; continue; }
      let d = decision;
      if (d === null) d = caps.admit(a, chatId); // a caps object without peek/take (older interface)
      else if (d === 'suppress') caps.suppress(a, chatId);
      else caps.take(a, chatId);
      if (d === 'suppress') { out.suppressed++; continue; }
      let rendered;
      if (d === 'brief') { rendered = renderBrief(a, c, langOf(a.watch)); out.brief++; } else {
        let full = a;
        if (a.enrich) {
          const unverified = a.kind === 'approval' && a.unverified;
          if (enrichLeft > 0 && (!unverified || unverifiedLeft > 0)) {
            enrichLeft--; if (unverified) unverifiedLeft--;
            try { full = { ...a, ...(await a.enrich()) }; } catch (e) { r.log(`lookup failed, alert sent with what is known (${cleanError(e?.message)})`); }
          } else {
            out.unenriched++;
            const tok = a.token || a.contract;
            full = { ...a, ...(tok && { tokenInfo: cheapInfo(tok) }), ...(a.kind === 'approval' && { spenderCheck: { blocklisted: blocklistNow.get(a.spender)?.label ?? null, goplus: { status: 'unavailable', flags: [], reason: 'not checked' }, kind: 'unknown', young: null } }) };
          }
        }
        rendered = renderAlert(full, c, langOf(a.watch));
      }
      if (appLinks?.enabled) rendered = { ...rendered, buttons: appButton(rendered.buttons, appLinks.alertParam({ watchId: a.watch.watchId, chain: key, txHash: a.txHash, logIndex: a.logIndex }), langOf(a.watch)) };
      const memberId = String(a.watch.memberId);
      sends.push(notifier.send(chatId, rendered.text, rendered.buttons).then((res) => {
        if (res?.ok) out.sent++;
        else { out.failed++; if (res?.blocked) out.blocked.push(memberId); }
      }, () => { out.failed++; }));
    }
    await Promise.all(sends);
    out.blocked = [...new Set(out.blocked)];

    // commit: processed range, evaluated log keys (pruned below the next rescan), memory
    for (const [k, b] of newKeys) r.seen.set(k, b);
    const keepFrom = Math.min(to + 1 - c.rescanBlocks, ...(st.late || []).map((x) => x.from));
    for (const [k, b] of r.seen) if (b < keepFrom) r.seen.delete(k);
    // an address nobody watches any more (a /delete or /unwatch while this poll ran) keeps no snapshot or memory
    if (typeof store.watchedAddresses === 'function') {
      const everyWatched = await store.watchedAddresses();
      for (const a of Object.keys(nextBalances)) if (!everyWatched.has(a)) delete nextBalances[a];
      for (const a of [...mem.keys()]) if (!everyWatched.has(a)) { mem.delete(a); memoryDirty = true; }
    }
    st.lastProcessed = to;
    st.balances = nextBalances;
    saveMemory();
    return { head, safe, from, to, scope: addresses.length ? scope : 'no watches', logs: logs.length, events: events.length, invalidWatches: invalid, behind: safe - to, gaps: (st.gaps || []).length, ...out };
  }

  async function onFailure(r, e) {
    const st = r.state;
    const t = now();
    if (!st.failingSince) st.failingSince = t;
    st.lastError = cleanError(e?.message);
    if (!st.opsNotified && t - st.failingSince >= settings.failureAlertMs) {
      st.opsNotified = true;
      await ops(`Leeway Watch: polling ${r.cfg.name} has failed for ${Math.round((t - st.failingSince) / 60_000)} minutes (since ${new Date(st.failingSince).toISOString().slice(0, 16).replace('T', ' ')} UTC). No alerts go out for this chain until it recovers. Last error: ${st.lastError}`);
    }
  }
  async function onSuccess(r) {
    const st = r.state;
    if (!st.failingSince) return;
    if (st.opsNotified) await ops(`Leeway Watch: ${r.cfg.name} recovered after ${Math.round((now() - st.failingSince) / 60_000)} minutes. Missed blocks are being read now.`);
    st.failingSince = null; st.opsNotified = false; st.lastError = null;
  }

  /** The member's language for an alert: the watch row's (store.listActiveWatches), else the store's, else English. */
  const langOf = (w) => w?.lang || (typeof store.memberLang === 'function' && w ? store.memberLang(w.memberId) : 'en');
  async function flushSummaries(force = false) {
    for (const s of caps.takeDue({ force })) {
      if (s.chatId === null || s.chatId === undefined) continue;
      const lang = typeof store.memberLang === 'function' ? store.memberLang(s.memberId) : 'en';
      const { text, buttons } = renderCapSummary(s, cfgByKey, lang);
      try { await notifier.send(s.chatId, text, appButton(buttons, 'crew__alerts', lang)); } catch (e) { log(`[watch] summary not sent (${cleanError(e?.message)})`); }
    }
  }

  /** One poll of one chain. Never throws: failures are counted, and reported to the owner after failureAlertMs. */
  async function pollOnce(key) {
    const r = rt[key];
    if (!r) throw new Error(`chain ${key} is not watched by this engine`);
    if (r.busy) return { skipped: 'busy' };
    r.busy = true;
    const before = r.rpc.stats?.requests ?? 0;
    try {
      r.state ??= stateStore.loadChain(key) || { v: 1, chain: key, lastProcessed: null, scope: null, balances: {}, failingSince: null, opsNotified: false, notices: {} };
      let res;
      try {
        res = await poll(r);
        await onSuccess(r);
      } catch (e) {
        await onFailure(r, e);
        res = { error: cleanError(e?.message), kind: e?.kind ?? null };
      }
      res.requests = (r.rpc.stats?.requests ?? 0) - before;
      try { stateStore.saveChain(key, r.state); } catch (e) { r.log(`state not saved (${cleanError(e.message)})`); }
      if (res.blocked?.length && onBlocked) {
        try { await onBlocked([...new Set(res.blocked.map(String))]); } catch (e) { r.log(`onBlocked failed (${cleanError(e?.message)})`); }
      }
      await flushSummaries();
      r.last = { at: now(), ...res, blocked: undefined };
      r.log(res.error ? `poll failed: ${res.error}` : res.idle || res.first ? `${res.first ? 'started' : 'idle'} at block ${res.safe}` : `blocks ${res.from}-${res.to} (${res.scope}): ${res.events} new events, ${res.alerts} alert(s): ${res.sent} sent, ${res.suppressed} capped, ${res.duplicates} duplicate, ${res.failed} failed · ${res.requests} RPC requests`);
      return res;
    } finally { r.busy = false; }
  }

  /**
   * Drops what the engine keeps about these addresses (counterparty memory, balance snapshots) and saves at once.
   * The crew core calls it when /delete or /unwatch leaves an address that nobody watches. -> entries removed
   */
  function forget(addresses) {
    const gone = new Set([...(addresses || [])].map(lc).filter((a) => ADDRESS_RE.test(a)));
    if (!gone.size) return 0;
    let n = 0;
    const mem = loadMemory();
    for (const a of gone) if (mem.delete(a)) { n++; memoryDirty = true; }
    try { saveMemory(); } catch (e) { log(`[watch] memory not saved (${cleanError(e?.message)})`); }
    for (const r of Object.values(rt)) {
      const st = r.state ?? stateStore.loadChain(r.key);
      if (!st?.balances) continue;
      let changed = false;
      for (const a of gone) if (st.balances[a]) { delete st.balances[a]; changed = true; n++; }
      if (!changed) continue;
      r.state ??= st;
      try { stateStore.saveChain(r.key, st); } catch (e) { r.log(`state not saved (${cleanError(e?.message)})`); }
    }
    return n;
  }

  /**
   * What Watch covers on a chain, for the bot's /watch reply. scope 'full': every token and NFT approval (Permit2
   * too), look-alike and blocklisted transfers of any token; 'curated': only the curated tokens and Permit2 (the node
   * insists on a contract address in eth_getLogs). detected: seen on the node in this run; otherwise what is known of
   * the default RPC (WATCH.md: the public Base RPC needs an address, measured 2026-12-04), or full for another RPC.
   */
  function coverage(key) {
    const r = rt[key];
    return r ? coverageOf(r.cfg, r.state?.scope ?? null) : null;
  }

  const timers = {};
  let stopped = true;
  /** /delete: the member's cap window goes too, so no summary is sent to that chat afterwards. */
  function forgetMember(memberId) { caps.forgetMember?.(memberId); }

  return {
    chains: cfgByKey,
    pollOnce,
    flushSummaries,
    forget,
    forgetMember,
    coverage,
    /** Starts one independent polling loop per chain. */
    start() {
      if (!stopped) return;
      stopped = false;
      for (const key of Object.keys(rt)) {
        const loop = async () => {
          if (stopped) return;
          const res = await pollOnce(key).catch((e) => ({ error: cleanError(e?.message) }));
          if (stopped) return;
          timers[key] = setTimeout(loop, res?.behind > 0 ? settings.catchUpDelayMs : rt[key].cfg.pollMs);
        };
        loop();
      }
    },
    stop() { stopped = true; for (const t of Object.values(timers)) clearTimeout(t); },
    /** Per chain: last processed block, scope, failure state, last poll result, learned RPC limits. */
    status() {
      return Object.fromEntries(Object.values(rt).map((r) => [r.key, {
        lastProcessed: r.state?.lastProcessed ?? null, scope: r.state?.scope ?? null, failingSince: r.state?.failingSince ?? null,
        last: r.last, tuning: { ...r.tuning }, rpc: r.rpc.stats ? { requests: r.rpc.stats.requests, rateLimited: r.rpc.stats.rateLimited } : null,
      }]));
    },
  };
}
