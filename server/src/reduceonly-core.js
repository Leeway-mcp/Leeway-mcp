// Reduce-only stop (1.15, docs/STOP.md "Reduce-only stop"): the setting formats and the exit verdict, with no imports, so
// the config file merge (configfile.js, which runs before the chain tables load), the owner state (ownerstate.js) and the
// engine (reduceonly.js) read them the same way.
//
// LEEWAY_REDUCE_EXITS: the owner's exit list, comma separated, one entry per contract and selector:
//   [kind:]chain:0xcontract#0xselector[@w.w...]
//   kind  exit (default): something priced comes back to the wallet and no base asset leaves it; a token that is not a
//         base asset arrives only for one that leaves when LEEWAY_TRADE_DAILY_LOSS_USD is set (the rotation counts into it)
//         swap: every asset that leaves is not a base asset, every asset that arrives is one (moves toward the base set)
//         repay: assets only leave (to repay a debt); at least one @word is required (onBehalf / owner = the wallet)
//   @w    calldata word indexes (0-based, after the selector) that must equal the sending wallet (a receiver, an owner,
//         an onBehalfOf argument), separated by dots. An exit entry names them, or says @none: the method takes no
//         receiver (what it pays goes to the caller). A position held inside a protocol leaves no wallet leg when it is
//         closed, so its receiver is what binds where its value goes
//   @none also refuses a call whose calldata has a word that reads as an address other than the wallet (best effort, see
//         addressWord). @none!i.j: words i and j are not receivers (an asset or market address, a price limit) and are not
//         read so. The stricter of two lists can carry both: @2.none (word 2 is the wallet, and no other word names an
//         address), written that way
// Unset or `none`: no exit, so a reduce-only stop lets only revokes through (as a full stop does).
// LEEWAY_REDUCE_BASE: the assets an exit moves toward, `chain:0xtoken` or `chain:native`, comma separated. Unset: the
// chain's known stablecoins (reduceonly.js defaultBase).
const lc = (s) => String(s ?? '').toLowerCase();
const ADDR = /^0x[0-9a-f]{40}$/;
const SEL = /^0x[0-9a-f]{8}$/;
const CHAIN = /^[a-z0-9-]{1,32}$/;
const KINDS = ['exit', 'swap', 'repay'];
const MAX_ENTRIES = 128;
const MAX_WORD = 31;

/**
 * LEEWAY_REDUCE_EXITS: { set: false } when unset, else { set: true, entries: Map key -> {kind, chain, to, sel, words} }
 * (key `kind|chain|to|sel`; `none` or an empty result: no entry). `errors` lists malformed entries.
 */
