// GENERATED from extension/lib/wrappers.js by `npm run sync-site`. Do not edit here.
// Wrapped calls in Leeway Guard: the inner calls of Multicall3 (aggregate, tryAggregate, aggregate3, aggregate3Value,
// blockAndAggregate, tryBlockAndAggregate), Safe execTransaction and the Safe multiSend payload, so the overlay and the
// popup can list them and background.js can run every per-call check (decoding, allowance rules, NFT approvals,
// look-alike addresses, the sanctions row marker) on each one. Sanctions screening itself is not repeated here: the
// server's screening core (lib/sanctions-core.js) already scans the whole calldata at every byte offset, wrappers
// included, before anything is decoded.
// Bounded: at most MAX_DEPTH levels of wrappers and MAX_INNER inner calls per request. Anything malformed, deeper or
// longer than that is reported in `problems`; the caller turns a problem into "review carefully", never into safe.
// Pure: no browser APIs, no network. Every selector is checked against keccak-256 of its signature in
// test/wrapped.test.mjs.

export const MAX_DEPTH = 3;   // inner calls up to three wrappers deep (a Safe inside a Multicall3 inside a Multicall3)
export const MAX_INNER = 25;  // inner calls per request, over every wrapper (the same bound as a wallet_sendCalls batch)
export const MAX_CALLDATA_BYTES = 1_000_000; // wrapper calldata larger than this (no node relays it) is not decoded

/** Wrapper selectors -> [name, layout]. */
export const WRAPPERS = {
  '0x82ad56cb': ['Multicall3 aggregate3', 'aggregate3'],            // aggregate3((address,bool,bytes)[])
  '0x252dba42': ['Multicall3 aggregate', 'aggregate'],              // aggregate((address,bytes)[])
  '0xbce38bd7': ['Multicall3 tryAggregate', 'tryAggregate'],        // tryAggregate(bool,(address,bytes)[])
  '0x174dea71': ['Multicall3 aggregate3Value', 'aggregate3Value'],  // aggregate3Value((address,bool,uint256,bytes)[])
  '0xc3077fa9': ['Multicall3 blockAndAggregate', 'aggregate'],      // blockAndAggregate((address,bytes)[])
  '0x399542e9': ['Multicall3 tryBlockAndAggregate', 'tryAggregate'], // tryBlockAndAggregate(bool,(address,bytes)[])
  '0x6a761202': ['Safe execTransaction', 'safe'],                   // execTransaction(address,uint256,bytes,uint8,uint256,uint256,uint256,address,address,bytes)
  '0x8d80ff0a': ['Safe multiSend', 'multiSend'],                    // multiSend(bytes): packed (uint8 op, address to, uint256 value, uint256 len, bytes data)
};
// Safe MultiSendCallOnly deployments (the same set as MULTISEND_CALL_ONLY in lib/onchain.js): a delegatecall into one of
// them is how a Safe batches plain calls. A delegatecall anywhere else runs foreign code with the Safe's own storage.
export const MULTISEND_CALL_ONLY = new Set(['0x40a2accbd92bca938b02010e17a5b8929b49130d', '0xa1dabef33b3b82c7814b6d82a79e50f4ac44102b', '0x9641d764fc13c8b624c04430c7356c1c7c8102e2', '0xa83c336b20401af773b6219ba5027174338d1836']);
// Safe 1.5.0 MultiSendCallOnly: the only deployment that runs an entry with to = 0x0 against address(this) (the Safe
// that delegatecalled it). Every other deployment sends such an entry to address(0).
export const MULTISEND_150 = '0xa83c336b20401af773b6219ba5027174338d1836';
// Multicall3 is deployed at this address on every chain. The same selectors on any other contract are only shaped like
// Multicall3: they are labelled with that address, "aggregate3-shaped call on 0xabcd…1234", never "Multicall3".
export const MULTICALL3 = '0xca11bde05977b3631167028862be2a173976ca11';

const lc = (s) => String(s ?? '').toLowerCase();
const short = (a) => (a && a.length > 14 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a || '?');
const ZERO = '0x' + '0'.repeat(40);
// a plain character class (no repeated group, so no recursion on megabytes of calldata) plus an even-length check
export const isHex = (s) => /^0x[0-9a-f]*$/i.test(s) && s.length % 2 === 0;
const big = (v) => { try { return BigInt(v ?? 0); } catch { return 0n; } };

/** Thrown by the reader below. lib/router.js reuses both (same bounds, same conventions). */
export class Malformed extends Error {}
const bad = (why) => { throw new Malformed(why); };

