// The ledger's entry hash (policy.js hashOf): SHA-256 of the canonical JSON of every field but `hash` (keys sorted, no
// whitespace; arrays as JSON.stringify writes them). The same bytes as the original one-liner
//   ({ hash, ...rest }) => createHash('sha256').update(canonical(rest)).digest('hex')
// for every value (test/ledger-scale.js compares both on generated and edge-case entries), only faster: the top-level
// copy without `hash` is not made, the string is built without intermediate arrays, and the one-shot crypto.hash
// (Node 20.12 / 21.7 and later) is used where it exists. Hashing was about half the start-up cost of a large ledger
// (docs/LEDGER-SCALE.md). No dependency on policy.js (ledgersegments.js uses it too).
import crypto from 'node:crypto';

/** Canonical JSON: object keys sorted, no whitespace; arrays and other values as JSON.stringify writes them. */
export function canonicalJson(v) {
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const ks = Object.keys(v).sort();
    let s = '{';
    for (let i = 0; i < ks.length; i++) {
      if (i) s += ',';
      s += JSON.stringify(ks[i]) + ':' + canonicalJson(v[ks[i]]);
    }
    return s + '}';
  }
  return JSON.stringify(v);
}

// canonicalJson of `v` without its own `hash` key (what `{ hash, ...rest }` leaves: every other own enumerable key)
function canonicalWithoutHash(v) {
  if (!(v && typeof v === 'object' && !Array.isArray(v))) { const { hash, ...rest } = v; return canonicalJson(rest); } // eslint-disable-line no-unused-vars -- as the original (throws on null)
  const ks = Object.keys(v).sort();
  let s = '{', first = true;
  for (let i = 0; i < ks.length; i++) {
    if (ks[i] === 'hash') continue;
    if (!first) s += ',';
    first = false;
    s += JSON.stringify(ks[i]) + ':' + canonicalJson(v[ks[i]]);
  }
  return s + '}';
}

const oneShot = typeof crypto.hash === 'function';
/** SHA-256 hex of a string (UTF-8). */
export const sha256Hex = oneShot ? (s) => crypto.hash('sha256', s, 'hex') : (s) => crypto.createHash('sha256').update(s).digest('hex');

/** The chain hash of ledger entry `e`. */
export const entryHash = (e) => sha256Hex(canonicalWithoutHash(e));

// The per-line checks of policy.js (lineProblem, ingest) that do not depend on the line before: kept here so the parallel
// verifier (ledgerverify.js) applies exactly the same ones. See policy.js for why each exists.
/** An amount Leeway never writes: a spend's valueUsd below 0 or not finite, or any other non-finite usd. */
export const badAmount = (e) => (typeof e.valueUsd === 'number' && !(Number.isFinite(e.valueUsd) && e.valueUsd >= 0)) || (typeof e.usd === 'number' && !Number.isFinite(e.usd));
/** The line is exactly what JSON.stringify wrote for the entry (a trailing CR tolerated), with no bad amount. */
export const canonicalLine = (e, line) => JSON.stringify(e) === line.trim() && !badAmount(e);
/** The longest ledger line read (characters of a complete line). */
export const MAX_LINE = 1 << 20;
export const overlong = (line) => line.length > MAX_LINE;
