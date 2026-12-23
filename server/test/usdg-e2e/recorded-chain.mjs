// Robinhood Chain as recorded in test/fixtures/x402-usdg/robinhood-chain.json (written by `node test/x402-usdg-e2e.js
// --live --record`): what the USDG contract answered to read-only calls on mainnet. Used by test/x402-usdg-e2e.js, and
// through test/usdg-e2e/preload.mjs by the Leeway server of `scripts/e2e-usdg-live.mjs --mock`. Reads only: any other
// method is answered with an error and reported to `onRefused`.
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { toFunctionSelector, toHex } from 'viem';

export const RH_RPC = 'https://rpc.mainnet.chain.robinhood.com';
export const USDG = '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168';
export const FIXTURE_FILE = fileURLToPath(new URL('../fixtures/x402-usdg/robinhood-chain.json', import.meta.url));
export const loadRecording = () => JSON.parse(fs.readFileSync(FIXTURE_FILE, 'utf8'));
/** selector -> the function the recording names (its `reads` keys) */
export const SEL = Object.fromEntries(['name()', 'symbol()', 'decimals()', 'DOMAIN_SEPARATOR()', 'TRANSFER_WITH_AUTHORIZATION_TYPEHASH()', 'version()', 'eip712Domain()'].map((f) => [toFunctionSelector(f), f]));

/** A JSON-RPC handler (one request object in, one response object out) that answers from the recording. */
export function recordedRpc(fx, { onRefused = () => {} } = {}) {
  const usdg = USDG.toLowerCase();
  return ({ id, method, params = [] }) => {
    const ok = (result) => ({ jsonrpc: '2.0', id, result });
    if (method === 'eth_chainId') return ok(fx.chain_id);
    if (method === 'eth_blockNumber') return ok(toHex(fx.block));
    if (method === 'eth_getCode') return ok(String(params[0]).toLowerCase() === usdg ? fx.code : '0x');
    if (method === 'eth_call' && String(params[0]?.to ?? '').toLowerCase() === usdg) {
      // a function the recording does not hold reverts as version() did (the proxy's unknown-function error)
      const rec = fx.reads[SEL[String(params[0]?.data ?? params[0]?.input ?? '').slice(0, 10)] ?? 'version()'];
      return rec.error ? { jsonrpc: '2.0', id, error: rec.error } : ok(rec.result);
    }
    if (method === 'eth_call') return { jsonrpc: '2.0', id, error: { code: 3, message: 'execution reverted', data: '0x' } };
    onRefused(method);
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `recorded Robinhood Chain: ${method} is not in the recording` } };
  };
}
