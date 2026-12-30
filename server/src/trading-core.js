// Trading limits (1.14, trading.js, docs/TRADING_LIMITS.md): the setting formats, with no imports, so the config file
// merge (configfile.js, which runs before the chain tables load) and the engine (trading.js) read them the same way.
const lc = (s) => String(s ?? '').toLowerCase();
const ADDR = /^0x[0-9a-f]{40}$/;
const NUM_RE = /^[+]?(\d+(\.\d*)?|\.\d+)$/;
const MAX_ENTRIES = 256;

/**
 * LEEWAY_TRADE_ROUTERS: { all: true } when unset, else { routers: Map address -> Set of chains or '*' }, `none` (or an
 * empty result) an empty map: no contract. Entries are not checked against the chain list here (configfile.js uses it
 * before data.js is loaded); `errors` lists malformed ones.
 */
export function parseRouters(v, { chains = null } = {}) {
  const errors = [], routers = new Map();
  const s = String(v ?? '').trim();
  if (!s) return { all: true, routers, errors };
  if (lc(s) === 'none') return { all: false, routers, errors };
  const parts = s.split(',').map((x) => x.trim()).filter(Boolean);
  if (parts.length > MAX_ENTRIES) errors.push(`LEEWAY_TRADE_ROUTERS has ${parts.length} entries: at most ${MAX_ENTRIES}`);
  for (const p of parts.slice(0, MAX_ENTRIES)) {
    const i = p.indexOf(':');
    const chain = i > 0 ? lc(p.slice(0, i)).trim() : '*', addr = lc(i > 0 ? p.slice(i + 1) : p).trim();
    if (!ADDR.test(addr) || !/^(\*|[a-z0-9-]{1,32})$/.test(chain)) { errors.push(`LEEWAY_TRADE_ROUTERS entry "${p}" is invalid: expected chain:0xaddress, *:0xaddress or 0xaddress (or "none")`); continue; }
    if (chains && chain !== '*' && !chains.includes(chain)) { errors.push(`LEEWAY_TRADE_ROUTERS entry "${p}" is invalid: unknown chain "${chain}"`); continue; }
    const set = routers.get(addr) ?? new Set();
    set.add(chain);
    routers.set(addr, set);
  }
  // an address listed for every chain and for some chains: every chain
  for (const [a, set] of routers) if (set.has('*')) routers.set(a, new Set(['*']));
  return { all: false, routers, errors };
}
/** The canonical text of a router list (sorted, lower case); '' for unset, 'none' for an empty one. */
export function formatRouters(r) {
  if (r.all) return '';
  const out = [];
  for (const a of [...r.routers.keys()].sort()) for (const c of [...r.routers.get(a)].sort()) out.push(`${c}:${a}`);
  return out.length ? out.join(',') : 'none';
}
/** Whether `address` is a listed router on `chain` (true for every address when the list is unset). */
export function routerListed(r, chain, address) {
  if (r.all) return true;
  const set = r.routers.get(lc(address));
  return Boolean(set && (set.has('*') || set.has(lc(chain))));
}
/** env ∩ file for LEEWAY_TRADE_ROUTERS (configfile.js): an address passes on a chain only when both lists allow it. */
export function intersectRouters(a, b) {
  if (a.all) return b;
  if (b.all) return a;
  const routers = new Map();
  for (const [addr, sa] of a.routers) {
    const sb = b.routers.get(addr);
    if (!sb) continue;
    const both = sa.has('*') ? sb : sb.has('*') ? sa : new Set([...sa].filter((c) => sb.has(c)));
    if (both.size) routers.set(addr, new Set(both));
  }
  return { all: false, routers, errors: [] };
}

/**
 * LEEWAY_TRADE_TOKEN_CAPS: { all: true } when unset, else { caps: Map "chain:token" | "chain:*" | "*" -> USD }. A token is
 * `native` or a 0x address. The same key twice keeps the lower cap.
 */