export function parseExits(v, { chains = null } = {}) {
  const errors = [], entries = new Map();
  const s = String(v ?? '').trim();
  if (!s) return { set: false, entries, errors };
  if (lc(s) === 'none') return { set: true, entries, errors };
  const parts = s.split(',').map((x) => x.trim()).filter(Boolean);
  if (parts.length > MAX_ENTRIES) errors.push(`LEEWAY_REDUCE_EXITS has ${parts.length} entries: at most ${MAX_ENTRIES}`);
  for (const p of parts.slice(0, MAX_ENTRIES)) {
    const bad = (why) => errors.push(`LEEWAY_REDUCE_EXITS entry "${p.slice(0, 120)}" is invalid: ${why}`);
    const bits = lc(p).split(':');
    let kind = 'exit';
    if (bits.length === 3) { kind = bits.shift(); if (!KINDS.includes(kind)) { bad(`unknown kind "${kind}" (exit, swap or repay)`); continue; } }
    if (bits.length !== 2) { bad('expected [exit|swap|repay:]chain:0xcontract#0xselector[@word.word]'); continue; }
    const [chain, rest] = bits;
    const m = /^(0x[0-9a-f]{40})#(0x[0-9a-f]{8})(?:@((?:none|[0-9]{1,2})(?:\.(?:none|[0-9]{1,2}))*)(?:!([0-9]{1,2}(?:\.[0-9]{1,2})*))?)?$/.exec(rest);
    if (!CHAIN.test(chain) || !m) { bad('expected [exit|swap|repay:]chain:0xcontract#0xselector[@word.word] (a chain name, a contract address, a 4-byte selector, word indexes after @)'); continue; }
    if (chains && !chains.includes(chain)) { bad(`unknown chain "${chain}"`); continue; }
    const toks = m[3] ? m[3].split('.') : [];
    const none = toks.includes('none');
    const words = [...new Set(toks.filter((t) => t !== 'none').map(Number))].sort(numSort);
    const skip = m[4] ? [...new Set(m[4].split('.').map(Number))].sort(numSort) : [];
    if (words.some((w) => w > MAX_WORD) || skip.some((w) => w > MAX_WORD)) { bad(`a word index is above ${MAX_WORD}`); continue; }
    if (skip.length && !none) { bad('!words go with @none only: they are the words the @none address check does not read'); continue; }
    if (skip.some((w) => words.includes(w))) { bad('a word is both the wallet (@w) and not a receiver (!w)'); continue; }
    if (none && kind !== 'exit') { bad('@none is for an exit entry'); continue; }
    if (kind === 'repay' && !words.length) { bad('a repay entry must name the word that is the wallet (@w: onBehalfOf or owner), or anyone\'s debt could be repaid'); continue; }
    if (kind === 'exit' && !words.length && !none) { bad('an exit entry must name the word that is the wallet (@w: the receiver, owner or onBehalfOf argument), or say @none when the method takes no receiver: a position closed inside a protocol leaves the wallet nothing to measure, so without it what it pays could go to anyone'); continue; }
    if (kind === 'swap' && none) { bad('@none is for an exit entry (a swap is bounded by what leaves the wallet; name @w words or nothing)'); continue; }
    const key = `${kind}|${chain}|${m[1]}|${m[2]}`;
    const prev = entries.get(key);
    // the same entry twice: the stricter (every self word of both, the @none check of either)
    const ent = { kind, chain, to: m[1], sel: m[2], words, ...(none && { none: true }), ...(none && skip.length && { skip }) };
    entries.set(key, prev ? stricterEntry(prev, ent) : ent);
  }
  return { set: true, entries, errors };
}
const specText = (e) => { const t = [...e.words.map(String), ...(e.none ? ['none'] : [])]; return t.length ? `@${t.join('.')}${e.none && e.skip?.length ? `!${e.skip.join('.')}` : ''}` : ''; };
const entryText = (e) => `${e.kind === 'exit' ? '' : `${e.kind}:`}${e.chain}:${e.to}#${e.sel}${specText(e)}`;
const numSort = (a, b) => a - b;
// the stricter of two entries for the same call (review 3, R3-L1): every self word of both; @none when either has it (the
// address check stays), with only the words both exempt from it
function stricterEntry(x, y) {
  const words = [...new Set([...x.words, ...y.words])].sort(numSort);
  const none = Boolean(x.none || y.none);
  const skip = !none ? [] : x.none && y.none ? (x.skip ?? []).filter((w) => (y.skip ?? []).includes(w)) : [...((x.none ? x.skip : y.skip) ?? [])];
  const { none: _n, skip: _s, ...rest } = x;
  return { ...rest, words, ...(none && { none: true }), ...(none && skip.length && { skip: [...new Set(skip)].sort(numSort) }) };
}
/** The canonical text of an exit list (sorted, lower case); '' for unset, 'none' for an empty one. */
export function formatExits(x) {
  if (!x?.set) return '';
  const out = [...x.entries.values()].map(entryText).sort();
  return out.length ? out.join(',') : 'none';
}
/**
 * The stricter of two exit lists (env ∩ config file, the owner state): an entry both have, with the self words of both.
 * Unset means no exit (the strictest), so unset on either side is unset.
 */
