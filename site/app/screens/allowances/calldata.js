// Allowance Guard: the revoke transactions, built and read back in the browser. Pure (no DOM, no network, no imports),
// so the screen, the in-wallet page (wallet/) and the node tests run the same code.
//
// Only four call shapes exist here, the ones leeway-mcp's own screening treats as revokes (server/src/sanctions-core.js
// revokeShape; the tests check every encoding against it and against viem):
//   approve(spender, 0)                         ERC-20, sent to the token
//   setApprovalForAll(operator, false)          ERC-721 / ERC-1155, sent to the collection
//   approve(token, spender, 0, 0)               Permit2, sent to Permit2
//   lockdown((token, spender)[])                Permit2, several allowances to 0 in one transaction
// decode() refuses anything else, so a link to the in-wallet page can never carry a call that grants or moves anything.
// Leeway signs nothing: these are handed to the user's own wallet.

export const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3';
export const SEL = Object.freeze({ approve: '0x095ea7b3', setApprovalForAll: '0xa22cb465', permit2Approve: '0x87517c45', lockdown: '0xcc53287f' });
// Block explorers are not bundled here (the app names only its allowed hosts, miniapp-claims.mjs): the API sends
// each chain's explorer from server/src/data.js with the chain list and with every report.
/** An explorer URL from the API, or null: https only, a bare origin, no credentials or path tricks. */
export function explorerBase(u) {
  if (typeof u !== 'string' || u.length > 80) return null;
  try { const x = new URL(u); return x.protocol === 'https:' && !x.username && !x.password && (x.pathname === '/' || x.pathname === '') && !x.search && !x.hash ? x.origin : null; } catch { return null; }
}
export const CHAIN_NAMES = Object.freeze({ 1: 'Ethereum', 8453: 'Base', 42161: 'Arbitrum One', 10: 'OP Mainnet', 137: 'Polygon', 56: 'BNB Chain', 43114: 'Avalanche', 4663: 'Robinhood Chain', 100: 'Gnosis', 42220: 'Celo', 34443: 'Mode' });
export const MAX_LOCKDOWN = 64;
export const MAX_BATCH = 24;

const ADDR = /^0x[0-9a-f]{40}$/;
const ZERO = '0'.repeat(64);
const lc = (s) => String(s ?? '').toLowerCase();
const addrOk = (a) => ADDR.test(lc(a)) && lc(a) !== '0x' + '0'.repeat(40);
const pad = (a) => lc(a).slice(2).padStart(64, '0');
const need = (a, what) => { if (!addrOk(a)) throw new Error(`${what} is not an address`); return lc(a); };
const addrWord = (w) => (/^0{24}[0-9a-f]{40}$/.test(w) && w !== ZERO ? '0x' + w.slice(24) : null);

export const erc20Revoke = (token, spender) => ({ to: need(token, 'token'), data: `${SEL.approve}${pad(need(spender, 'spender'))}${ZERO}` });
export const nftRevoke = (collection, operator) => ({ to: need(collection, 'collection'), data: `${SEL.setApprovalForAll}${pad(need(operator, 'operator'))}${ZERO}` });
export const permit2Revoke = (token, spender) => ({ to: PERMIT2, data: `${SEL.permit2Approve}${pad(need(token, 'token'))}${pad(need(spender, 'spender'))}${ZERO}${ZERO}` });
export function permit2Lockdown(pairs) {
  if (!Array.isArray(pairs) || pairs.length < 1 || pairs.length > MAX_LOCKDOWN) throw new Error(`lockdown takes 1 to ${MAX_LOCKDOWN} pairs`);
  const body = pairs.map((p) => pad(need(p.token, 'token')) + pad(need(p.spender, 'spender'))).join('');
  return { to: PERMIT2, data: `${SEL.lockdown}${'0'.repeat(62)}20${pairs.length.toString(16).padStart(64, '0')}${body}` };
}

/** The revoke for one Allowance Guard row ({kind, token: {address}, spender: {address}}). */
export function revokeFor(row) {
  if (row?.kind === 'erc20') return erc20Revoke(row.token?.address, row.spender?.address);
  if (row?.kind === 'permit2') return permit2Revoke(row.token?.address, row.spender?.address);
  if (row?.kind === 'nft') return nftRevoke(row.token?.address, row.spender?.address);
  throw new Error('unknown approval kind');
}