export function parseTokenCaps(v, { chains = null } = {}) {
  const errors = [], caps = new Map();
  const s = String(v ?? '').trim();
  if (!s) return { all: true, caps, errors };
  const parts = s.split(',').map((x) => x.trim()).filter(Boolean);
  if (parts.length > MAX_ENTRIES) errors.push(`LEEWAY_TRADE_TOKEN_CAPS has ${parts.length} entries: at most ${MAX_ENTRIES}`);
  for (const p of parts.slice(0, MAX_ENTRIES)) {
    const eq = p.lastIndexOf('=');
    const key = lc(eq > 0 ? p.slice(0, eq) : '').trim(), num = eq > 0 ? p.slice(eq + 1).trim() : '';
    const bad = () => errors.push(`LEEWAY_TRADE_TOKEN_CAPS entry "${p}" is invalid: expected chain:token=usd, chain:*=usd or *=usd (token: native or a 0x address; usd: 0 or more)`);
    if (!NUM_RE.test(num) || !Number.isFinite(Number(num))) { bad(); continue; }
    let k;
    if (key === '*') k = '*';
    else {
      const i = key.indexOf(':');
      const chain = i > 0 ? key.slice(0, i) : '', tok = i > 0 ? key.slice(i + 1) : '';
      if (!/^[a-z0-9-]{1,32}$/.test(chain) || !(tok === '*' || tok === 'native' || ADDR.test(tok))) { bad(); continue; }
      if (chains && !chains.includes(chain)) { errors.push(`LEEWAY_TRADE_TOKEN_CAPS entry "${p}" is invalid: unknown chain "${chain}"`); continue; }
      k = `${chain}:${tok}`;
    }
    const n = Number(num);
    caps.set(k, caps.has(k) ? Math.min(caps.get(k), n) : n);
  }
  return { all: false, caps, errors };
}
/** The cap for `token` ('native' or a lower-case address) on `chain`: a number (0: refused), Infinity when unset. */
export function tokenCap(t, chain, token) {
  if (t.all) return Infinity;
  const c = lc(chain), k = lc(token);
  if (t.caps.has(`${c}:${k}`)) return t.caps.get(`${c}:${k}`);
  if (t.caps.has(`${c}:*`)) return t.caps.get(`${c}:*`);
  if (t.caps.has('*')) return t.caps.get('*');
  return 0;
}
/** The canonical text of a cap list (sorted keys); '' for unset. */
export function formatTokenCaps(t) {
  if (t.all) return '';
  return [...t.caps.keys()].sort().map((k) => `${k}=${t.caps.get(k)}`).join(',');
}
/**
 * The lower of two cap lists for every chain and token (configfile.js): every key of either list gets the lower of the
 * two caps that list resolution gives it, so every chain and token, listed or not, resolves to min(a, b). Keys are
 * chain:token, chain:* and * only (no "*:token"), which is what makes this exact.
 */
export function lowerTokenCaps(a, b) {
  if (a.all) return b;
  if (b.all) return a;
  const caps = new Map();
  const resolve = (t, k) => { if (k === '*') return t.caps.get('*') ?? 0; const [c, tok] = k.split(':'); return tok === '*' ? (t.caps.get(k) ?? t.caps.get('*') ?? 0) : tokenCap(t, c, tok); };
  // a key only one list names resolves in the other through its own precedence (a chain's default, then "*", then
  // refused), so a "*" only one list has becomes 0 here: the other list refuses what it does not match
  for (const k of new Set([...a.caps.keys(), ...b.caps.keys()])) caps.set(k, Math.min(resolve(a, k), resolve(b, k)));
  return { all: false, caps, errors: [] };
}
/** Whether cap list `b` is at least as strict as `a` for every chain and token (agenttemplates.js compareSetting). */
export function tokenCapsWithin(a, b) {
  if (b.all) return a.all;
  if (a.all) return true;
  const keys = new Set([...a.caps.keys(), ...b.caps.keys(), '*']);
  const chains = new Set([...keys].filter((k) => k !== '*').map((k) => k.split(':')[0]));
  const probe = [...keys].filter((k) => k !== '*' && !k.endsWith(':*')).map((k) => k.split(':'));
  for (const c of [...chains, '__other__']) probe.push([c, '0x__other__']);
  return probe.every(([c, tok]) => tokenCap(b, c, tok) <= tokenCap(a, c, tok));
}
/** Whether router list `b` allows no more than `a` (agenttemplates.js compareSetting). */
export function routersWithin(a, b) {
  if (a.all) return true;
  if (b.all) return false;
  for (const [addr, sb] of b.routers) {
    const sa = a.routers.get(addr);
    if (!sa) return false;
    if (sa.has('*')) continue;
    if (sb.has('*') || [...sb].some((c) => !sa.has(c))) return false;
  }
  return true;
}

