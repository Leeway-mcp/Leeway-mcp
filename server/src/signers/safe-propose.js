// Safe proposals as the last step (LEEWAY_SIGNER=safe-propose): nothing is executed. A request that passes Leeway's
// checks becomes a Safe transaction proposed to the Safe Transaction Service, signed by the proposer key (a Safe
// "proposer" / service delegate, which cannot confirm or execute), and the Safe owners sign it in their Safe app. The
// ledger records `safe_proposed` (not a spend); reconcile() turns a proposal into a spend once the Safe executed it,
// checked against the Safe's ExecutionSuccess event in the transaction receipt when the chain can be read. A proposal is
// settled as "replaced" (never a spend) only on evidence: the service lists another executed transaction at its nonce, or
// the Safe emitted no ExecutionSuccess / ExecutionFailure for it since it was proposed and a grace time has passed since its
// nonce was first seen used. Anything less leaves it open (a Transaction Service that lags behind the chain).
import { getAddress } from 'viem';
import { signerError, verifyTypedSignature } from './common.js';
import { ZERO, safeNonce, safeVersion, versionSupported, safeTxTypedData, safeTxHash as hashOf, executionResult, txService, safeControllers, T_EXECUTION_SUCCESS, T_EXECUTION_FAILURE } from './safe.js';
import { TX_SERVICE_SHORT_NAMES } from './config.js';
import { openSafeProposals, settleSafeProposal } from '../policy.js';

const lc = (s) => String(s ?? '').toLowerCase();
const REPLACE_GRACE_MS = 15 * 60_000;
const LOG_CHUNK = 5000n, LOG_CHUNKS = 40; // eth_getLogs ranges: at most 200,000 blocks are searched per proposal