/**
 * Reads a call back: { kind, fn, target, args: [{name, type, value}], pairs? } for one of the four revoke shapes, or
 * null for anything else (a non-zero amount, approved = true, a dirty address word, extra bytes, another selector).
 */
export function decode(to, data) {
  const target = lc(to);
  const d = lc(data);
  if (!addrOk(target) || !/^0x[0-9a-f]*$/.test(d) || d.length < 10) return null;
  const sel = d.slice(0, 10), a = d.slice(10);
  const w = (i) => a.slice(i * 64, i * 64 + 64);
  if (sel === SEL.approve && a.length === 128) {
    const sp = addrWord(w(0));
    return sp && w(1) === ZERO ? { kind: 'erc20', fn: 'approve', target, args: [{ name: 'spender', type: 'address', value: sp }, { name: 'amount', type: 'uint256', value: '0' }] } : null;
  }
  if (sel === SEL.setApprovalForAll && a.length === 128) {
    const op = addrWord(w(0));
    return op && w(1) === ZERO ? { kind: 'nft', fn: 'setApprovalForAll', target, args: [{ name: 'operator', type: 'address', value: op }, { name: 'approved', type: 'bool', value: 'false' }] } : null;
  }
  if (sel === SEL.permit2Approve && a.length === 256 && target === PERMIT2) {
    const tok = addrWord(w(0)), sp = addrWord(w(1));
    return tok && sp && w(2) === ZERO && w(3) === ZERO ? { kind: 'permit2', fn: 'approve', target, args: [{ name: 'token', type: 'address', value: tok }, { name: 'spender', type: 'address', value: sp }, { name: 'amount', type: 'uint160', value: '0' }, { name: 'expiration', type: 'uint48', value: '0' }] } : null;
  }
  if (sel === SEL.lockdown && target === PERMIT2) {
    if (w(0) !== '0'.repeat(62) + '20') return null;
    const n = parseInt(w(1), 16);
    if (!Number.isSafeInteger(n) || n < 1 || n > MAX_LOCKDOWN || a.length !== (2 + 2 * n) * 64) return null;
    const pairs = [];
    for (let i = 0; i < n; i++) { const tok = addrWord(w(2 + 2 * i)), sp = addrWord(w(3 + 2 * i)); if (!tok || !sp) return null; pairs.push({ token: tok, spender: sp }); }
    return { kind: 'lockdown', fn: 'lockdown', target, pairs, args: [{ name: 'approvals', type: '(address token, address spender)[]', value: pairs.map((p) => `(${p.token}, ${p.spender})`).join(', ') }] };
  }
  return null;
}

/** The call as one line people can read: approve(0x1111…2222, 0) on 0xabcd…ef01. */
export function describe(dec) {
  if (!dec) return '';
  if (dec.kind === 'lockdown') return `Permit2 lockdown of ${dec.pairs.length} allowance${dec.pairs.length === 1 ? '' : 's'}`;
  return `${dec.kind === 'permit2' ? 'Permit2.' : ''}${dec.fn}(${dec.args.map((x) => (x.type === 'address' ? short(x.value) : x.value)).join(', ')})`;
}
export const short = (a) => (typeof a === 'string' && a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : String(a ?? ''));

/**
 * The server's revoke for a row, checked here: it must be exactly what this file builds for the row's kind, token and
 * spender, and decode to a revoke. -> { ok, tx: {chainId, to, data, value}, decoded } or { ok: false, why }.
 */
export function verifyRow(row, chainId) {
  try {
    const mine = revokeFor(row);
    const r = row.revoke;
    if (!r) return { ok: false, why: 'no revoke was built for this approval' };
    if (lc(r.to) !== mine.to || lc(r.data) !== mine.data) return { ok: false, why: 'the revoke from the server does not match the one built here' };
    if (r.chainId != null && Number(r.chainId) !== Number(chainId)) return { ok: false, why: 'chain mismatch' };
    const decoded = decode(mine.to, mine.data);
    return decoded ? { ok: true, tx: { chainId: Number(chainId), to: mine.to, data: mine.data, value: '0x0' }, decoded } : { ok: false, why: 'not a revoke' };
  } catch (e) { return { ok: false, why: String(e.message || e) }; }
}

/**
 * The transactions for "revoke all": one per ERC-20 and NFT approval, and the Permit2 rows of a chain together in one
 * lockdown (one confirmation instead of many). rows: [{chainId, row}] -> [{ chainId, to, data, value, rows: [ids], decoded }].
 */