/** A bounds-checked reader over ABI-encoded arguments (hex without 0x, after the selector). Throws Malformed. */
export function reader(hex) {
  const size = hex.length / 2;
  const word = (pos) => { if (!Number.isInteger(pos) || pos < 0 || pos + 32 > size) bad('truncated arguments'); return hex.slice(pos * 2, pos * 2 + 64); };
  const small = (pos) => { const w = word(pos); if (!/^0{48}/.test(w)) bad('an offset or length out of range'); return Number(BigInt('0x' + w)); };
  return {
    size,
    small,
    uint: (pos) => BigInt('0x' + word(pos)),
    addr: (pos) => { const w = word(pos); if (!/^0{24}/.test(w)) bad('an address with dirty upper bits'); return '0x' + w.slice(24); },
    bool: (pos) => { const w = word(pos); if (!/^0{63}[01]$/.test(w)) bad('a bool that is not 0 or 1'); return w.endsWith('1'); },
    /** bytes whose offset (relative to `base`) sits at `pos` */
    bytes: (base, pos) => {
      const at = base + small(pos);
      const len = small(at);
      if (at + 32 + len > size) bad('bytes past the end of the calldata');
      return '0x' + hex.slice((at + 32) * 2, (at + 32 + len) * 2);
    },
  };
}

/**
 * A dynamic tuple array at argument `index`: `fields(r, at)` reads one element whose head starts at byte `at`.
 * Takes at most `room` elements; `more` says how many were left out.
 */
function tupleArray(r, index, room, fields) {
  const head = r.small(index * 32);
  const count = r.small(head);
  if (head + 32 + count * 32 > r.size) bad('an array longer than the calldata');
  const out = [];
  for (let i = 0; i < Math.min(count, room); i++) out.push(fields(r, head + 32 + r.small(head + 32 + i * 32)));
  return { calls: out, more: Math.max(0, count - room) };
}

/** multiSend(bytes) payload -> entries, at most `room`. */
function multiSendEntries(payload, room) {
  const b = payload.slice(2);
  const out = [];
  let p = 0, more = 0;
  while (p < b.length) {
    if (b.length - p < (1 + 20 + 32 + 32) * 2) bad('a truncated multiSend entry');
    const op = parseInt(b.slice(p, p + 2), 16);
    if (op > 1) bad('a multiSend entry with an unknown operation');
    const lenWord = b.slice(p + 106, p + 170);
    if (!/^0{48}/.test(lenWord)) bad('a multiSend entry length out of range');
    const len = Number(BigInt('0x' + lenWord)), start = p + 170;
    if (start + len * 2 > b.length) bad('a multiSend entry past the end of the payload');
    if (out.length < room) out.push({ op, to: '0x' + b.slice(p + 2, p + 42), value: BigInt('0x' + b.slice(p + 42, p + 106)), data: '0x' + b.slice(start, start + len * 2) });
    else more++;
    p = start + len * 2;
  }
  return { calls: out, more };
}

/** The direct inner calls of one wrapper call: { calls: [{ to, data, value, op }], more }. Throws Malformed. */
function decode(layout, args, room, self) { // self: what to = 0x0 means in a multiSend entry (null: address(0))
  const r = reader(args);
  switch (layout) {
    case 'aggregate3': return tupleArray(r, 0, room, (x, at) => ({ to: x.addr(at), allowFailure: x.bool(at + 32), data: x.bytes(at, at + 64), value: 0n, op: 0 }));
    case 'aggregate3Value': return tupleArray(r, 0, room, (x, at) => ({ to: x.addr(at), allowFailure: x.bool(at + 32), value: x.uint(at + 64), data: x.bytes(at, at + 96), op: 0 }));
    case 'aggregate': return tupleArray(r, 0, room, (x, at) => ({ to: x.addr(at), data: x.bytes(at, at + 32), value: 0n, op: 0 }));
    case 'tryAggregate': r.bool(0); return tupleArray(r, 1, room, (x, at) => ({ to: x.addr(at), data: x.bytes(at, at + 32), value: 0n, op: 0 }));
    case 'safe': {
      if (r.size < 10 * 32) bad('truncated arguments');
      const op = r.small(3 * 32);
      if (op > 1) bad('an operation that is neither call nor delegatecall');
      const call = { to: r.addr(0), value: r.uint(32), data: r.bytes(0, 64), op };
      r.bytes(0, 9 * 32); // the signatures must be well-formed too
      return room > 0 ? { calls: [call], more: 0 } : { calls: [], more: 1 };
    }
    case 'multiSend': {
      const m = multiSendEntries(r.bytes(0, 0), room);
      // Safe 1.5.0 MultiSendCallOnly runs an entry with to = 0x0 against address(this); other deployments call address(0)
      return { calls: self ? m.calls.map((c) => (c.to === ZERO ? { ...c, to: self } : c)) : m.calls, more: m.more };
    }
    default: return bad('unknown layout');
  }
}

const MULTICALL3_LAYOUTS = new Set(['aggregate3', 'aggregate3Value', 'aggregate', 'tryAggregate']);
/**
 * The name of a wrapper on `to`: "Multicall3 aggregate3" on Multicall3's own address, "aggregate3-shaped call on
 * 0xabcd…1234" (the address it was sent to, shortened) elsewhere.
 */