export function intersectExits(a, b) {
  if (!a?.set || !b?.set) return { set: false, entries: new Map(), errors: [] };
  const entries = new Map();
  for (const [k, x] of a.entries) {
    const y = b.entries.get(k);
    if (y) entries.set(k, stricterEntry(x, y));
  }
  return { set: true, entries, errors: [] };
}
/**
 * Whether exit list `b` lets nothing through that `a` does not: each of its entries is one of `a`'s with at least its self
 * words, and with its @none check when `a`'s has one (exempting no word `a`'s does not).
 */
export function exitsWithin(a, b) {
  if (!b?.set || !b.entries.size) return true;
  if (!a?.set) return false;
  for (const [k, y] of b.entries) {
    const x = a.entries.get(k);
    if (!x || !x.words.every((w) => y.words.includes(w))) return false;
    if (x.none && !(y.none && (y.skip ?? []).every((w) => (x.skip ?? []).includes(w)))) return false;
  }
  return true;
}

/** LEEWAY_REDUCE_BASE: { set: false } when unset (the default stablecoins), else { set: true, assets: Set('chain:0xtoken' | 'chain:native') }. */
export function parseBase(v, { chains = null } = {}) {
  const errors = [], assets = new Set();
  const s = String(v ?? '').trim();
  if (!s) return { set: false, assets, errors };
  if (lc(s) === 'none') return { set: true, assets, errors };
  const parts = s.split(',').map((x) => lc(x).trim()).filter(Boolean);
  if (parts.length > MAX_ENTRIES) errors.push(`LEEWAY_REDUCE_BASE has ${parts.length} entries: at most ${MAX_ENTRIES}`);
  for (const p of parts.slice(0, MAX_ENTRIES)) {
    const i = p.indexOf(':');
    const chain = p.slice(0, i), token = p.slice(i + 1);
    if (i <= 0 || !CHAIN.test(chain) || !(token === 'native' || ADDR.test(token))) { errors.push(`LEEWAY_REDUCE_BASE entry "${p.slice(0, 120)}" is invalid: expected chain:0xtoken or chain:native`); continue; }
    if (chains && !chains.includes(chain)) { errors.push(`LEEWAY_REDUCE_BASE entry "${p.slice(0, 120)}" is invalid: unknown chain "${chain}"`); continue; }
    assets.add(`${chain}:${token}`);
  }
  return { set: true, assets, errors };
}
export const formatBase = (b) => (!b?.set ? '' : b.assets.size ? [...b.assets].sort().join(',') : 'none');

/* ---------------- the owner state's part (ownerstate.js `limits.reduce`) ---------------- */
// { exits?, base? }: each present only when set, in its canonical text. Held only while one is set. Unlike the trading
// limits, an unset exit list is the STRICTEST (no exit), so setting entries is a loosening. The base set has no stricter
// direction (a larger one lets more swaps in, a smaller one lets more assets leave), so ANY change of the base assets is
// held like a loosening, and the stricter of two states keeps the first one's base (the anchored one, the bound). What
// protects value is not the base but the exit rules themselves: value back to the wallet, the loss bound, self words.
const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
/** The owner state form of reduce settings `cfg` ({exits, base}: parseExits / parseBase results): null when neither is set. */
export function reduceStateOf(cfg) {
  if (!cfg) return null;
  const s = {};
  if (cfg.exits?.set) s.exits = formatExits(cfg.exits);
  if (cfg.base?.set) s.base = formatBase(cfg.base);
  return Object.keys(s).length ? s : null;
}
/** Why `t` (a record's `limits.reduce`) is not a value Leeway writes, or null. Unknown fields are allowed and ignored. */
export function reduceStateInvalid(t) {
  if (!isObj(t)) return 'not an object';
  if (!('exits' in t) && !('base' in t)) return 'no reduce-only setting';
  if ('exits' in t) { if (typeof t.exits !== 'string') return 'exits'; const x = parseExits(t.exits); if (!x.set || x.errors.length || formatExits(x) !== t.exits) return 'exits'; }
  if ('base' in t) { if (typeof t.base !== 'string') return 'base'; const b = parseBase(t.base); if (!b.set || b.errors.length || formatBase(b) !== t.base) return 'base'; }
  return null;
}
export const exitsOf = (t) => (isObj(t) && typeof t.exits === 'string' ? parseExits(t.exits) : { set: false, entries: new Map(), errors: [] });
export const baseOf = (t) => (isObj(t) && typeof t.base === 'string' ? parseBase(t.base) : { set: false, assets: new Set(), errors: [] });
/**
 * How reduce state `b` is looser than `a`, as sentences. `defaults(chain)`: the default base assets of a chain (a Set of
 * 'chain:token'), for an unset base; `chains`: the chains to resolve an unset base over.
 */
