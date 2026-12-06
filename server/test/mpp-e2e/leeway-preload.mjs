// TEST-ONLY preload for the Leeway MCP server process of the MPP end-to-end run (node --import <this file>, started by
// test/mpp-e2e/run.mjs). It changes nothing in Leeway's code paths; it only decides where the network goes:
//
//   E2E_CHAIN_RPC   http://127.0.0.1:<port> of the local chain (the stub or anvil): Leeway's Base Sepolia RPC
//
// Leeway's chain table (src/data.js CHAINS) is read at call time by wallet.js publicClient, so pointing the Base
// Sepolia entry at the local chain here, before any Leeway module runs, sends every read, static call and settlement
// check there. The fetch guard is the fence: only loopback hosts are reachable (the local chain and the reference
// merchant on localhost); GoPlus address reputation gets a canned "known, not flagged" answer (reputation is not the
// subject of this run, see test/fixtures/goplus-clean.mjs); every other host is refused. Nothing leaves this machine.
import { CHAINS } from '../../src/data.js';

const local = process.env.E2E_CHAIN_RPC;
if (!local || !/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(local)) throw new Error('mpp-e2e preload: E2E_CHAIN_RPC must be http://127.0.0.1:<port>');
CHAINS['base-sepolia'].rpc = local;

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const url = new URL(href);
  if (url.hostname === 'api.gopluslabs.io' && url.pathname.startsWith('/api/v1/address_security')) {
    return new Response(JSON.stringify({ code: 1, message: 'OK', result: { phishing_activities: '0', sanctioned: '0', contract_address: '0' } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (!LOOPBACK.has(url.hostname)) throw new Error(`mpp-e2e preload: ${url.host} is not reachable during the local run`);
  return realFetch(input, init);
};