export function safeProposeSigner(cfg, key, d) {
  const graceMs = Number.isFinite(d.safeReplaceGraceMs) ? d.safeReplaceGraceMs : REPLACE_GRACE_MS;
  const usedSeen = new Map(); // safeTxHash -> when this process first saw the Safe's nonce past the proposal's
  /**
   * The Safe's ExecutionSuccess / ExecutionFailure for this proposal since the block it was proposed at (eth_getLogs, in
   * chunks): { readable: false } when the logs cannot be read completely, else { readable: true, outcome, txHash }.
   */
  async function executionInLogs(rpc, p) {
    if (!Number.isSafeInteger(p.block) || p.block < 0) return { readable: false };
    try {
      const head = BigInt(await rpc(cfg.chain, 'eth_blockNumber', []));
      let from = BigInt(p.block);
      for (let i = 0; from <= head; i++, from += LOG_CHUNK) {
        if (i >= LOG_CHUNKS) return { readable: false };
        const to = from + LOG_CHUNK - 1n < head ? from + LOG_CHUNK - 1n : head;
        const logs = await rpc(cfg.chain, 'eth_getLogs', [{ address: safe, topics: [[T_EXECUTION_SUCCESS, T_EXECUTION_FAILURE]], fromBlock: '0x' + from.toString(16), toBlock: '0x' + to.toString(16) }]);
        if (!Array.isArray(logs)) return { readable: false };
        const mine = logs.filter((l) => lc(l?.address) === lc(safe) && lc(String(l?.data ?? '').slice(0, 66)) === p.safeTxHash);
        const hit = mine.find((l) => lc(l.topics?.[0]) === T_EXECUTION_SUCCESS) ?? mine.find((l) => lc(l.topics?.[0]) === T_EXECUTION_FAILURE);
        if (hit) return { readable: true, outcome: lc(hit.topics[0]) === T_EXECUTION_SUCCESS ? 'success' : 'failure', txHash: /^0x[0-9a-fA-F]{64}$/.test(String(hit.transactionHash)) ? lc(hit.transactionHash) : null };
      }
      return { readable: true, outcome: null };
    } catch { return { readable: false }; }
  }
  const safe = getAddress(cfg.address);
  const svc = txService(cfg, d);
  const queueUrl = TX_SERVICE_SHORT_NAMES[cfg.chain] && !process.env.LEEWAY_SAFE_TX_SERVICE_URL ? `https://app.safe.global/transactions/queue?safe=${TX_SERVICE_SHORT_NAMES[cfg.chain]}:${safe}` : null;
  const refuse = async () => { throw signerError('the safe-propose signer never executes: the Safe owners sign proposals in their Safe app', 'not_sent'); };

  const s = {
    name: 'safe-propose',
    capabilities: { sendTransaction: false, signTransaction: false, signTypedData: false, batch: false, swaps: false, x402: false, mpp: false, transfersOnly: false, proposes: true },
    chains: [cfg.chain],
    describe: () => ({ signer: 'safe-propose', safe, chain: cfg.chain, tx_service: new URL(cfg.txServiceUrl).host, proposer_key: key.name, ...(queueUrl && { queue: queueUrl }) }),
    getAddress: async () => safe,
    sender: (chain) => key.getAddress(chain),
    /**
     * doctor: the Safe on chain (version, nonce), the Transaction Service (API key, its view of the Safe, lag behind the
     * chain) and whether the proposer key is a delegate of the Safe. Reads only; signs and proposes nothing.
     */
    async probe(chain = cfg.chain) {
      const out = key.probe ? await key.probe(chain) : [];
      const rpc = d.rpc;
      let version, onchain, proposer;
      try { [version, onchain] = await Promise.all([safeVersion(rpc, chain, safe), safeNonce(rpc, chain, safe)]); } catch (e) { return [...out, { status: 'bad', text: `safe-propose: could not read Safe ${safe} on ${chain} (${e?.message ?? e})`, fix: 'check LEEWAY_SAFE_ADDRESS, LEEWAY_SAFE_CHAIN and the RPC' }]; }
      if (!versionSupported(version)) out.push({ status: 'bad', text: `safe-propose: Safe ${safe} reports version ${version}; proposals need Safe 1.3.0 or later`, fix: 'upgrade the Safe in Safe{Wallet}' });
      else out.push({ status: 'ok', text: `safe-propose: Safe ${safe} v${version} on ${chain}, nonce ${onchain}` });
      try { proposer = getAddress(await key.getAddress(chain)); } catch (e) { return [...out, { status: 'bad', text: `safe-propose: the proposer key is not usable (${e.message})`, fix: 'fix LEEWAY_SAFE_KEY_SIGNER and its settings' }]; }
      let info;
      try { info = await svc.safeInfo(safe); } catch (e) {
        const auth = e?.status === 401 || e?.status === 403;
        return [...out, { status: 'bad', text: `safe-propose: the Transaction Service refused (${e.message})`, fix: auth ? 'LEEWAY_SAFE_API_KEY was refused: Safe API keys are JWTs with an expiry; create a new one at developer.safe.global' : e?.status === 404 ? 'the service does not know this Safe on this chain: check LEEWAY_SAFE_CHAIN' : 'check LEEWAY_SAFE_TX_SERVICE_URL and that the service is reachable' }];
      }
      const owners = Array.isArray(info?.owners) ? info.owners.length : null;
      const svcNonce = info?.nonce != null ? BigInt(info.nonce) : null;
      out.push({ status: 'ok', text: `safe-propose: Transaction Service ${new URL(cfg.txServiceUrl).host} knows the Safe (${owners ?? '?'} owners, threshold ${info?.threshold ?? '?'}), API key accepted` });
      if (svcNonce != null && svcNonce < onchain) out.push({ status: 'warn', text: `safe-propose: the service's nonce (${svcNonce}) is behind the chain (${onchain}): it lags; executed proposals are settled from the chain's events meanwhile`, fix: 'nothing to do; Leeway never counts a lagging proposal as replaced' });
      if (owners != null && info.owners.some((o) => lc(o) === lc(proposer))) out.push({ status: 'warn', text: `safe-propose: the proposer key ${proposer} is a Safe OWNER: its proposals carry an owner signature`, fix: 'use a key that is a proposer only (Settings, Setup, Proposers), so the agent can never sign' });
      try {
        if (await svc.isDelegate(safe, proposer)) out.push({ status: 'ok', text: `safe-propose: ${proposer} is a proposer (service delegate) of the Safe` });
        else if (!(owners != null && info.owners.some((o) => lc(o) === lc(proposer)))) out.push({ status: 'bad', text: `safe-propose: ${proposer} is neither a proposer nor an owner of the Safe: the service will refuse every proposal (422)`, fix: 'in Safe{Wallet}: Settings, Setup, Proposers: add the key' });
      } catch (e) { out.push({ status: 'warn', text: `safe-propose: could not check the proposer with the service (${e.message})` }); }
      return out;
    },
    /**
     * Addresses a proposal never calls with data: the Safe, the proposer key, and every module enabled on the Safe, its
     * guard, module guard and fallback handler (read from the chain; throws when they cannot be read, and execute.js
     * then refuses calldata).
     */
    async accountTargets(chain, ctx) {
      const p = await key.getAddress(chain).catch(() => null);
      const controllers = await safeControllers(ctx?.rpc ?? d.rpc, chain, safe);
      return [[safe, 'the Safe the agent proposes from', true], ...(p ? [[p, 'the Safe proposer key', true]] : []), ...controllers.map(([a, what]) => [a, what, false])];
    },
    /**
     * Proposes one CALL from the Safe (never a delegatecall) at the next free nonce: the one `reserve` hands out under the
     * ledger lock (execute.js: on-chain nonce, pending proposals, recorded and in-flight ones), else the Safe's on-chain
     * nonce or one above the highest pending proposal. Returns { safeTxHash, nonce, sender, version, block, queue }.
     */
    async propose(ctx, chain, { to, data = '0x', valueWei = 0n, origin = '', reserve = null }) {
      if (chain !== cfg.chain) throw signerError(`the safe-propose signer proposes for Safe ${safe} on ${cfg.chain} only`, 'not_sent');
      const rpc = ctx?.rpc ?? d.rpc;
      let version, onchain;
      try { [version, onchain] = await Promise.all([safeVersion(rpc, chain, safe), safeNonce(rpc, chain, safe)]); } catch (e) { throw signerError(`could not read Safe ${safe} on ${chain} (${e?.message ?? e})`, 'not_sent'); }
      if (!versionSupported(version)) throw signerError(`Safe ${safe} reports version ${version}: proposals need Safe 1.3.0 or later`, 'not_sent');
      const pending = await svc.pendingNonces(safe, onchain).catch((e) => { throw signerError(`could not read the pending queue: ${e.message}`, 'not_sent'); });
      // the block before the proposal: reconcile searches the Safe's execution events from there
      const block = await Promise.resolve().then(() => rpc(chain, 'eth_blockNumber', [])).then((b) => Number(BigInt(b)), () => null);
      const nonce = reserve ? BigInt(reserve({ onchainNonce: onchain, pendingNonces: pending })) : pending.reduce((m, n) => (n + 1n > m ? n + 1n : m), onchain);
      const tx = { to: getAddress(to), value: BigInt(valueWei).toString(), data: lc(data || '0x'), operation: 0, safeTxGas: '0', baseGas: '0', gasPrice: '0', gasToken: ZERO, refundReceiver: ZERO, nonce: Number(nonce) };
      const typed = safeTxTypedData(chain, safe, tx);
      const hash = hashOf(chain, safe, tx);
      const sender = getAddress(await key.getAddress(chain));
      const signature = await verifyTypedSignature(typed, await key.signTypedData(chain, typed), sender);
      try {
        await svc.propose(safe, { ...tx, contractTransactionHash: hash, sender, signature, origin: String(origin).slice(0, 200) });
      } catch (e) { e.broadcast = 'not_sent'; throw e; }
      return { safeTxHash: hash, nonce: Number(nonce), sender, version, block: Number.isSafeInteger(block) ? block : null, ...(queueUrl && { queue: queueUrl }) };
    },
    /**
     * Settles open proposals of this Safe from the service and the chain: executed (the receipt shows ExecutionSuccess for
     * this safeTxHash, or the receipt cannot be read: counted, the conservative side) -> a spend of the agent that
     * proposed it, dated by the ExecutionSuccess block time when readable, else by the record time; executed with
     * ExecutionFailure, or isSuccessful false -> failed. Not executed according to the service while the Safe's nonce moved
     * past it: the chain decides first (its ExecutionSuccess / ExecutionFailure since the proposal), then "replaced" only on
     * evidence (another executed transaction at that nonce in the service, or no execution event in readable logs once the
     * grace time since the nonce was first seen used has passed). Best effort: a proposal that cannot be read stays open.
     * Returns the settled entries.
     */
    async reconcile(ctx, { max = 50 } = {}) {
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
          if (!usedSeen.has(p.safeTxHash)) usedSeen.set(p.safeTxHash, Date.now());
          const logs = await executionInLogs(rpc, p);
          if (logs.outcome === 'success') {
            const seen = logs.txHash ? await executionResult(rpc, cfg.chain, safe, logs.txHash, p.safeTxHash) : null;
            e = settleSafeProposal(p.safeTxHash, { outcome: seen?.outcome === 'failure' ? 'failed' : 'executed', txHash: logs.txHash, ...(seen?.outcome === 'success' && { executedAt: seen.blockTime, block: seen.blockNumber }) });
          } else if (logs.outcome === 'failure') {
            e = settleSafeProposal(p.safeTxHash, { outcome: 'failed', txHash: logs.txHash });
          } else {
            const others = await svc.executedAt(safe, p.nonce).catch(() => null);
            const replacedBy = (others ?? []).some((x) => x?.isExecuted && /^0x[0-9a-fA-F]{64}$/.test(String(x.safeTxHash)) && lc(x.safeTxHash) !== p.safeTxHash && (!x.safe || lc(x.safe) === lc(safe)) && String(x.nonce) === String(p.nonce));
            if (replacedBy || (logs.readable && Date.now() - usedSeen.get(p.safeTxHash) >= graceMs)) e = settleSafeProposal(p.safeTxHash, { outcome: 'replaced' });
          }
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
