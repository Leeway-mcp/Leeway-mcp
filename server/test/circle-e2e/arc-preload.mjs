// TEST-ONLY preload for the Leeway MCP server process of the offline Arc run (scripts/e2e-arc-testnet.mjs --mock,
// node --import <this file>). It changes nothing in Leeway's code paths; it only decides where the network goes:
//
//   E2E_ARC_MOCK_RPC   http://127.0.0.1:<port> of test/circle-e2e/arc-mock.mjs: Leeway's arc-testnet RPC
//
// Leeway's chain table (src/data.js CHAINS) is read at call time, so pointing the arc-testnet entry at the mock here,
// before any Leeway module runs, sends every chain read there. The fetch guard is the fence: only loopback hosts are
// reachable (the mock chain and the test seller); GoPlus address reputation gets a canned "not flagged" answer; every
// other host is refused. Nothing leaves this machine. The live run (--live) uses no preload.
import { CHAINS } from '../../src/data.js';

const local = process.env.E2E_ARC_MOCK_RPC;
if (!local || !/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(local)) throw new Error('arc preload: E2E_ARC_MOCK_RPC must be http://127.0.0.1:<port>');
if (!CHAINS['arc-testnet']) throw new Error('arc preload: arc-testnet is not a known chain (LEEWAY_CIRCLE=preview is not set)');
CHAINS['arc-testnet'].rpc = local;

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const url = new URL(href);
  if (url.hostname === 'api.gopluslabs.io' && url.pathname.startsWith('/api/v1/address_security')) {
    return new Response(JSON.stringify({ code: 1, message: 'OK', result: { phishing_activities: '0', sanctioned: '0', contract_address: '0' } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (!LOOPBACK.has(url.hostname)) throw new Error(`arc preload: ${url.host} is not reachable during the offline run`);
  return realFetch(input, init);
};
