// Test fixture (`node --import`): the chain stub (chain-stub.mjs: nothing leaves this machine), plus override hosts.
// JSON-RPC to a host ending in `.fork.test` is answered by the stub as if it were that chain's built-in RPC, and every
// JSON-RPC request is recorded with its host (STUB_LOG, kind RPC), so a test can show which endpoint each chain used
// and that no request reached the built-in public RPC of an overridden chain. The chain id a `.fork.test` host serves
// comes from its first label: <chainId>.fork.test.
import fs from 'node:fs';
import './chain-stub.mjs';

const stub = globalThis.fetch;
const LOG = process.env.STUB_LOG;
const rec = (o) => { if (LOG) fs.appendFileSync(LOG, JSON.stringify({ t: Date.now(), ...o }) + '\n'); };
const json = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } });

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url ?? String(input));
  let body = null;
  try { body = init.body ? JSON.parse(init.body) : null; } catch { body = null; }
  const methods = Array.isArray(body) ? body.map((b) => b?.method) : body?.method ? [body.method] : [];
  if (methods.length) rec({ kind: 'RPC', host: url.host, methods });
  if (url.host.endsWith('.fork.test')) {
    const id = Number(url.host.split('.')[0]);
    // eth_chainId answers the chain the host name says; the rest is the base-sepolia stub's semantic chain
    if (methods.length === 1 && methods[0] === 'eth_chainId' && !Array.isArray(body)) return json({ jsonrpc: '2.0', id: body.id, result: '0x' + id.toString(16) });
    return stub('https://base-sepolia-rpc.publicnode.com/', init);
  }
  return stub(input, init);
};
