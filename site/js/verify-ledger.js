// Leeway · ledger export check for site/verify.html: paste or open a ledger.jsonl and see, offline, whether the hash
// chain is intact, which owner-signed mandates it references (and the payments recorded under each), and its ledger
// head anchors. Pure functions over mandate-core.js (the same code the CLI runs): no DOM and no network here, so
// server/test/mandates-core.js tests it in Node. The page never calls an RPC for this: an anchor's explorer link is shown
// as text for the reader to open themselves.
import { analyzeLedger } from './mandate-core.js';

const usd = (n) => `$${Number(n).toLocaleString('en-US', { maximumFractionDigits: 6 })}`;
const short = (h) => (typeof h === 'string' && h.length > 16 ? `${h.slice(0, 12)}…` : String(h ?? ''));

/**
 * The report the page renders for a ledger export. `adapters`: {sha256Hex, verifyEd25519} (verified-core.js
 * webCryptoAdapters in the browser). `pinnedKey`: the owner key the reader expects (optional).
 * @returns {Promise<{ok: boolean, chainLine: string, mandates: object[], anchors: object[], issues: string[], payments: object}>}
 */
export async function ledgerReport(text, { sha256Hex, verifyEd25519, pinnedKey = null, now = Date.now() } = {}) {
  const a = await analyzeLedger(text, { sha256Hex, verifyEd25519, pinnedKey, now });
  const chainLine = a.chain.ok
    ? `✓ chain intact: ${a.chain.entries} entr${a.chain.entries === 1 ? 'y' : 'ies'}, head #${a.chain.head.seq} ${a.chain.head.hash}`
    : `✗ chain broken: ${a.chain.detail}`;
  const mandates = a.mandates.map((m) => ({
    mark: m.status === 'problem' || m.signature !== 'pass' ? '✗' : m.status === 'in force' ? '✓' : '·',
    id: m.id, digest: m.digest, status: m.status, signature: m.signature, owner: m.owner, summary: m.summary,
    line: `${m.id} · registered at #${m.issued_seq} · owner signature ${m.signature === 'pass' ? 'verifies' : m.signature === 'missing' ? 'missing' : 'DOES NOT VERIFY'} · ${m.uses} payment(s), ${usd(m.spent_usd)}${m.revoked_seq != null ? ` · revoked at #${m.revoked_seq}` : ''}${m.status === 'expired' ? ' · expired' : ''}`,
    problems: m.problems,
  }));
  const anchors = a.anchors.map((x) => ({
    mark: x.consistent ? '✓' : '✗', seq: x.seq, anchored_seq: x.anchored_seq, anchored_head: x.anchored_head, chain: x.chain, chain_id: x.chain_id,
    tx_hash: x.tx_hash, explorer: x.explorer_url, mode: x.mode,
    line: `#${x.seq} anchors entry #${x.anchored_seq} (${short(x.anchored_head)})${x.tx_hash ? ` · tx ${x.tx_hash} on ${x.chain ?? `chain ${x.chain_id}`}` : ' · not sent (recorded only)'}`,
    detail: x.detail,
  }));
  const ok = a.chain.ok && !a.issues.length && mandates.every((m) => m.mark !== '✗') && anchors.every((x) => x.mark === '✓');
  return { ok, chainLine, mandates, anchors, issues: a.issues, payments: a.payments };
}
