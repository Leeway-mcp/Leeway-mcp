// Trading limits (1.14, docs/TRADING_LIMITS.md): limits for a trading or DeFi bot that builds its own transactions and
// sends them through Leeway (the Firewall, send_transaction, execute_swap). Each one reads only what Leeway measures for
// every transaction, whatever router built it: the top-level target of each call, the allowances the simulation sees
// granted, and the simulated asset changes of the sender and its measured accounts with their USD values.
//
//   LEEWAY_TRADE_ROUTERS         the only contracts a call with calldata may go to ("base:0xabc…", "*:0xabc…" or "0xabc…"
//                                for every chain; "none": no contract at all). Also passes: approve / increaseAllowance /
//                                Permit2 approve to a listed router, an ERC-20 approve to the canonical Permit2, a revoke,
//                                deposit() / withdraw(uint256) on the chain's wrapped native token, and a plain ERC-20
//                                transfer on a known token (a payment: the payment rules decide). Every allowance the
//                                simulation sees granted must go to a listed router (or, ERC-20 level, to Permit2); an
//                                operator, approval-for-all, authority change or spender it cannot read is refused.
//   LEEWAY_TRADE_TOKEN_CAPS      USD cap per token per trade ("base:native=100,base:0x4200…0006=100,base:*=20,*=0"):
//                                the notional of a token in one trade is the larger of what leaves and what arrives of
//                                it. Precedence: chain:token, then chain:*, then *. A token no entry matches is refused;
//                                a cap of 0 refuses the token. A listed token without a price waits for the owner.
//   LEEWAY_TRADE_MAX_LOSS_PCT    a trade that loses more than this share of what it sells (USD out - USD in at the
//                                simulation's prices) is refused
//   LEEWAY_TRADE_DAILY_LOSS_USD  the losses of the signed trades of a UTC day (since the owner's last resume of a stop
//                                Leeway wrote) may not go above this: a trade that would is refused and Leeway pulls the
//                                stop switch (a stop by `breaker`, signal trade_loss); only the owner resumes
//   LEEWAY_TRADE_LOSS_STOP       full (default) or reduce-only (1.15): the stop the daily loss limit pulls. reduce-only
//                                writes a reduce-only stop (docs/STOP.md): new positions are refused, the exits on the
//                                owner's list (LEEWAY_REDUCE_EXITS) still sign; resume lifts it as any stop
// With a loss limit set, a trade whose legs cannot all be priced waits for the owner (its loss is unknown).
//
// What a "trade" is here: a call with calldata other than a plain ERC-20 transfer (a payment). Token caps and loss
// limits apply to those; payments stay under the payment limits. The loss is the value a trade gives away at the moment
// it is checked, not profit and loss: Leeway tracks no positions and marks nothing to market.
//
// Every limit only tightens: a refusal is a deny whoever approves, a hold is needs_approval. An untrusted config file can
// only tighten these settings (configfile.js). This module holds no state; the ledger part (the day's loss, the stop) is
// in policy.js (tradeLossToday, tradeLossStop).
import './configfile.js'; // the config file is merged into process.env before the settings below are read
import { configErrors } from './config.js';
import { CHAINS } from './data.js';
import { TOKENS } from './onchain.js';
import { knownToken } from './contracts.js';
import { parseRouters, parseTokenCaps, routerListed, tokenCap, formatRouters, formatTokenCaps, tradingStateOf, tradingStricter, tradingCfgOf } from './trading-core.js';

export { parseRouters, parseTokenCaps, routerListed, tokenCap, formatRouters, formatTokenCaps, intersectRouters, lowerTokenCaps, tokenCapsWithin, routersWithin, tradingStateOf, tradingStateInvalid, tradingLooser, tradingStricter, tradingCfgOf } from './trading-core.js';

