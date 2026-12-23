// Ledger head anchors (docs/specs/leeway-mandate-v1.md section 7): publish the hash of a ledger entry, which commits to
// every entry before it, in a blockchain transaction, so a later rewrite of the ledger before that entry can be shown
// against a public record.
//
//   leeway-mcp ledger anchor [--seq N] [--chain base-sepolia] [--to 0x..] [--json]   dry run (default): prints the head,
//                                    the calldata and the transaction it would send; writes nothing, sends nothing
//   leeway-mcp ledger anchor --record          writes a ledger_anchor entry (mode recorded), sends nothing
//   leeway-mcp ledger anchor --tx <hash>       records a transaction the owner sent with the printed calldata (external)
//   leeway-mcp ledger anchor --send [--mainnet] [--approval <id>]   sends it from the agent wallet through the normal
//                                    policy and approval path (the executor's send_transaction gate), testnet by default
//
// The calldata is 56 bytes: "leeway-anchor/v1", seq as uint64 big-endian, the 32-byte head (mandate-core.js). The
// transaction carries no value and goes to a sink address, never to the agent wallet (calls with calldata to the agent's
// own account are refused by design: account management is never signed by the agent).
import { CHAINS } from './data.js';
import { ledgerHeadAt, recordLedgerAnchor } from './policy.js';
import { anchorCalldata, explorerTxUrl, ANCHOR_TAG } from './mandate-core.js';

/** Where an anchor transaction goes unless the owner names another address (--to). */
export const ANCHOR_SINK = '0x000000000000000000000000000000000000dEaD';
export const ANCHOR_DEFAULT_CHAIN = 'base-sepolia';
const TX_RE = /^0x[0-9a-fA-F]{64}$/;

/**
 * What an anchor of ledger entry `seq` (default: the head) would publish, on which chain and to which address. Reads the
 * ledger (verified, under the lock); writes nothing. Deterministic: the same ledger and options give the same plan.
 */
export function anchorPlan({ seq = null, chain = ANCHOR_DEFAULT_CHAIN, to = ANCHOR_SINK, mainnet = false } = {}) {
  const c = CHAINS[String(chain)];
  if (!c) throw new Error(`unknown chain "${chain}"`);
  if (!c.testnet && !mainnet) throw new Error(`${chain} is a mainnet: an anchor goes to a testnet by default; add --mainnet to anchor on ${chain}`);
  if (!/^0x[0-9a-fA-F]{40}$/.test(String(to))) throw new Error(`--to "${to}" is not an address`);
  const h = ledgerHeadAt(seq == null ? null : Number(seq));
  const data = anchorCalldata(h.seq, h.hash);
  return {
    anchor: { seq: h.seq, head: h.hash }, ledger_head: h.head,
    chain: String(chain), chain_id: c.id, testnet: Boolean(c.testnet), explorer: c.explorer ?? null,
    tx: { chainId: c.id, to: String(to), value: '0', data },
    tag: ANCHOR_TAG,
  };
}

/** The dry-run text: what would be sent, field by field (no time, no randomness: the same ledger prints the same). */
export function formatPlan(plan) {
  const lines = [
    `Ledger anchor (dry run: nothing is sent or written)`,
    `  anchors entry ${plan.anchor.seq} of ${plan.ledger_head.seq}: head ${plan.anchor.head}`,
    `  chain     ${plan.chain} (chain id ${plan.chain_id}${plan.testnet ? ', testnet' : ', MAINNET'})`,
    `  to        ${plan.tx.to}${plan.tx.to.toLowerCase() === ANCHOR_SINK.toLowerCase() ? ' (sink address)' : ''}`,
    `  value     0`,
    `  calldata  ${plan.tx.data}`,
    `            = "${plan.tag}" + uint64 ${plan.anchor.seq} + head`,
    `  send it:  leeway-mcp ledger anchor --send --seq ${plan.anchor.seq}${plan.chain !== ANCHOR_DEFAULT_CHAIN ? ` --chain ${plan.chain}${plan.testnet ? '' : ' --mainnet'}` : ''}${plan.tx.to.toLowerCase() !== ANCHOR_SINK.toLowerCase() ? ` --to ${plan.tx.to}` : ''}   (policy and approval as for any transaction)`,
    `  or record a transaction you sent yourself with this calldata: leeway-mcp ledger anchor --seq ${plan.anchor.seq} --tx <hash>`,
  ];
  return lines.join('\n');
}

const recordOf = (plan, { mode, txHash = null, from = null, by = 'cli', now = Date.now() }) => {
  const e = recordLedgerAnchor({ anchor: plan.anchor, chain: plan.chain, chainId: plan.chain_id, mode, data: plan.tx.data, txHash: txHash ? txHash.toLowerCase() : null, explorer: plan.explorer, from, to: plan.tx.to, by, now });
  return { entry: e.seq, explorer_url: txHash ? explorerTxUrl(plan.explorer, txHash.toLowerCase()) : null };
};

/**
 * Runs an anchor. mode: 'dry-run' (default, writes nothing), 'record', 'external' (txHash: a transaction the owner sent),
 * 'send' (through `send`, the executor: executeTx(ctx, {chain, to, data, valueWei: 0n, approvalId})). A send that waits
 * for the owner returns the approval id and the command to run again; a sent transaction is recorded with its hash.
 */
export async function runAnchor({ mode = 'dry-run', seq = null, chain = ANCHOR_DEFAULT_CHAIN, to = ANCHOR_SINK, mainnet = false, txHash = null, approvalId = undefined, send = null, by = 'cli', now = Date.now() } = {}) {
  const plan = anchorPlan({ seq, chain, to, mainnet });
  if (mode === 'dry-run') return { mode, plan, text: formatPlan(plan) };
  if (mode === 'record') return { mode: 'recorded', plan, ...recordOf(plan, { mode: 'recorded', by, now }) };
  if (mode === 'external') {
    if (!TX_RE.test(String(txHash ?? ''))) throw new Error('--tx needs a transaction hash (0x + 64 hex characters)');
    return { mode, plan, tx_hash: txHash.toLowerCase(), ...recordOf(plan, { mode: 'external', txHash, by, now }) };
  }
  if (mode !== 'send') throw new Error(`unknown anchor mode ${mode}`);
  if (typeof send !== 'function') throw new Error('sending an anchor needs the executor');
  const r = await send({ chain: plan.chain, to: plan.tx.to, data: plan.tx.data, valueWei: 0n, ...(approvalId && { approvalId }) });
  if (r?.status === 'sent' && TX_RE.test(String(r.hash ?? ''))) return { mode: 'sent', plan, tx_hash: r.hash.toLowerCase(), from: r.from ?? null, approved_by: r.approved_by ?? null, ...recordOf(plan, { mode: 'sent', txHash: r.hash, from: r.from ?? null, by, now }) };
  if (r?.status === 'pending_approval') return { mode: 'pending_approval', plan, approval_id: r.approval_id, reasons: r.reasons ?? [], next: `after the owner approves it: leeway-mcp ledger anchor --send --seq ${plan.anchor.seq}${plan.chain !== ANCHOR_DEFAULT_CHAIN ? ` --chain ${plan.chain}${plan.testnet ? '' : ' --mainnet'}` : ''}${plan.tx.to.toLowerCase() !== ANCHOR_SINK.toLowerCase() ? ` --to ${plan.tx.to}` : ''} --approval ${r.approval_id}` };
  return { mode: 'not_sent', plan, status: r?.status ?? 'unknown', reason: r?.reason ?? r?.error ?? (Array.isArray(r?.reasons) ? r.reasons.join('; ') : null) };
}
