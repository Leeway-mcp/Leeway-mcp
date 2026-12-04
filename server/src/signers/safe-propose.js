// Safe proposals as the last step (LEEWAY_SIGNER=safe-propose): nothing is executed. A request that passes Leeway's
// checks becomes a Safe transaction proposed to the Safe Transaction Service, signed by the proposer key (a Safe
// "proposer" / service delegate, which cannot confirm or execute), and the Safe owners sign it in their Safe app. The
// ledger records `safe_proposed` (not a spend); reconcile() turns a proposal into a spend once the Safe executed it,
// checked against the Safe's ExecutionSuccess event in the transaction receipt when the chain can be read.
import { getAddress } from 'viem';
import { signerError, verifyTypedSignature } from './common.js';
import { ZERO, safeNonce, safeVersion, versionSupported, safeTxTypedData, safeTxHash as hashOf, executionResult, txService } from './safe.js';
import { TX_SERVICE_SHORT_NAMES } from './config.js';
import { openSafeProposals, settleSafeProposal } from '../policy.js';

const lc = (s) => String(s ?? '').toLowerCase();

export function safeProposeSigner(cfg, key, d) {
  const safe = getAddress(cfg.address);
  const svc = txService(cfg, d);
  const queueUrl = TX_SERVICE_SHORT_NAMES[cfg.chain] && !process.env.LEEWAY_SAFE_TX_SERVICE_URL ? `https://app.safe.global/transactions/queue?safe=${TX_SERVICE_SHORT_NAMES[cfg.chain]}:${safe}` : null;
  const refuse = async () => { throw signerError('the safe-propose signer never executes: the Safe owners sign proposals in their Safe app', 'not_sent'); };

  const s = {
    name: 'safe-propose',
    capabilities: { sendTransaction: false, signTransaction: false, signTypedData: false, batch: false, swaps: false, x402: false, transfersOnly: false, proposes: true },
    chains: [cfg.chain],
    describe: () => ({ signer: 'safe-propose', safe, chain: cfg.chain, tx_service: new URL(cfg.txServiceUrl).host, proposer_key: key.name, ...(queueUrl && { queue: queueUrl }) }),
    getAddress: async () => safe,
    sender: (chain) => key.getAddress(chain),
    async accountTargets(chain) {
      const p = await key.getAddress(chain).catch(() => null);
      return [[safe, 'the Safe the agent proposes from', true], ...(p ? [[p, 'the Safe proposer key', true]] : [])];
    },
    /**
     * Proposes one CALL from the Safe (never a delegatecall) at the next free nonce (the Safe's on-chain nonce or one
     * above the highest pending proposal). Returns { safeTxHash, nonce, sender, version, queue }.
     */
    async propose(ctx, chain, { to, data = '0x', valueWei = 0n, origin = '' }) {
      if (chain !== cfg.chain) throw signerError(`the safe-propose signer proposes for Safe ${safe} on ${cfg.chain} only`, 'not_sent');
      const rpc = ctx?.rpc ?? d.rpc;
      let version, onchain;
      try { [version, onchain] = await Promise.all([safeVersion(rpc, chain, safe), safeNonce(rpc, chain, safe)]); } catch (e) { throw signerError(`could not read Safe ${safe} on ${chain} (${e?.message ?? e})`, 'not_sent'); }
      if (!versionSupported(version)) throw signerError(`Safe ${safe} reports version ${version}: proposals need Safe 1.3.0 or later`, 'not_sent');
      const pending = await svc.pendingNonces(safe, onchain).catch((e) => { throw signerError(`could not read the pending queue: ${e.message}`, 'not_sent'); });
      const nonce = pending.reduce((m, n) => (n + 1n > m ? n + 1n : m), onchain);
      const tx = { to: getAddress(to), value: BigInt(valueWei).toString(), data: lc(data || '0x'), operation: 0, safeTxGas: '0', baseGas: '0', gasPrice: '0', gasToken: ZERO, refundReceiver: ZERO, nonce: Number(nonce) };
      const typed = safeTxTypedData(chain, safe, tx);
      const hash = hashOf(chain, safe, tx);
      const sender = getAddress(await key.getAddress(chain));
      const signature = await verifyTypedSignature(typed, await key.signTypedData(chain, typed), sender);
      try {
        await svc.propose(safe, { ...tx, contractTransactionHash: hash, sender, signature, origin: String(origin).slice(0, 200) });
      } catch (e) { e.broadcast = 'not_sent'; throw e; }
      return { safeTxHash: hash, nonce: Number(nonce), sender, version, ...(queueUrl && { queue: queueUrl }) };
    },
    /**
     * Settles open proposals of this Safe from the service and the chain: executed (the receipt shows ExecutionSuccess for
     * this safeTxHash, or the receipt cannot be read: counted, the conservative side) -> a spend of the agent that
     * proposed it, dated by the ExecutionSuccess block time when readable, else by the record time; executed with
     * ExecutionFailure, or isSuccessful false -> failed; not executed while the Safe's nonce moved past it -> replaced.
     * Best effort: a proposal that cannot be read stays open. Returns the settled entries.
     */
    async reconcile(ctx, { max = 20 } = {}) {
      const rpc = ctx?.rpc ?? d.rpc;
      const out = [];
      const open = openSafeProposals({ safe, chain: cfg.chain }).slice(0, max);
      if (!open.length) return out;
      let onchain = null;
      try { onchain = await safeNonce(rpc, cfg.chain, safe); } catch { onchain = null; }
      for (const p of open) {
        let t;
        try { t = await svc.transaction(p.safeTxHash); } catch { continue; }
        if (!t || lc(t.safeTxHash ?? p.safeTxHash) !== p.safeTxHash || (t.safe && lc(t.safe) !== lc(safe))) continue;
        let e = null;
        if (t.isExecuted) {
          // the spend is dated by the ExecutionSuccess block time when it can be read, else by the record time (policy.js)
          const seen = t.transactionHash ? await executionResult(rpc, cfg.chain, safe, t.transactionHash, p.safeTxHash) : null;
          const failed = seen?.outcome === 'failure' || (seen?.outcome == null && t.isSuccessful === false);
          e = settleSafeProposal(p.safeTxHash, { outcome: failed ? 'failed' : 'executed', txHash: t.transactionHash, ...(seen?.outcome === 'success' && { executedAt: seen.blockTime, block: seen.blockNumber }) });
        } else if (onchain != null && onchain > BigInt(p.nonce)) {
          e = settleSafeProposal(p.safeTxHash, { outcome: 'replaced' });
        }
        if (e) out.push(e);
      }
      return out;
    },
    open: () => openSafeProposals({ safe, chain: cfg.chain }),
    sendTransaction: refuse, sendCalls: refuse, signTransaction: refuse, signTypedData: refuse,
  };
  return s;
}