export const TRADE_KEYS = ['LEEWAY_TRADE_ROUTERS', 'LEEWAY_TRADE_TOKEN_CAPS', 'LEEWAY_TRADE_MAX_LOSS_PCT', 'LEEWAY_TRADE_DAILY_LOSS_USD', 'LEEWAY_TRADE_LOSS_STOP'];
/** LEEWAY_TRADE_LOSS_STOP's values (1.15): the mode of the stop the daily loss limit pulls. */
export const LOSS_STOP_VALUES = { full: 'full', 'reduce-only': 'reduce' };
export const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
const lc = (s) => String(s ?? '').toLowerCase();
const ADDR = /^0x[0-9a-f]{40}$/;
const NUM_RE = /^[+]?(\d+(\.\d*)?|\.\d+)$/;
const isSet = (env, k) => env[k] != null && String(env[k]).trim() !== '';
const money = (n) => `$${(Math.round(Number(n) * 100) / 100).toFixed(2)}`;

/* ---------------- settings ---------------- */

/** The trading settings from `env`. Never throws: invalid values are in `errors` (the server refuses to start). */
export function loadTradingConfig(env = process.env, { chains = Object.keys(CHAINS) } = {}) {
  const errors = [];
  const routers = parseRouters(env.LEEWAY_TRADE_ROUTERS, { chains });
  const tokens = parseTokenCaps(env.LEEWAY_TRADE_TOKEN_CAPS, { chains });
  errors.push(...routers.errors, ...tokens.errors);
  const num = (k, min, max, { incl = true } = {}) => {
    if (!isSet(env, k)) return null;
    const s = String(env[k]).trim(), n = NUM_RE.test(s) ? Number(s) : NaN;
    if (!Number.isFinite(n) || n <= min || n > max || (!incl && n === max)) { errors.push(`${k}="${env[k]}" is invalid: expected a number above ${min} and up to ${max}`); return min; } // fails closed: the strictest
    return n;
  };
  const maxLossPct = num('LEEWAY_TRADE_MAX_LOSS_PCT', 0, 100);
  const dailyLossUsd = num('LEEWAY_TRADE_DAILY_LOSS_USD', 0, 1e9);
  let lossStop = 'full';
  if (isSet(env, 'LEEWAY_TRADE_LOSS_STOP')) {
    const w = String(env.LEEWAY_TRADE_LOSS_STOP).trim().toLowerCase();
    if (Object.hasOwn(LOSS_STOP_VALUES, w)) lossStop = LOSS_STOP_VALUES[w];
    else errors.push(`LEEWAY_TRADE_LOSS_STOP="${env.LEEWAY_TRADE_LOSS_STOP}" is invalid: expected full or reduce-only`); // fails closed: full
  }
  const cfg = { routers, tokens, maxLossPct, dailyLossUsd, lossStop };
  cfg.active = !routers.all || !tokens.all || maxLossPct != null || dailyLossUsd != null;
  return { cfg, errors };
}
const loaded = loadTradingConfig();
configErrors.push(...loaded.errors);
/** The settings as this process's environment and config file set them (before the owner state applied the anchored ones). */
export const tradingConfigured = Object.freeze({ ...loaded.cfg });
/** The settings in force (read once at start, after the config file was applied; the owner state tightens them). */
export const tradingConfig = { ...loaded.cfg };
/**
 * Puts the owner state's trading settings in force (ownerstate.js, review 1.14 F2): the stricter of the anchored state `t`
 * (owner state form, trading-core.js tradingStateOf; null: none anchored) and this process's own settings, never looser
 * than either. An invalid anchored value never reaches here (the owner state sets it aside).
 */
export function applyTradingState(t) {
  const eff = tradingCfgOf(tradingStricter(tradingStateOf(tradingConfigured), t ?? null));
  // an invalid setting of this process stays as loaded (the strictest value, and the server refuses to start)
  Object.assign(tradingConfig, { routers: eff.routers, tokens: eff.tokens, maxLossPct: eff.maxLossPct, dailyLossUsd: eff.dailyLossUsd, lossStop: eff.lossStop, active: eff.active });
  return tradingConfig;
}

