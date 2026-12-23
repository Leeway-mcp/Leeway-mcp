// The key on this machine (LEEWAY_AGENT_KEY, the key file, or the OS keystore with LEEWAY_AGENT_KEY_STORE=os), as a signer.
//   localSigner  LEEWAY_SIGNER=local: wallet.js signs and broadcasts plain transactions (the 0.7 path, unchanged)
//   smartSigner  LEEWAY_SIGNER=smart (or LEEWAY_ACCOUNT=smart): wallet.js sends ERC-4337 user operations (atomic batches)
//   localKeySigner  the same key as the Safe delegate or proposer (LEEWAY_SAFE_KEY_SIGNER=local)
import { loadAccount, sendTransaction as walletSendTransaction, sendCalls as walletSendCalls, smartAccount, NO_WALLET } from '../wallet.js';
import { signerError, prepareTransaction, broadcast, receiptOf, sendSequentially } from './common.js';

const NO_KEY = NO_WALLET;
function key() {
  // LEEWAY_AGENT_KEY_STORE=os: a keystore that cannot be reached means nothing was signed or sent
  let a;
  try { a = loadAccount(); } catch (e) { throw signerError(`the agent key cannot be loaded: ${e.message}`, 'not_sent'); }
  if (!a) throw signerError(NO_KEY, 'not_sent');
  return a;
}
const keyInfo = () => { let a = null; try { a = loadAccount(); } catch { /* shown as no address */ } return a ? { address: a.address, key_source: a.keySource } : { address: null }; };

export function localSigner(d) {
  const s = {
    name: 'local',
    capabilities: { sendTransaction: true, signTransaction: true, signTypedData: true, batch: 'sequential', swaps: true, x402: true, mpp: true, transfersOnly: false, proposes: false },
    describe: () => ({ signer: 'local', ...keyInfo() }),
    configured: () => { try { return Boolean(loadAccount()); } catch { return false; } },
    getAddress: async () => key().address,
    async signTransaction(chain, call) { const a = key(); return a.signTransaction(await prepareTransaction(d.rpc, chain, { from: a.address, ...call })); },
    sendTransaction: (chain, call) => walletSendTransaction(chain, call),
    // wallet.js sendCalls itself: execute.js pre-flights an approved spend only when this is the sender
    sendCalls: walletSendCalls,
    signTypedData: async (chain, typed) => key().signTypedData(typed),
    payer: async () => key(),
  };
  return s;
}

export function smartSigner() {
  return {
    name: 'smart',
    capabilities: { sendTransaction: true, signTransaction: false, signTypedData: true, batch: 'atomic', swaps: true, x402: true, mpp: true, transfersOnly: false, proposes: false },
    describe: () => ({ signer: 'smart', owner: keyInfo().address, key_source: keyInfo().key_source, smart_account: 'Coinbase Smart Wallet (ERC-4337)' }),
    configured: () => { try { return Boolean(loadAccount()); } catch { return false; } },
    getAddress: async (chain) => (await smartAccount(chain)).address,
    async sendTransaction(chain, call) { return (await walletSendCalls(chain, [call]))[0]; },
    sendCalls: walletSendCalls,
    async signTransaction() { throw signerError('a smart account sends user operations: it has no signed transaction to hand out', 'not_sent'); },
    // x402 authorizations are signed by the owner key (the payer is the EOA), as in 0.7
    signTypedData: async (chain, typed) => key().signTypedData(typed),
    payer: async () => key(),
  };
}

/** The local key as the Safe delegate / proposer: prepares, signs, broadcasts and waits through the signer's RPC. */
export function localKeySigner(d) {
  const s = {
    name: 'local',
    capabilities: { sendTransaction: true, signTransaction: true, signTypedData: true, batch: 'sequential' },
    describe: () => ({ signer: 'local', ...keyInfo() }),
    configured: () => { try { return Boolean(loadAccount()); } catch { return false; } },
    getAddress: async () => key().address,
    async signTransaction(chain, call) { const a = key(); return a.signTransaction(await prepareTransaction(d.rpc, chain, { from: a.address, ...call })); },
    async sendTransaction(chain, call) {
      let signed;
      try { signed = await s.signTransaction(chain, call); } catch (e) { throw Object.assign(e, { broadcast: 'not_sent' }); }
      return receiptOf(d.rpc, chain, await broadcast(d.rpc, chain, signed), { account: 'eoa', ...d.receipt });
    },
    sendCalls: (chain, calls) => sendSequentially(s, chain, calls),
    signTypedData: async (chain, typed) => key().signTypedData(typed),
  };
  return s;
}