/* ---------------- the owner state's part (review 1.14 F2, ownerstate.js) ---------------- */
// The four settings are part of the owner state as `limits.trading`, held only while one of them is set (an owner state
// anchored by an older version has no such field and reads as unset): { routers?, tokens?, maxLossPct?, dailyLossUsd? },
// each present only when set, the lists in their canonical text (formatRouters, formatTokenCaps). Unset is the loosest:
// setting one is a tightening, removing one a loosening, as for the circuit breaker.
// 1.15: `lossStop: 'reduce'` (LEEWAY_TRADE_LOSS_STOP=reduce-only) makes the daily loss stop a reduce-only stop. It is held
// only next to `dailyLossUsd` (without a daily loss limit there is no loss stop), and absent means a full stop, the
// stricter: going from a full loss stop to a reduce-only one is a loosening. An older version ignores the field (a full
// stop: stricter).
const TRADE_NAMES = { routers: 'LEEWAY_TRADE_ROUTERS', tokens: 'LEEWAY_TRADE_TOKEN_CAPS', maxLossPct: 'LEEWAY_TRADE_MAX_LOSS_PCT', dailyLossUsd: 'LEEWAY_TRADE_DAILY_LOSS_USD' };
const TRADE_MAX = { maxLossPct: 100, dailyLossUsd: 1e9 };
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
/** The owner state's form of trading settings `cfg` (loadTradingConfig's cfg): null when none is set. */
export function tradingStateOf(cfg) {
  if (!cfg) return null;
  const s = {};
  if (cfg.routers && !cfg.routers.all) s.routers = formatRouters(cfg.routers);
  if (cfg.tokens && !cfg.tokens.all) s.tokens = formatTokenCaps(cfg.tokens);
  if (cfg.maxLossPct != null) s.maxLossPct = cfg.maxLossPct;
  if (cfg.dailyLossUsd != null) s.dailyLossUsd = cfg.dailyLossUsd;
  if (cfg.dailyLossUsd != null && cfg.lossStop === 'reduce') s.lossStop = 'reduce';
  return Object.keys(s).length ? s : null;
}
/**
 * Why `t` (a record's `limits.trading`) is not a value Leeway writes, or null: anything but an object with at least one
 * known field, each a list that parses back to itself or a number from 0 (the strictest) to the setting's maximum. Unknown fields are allowed
 * (a later version's) and ignored here.
 */