/** The settings as one line each (doctor, docs, policy_check). */
export function tradingSummary(cfg = tradingConfig) {
  return {
    routers: cfg.routers.all ? null : formatRouters(cfg.routers),
    token_caps: cfg.tokens.all ? null : formatTokenCaps(cfg.tokens),
    max_loss_pct: cfg.maxLossPct,
    daily_loss_usd: cfg.dailyLossUsd,
    loss_stop: cfg.dailyLossUsd == null ? null : cfg.lossStop === 'reduce' ? 'reduce-only' : 'full',
  };
}

/* ---------------- facts ---------------- */

const SEL = { approve: '0x095ea7b3', increaseAllowance: '0x39509351', increaseApproval: '0xd73dd623', decreaseAllowance: '0xa457c2d7', transfer: '0xa9059cbb', setApprovalForAll: '0xa22cb465', p2approve: '0x87517c45', p2lockdown: '0xcc53287f', deposit: '0xd0e30db0', withdraw: '0x2e1a7d4d' };
const word = (d, i) => d.slice(10 + i * 64, 10 + i * 64 + 64);
const addrWord = (w) => (/^0{24}[0-9a-f]{40}$/.test(w) ? `0x${w.slice(24)}` : null);
const zeroWord = (w) => /^0{64}$/.test(w);
/** The chain's wrapped native token (WETH, WBNB, WPOL, WAVAX), lower case, or null. */
export function wrappedNative(chain) {
  const t = TOKENS[lc(chain)] || {};
  const k = ['WETH', 'WBNB', 'WPOL', 'WAVAX'].find((s) => t[s]);
  return k ? lc(t[k][0]) : null;
}
/** Whether a call is a payment (no calldata, or a well-formed ERC-20 transfer on a known token), not a trade. */
export function isPayment(chain, call) {
  const d = lc(call?.data || '0x');
  if (d === '0x') return true;
  return d.length === 138 && d.startsWith(SEL.transfer) && addrWord(word(d, 0)) != null && knownToken(chain, call.to);
}
// Whether `to` is a token whose approve / revoke calldata means what it says: a token Leeway knows (contracts.js
// knownToken) or one the owner gave its own cap in LEEWAY_TRADE_TOKEN_CAPS (chain:0xtoken=usd, above 0). Any other
// contract can give these selectors any meaning (review 1.14 F1): its calls are router calls.
function tokenLike(chain, to, cfg) {
  if (knownToken(chain, to)) return true;
  const cap = cfg && !cfg.tokens.all ? cfg.tokens.caps.get(`${lc(chain)}:${to}`) : undefined;
  return cap != null && cap > 0;
}
/**
 * What a call with calldata is, for the router list: { router } (the target), { approve, spender } (an allowance on the
 * target token), { revoke } or { wrap }; `spender` is lower case. Approve and revoke shapes count only on a token
 * (tokenLike) or, for its own approve and lockdown, the canonical Permit2; a wrap only on the wrapped native token. A
 * call that carries native value is a router call, except deposit() on the wrapped native token.
 */
function callShape(chain, call, cfg = tradingConfig) {
  const to = lc(call.to), d = lc(call.data || '0x'), sel = d.slice(0, 10);
  if (call.valued) return to === wrappedNative(chain) && sel === SEL.deposit && d.length === 10 ? { wrap: true } : { router: to };
  if (to === PERMIT2 && sel === SEL.p2approve && d.length === 266) {
    const spender = addrWord(word(d, 1));
    if (spender) return zeroWord(word(d, 2)) ? { revoke: true } : { approve: true, spender, permit2: true };
  }
  if (to === PERMIT2 && sel === SEL.p2lockdown) return { revoke: true };
  if (to === wrappedNative(chain) && ((sel === SEL.deposit && d.length === 10) || (sel === SEL.withdraw && d.length === 74))) return { wrap: true };
  if (!tokenLike(chain, to, cfg)) return { router: to };
  if ((sel === SEL.approve || sel === SEL.increaseAllowance || sel === SEL.increaseApproval) && d.length === 138) {
    const spender = addrWord(word(d, 0));
    if (spender) return sel === SEL.approve && zeroWord(word(d, 1)) ? { revoke: true } : { approve: true, spender };
  }
  if (sel === SEL.decreaseAllowance && d.length === 138 && addrWord(word(d, 0))) return { revoke: true };
  if (sel === SEL.setApprovalForAll && d.length === 138 && addrWord(word(d, 0)) && zeroWord(word(d, 1))) return { revoke: true };
  return { router: to };
}
const valuedOf = (v) => { try { return v != null && v !== '' && BigInt(v) > 0n; } catch { return true; } }; // unreadable: counts as value