export function batchTxs(items) {
  const out = [], p2 = new Map();
  for (const { chainId, row } of items) {
    if (row.kind === 'permit2') { const k = Number(chainId); if (!p2.has(k)) p2.set(k, []); p2.get(k).push(row); continue; }
    const tx = revokeFor(row);
    out.push({ chainId: Number(chainId), ...tx, value: '0x0', rows: [row.id], decoded: decode(tx.to, tx.data) });
  }
  for (const [chainId, rows] of p2) {
    for (let i = 0; i < rows.length; i += MAX_LOCKDOWN) {
      const part = rows.slice(i, i + MAX_LOCKDOWN);
      const tx = part.length === 1 ? permit2Revoke(part[0].token.address, part[0].spender.address) : permit2Lockdown(part.map((r) => ({ token: r.token.address, spender: r.spender.address })));
      out.push({ chainId, ...tx, value: '0x0', rows: part.map((r) => r.id), decoded: decode(tx.to, tx.data) });
    }
  }
  return out;
}

/** EIP-681 link for an ERC-20 revoke: ethereum:<token>@<chainId>/approve?address=<spender>&uint256=0. */
export function eip681(tx) {
  const dec = decode(tx.to, tx.data);
  if (!dec || dec.kind !== 'erc20') return null;
  return `ethereum:${dec.target}@${Number(tx.chainId)}/approve?address=${dec.args[0].value}&uint256=0`;
}

/* ---------------- the in-wallet page link ---------------- */
// payload: v1.<owner>.<chainId>-<to>-<data>~<chainId>-<to>-<data>… (lower-case hex, in the URL fragment: a fragment
// never reaches a server). The page decodes every call and refuses the whole link if one is not a revoke.
export const PAYLOAD_MAX = 8000;
export function encodePayload(owner, txs) {
  if (!addrOk(owner)) throw new Error('owner is not an address');
  if (!Array.isArray(txs) || !txs.length || txs.length > MAX_BATCH) throw new Error(`1 to ${MAX_BATCH} transactions`);
  const parts = txs.map((t) => {
    if (!decode(t.to, t.data)) throw new Error('not a revoke');
    if (!Number.isSafeInteger(Number(t.chainId)) || Number(t.chainId) <= 0) throw new Error('bad chain id');
    return `${Number(t.chainId)}-${lc(t.to)}-${lc(t.data)}`;
  });
  const s = `v1.${lc(owner)}.${parts.join('~')}`;
  if (s.length > PAYLOAD_MAX) throw new Error('too many transactions for one link');
  return s;
}
/** -> { owner, txs: [{chainId, to, data, value, decoded}] } or null when anything in it is not a plain revoke. */
export function parsePayload(s) {
  const str = String(s ?? '').replace(/^#/, '');
  if (str.length > PAYLOAD_MAX) return null;
  const m = /^v1\.(0x[0-9a-f]{40})\.([0-9a-fx~-]+)$/.exec(str);
  if (!m || !addrOk(m[1])) return null;
  const parts = m[2].split('~');
  if (!parts.length || parts.length > MAX_BATCH) return null;
  const txs = [];
  for (const p of parts) {
    const q = /^([1-9]\d{0,9})-(0x[0-9a-f]{40})-(0x[0-9a-f]+)$/.exec(p);
    if (!q) return null;
    const decoded = decode(q[2], q[3]);
    if (!decoded) return null;
    txs.push({ chainId: Number(q[1]), to: q[2], data: q[3], value: '0x0', decoded });
  }
  return { owner: m[1], txs };
}

/** Links that open the in-wallet page in a wallet's own browser (no WalletConnect, nothing in between). */
export function walletLinks(pageUrl) {
  const u = new URL(pageUrl);
  if (u.protocol !== 'https:' && !/^(127\.0\.0\.1|localhost)$/.test(u.hostname)) throw new Error('the wallet page must be https');
  const bare = `${u.host}${u.pathname}${u.search}${u.hash}`;
  return {
    metamask: `https://metamask.app.link/dapp/${bare}`,
    trust: `https://link.trustwallet.com/open_url?coin_id=60&url=${encodeURIComponent(u.href)}`,
    coinbase: `https://go.cb-w.com/dapp?cb_url=${encodeURIComponent(u.href)}`,
  };
}
