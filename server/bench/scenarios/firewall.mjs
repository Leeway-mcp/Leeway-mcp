// Scenario (e): the Leeway Firewall (`leeway-mcp proxy`) round trip. The proxy runs as a child process with
// test/fixtures/chain-stub.mjs preloaded (its simulation, prices and reputation are answered locally); the "upstream"
// node is a tiny HTTP server in this process that answers at once. Everything is on 127.0.0.1.
//   direct_call      eth_call straight to the stub upstream (no proxy): the HTTP baseline
//   proxy_call       eth_call through the proxy (a read: passed through)
//   proxy_send_ok    eth_sendTransaction $3 through the proxy: parsed, simulated, policy allow, forwarded, recorded in the ledger
//   proxy_send_deny  eth_sendTransaction $3,000: parsed, simulated, refused by policy (-32041), not forwarded
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { argsOf, emit, measure, once, stats, writeLedger } from '../lib.mjs';

const a = argsOf();
const size = a.size ?? 0;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', '..', 'src', 'index.js');
const PRELOAD = pathToFileURL(path.join(HERE, '..', '..', 'test', 'fixtures', 'chain-stub.mjs')).href;
writeLedger(process.env.LEEWAY_LEDGER, { entries: size, seed: a.seed ?? 42 });

const answer = (j) => {
  switch (j.method) {
    case 'eth_chainId': return { result: '0x14a34' }; // base-sepolia
    case 'eth_call': return { result: '0x' + '00'.repeat(31) + '2a' };
    case 'eth_sendTransaction': return { result: '0x' + 'aa'.repeat(32) };
    default: return { error: { code: -32601, message: `upstream: ${j.method} not found` } };
  }
};
let forwardedSends = 0;
const up = http.createServer((req, res) => {
  let b = '';
  req.on('data', (c) => { b += c; });
  req.on('end', () => {
    const j = JSON.parse(b);
    if (j.method === 'eth_sendTransaction') forwardedSends++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: j.id, ...answer(j) }));
  });
});
await new Promise((ok) => up.listen(0, '127.0.0.1', ok));
const UP = `http://127.0.0.1:${up.address().port}`;
const port = await new Promise((ok) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });

const env = { ...process.env, LEEWAY_EXECUTION: 'off', LEEWAY_AGENT_KEY_FILE: path.join(path.dirname(process.env.LEEWAY_LEDGER), 'no-agent-key.json') };
let child, err = '';
const start = await once(() => new Promise((ok, no) => {
  child = spawn(process.execPath, ['--import', PRELOAD, SERVER, 'proxy', '--upstream', UP, '--port', String(port)], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  const t = setTimeout(() => no(new Error(`proxy did not start: ${err}`)), 60000);
  child.stderr.on('data', (d) => { err += d; if (/listening on/.test(err)) { clearTimeout(t); ok(); } });
  child.on('exit', (code) => { clearTimeout(t); no(new Error(`proxy exited ${code}: ${err}`)); });
}));

let id = 1;
const rpc = async (base, method, params) => {
  const r = await fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: id++, method, params }) });
  return r.json();
};
const PROXY = `http://127.0.0.1:${port}`;
const FROM = '0x9999999999999999999999999999999999999991';
const TO = '0x1234567890123456789012345678901234567890';
const wei = (usd) => '0x' + (BigInt(Math.round(usd * 1e6)) * 10n ** 12n / 3000n).toString(16); // ETH at $3000 in the stub
const callArgs = [{ to: TO, data: '0x70a08231' + '00'.repeat(32) }, 'latest'];
const out = { scenario: 'firewall', size, metrics: {} };
try {
  const ok = await rpc(PROXY, 'eth_sendTransaction', [{ from: FROM, to: TO, value: wei(3) }]);
  const no = await rpc(PROXY, 'eth_sendTransaction', [{ from: FROM, to: TO, value: wei(3000) }]);
  if (ok.result !== '0x' + 'aa'.repeat(32)) throw new Error(`allowed send was not forwarded: ${JSON.stringify(ok).slice(0, 300)}`);
  if (no.error?.code !== -32041) throw new Error(`refused send was not refused: ${JSON.stringify(no).slice(0, 300)}`);
  const it = (n) => ({ warmup: a.warmup ?? 10, iters: n });
  out.metrics.start = { n: 1, median_ms: start.ms, p95_ms: start.ms, p99_ms: start.ms, ops_s: Number((1000 / start.ms).toFixed(2)) };
  // reads measured on a settled ledger: 2.5 s after the last write (see e2e-stdio.mjs)
  await new Promise((r) => setTimeout(r, a.settleMs ?? 2500));
  out.metrics.direct_call = stats(await measure(() => rpc(UP, 'eth_call', callArgs), it(a.iters ?? 300)));
  out.metrics.proxy_call = stats(await measure(() => rpc(PROXY, 'eth_call', callArgs), it(a.iters ?? 300)));
  const before = forwardedSends;
  out.metrics.proxy_send_ok = stats(await measure(async () => { const r = await rpc(PROXY, 'eth_sendTransaction', [{ from: FROM, to: TO, value: wei(3) }]); if (!r.result) throw new Error(JSON.stringify(r)); }, it(a.sendIters ?? 100)));
  out.metrics.proxy_send_deny = stats(await measure(async () => { const r = await rpc(PROXY, 'eth_sendTransaction', [{ from: FROM, to: TO, value: wei(3000) }]); if (r.error?.code !== -32041) throw new Error(JSON.stringify(r)); }, it(a.sendIters ?? 100)));
  out.forwarded_sends = forwardedSends - before;
} catch (e) {
  throw new Error(`${e.message}\nproxy stderr: ${err.slice(-1500)}`);
} finally {
  child.kill();
  up.close();
}
emit(out);
