// GENERATED from extension/lib/lookalike-core.js by `npm run sync-site`. Do not edit here.
// GENERATED from server/src/lookalike-core.js by extension/scripts/sync-core.mjs. Do not edit here.
// Address poisoning (look-alike recipients): the rule, shared by the MCP server and the Leeway Firewall (policy.js) and
// by Leeway Guard (extension/lib/poison.js gets a GENERATED copy of this file from extension/scripts/sync-core.mjs).
// Scammers send dust or zero-value transfers from vanity addresses that share the first and last hex characters with
// an address the victim really uses, hoping the next payment copies the fake one from the history. An address that
// matches a known counterparty on the first `prefix` and last `suffix` hex characters, but is a different address, is
// a look-alike. Case never matters (EIP-55 checksums are only case).
// Pure: no Node or browser APIs, no network, no state outside the index objects it returns.

/** Hex characters compared right after `0x` (Leeway Guard's rule since 0.2). */
export const LOOKALIKE_PREFIX = 4;
/** Hex characters compared at the end. */
export const LOOKALIKE_SUFFIX = 4;
/**
 * Bounds for a configured prefix or suffix (server: LEEWAY_LOOKALIKE_PREFIX / LEEWAY_LOOKALIKE_SUFFIX). Fewer than 3
 * would flag ordinary addresses too often (2+2 hex characters is 1 in 65,536 per known address); more than 6 would only
 * miss poisoners, since one who grinds 5+5 characters also matches 4+4. A lower value is the stricter one.
 */
export const LOOKALIKE_MIN_CHARS = 3;
export const LOOKALIKE_MAX_CHARS = 6;

const ADDR = /^0x[0-9a-f]{40}$/;
const ZERO = '0x' + '0'.repeat(40);

/** Lower-case 0x address, or null (not an address, or the zero address). */
export function normAddress(a) {
  const s = String(a ?? '').trim().toLowerCase();
  return ADDR.test(s) && s !== ZERO ? s : null;
}

/** The characters a look-alike must share: `<first prefix hex>…<last suffix hex>`. `a` is a normalised address. */
export const lookalikeKey = (a, prefix = LOOKALIKE_PREFIX, suffix = LOOKALIKE_SUFFIX) => `${a.slice(2, 2 + prefix)}…${a.slice(42 - suffix)}`;

/** True when `a` and `b` are different addresses with the same first `prefix` and last `suffix` hex characters. */
export function sameShape(a, b, prefix = LOOKALIKE_PREFIX, suffix = LOOKALIKE_SUFFIX) {
  const x = normAddress(a), y = normAddress(b);
  return Boolean(x && y && x !== y && lookalikeKey(x, prefix, suffix) === lookalikeKey(y, prefix, suffix));
}

/** `0x1234…<first differing chars>…abcd`, so two look-alikes visibly differ. */
export function showDiff(a, b) {
  a = String(a ?? '').toLowerCase(); b = String(b ?? '').toLowerCase();
  let i = 2;
  while (i < 42 && a[i] === b[i]) i++;
  const at = Math.min(Math.max(i, 6), 32);
  return `${a.slice(0, 6)}…${a.slice(at, at + 6)}…${a.slice(-4)}`;
}

/** Validates a prefix or suffix length; returns the error text, or null. */
export function lookalikeCharsError(n) {
  return Number.isInteger(n) && n >= LOOKALIKE_MIN_CHARS && n <= LOOKALIKE_MAX_CHARS ? null : `expected a whole number from ${LOOKALIKE_MIN_CHARS} up to ${LOOKALIKE_MAX_CHARS}`;
}

/**
 * An index of known addresses for O(1) checks, whatever its size: a set of the addresses and a map from the look-alike
 * key to the addresses that have it (almost always one).
 *   add(a)   remembers an address (false if invalid or already known)
 *   has(a)   the address itself is known
 *   match(a) the known address `a` imitates, or null (also null when `a` itself is known, or is not an address)
 */
export function lookalikeIndex({ prefix = LOOKALIKE_PREFIX, suffix = LOOKALIKE_SUFFIX } = {}) {
  for (const [name, n] of [['prefix', prefix], ['suffix', suffix]]) {
    const why = lookalikeCharsError(n);
    if (why) throw new RangeError(`look-alike ${name} ${n}: ${why}`);
  }
  const known = new Set(), byKey = new Map();
  return {
    prefix, suffix,
    get size() { return known.size; },
    add(a) {
      const x = normAddress(a);
      if (!x || known.has(x)) return false;
      known.add(x);
      const k = lookalikeKey(x, prefix, suffix), bucket = byKey.get(k);
      if (bucket) bucket.push(x); else byKey.set(k, [x]);
      return true;
    },
    has(a) { const x = normAddress(a); return Boolean(x && known.has(x)); },
    match(a) {
      const x = normAddress(a);
      if (!x || known.has(x)) return null;
      return byKey.get(lookalikeKey(x, prefix, suffix))?.[0] ?? null;
    },
  };
}

/**
 * Checks `target` against several indexes ([{ index, source }], same prefix and suffix): null when it is not an address
 * or is known in any of them (an exact known address is never a look-alike, whichever list knows it), else the first
 * known address it imitates as { address, source }, or null.
 */
export function findLookalike(sources, target) {
  const t = normAddress(target);
  if (!t || sources.some((s) => s.index.has(t))) return null;
  for (const s of sources) {
    const m = s.index.match(t);
    if (m) return { address: m, source: s.source };
  }
  return null;
}