export function reduceLooser(a, b, { defaults = () => new Set(), chains = [] } = {}) {
  const out = [];
  const xa = exitsOf(a), xb = exitsOf(b);
  if (!exitsWithin(xa, xb)) out.push(`LEEWAY_REDUCE_EXITS ${formatExits(xa) || 'unset'} -> ${formatExits(xb)}`);
  const ba = baseOf(a), bb = baseOf(b);
  if (!sameBase(ba, bb, { defaults, chains })) out.push(`LEEWAY_REDUCE_BASE ${formatBase(ba) || 'default'} -> ${formatBase(bb) || 'default'}`);
  return out;
}
const resolvedBase = (x, { defaults, chains }) => (x.set ? x.assets : new Set(chains.flatMap((c) => [...defaults(c)])));
function sameBase(ba, bb, opts) {
  const ra = resolvedBase(ba, opts), rb = resolvedBase(bb, opts);
  return ra.size === rb.size && [...ra].every((k) => rb.has(k));
}
/** The stricter of reduce states `a` and `b` (null: none set): the exits both have, and `a`'s base unless both name the same assets. */
export function reduceStricter(a, b, { defaults = () => new Set(), chains = [] } = {}) {
  const exits = intersectExits(exitsOf(a), exitsOf(b));
  const ba = baseOf(a), bb = baseOf(b);
  // the same assets: as `b` writes them; different: `a`'s (see above)
  const base = sameBase(ba, bb, { defaults, chains }) ? bb : ba;
  // an exit list neither side set stays unset (no exit), not "none": the same thing, written as the state had it
  return reduceStateOf({ exits: exits.set ? exits : null, base });
}

/* ---------------- the exit verdict ---------------- */
const word = (d, i) => d.slice(10 + i * 64, 10 + i * 64 + 64);
// the first word of calldata `d` (after the selector) that reads as an address other than `self`, or null: 12 zero bytes,
// then 20 bytes of at least 2^100 (review 3, R3-L2: an amount, an id or a flag is below that, and an address that low takes
// some 2^60 tries to find; a word of `skip`, which the owner's entry says is not a receiver, is not read).
// Best effort, not a parser: calldata carries no types, so an address packed with other data in one word or inside a
// `bytes` argument is not seen, and a large number that is not an address (a price limit) reads as one; the owner lists
// such a word with !w. What binds where an exit pays is the traced transfers (named receivers) and the @w words
const ADDR_MIN = 1n << 100n;
function addressWord(d, self, skip = []) {
  for (let i = 0; 10 + i * 64 + 64 <= d.length; i++) {
    if (skip.includes(i)) continue;
    const x = word(d, i);
    if (!/^0{24}[0-9a-f]{40}$/.test(x)) continue;
    const a = `0x${x.slice(24)}`;
    if (a === self || BigInt(a) < ADDR_MIN) continue;
    return a;
  }
  return null;
}
const isSelfWord = (w, self) => /^0{24}[0-9a-f]{40}$/.test(w) && `0x${w.slice(24)}` === self;
/** The default loss bound of an exit when LEEWAY_TRADE_MAX_LOSS_PCT is unset (percent of what leaves the wallet). */
export const EXIT_MAX_LOSS_PCT_DEFAULT = 3;