/**
 * The facts the check reads: the chain, the calls (each { to, data }), the simulated legs ({ token, direction, usd }: usd
 * null when no price), the allowances granted (from the simulation) and whether any call is a trade (calldata other than
 * a payment). `sim` is simulateTx's result (asset_changes, granted_allowances).
 */
export function tradeFacts({ chain, calls = [], sim = null, cfg = tradingConfig }) {
  // `valueWei` / `value`: native value the call carries (review 1.14 F1: a call with value is never an approve or a revoke)
  const cs = (Array.isArray(calls) ? calls : []).map((c) => ({ to: lc(c?.to), data: lc(c?.data || '0x'), valued: valuedOf(c?.valueWei ?? c?.value) }));
  // a token whose metadata could not be read (simulateTx marks it `decimals_unread`, with the symbol "???") has no
  // trustworthy amount: its leg counts as unpriced (review 1.14 F7)
  const legs = (Array.isArray(sim?.asset_changes) ? sim.asset_changes : []).filter((x) => x && (x.direction === 'in' || x.direction === 'out')).map((x) => ({
    token: lc(x.token === 'native' ? 'native' : x.token), symbol: String(x.symbol ?? '???').slice(0, 32), direction: x.direction,
    usd: x.value_usd == null || !Number.isFinite(Number(x.value_usd)) || x.decimals_unread === true || (x.token !== 'native' && String(x.symbol ?? '???') === '???') ? null : Number(x.value_usd),
  }));
  const granted = (Array.isArray(sim?.granted_allowances) ? sim.granted_allowances : []).map((g) => ({
    token: lc(g?.token), spender: g?.spender ? lc(g.spender) : null, kind: g?.all ? 'all' : g?.operator ? 'operator' : g?.authority ? 'authority' : g?.token_id != null ? 'nft' : g?.malformed ? 'malformed' : 'amount',
    label: g?.from_calldata || g?.from_logs || g?.operator || null,
  }));
  // incomplete: no simulation, or one whose balances were not measured: the legs are not the whole trade
  const incomplete = !sim || sim.status === 'unavailable' || sim.balances?.measured === false;
  // a trade: a call with calldata other than a payment or a revoke on a token (revokes stay possible whatever the limits
  // say); a batch of revokes only is a trade too when value leaves the measured accounts (review 1.14 F1), and so is a
  // batch of payments and revokes when one revoke is on a contract Leeway does not know (a token only the owner's cap
  // lists; Permit2 counts as known): its calldata can mean anything, so a payment beside it does not explain the outflow
  // (review 1.14 round 2 R2-3). Payments with revokes on known tokens and Permit2 only stay payments
  const outflow = cs.length > 0 && (legs.some((l) => l.direction === 'out') || incomplete);
  const revokes = cs.filter((c) => !isPayment(chain, c) && callShape(chain, c, cfg).revoke);
  const trade = cs.some((c) => !isPayment(chain, c) && !callShape(chain, c, cfg).revoke)
    || (outflow && (!cs.some((c) => isPayment(chain, c)) || revokes.some((c) => c.to !== PERMIT2 && !knownToken(chain, c.to))));
  // the addresses the calls name that receive value, other than the wallet (simulateTx named_receivers, 1.15: the
  // reduce-only exit check), and whether every transfer was traced
  const namedReceivers = (Array.isArray(sim?.named_receivers) ? sim.named_receivers : []).map(lc).filter((a) => ADDR.test(a));
  return { chain: lc(chain), calls: cs, legs, granted, incomplete, trade, namedReceivers, traced: sim?.traced === true };
}