const nameOn = ([name, layout], to) => (MULTICALL3_LAYOUTS.has(layout) && lc(to) !== MULTICALL3 ? `${name.replace(/^Multicall3 /, '')}-shaped call on ${short(to)}` : name);
/** A wrapper's name with the address it runs on: "Multicall3 aggregate3 on 0xcA11…CA11"; a shaped call names it already. */
export const labelOn = (name, to) => (/-shaped call on /.test(name) ? name : `${name} on ${short(to)}`);

/** The wrapper name of a call's selector (on `to`, when given: see nameOn), or null. */
export function wrapperName(data, to = MULTICALL3) {
  const spec = WRAPPERS[lc(data).slice(0, 10)];
  return spec ? nameOn(spec, to) : null;
}

/**
 * The inner calls of a wrapper call, flattened in order (a nested wrapper first, then its own inner calls):
 * null when `tx` is not a wrapper, else { name, count, calls, problems }. Each call: { to, data, value, ref ('2' or
 * '2.1' for nested), depth (1 = directly inside), parent (the ref of the wrapper it sits in, '' for the top one),
 * delegate (a delegatecall from a Safe), self (a call from a Safe to the Safe itself), multisendCallOnly, runsAs (the
 * Safe the call runs as, msg.sender = that Safe: set only then; an inner call of Multicall3 runs as Multicall3 and has
 * none unless the Multicall3 code was reached by delegatecall from the Safe), wrapper (its own wrapper name, when it is
 * one), count (its direct inner calls, when it is one) }. `problems` lists why some
 * inner calls could not be decoded (malformed calldata, nested deeper than MAX_DEPTH, more than MAX_INNER calls);
 * empty when every inner call was decoded. `budget.left` is shared by every wrapper of one request.
 */
export function innerCalls(tx = {}, budget = { left: MAX_INNER }) {
  const to = lc(tx.to);
  const data = lc(tx.data || tx.input || '0x');
  const spec = WRAPPERS[data.slice(0, 10)];
  if (!spec) return null;
  const problems = [];
  const calls = [];
  // `self`: the address whose code context runs the wrapper (address(this)): the wrapper itself, or the Safe that
  // delegatecalled it. The wrapper's inner calls are sent with msg.sender = self. `inherited`: the Safe whose context a
  // delegatecalled wrapper runs in (null for a wrapper reached by a plain call).
  const walk = (wto, wdata, spec, depth, prefix, self, inherited) => {
    const [, layout] = spec;
    const name = nameOn(spec, wto);
    if (wdata.length > 2 + MAX_CALLDATA_BYTES * 2) { problems.push(`${labelOn(name, wto)}: calldata larger than ${MAX_CALLDATA_BYTES / 1e6} MB`); return null; }
    if (!isHex(wdata)) { problems.push(`${labelOn(name, wto)}: calldata that is not hex`); return null; }
    if (depth > MAX_DEPTH) { problems.push(`${labelOn(name, wto)}: wrapped calls nested deeper than ${MAX_DEPTH} levels`); return null; }
    // the Safe the inner calls run as: execTransaction's own context, or a wrapper delegatecalled from a Safe
    const account = layout === 'safe' ? self : inherited;
    let got;
    try { got = decode(layout, wdata.slice(10), budget.left, layout === 'multiSend' && wto === MULTISEND_150 ? self : null); }
    catch (e) { if (!(e instanceof Malformed)) throw e; problems.push(`${labelOn(name, wto)}: ${e.message}`); return null; }
    budget.left -= got.calls.length;
    if (got.more) problems.push(`${labelOn(name, wto)}: more than ${MAX_INNER} inner calls in this request, ${got.more} not checked`);
    got.calls.forEach((c, i) => {
      const ref = prefix ? `${prefix}.${i + 1}` : String(i + 1);
      const ctoLc = lc(c.to);
      const entry = {
        to: ctoLc, data: lc(c.data), value: big(c.value), ref, depth, parent: prefix,
        ...(account && c.op === 1 && { delegate: true, multisendCallOnly: MULTISEND_CALL_ONLY.has(ctoLc) }),
        ...(account && c.op !== 1 && ctoLc === account && lc(c.data) !== '0x' && { self: true }),
        // a plain call from the Safe's context runs as the Safe; a delegatecall runs the target's code in the Safe's
        // storage (an approve there changes no token allowance), and a Multicall3 inner call runs as Multicall3
        ...(account && c.op !== 1 && { runsAs: account }),
      };
      calls.push(entry);
      const inner = WRAPPERS[entry.data.slice(0, 10)];
      if (inner) {
        entry.wrapper = nameOn(inner, entry.to);
        // a wrapper reached by delegatecall runs in the caller's context (a multiSend from a Safe runs its entries as
        // that Safe); one reached by a plain call runs as itself
        const n = walk(entry.to, entry.data, inner, depth + 1, ref, c.op === 1 ? self : entry.to, c.op === 1 ? account : null);
        entry.count = n ?? 0;
      }
    });
    return got.calls.length;
  };
  const count = walk(to, data, spec, 1, '', to, null) ?? 0;
  return { name: nameOn(spec, to), count, calls, problems };
}
