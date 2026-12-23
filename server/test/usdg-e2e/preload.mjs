// TEST-ONLY preload for the Leeway MCP server process of `scripts/e2e-usdg-live.mjs --mock` (node --import <this file>).
// It changes nothing in Leeway's code paths; it only decides where the network goes:
//   - Robinhood Chain's RPC (rpc.mainnet.chain.robinhood.com) is answered from the mainnet recording
//     (test/fixtures/x402-usdg/robinhood-chain.json): chain id, the USDG proxy's code, name(), decimals(),
//     DOMAIN_SEPARATOR(); anything but a read is refused;
//   - GoPlus address reputation gets a canned "not flagged" answer;
//   - loopback hosts (the stand-in merchant) are reached; every other host is refused.
// Nothing leaves this machine. The live run (--live) uses no preload.
import { RH_RPC, loadRecording, recordedRpc } from './recorded-chain.mjs';

if (process.env.E2E_USDG_MOCK !== '1') throw new Error('usdg preload: for scripts/e2e-usdg-live.mjs --mock only (E2E_USDG_MOCK=1)');
const answer = recordedRpc(loadRecording(), { onRefused: (m) => process.stderr.write(`[usdg preload] refused ${m}\n`) });
const RH_HOST = new URL(RH_RPC).host;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init = {}) => {
  const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const url = new URL(href);
  if (url.host === RH_HOST) {
    const body = JSON.parse(init.body);
    return new Response(JSON.stringify(Array.isArray(body) ? body.map(answer) : answer(body)), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (url.hostname === 'api.gopluslabs.io' && url.pathname.startsWith('/api/v1/address_security')) {
    return new Response(JSON.stringify({ code: 1, message: 'OK', result: { phishing_activities: '0', sanctioned: '0', contract_address: '0' } }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  if (!LOOPBACK.has(url.hostname)) throw new Error(`usdg preload: ${url.host} is not reachable during the offline run`);
  return realFetch(input, init);
};