export function tradingStateInvalid(t) {
  if (!isObj(t)) return 'not an object';
  if (!Object.keys(TRADE_NAMES).some((k) => k in t)) return 'no trading setting';
  if ('routers' in t) { if (typeof t.routers !== 'string') return 'routers'; const r = parseRouters(t.routers); if (r.all || r.errors.length || formatRouters(r) !== t.routers) return 'routers'; }
  if ('tokens' in t) { if (typeof t.tokens !== 'string') return 'tokens'; const c = parseTokenCaps(t.tokens); if (c.all || c.errors.length || formatTokenCaps(c) !== t.tokens) return 'tokens'; }
  for (const k of ['maxLossPct', 'dailyLossUsd']) if (k in t && !(typeof t[k] === 'number' && Number.isFinite(t[k]) && t[k] >= 0 && t[k] <= TRADE_MAX[k])) return k;
  if ('lossStop' in t && (t.lossStop !== 'reduce' || !('dailyLossUsd' in t))) return 'lossStop';
  return null;
}
/** The mode of the daily loss stop of trading state `t`: 'reduce' (a reduce-only stop) or 'full'. */
export const lossStopOf = (t) => (isObj(t) && t.lossStop === 'reduce' && numOf(t, 'dailyLossUsd') != null ? 'reduce' : 'full');
const routersOf = (t) => (isObj(t) && typeof t.routers === 'string' ? parseRouters(t.routers) : { all: true, routers: new Map(), errors: [] });
const tokensOf = (t) => (isObj(t) && typeof t.tokens === 'string' ? parseTokenCaps(t.tokens) : { all: true, caps: new Map(), errors: [] });
const numOf = (t, k) => (isObj(t) && typeof t[k] === 'number' && Number.isFinite(t[k]) ? t[k] : null);
/** How trading state `b` is looser than `a`, as sentences (empty when it is the same or stricter in every part). */
export function tradingLooser(a, b) {
  if (!isObj(a)) return [];
  const out = [];
  const ra = routersOf(a), rb = routersOf(b);
  if (!ra.all && !routersWithin(ra, rb)) out.push(`${TRADE_NAMES.routers} ${a.routers} -> ${rb.all ? 'unset' : formatRouters(rb)}`);
  const ta = tokensOf(a), tb = tokensOf(b);
  if (!ta.all && !tokenCapsWithin(ta, tb)) out.push(`${TRADE_NAMES.tokens} ${a.tokens} -> ${tb.all ? 'unset' : formatTokenCaps(tb)}`);
  for (const k of ['maxLossPct', 'dailyLossUsd']) { const x = numOf(a, k), y = numOf(b, k); if (x != null && (y == null || y > x)) out.push(`${TRADE_NAMES[k]} ${x} -> ${y ?? 'unset'}`); }
  // a full daily loss stop that becomes reduce-only (1.15): exits pass after the stop
  if (numOf(a, 'dailyLossUsd') != null && lossStopOf(a) === 'full' && lossStopOf(b) === 'reduce') out.push('LEEWAY_TRADE_LOSS_STOP full -> reduce-only');
  return out;
}
/** The stricter of trading states `a` and `b` in every part (null: none set), as the owner state holds it. */
export function tradingStricter(a, b) {
  const cfg = {
    routers: intersectRouters(routersOf(a), routersOf(b)),
    tokens: lowerTokenCaps(tokensOf(a), tokensOf(b)),
    maxLossPct: ((x, y) => (x == null ? y : y == null ? x : Math.min(x, y)))(numOf(a, 'maxLossPct'), numOf(b, 'maxLossPct')),
    dailyLossUsd: ((x, y) => (x == null ? y : y == null ? x : Math.min(x, y)))(numOf(a, 'dailyLossUsd'), numOf(b, 'dailyLossUsd')),
    // reduce-only only when every side with a daily loss limit has a reduce-only loss stop
    lossStop: [a, b].filter((t) => numOf(t, 'dailyLossUsd') != null).every((t) => lossStopOf(t) === 'reduce') ? 'reduce' : 'full',
  };
  return tradingStateOf(cfg);
}
/** The engine's settings (loadTradingConfig's cfg shape) for owner state form `t`. */
export function tradingCfgOf(t) {
  const cfg = { routers: routersOf(t), tokens: tokensOf(t), maxLossPct: numOf(t, 'maxLossPct'), dailyLossUsd: numOf(t, 'dailyLossUsd'), lossStop: lossStopOf(t) };
  cfg.active = !cfg.routers.all || !cfg.tokens.all || cfg.maxLossPct != null || cfg.dailyLossUsd != null;
  return cfg;
}
