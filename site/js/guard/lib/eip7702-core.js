// GENERATED from extension/lib/eip7702-core.js by `npm run sync-site`. Do not edit here.
// GENERATED from server/src/eip7702-core.js by extension/scripts/sync-core.mjs. Do not edit here.
// EIP-7702 (set code for EOAs) facts shared by the Leeway Firewall (firewall.js, canonical.js) and Leeway Guard
// (extension/lib/eip7702-core.js, copied by extension/scripts/sync-core.mjs). Isomorphic: no imports, no I/O.
//
// EIP-7702 (Final; https://eips.ethereum.org/EIPS/eip-7702, read 2026-12-07): a type 0x04 transaction carries an
// authorization list [[chain_id, address, nonce, y_parity, r, s], ...]. Each tuple is signed by the account it
// delegates over keccak256(0x05 || rlp([chain_id, address, nonce])); once included, the account's code becomes
// 0xef0100 || address and every call to the account runs the delegate's code with the account's balance, tokens and
// approvals. chain_id 0 makes a tuple valid on every chain; address 0 clears a delegation. The transaction's sender
// pays for the tuples, so any sponsor can submit a signed tuple: a signature over the digest is enough to hand over the
// account. The EIP itself says wallets should not offer an interface for app-suggested delegations ("There is no safe
// way to provide this interface"). A delegation signature is therefore the most dangerous signature in 7702.

export const SET_CODE_TX_TYPE = 4;
export const AUTH_MAGIC = 0x05;
const lc = (s) => String(s ?? '').toLowerCase();
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const ZERO = '0x' + '0'.repeat(40);
const MAX_ENTRIES = 16; // what a description names; a longer list is still refused or flagged as a whole
const MAX_SCAN = 1024; // tuples read for the facts (known delegate, chain id 0, the delegate set): caps the work, not the verdict

/**
 * Delegate implementations Leeway Guard can name. Only entries grounded in the publisher's own deployment record are
 * listed; a listed delegate lowers Guard's verdict from "Do not sign" to "Review carefully", never to "Looks safe" (the
 * delegate still runs as the account, and a site asking for it is not the wallet's own upgrade flow).
 */
export const KNOWN_DELEGATES = Object.freeze({
  '0x63c0c19a282a1b52b07dd5a65b58948a07dae32b': Object.freeze({
    name: 'MetaMask EIP7702StatelessDeleGator (Delegation Framework v1.3.0)',
    source: 'https://github.com/MetaMask/delegation-framework/blob/main/documents/Deployments.md',
    checked: '2026-12-07',
  }),
});
/** The KNOWN_DELEGATES entry for an address, or null. */
export const knownDelegate = (a) => (ADDR.test(String(a ?? '')) ? KNOWN_DELEGATES[lc(a)] ?? null : null);

/** True for a transaction type that is EIP-7702 (4, '0x4', '0x04', 'eip7702'). */
export function isSetCodeType(t) {
  if (t == null) return false;
  if (typeof t === 'number' || typeof t === 'bigint') return BigInt(t) === 4n;
  const s = lc(t).trim();
  if (s === 'eip7702') return true;
  try { return /^(0x[0-9a-f]+|\d+)$/.test(s) && BigInt(s) === 4n; } catch { return false; }
}

const big = (v) => {
  if (v == null || v === '') return null;
  try { return typeof v === 'bigint' ? v : typeof v === 'number' ? (Number.isSafeInteger(v) ? BigInt(v) : null) : /^(0x[0-9a-fA-F]+|\d+)$/.test(String(v)) ? BigInt(String(v)) : null; } catch { return null; }
};

/**
 * The tuples of an authorization list as far as they can be read, whatever shape a client sends (JSON-RPC
 * { address, chainId, nonce, ... }, viem { contractAddress }, or a parsed signed transaction). `entries`: the first 16
 * (what a description names), `more`: how many tuples are past them, `all`: up to 1024 tuples, read for the facts
 * (`scanned` false when the list is longer). An entry that cannot be read keeps nulls (never dropped).
 * The delegate is `contractAddress ?? address`, the order viem signs and hashes in; an entry carrying both with
 * different values is unreadable (address null, `conflict: true`): the signer may sign the other one.
 * @returns {{ entries: Array<{address: string|null, chainId: bigint|null, nonce: bigint|null, conflict?: true}>, all: Array, total: number, more: number, scanned: boolean }}
 */
export function delegateOf(o) {
  const c = o?.contractAddress, a = o?.address;
  if (c != null && a != null && lc(c) !== lc(a)) return { address: null, conflict: true };
  const v = c ?? a ?? null;
  return { address: ADDR.test(String(v ?? '')) ? lc(v) : null };
}
export function authorizationEntries(list) {
  const arr = Array.isArray(list) ? list : list == null ? [] : [list];
  const read = (e) => {
    const o = e && typeof e === 'object' ? e : {};
    const d = delegateOf(o);
    return { address: d.address, chainId: big(o.chainId ?? o.chain_id), nonce: big(o.nonce), ...(d.conflict && { conflict: true }) };
  };
  const all = arr.slice(0, MAX_SCAN).map(read);
  return { entries: all.slice(0, MAX_ENTRIES), all, total: arr.length, more: Math.max(0, arr.length - MAX_ENTRIES), scanned: arr.length <= MAX_SCAN };
}