/* ---------------- the check ---------------- */

const RANK = { allow: 0, needs_approval: 1, deny: 2 };
const short = (a) => (ADDR.test(String(a)) ? `${a.slice(0, 6)}…${a.slice(-4)}` : String(a));
/**
 * Checks `facts` against the trading settings. `lossToday`: the day's recorded trade losses (policy.js tradeLossToday),
 * needed only with a daily loss stop (null there: unknown, so the trade waits). Returns { decision, triggered: [{ limit,
 * setting, effect, reason }], lossUsd (null: unknown), stop (true when the daily loss stop should be pulled) }.
 */
export function checkTrade(facts, { cfg = tradingConfig, lossToday = 0 } = {}) {
  const triggered = [];
  const hit = (limit, setting, effect, reason) => triggered.push({ limit, setting, effect, reason });
  let stop = false, lossUsd = 0;
  if (!cfg?.active || !facts) return { decision: 'allow', triggered, lossUsd: null, stop };
  const chain = facts.chain;

  // B. router / pool allowlist: every call with calldata, every allowance granted
  if (!cfg.routers.all) {
    for (const c of facts.calls) {
      if (isPayment(chain, c)) continue;
      const s = callShape(chain, c, cfg);
      if (s.revoke || s.wrap) continue;
      if (s.approve) {
        if (routerListed(cfg.routers, chain, s.spender) || (!s.permit2 && s.spender === PERMIT2)) continue;
        hit('router_allowlist', 'LEEWAY_TRADE_ROUTERS', 'deny', `trading limit (router allowlist): an allowance on ${short(c.to)} to ${s.spender}, which is not a listed router on ${chain} (LEEWAY_TRADE_ROUTERS)`);
        continue;
      }
      if (!routerListed(cfg.routers, chain, s.router)) hit('router_allowlist', 'LEEWAY_TRADE_ROUTERS', 'deny', `trading limit (router allowlist): contract ${s.router} on ${chain} is not a listed router or pool (LEEWAY_TRADE_ROUTERS); calls through a multicall, a smart account or another contract are refused too`);
    }
    for (const g of facts.granted) {
      if (g.kind === 'amount' && g.spender && (routerListed(cfg.routers, chain, g.spender) || g.spender === PERMIT2)) continue;
      const what = g.kind === 'amount' ? `an allowance${g.spender ? ` to ${g.spender}` : ' whose spender could not be read'}` : g.kind === 'all' ? `approval for all of ${short(g.token)}${g.spender ? ` to ${g.spender}` : ''}` : g.kind === 'operator' ? `operator rights (${g.label}) on ${short(g.token)}${g.spender ? ` to ${g.spender}` : ''}` : g.kind === 'authority' ? `an authority change (${g.label ?? 'unknown'}) on ${short(g.token)}` : g.kind === 'nft' ? `an NFT approval on ${short(g.token)}` : `an allowance it cannot read on ${short(g.token)}`;
      hit('router_allowlist', 'LEEWAY_TRADE_ROUTERS', 'deny', `trading limit (router allowlist): the transaction grants ${what}, not to a listed router on ${chain} (LEEWAY_TRADE_ROUTERS)`);
    }
  }

  if (facts.trade && facts.incomplete && (!cfg.tokens.all || cfg.maxLossPct != null || cfg.dailyLossUsd != null)) {
    // fail closed: without measured balances neither the notional nor the loss is known
    hit(!cfg.tokens.all ? 'token_cap' : cfg.maxLossPct != null ? 'max_loss' : 'daily_loss', !cfg.tokens.all ? 'LEEWAY_TRADE_TOKEN_CAPS' : cfg.maxLossPct != null ? 'LEEWAY_TRADE_MAX_LOSS_PCT' : 'LEEWAY_TRADE_DAILY_LOSS_USD', 'needs_approval', 'trading limit (unmeasured trade): the simulation did not measure the balances this trade moves, so its notional and loss are unknown: a human decides');
  }
  if (facts.trade) {
    // the trade's loss: USD out - USD in over the measured legs (null when a leg has no price)
    const unpricedLegs = facts.legs.filter((l) => l.usd == null);
    const out = facts.legs.filter((l) => l.direction === 'out' && l.usd != null).reduce((a, l) => a + l.usd, 0);
    const inn = facts.legs.filter((l) => l.direction === 'in' && l.usd != null).reduce((a, l) => a + l.usd, 0);
    lossUsd = unpricedLegs.length ? null : Math.max(0, Math.round((out - inn) * 1e6) / 1e6);
    // A. per-token notional cap: per token, the larger of what leaves and what arrives
    if (!cfg.tokens.all) {
      const by = new Map();
      for (const l of facts.legs) {
        const t = by.get(l.token) ?? { symbol: l.symbol, out: 0, in: 0, unpriced: false };
        if (l.usd == null) t.unpriced = true; else t[l.direction] += l.usd;
        by.set(l.token, t);
      }
      for (const [token, t] of by) {
        const cap = tokenCap(cfg.tokens, chain, token), name = `${t.symbol} (${token === 'native' ? `native on ${chain}` : `${token} on ${chain}`})`;
        if (cap === 0) { hit('token_cap', 'LEEWAY_TRADE_TOKEN_CAPS', 'deny', `trading limit (per-token cap): ${name} is not a token this bot may trade (no cap for it in LEEWAY_TRADE_TOKEN_CAPS, or a cap of 0)`); continue; }
        if (t.unpriced) { hit('token_cap', 'LEEWAY_TRADE_TOKEN_CAPS', 'needs_approval', `trading limit (per-token cap): ${name} could not be priced, so its notional against the ${money(cap)} cap is unknown: a human decides`); continue; }
        const notional = Math.max(t.out, t.in);
        if (notional > cap) hit('token_cap', 'LEEWAY_TRADE_TOKEN_CAPS', 'deny', `trading limit (per-token cap): ${name} trades ${money(notional)} in this transaction, above its ${money(cap)} cap per trade (LEEWAY_TRADE_TOKEN_CAPS)`);
      }
    }
    // C. losses: USD out - USD in over the measured legs
    if (cfg.maxLossPct != null || cfg.dailyLossUsd != null) {
      if (lossUsd == null) {
        const which = [...new Set(unpricedLegs.map((l) => l.symbol))].join(', ');
        hit(cfg.maxLossPct != null ? 'max_loss' : 'daily_loss', cfg.maxLossPct != null ? 'LEEWAY_TRADE_MAX_LOSS_PCT' : 'LEEWAY_TRADE_DAILY_LOSS_USD', 'needs_approval', `trading limit (loss): ${which} could not be priced, so what this trade loses is unknown: a human decides`);
      } else {
        // the share is of the net value sold (per token, what leaves minus what comes back of it, review 1.14 F5), with the
        // native coin and the wrapped native token as one asset (round 2 R2-2: a wrap is not a sale): a wrap, one way or a
        // round trip, or any token sent and returned in the same batch, does not dilute it
        const wn = wrappedNative(chain);
        const net = new Map();
        for (const l of facts.legs) { const k = l.token === wn ? 'native' : l.token; net.set(k, (net.get(k) ?? 0) + (l.direction === 'out' ? l.usd : -l.usd)); }
        const sold = [...net.values()].reduce((a, v) => a + Math.max(0, v), 0);
        const pct = sold > 0 ? (lossUsd / sold) * 100 : lossUsd > 0 ? 100 : 0;
        if (cfg.maxLossPct != null && lossUsd > 0 && pct > cfg.maxLossPct) hit('max_loss', 'LEEWAY_TRADE_MAX_LOSS_PCT', 'deny', `trading limit (loss per trade): this trade sells ${money(sold)} (net) and gets back ${money(Math.max(0, sold - lossUsd))}, a loss of ${money(lossUsd)} (${pct.toFixed(2)}%), above the ${cfg.maxLossPct}% cap (LEEWAY_TRADE_MAX_LOSS_PCT); value the wallet does not get back counts as lost`);
        if (cfg.dailyLossUsd != null) {
          if (lossToday == null || !Number.isFinite(Number(lossToday))) hit('daily_loss', 'LEEWAY_TRADE_DAILY_LOSS_USD', 'needs_approval', 'trading limit (daily loss): today\'s trade losses could not be read from the ledger: a human decides');
          else if (Number(lossToday) >= cfg.dailyLossUsd || Number(lossToday) + lossUsd > cfg.dailyLossUsd) {
            // the stop: the day already reached the limit, or this trade would cross it and nothing else refuses it (a
            // trade another trading limit refuses loses nothing: it is refused, the day's count does not move)
            stop = Number(lossToday) >= cfg.dailyLossUsd || !triggered.some((t) => t.effect === 'deny');
            hit('daily_loss', 'LEEWAY_TRADE_DAILY_LOSS_USD', 'deny', `trading limit (daily loss stop): trades lost ${money(lossToday)} today (UTC)${lossUsd > 0 ? ` and this one would lose ${money(lossUsd)}` : ''}, which reaches the ${money(cfg.dailyLossUsd)} daily loss limit (LEEWAY_TRADE_DAILY_LOSS_USD): spending stops until the owner resumes`);
          }
        }
      }
    }
  }
  const decision = triggered.reduce((d, t) => (RANK[t.effect] > RANK[d] ? t.effect : d), 'allow');
  return { decision, triggered, lossUsd: facts.trade ? lossUsd : null, stop, dailyCapUsd: cfg.dailyLossUsd ?? null };
}

