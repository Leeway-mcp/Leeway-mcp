// Preload for the Leeway processes of the fork run (node --import <this file>): points Leeway's Base Sepolia RPC at the
// local anvil fork and refuses to broadcast anything to any other host. Used only by test/onchain-e2e/run.mjs.
//
//   E2E_FORK_LOCAL_RPC   http://127.0.0.1:<port> of the anvil fork (required)
//
// Leeway's chain table (src/data.js CHAINS) is read at call time by data.rpc() and wallet.js, so changing the entry
// here, before any Leeway module runs, sends every Base Sepolia read, simulation and transaction to the fork. The fetch
// guard is a second fence: a signed transaction or user operation can only leave this process towards 127.0.0.1.
import { CHAINS } from '../../src/data.js';

const local = process.env.E2E_FORK_LOCAL_RPC;
if (!local || !/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(local)) throw new Error('fork-preload: E2E_FORK_LOCAL_RPC must be http://127.0.0.1:<port>');
CHAINS['base-sepolia'].rpc = local;

const SENDS = /"method"\s*:\s*"(eth_sendRawTransaction|eth_sendTransaction|eth_sendUserOperation|wallet_sendCalls)"/;
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
  const body = typeof init.body === 'string' ? init.body : '';
  if (url.hostname !== '127.0.0.1' && SENDS.test(body)) throw new Error(`fork-preload: refused to broadcast to ${url.host} during the fork run`);
  return realFetch(input, init);
};