/* ---------------- the authorization digest pre-image: 0x05 || rlp([chain_id, address, nonce]) ---------------- */
function bytesOf(hex) {
  const s = String(hex ?? '');
  if (!/^0x[0-9a-fA-F]*$/.test(s) || s.length % 2 || s.length > 2 + 2 * 256) return null;
  const out = new Uint8Array((s.length - 2) / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(s.slice(2 + 2 * i, 4 + 2 * i), 16);
  return out;
}
// one RLP item at `o`: { kind: 'bytes' | 'list', start, end (payload), next } or null (malformed / past the end)
function rlpItem(b, o, end) {
  if (o >= end) return null;
  const x = b[o];
  const long = (n, from) => { if (from + n > end || n > 4) return null; let v = 0; for (let i = 0; i < n; i++) v = v * 256 + b[from + i]; return v; };
  let kind, start, len;
  if (x < 0x80) return { kind: 'bytes', start: o, end: o + 1, next: o + 1 };
  if (x <= 0xb7) { kind = 'bytes'; start = o + 1; len = x - 0x80; }
  else if (x <= 0xbf) { const n = x - 0xb7; len = long(n, o + 1); if (len == null) return null; kind = 'bytes'; start = o + 1 + n; }
  else if (x <= 0xf7) { kind = 'list'; start = o + 1; len = x - 0xc0; }
  else { const n = x - 0xf7; len = long(n, o + 1); if (len == null) return null; kind = 'list'; start = o + 1 + n; }
  if (start + len > end) return null;
  return { kind, start, end: start + len, next: start + len };
}
const toHex = (b, s, e) => '0x' + Array.from(b.subarray(s, e), (x) => x.toString(16).padStart(2, '0')).join('');

/**
 * A message that is exactly an EIP-7702 authorization pre-image (0x05 || rlp([chain_id, address, nonce])), decoded,
 * or null. Signing the keccak-256 of these bytes (eth_sign) hands the account to `address`.
 * @returns {{chainId: bigint, address: string, nonce: bigint}|null}
 */
export function decodeAuthorizationPreimage(hex) {
  const b = bytesOf(hex);
  if (!b || b.length < 4 || b[0] !== AUTH_MAGIC) return null;
  const list = rlpItem(b, 1, b.length);
  if (!list || list.kind !== 'list' || list.next !== b.length) return null;
  const items = [];
  for (let o = list.start; o < list.end;) { const it = rlpItem(b, o, list.end); if (!it || it.kind !== 'bytes') return null; items.push(it); o = it.next; if (items.length > 3) return null; }
  if (items.length !== 3) return null;
  const [c, a, n] = items;
  if (a.end - a.start !== 20 || c.end - c.start > 32 || n.end - n.start > 8) return null;
  const int = (it) => (it.end === it.start ? 0n : BigInt(toHex(b, it.start, it.end)));
  return { chainId: int(c), address: toHex(b, a.start, a.end), nonce: int(n) };
}

const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '?');
/** How one delegate reads in a sentence: "0xabcd…1234 (MetaMask …)", "an unreadable address", "address 0 (clears the delegation)". */
export function delegateLabel(address, { full = false } = {}) {
  if (!address) return 'an address that cannot be read';
  if (lc(address) === ZERO) return 'address 0 (removes the current delegation)';
  const k = knownDelegate(address);
  return `${full ? lc(address) : short(lc(address))}${k ? ` (${k.name})` : ' (not a delegate Leeway knows)'}`;
}

/**
 * Plain facts and one sentence about what a set of authorizations does, for a refusal, an approval reason or a Guard
 * card. `chainId`: the chain the request is for (a tuple for chain 0 is valid on every chain, one for another chain is
 * not valid here but still signed). `account`: the account named by the request (the sender), when known.
 */
export function delegationFacts(list, { chainId = null, account = null } = {}) {
  // facts over every tuple read (up to 1024), never only the ones a description names; a list longer than that is
  // unknown as a whole
  const { entries, all, total, more, scanned } = authorizationEntries(list);
  const here = chainId == null ? null : big(chainId);
  const delegates = [...new Set(all.map((e) => e.address ?? 'unreadable'))];
  const anyChain = all.some((e) => e.chainId === 0n);
  const otherChain = here != null && all.some((e) => e.chainId != null && e.chainId !== 0n && e.chainId !== here);
  const clearsOnly = all.length > 0 && scanned && all.every((e) => e.address === ZERO);
  const unknown = !scanned || all.some((e) => !e.address || (e.address !== ZERO && !knownDelegate(e.address)));
  const conflict = all.some((e) => e.conflict);
  const extra = Math.max(0, delegates.length - 3) + more; // delegates not named, and tuples past the bound
  const names = delegates.slice(0, 3).map((d) => delegateLabel(d === 'unreadable' ? null : d)).join(', ') + (extra ? ` and ${extra} more` : '');
  const who = account ? `your account ${short(lc(account))}` : 'your account';
  const sentence = !total
    ? `an EIP-7702 set-code transaction (type 0x4) installs a delegate as the code of ${who}`
    : clearsOnly
      ? `EIP-7702 authorization that removes the code delegated to ${who}`
      : `EIP-7702 delegation: this lets ${names} run code as ${who}, with full control of its funds, tokens and approvals${anyChain ? ', on every chain (chain id 0)' : ''}`;
  return { entries, all, total, more, scanned, delegates, anyChain, otherChain, clearsOnly, unknown, conflict, sentence };
}