/**
 * Whether the transaction `facts` (trading.js tradeFacts: calls, legs, granted, incomplete) is an exit the owner's list
 * allows while a reduce-only stop is in force. `exits`: parseExits result; `isBase(chain, token)`: a base asset;
 * `from`: the sending wallet; `maxLossPct`: the loss bound (null: EXIT_MAX_LOSS_PCT_DEFAULT); `isRevoke(call)`: a revoke
 * the stop lets through anyway. Returns { ok: true, kind, entries, inUsd, outUsd, lossUsd } or { ok: false, why }.
 * Fails closed: an unknown value is a refusal.
 */
export function exitVerdict(facts, { exits, isBase, from, maxLossPct = null, isRevoke = () => false, rotationCap = false }) {
  const no = (why) => ({ ok: false, why: `reduce-only stop: ${why}` });
  if (!facts || !Array.isArray(facts.calls) || !facts.calls.length) return no('nothing to check');
  if (!exits?.set || !exits.entries.size) return no('the owner set no exit list (LEEWAY_REDUCE_EXITS), so only revokes pass');
  const self = lc(from);
  if (!ADDR.test(self)) return no('the sending wallet is not known');
  const chain = lc(facts.chain);
  const kinds = new Set(), hit = [];
  for (const c of facts.calls) {
    if (isRevoke(c)) continue;
    const d = lc(c.data || '0x');
    if (d.length < 10 || !SEL.test(d.slice(0, 10))) return no(`a call to ${c.to} carries no method: not an exit`);
    const sel = d.slice(0, 10);
    const e = [...exits.entries.values()].find((x) => x.chain === chain && x.to === lc(c.to) && x.sel === sel);
    if (!e) return no(`${c.to}#${sel} on ${chain} is not on the owner's exit list (LEEWAY_REDUCE_EXITS)`);
    for (const w of e.words) if (!isSelfWord(word(d, w), self)) return no(`word ${w} of the call to ${c.to}#${sel} is not the wallet ${self}: an exit pays only the wallet`);
    // @none (review 2, R2-L2): the method takes no receiver, so a word that reads as an address other than the wallet is a
    // receiver the owner's entry did not expect (a protocol can credit it inside, with no transfer to trace): refused
    if (e.none) { const a = addressWord(d, self, e.skip ?? []); if (a) return no(`the call to ${c.to}#${sel} is listed @none (no receiver), but its calldata names ${a}, an address that is not the wallet ${self}: list the receiver word as @w (or, when that word is an asset or market and not a receiver, as !w after @none), or the exit pays someone else`); }
    if (c.valued && e.kind !== 'swap') return no(`the call to ${c.to}#${sel} carries native value: only a swap exit may sell native`);
    kinds.add(e.kind); hit.push(entryText(e));
  }
  if (!kinds.size) return no('only revokes: the stop lets them through as it is');
  if (kinds.size > 1) return no(`the transaction mixes exit kinds (${[...kinds].join(', ')}): send each kind on its own`);
  const kind = [...kinds][0];
  if (facts.incomplete) return no('the simulation did not measure every balance this transaction moves, so it cannot be shown to be an exit');
  if (Array.isArray(facts.granted) && facts.granted.length) return no('the transaction grants an allowance, operator or authority: an exit grants nothing');
  // value an address the calls name receives, other than the wallet (simulateTx named_receivers): an exit or a repay pays
  // only the wallet, whatever the receiver words say
  if (kind !== 'swap' && Array.isArray(facts.namedReceivers) && facts.namedReceivers.length) return no(`value goes to ${facts.namedReceivers.slice(0, 3).join(', ')}, an address the transaction names that is not the wallet ${self}: an exit pays only the wallet`);
  const legs = Array.isArray(facts.legs) ? facts.legs : [];
  if (legs.some((l) => l.usd == null)) return no(`${[...new Set(legs.filter((l) => l.usd == null).map((l) => l.symbol))].join(', ')} could not be priced, so the value that comes back is unknown`);
  const inUsd = legs.filter((l) => l.direction === 'in').reduce((a, l) => a + l.usd, 0);
  const outUsd = legs.filter((l) => l.direction === 'out').reduce((a, l) => a + l.usd, 0);
  const lossUsd = Math.max(0, outUsd - inUsd);
  const pct = maxLossPct == null ? EXIT_MAX_LOSS_PCT_DEFAULT : Number(maxLossPct);
  const money = (n) => `$${(Math.round(n * 100) / 100).toFixed(2)}`;
  const base = (l) => isBase(chain, l.token);
  if (kind === 'repay') {
    if (legs.some((l) => l.direction === 'in')) return no('a repay exit receives nothing; this one receives assets (list it as exit or swap)');
    if (!legs.some((l) => l.direction === 'out')) return no('the repay moves nothing');
  } else {
    if (!(inUsd > 0)) return no('nothing priced comes back to the wallet: an exit returns value');
    if (kind === 'exit' && legs.some((l) => l.direction === 'out' && base(l))) return no(`a base asset (${legs.filter((l) => l.direction === 'out' && base(l)).map((l) => l.symbol).join(', ')}) leaves the wallet: that opens exposure, not an exit`);
    // nothing leaves the wallet: the value comes from a position the protocol holds, which no wallet leg measures, so
    // where it goes must be traced (named_receivers above) as well as bound by the receiver words
    if (kind === 'exit' && !legs.some((l) => l.direction === 'out') && facts.traced !== true) return no('nothing leaves the wallet and the simulation did not trace every transfer, so where the closed position pays out is unknown');
    // a token that is not a base asset arriving for one that leaves is a rotation, not a step toward the base set: only
    // with a daily loss cap, which it then counts into (rotationCap; L1)
    if (kind === 'exit' && legs.some((l) => l.direction === 'out') && legs.some((l) => l.direction === 'in' && !base(l)) && !rotationCap) return no(`${legs.filter((l) => l.direction === 'in' && !base(l)).map((l) => l.symbol).join(', ')} arrives for ${legs.filter((l) => l.direction === 'out').map((l) => l.symbol).join(', ')}: an exit that turns one token into another that is not a base asset (LEEWAY_REDUCE_BASE) is a rotation. List the call as a swap (it then must end in a base asset), add the token to LEEWAY_REDUCE_BASE, or set LEEWAY_TRADE_DAILY_LOSS_USD (a rotation then counts into it)`);
    if (kind === 'swap') {
      const outBase = legs.filter((l) => l.direction === 'out' && base(l)), inOther = legs.filter((l) => l.direction === 'in' && !base(l));
      if (outBase.length) return no(`the swap sells a base asset (${outBase.map((l) => l.symbol).join(', ')}): a swap exit only sells into the base assets`);
      if (inOther.length) return no(`the swap buys ${inOther.map((l) => l.symbol).join(', ')}, not a base asset (LEEWAY_REDUCE_BASE)`);
    }
    if (outUsd > 0 && lossUsd > (outUsd * pct) / 100 + 1e-9) return no(`it gives ${money(outUsd)} and gets back ${money(inUsd)}, a loss of ${money(lossUsd)} (${((lossUsd / outUsd) * 100).toFixed(2)}%), above the ${pct}% an exit may lose`);
  }
  const rotation = kind === 'exit' && legs.some((l) => l.direction === 'out') && legs.some((l) => l.direction === 'in' && !base(l));
  return { ok: true, kind, entries: hit, inUsd, outUsd, lossUsd, ...(rotation && { rotation: true }) };
}
