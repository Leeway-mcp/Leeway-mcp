// An AgentKit-style EVM wallet provider, written with viem only. It follows the send path of Coinbase AgentKit's
// ViemWalletProvider (typescript/agentkit/src/wallet-providers/viemWalletProvider.ts on github.com/coinbase/agentkit,
// read 2026-12-29):
//
//   - it is built from a viem WalletClient, and keeps a SEPARATE public client for fees, gas, reads and receipts,
//     whose URL is `rpcUrl`, else process.env.RPC_URL, else the chain's default public RPC;
//   - sendTransaction estimates the fees and the gas on that public client (gas x 1.2), then calls
//     walletClient.sendTransaction. With a local account (privateKeyToAccount) viem signs in this process and sends
//     eth_sendRawTransaction over the WalletClient's transport;
//   - nativeTransfer sends, then waits for the receipt on the public client.
//
// So two URLs decide where the agent's traffic goes: the WalletClient's transport (the send) and rpcUrl / RPC_URL
// (everything else). Point both at the Leeway Firewall. This class refuses to start without an explicit rpcUrl, so a
// read can never fall back to a public RPC by accident. It is not AgentKit and has none of AgentKit's actions; it is
// the smallest thing that sends the same requests, for an offline demo.
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'server', 'package.json'));
const { createPublicClient, encodeFunctionData, http, parseAbi } = require('viem');

const ERC20 = parseAbi(['function approve(address spender, uint256 amount) returns (bool)', 'function transfer(address to, uint256 amount) returns (bool)']);

export class RpcWalletProvider {
  #walletClient;
  #publicClient;
  #gasLimitMultiplier;

  /**
   * @param walletClient a viem WalletClient with an account and a chain (its transport is where sends go)
   * @param opts.rpcUrl  the URL of the public client (fees, gas, reads, receipts); AgentKit's option of the same name
   * @param opts.fetchOptions passed to the public client's http transport (e.g. an Authorization header)
   */
  constructor(walletClient, { rpcUrl, fetchOptions, gasLimitMultiplier = 1.2 } = {}) {
    if (!walletClient?.account || !walletClient?.chain) throw new Error('RpcWalletProvider needs a WalletClient with an account and a chain');
    // viem fallback() moves to the next URL on every error, a Leeway refusal or hold included: the next URL would
    // broadcast what the firewall refused. The firewall must be the only transport in the send path
    if (walletClient.transport?.type === 'fallback') throw new Error('RpcWalletProvider: the WalletClient uses a fallback() transport; on a Leeway refusal or hold it would send the transaction through the next RPC. Use the firewall as the only transport');
    if (!rpcUrl) throw new Error('RpcWalletProvider: pass rpcUrl (the Leeway Firewall URL); without it AgentKit falls back to RPC_URL or the chain\'s public RPC');
    this.#walletClient = walletClient;
    this.#publicClient = createPublicClient({ chain: walletClient.chain, transport: http(rpcUrl, { retryCount: 0, ...(fetchOptions && { fetchOptions }) }) });
    this.#gasLimitMultiplier = Math.max(gasLimitMultiplier, 1);
  }

  getAddress() { return this.#walletClient.account.address; }
  getNetwork() { return { protocolFamily: 'evm', chainId: String(this.#walletClient.chain.id) }; }
  getPublicClient() { return this.#publicClient; }

  /** AgentKit's send path: fees and gas from the public client, the send through the WalletClient. */
  async sendTransaction(transaction) {
    const account = this.#walletClient.account;
    const fees = await this.#publicClient.estimateFeesPerGas();
    const gasLimit = await this.#publicClient.estimateGas({ account, to: transaction.to, value: transaction.value, data: transaction.data });
    const gas = BigInt(Math.round(Number(gasLimit) * this.#gasLimitMultiplier));
    return this.#walletClient.sendTransaction({
      account, chain: this.#walletClient.chain, to: transaction.to, value: transaction.value, data: transaction.data,
      gas, maxFeePerGas: fees.maxFeePerGas, maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
    });
  }

  waitForTransactionReceipt(hash) { return this.#publicClient.waitForTransactionReceipt({ hash, pollingInterval: 50, timeout: 10_000 }); }

  /** Native coin transfer of `value` wei, as AgentKit's nativeTransfer: send, then wait for the receipt. */
  async nativeTransfer(to, value) {
    const hash = await this.sendTransaction({ to, value: BigInt(value) });
    const receipt = await this.waitForTransactionReceipt(hash);
    return receipt.transactionHash;
  }

  /** ERC-20 approve(spender, amount), the call an AgentKit swap or DeFi action makes before it trades. */
  approve(token, spender, amount) {
    return this.sendTransaction({ to: token, value: 0n, data: encodeFunctionData({ abi: ERC20, functionName: 'approve', args: [spender, BigInt(amount)] }) });
  }
}
