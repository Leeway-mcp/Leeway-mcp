// Leeway · receipts.html core, no DOM and no dependencies (tested offline by server/test/receipts-page.js).
// Checks one payment against the chain: the receipt is read from the chain's public RPC, and the ERC-20 Transfer
// event of the payment token is decoded here. A payment counts as verified only when the receipt exists, succeeded,
// sits in the expected block, and holds exactly one Transfer of the token from the agent wallet, to the expected
// recipient, for the expected amount. The transaction's own sender is not checked: x402 payments are EIP-3009
// authorizations that the merchant's facilitator submits (and pays gas for), so the money moves in the event.

export const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
const HASH = /^0x[0-9a-fA-F]{64}$/;
const ADDR = /^0x[0-9a-fA-F]{40}$/;
const QTY = /^0x[0-9a-fA-F]+$/;

export const lower = (a) => String(a || '').toLowerCase();
/** The address in a 32-byte indexed topic, or null when the topic is not a left-padded address. */
export function topicAddress(topic) {
  const t = lower(topic);
  if (!HASH.test(t) || !/^0x0{24}/.test(t)) return null;
  return '0x' + t.slice(26);
}
/** Base units as a decimal string with the token's decimals: 10000, 6 -> "0.01". */
export function formatUnits(raw, decimals) {
  const v = BigInt(raw), base = 10n ** BigInt(decimals);
  const frac = (v % base).toString().padStart(decimals, '0').replace(/0+$/, '');
  return (v / base).toString() + (frac ? '.' + frac : '');
}

/** Basic shape checks of the public list (runs.json). Returns a list of problems, empty when it is usable. */
export function checkRunsDoc(doc) {
  const bad = [];
  const chains = doc?.chains || {};
  for (const [key, c] of Object.entries(chains)) {
    if (!Number.isInteger(c.chainId) || c.chainId <= 0) bad.push(`${key}: chainId`);
    if (!/^https:\/\/[a-z0-9.-]+(\/[^\s]*)?$/i.test(c.rpc || '')) bad.push(`${key}: rpc must be an https URL`);
    if (!/^https:\/\/[a-z0-9.-]+$/i.test(c.explorer || '')) bad.push(`${key}: explorer must be an https origin`);
    if (!ADDR.test(c.token?.address || '') || !Number.isInteger(c.token?.decimals)) bad.push(`${key}: token`);
  }
  const seen = new Set();
  for (const r of doc?.runs || []) {
    if (!chains[r.chain]) bad.push(`${r.id}: unknown chain ${r.chain}`);
    if (!ADDR.test(r.from || '') || !ADDR.test(r.to || '')) bad.push(`${r.id}: from/to`);
    if (!/^[1-9]\d*$/.test(r.amountRaw || '')) bad.push(`${r.id}: amountRaw`);
    if (!Array.isArray(r.payments) || !r.payments.length) bad.push(`${r.id}: no payments`);
    for (const p of r.payments || []) {
      if (!HASH.test(p.tx || '')) bad.push(`${r.id} ${p.label}: tx hash`);
      if (seen.has(lower(p.tx))) bad.push(`${r.id} ${p.label}: duplicate tx`);
      seen.add(lower(p.tx));
      if (!Number.isInteger(p.block) || p.block <= 0) bad.push(`${r.id} ${p.label}: block`);
      if (!['session', 'owner'].includes(p.approval)) bad.push(`${r.id} ${p.label}: approval`);
    }
  }
  if (!(doc?.runs || []).length) bad.push('no runs');
  return bad;
}

/**
 * Checks a receipt (eth_getTransactionReceipt result) against what the payment is expected to be.
 * expect: { tx, block, token, from, to, amountRaw }. Returns { ok, reason, transfer?, block? }.
 * transfer is the decoded event when one was found, so the page can show what the chain says even on a mismatch.
 */
export function checkReceipt(receipt, expect) {
  if (!receipt) return { ok: false, reason: 'no receipt: the RPC does not know this transaction' };
  if (lower(receipt.transactionHash) !== lower(expect.tx)) return { ok: false, reason: 'the RPC answered for another transaction' };
  if (!QTY.test(receipt.blockNumber || '')) return { ok: false, reason: 'receipt without a block number' };
  const block = Number(BigInt(receipt.blockNumber));
  if (receipt.status !== '0x1') return { ok: false, reason: `the transaction failed (status ${receipt.status})`, block };
  const transfers = (receipt.logs || [])
    .filter((l) => lower(l.address) === lower(expect.token) && lower(l.topics?.[0]) === TRANSFER_TOPIC && l.topics.length === 3)
    .map((l) => ({ from: topicAddress(l.topics[1]), to: topicAddress(l.topics[2]), raw: QTY.test(l.data || '') ? BigInt(l.data).toString() : null }));
  const mine = transfers.filter((t) => t.from === lower(expect.from));
  const transfer = mine[0] || transfers[0] || null;
  if (block !== expect.block) return { ok: false, reason: `in block ${block}, expected ${expect.block}`, block, transfer };
  if (!transfers.length) return { ok: false, reason: 'no transfer of the payment token in this transaction', block };
  if (mine.length !== 1) return { ok: false, reason: mine.length ? `${mine.length} transfers from the agent wallet, expected one` : 'no transfer from the agent wallet', block, transfer };
  if (transfer.to !== lower(expect.to)) return { ok: false, reason: `paid to ${transfer.to}, expected ${lower(expect.to)}`, block, transfer };
  if (transfer.raw !== String(expect.amountRaw)) return { ok: false, reason: `amount ${transfer.raw} base units, expected ${expect.amountRaw}`, block, transfer };
  return { ok: true, reason: '', block, transfer };
}

/**
 * Reads and checks one payment. rpc(method, params) is the chain's JSON-RPC call; it throws when the RPC is unreachable.
 * Returns { state: 'ok' | 'mismatch' | 'unreachable', reason, block?, time?, transfer? }.
 */
export async function verifyPayment(rpc, expect) {
  let receipt;
  try { receipt = await rpc('eth_getTransactionReceipt', [expect.tx]); } catch (e) { return { state: 'unreachable', reason: `RPC unavailable (${e?.message || e})` }; }
  const c = checkReceipt(receipt, expect);
  if (!c.ok) return { state: 'mismatch', ...c };
  let time = null;
  try {
    const b = await rpc('eth_getBlockByNumber', ['0x' + c.block.toString(16), false]);
    if (b && QTY.test(b.timestamp || '')) time = new Date(Number(BigInt(b.timestamp)) * 1000).toISOString();
  } catch { /* the time is shown when the RPC gives it; the payment itself is already checked */ }
  return { state: 'ok', reason: '', block: c.block, time, transfer: c.transfer };
}