/**
 * A policy decision with the trading check applied: never looser. A deny or needs_approval from the check replaces an
 * allow (and its grant, session or mandate coverage) and adds its reasons; a deny stays a deny. The decision carries
 * `trading_limits` (what triggered) and, for a trade, `trade: { lossUsd }`, which record() writes into the ledger entry.
 */
export function applyTrade(policy, check) {
  if (!check || !policy) return policy;
  const trade = check.lossUsd != null ? { trade: { lossUsd: check.lossUsd, ...(check.dailyCapUsd != null && { dailyCapUsd: check.dailyCapUsd }) } } : {};
  if (!check.triggered.length) return { ...policy, ...trade };
  const info = { trading_limits: { decision: check.decision, triggered: check.triggered } };
  if (RANK[check.decision] <= RANK[policy.decision] && check.decision !== 'deny') {
    // not stricter than the decision: its reasons are added to a hold (a deny keeps its own)
    return { ...policy, ...(policy.decision !== 'deny' && { reasons: [...(policy.reasons || []), ...check.triggered.map((t) => t.reason)].filter((r, i, a) => a.indexOf(r) === i) }), ...info, ...trade };
  }
  const { grant, session, mandate, coveredReasons, ...rest } = policy;
  const kept = policy.decision === 'allow' ? (coveredReasons ?? []) : (policy.reasons || []);
  const decision = RANK[check.decision] > RANK[policy.decision] ? check.decision : policy.decision;
  const reasons = decision === 'deny' ? check.triggered.filter((t) => t.effect === 'deny').map((t) => t.reason) : check.triggered.map((t) => t.reason);
  // a deny names the trading limit first (what decided it), then what the decision had before
  return { ...rest, decision, reasons: (decision === 'deny' ? [...reasons, ...kept] : [...kept, ...reasons]).filter((r, i, a) => a.indexOf(r) === i), ...info, ...trade };
}
