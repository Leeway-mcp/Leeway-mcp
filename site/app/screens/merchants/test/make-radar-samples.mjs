// Makes test/radar-samples.js: the sample answers the Radar dev page, the browser smoke test and the shell's ?demo=1
// show. They are produced by the REAL crew module (community/crew/lib/miniapp/radar.mjs: the prober, the store, the
// routes) against sample merchants served on 127.0.0.1 over a simulated week of refreshes every 30 minutes. Nothing
// here is a real merchant: the hosts are <name>.example. One of them serves FLOPX's recorded public 402 answers
// (community/crew/test/fixtures/x402-radar) under a sample name, with a cost change made up for the demo.
// Run: node site/app/screens/merchants/test/make-radar-samples.mjs   (offline; needs community/node_modules for viem)
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../../../..');
const { createRadar } = await import(pathToFileURL(path.join(ROOT, 'community/crew/lib/miniapp/radar.mjs')).href);
const FIX = path.join(ROOT, 'community/crew/test/fixtures/x402-radar/flopx-2026-12-24');
const USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const POLY = '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359';
const PAY = ['0x6a1f3e2b9c4d5e6f708192a3b4c5d6e7f8091a2b', '0x7b2e4f3c0d5e6f708192a3b4c5d6e7f8091a2b3c', '0x8c3f5a4d1e6f708192a3b4c5d6e7f8091a2b3c4d', '0x9d4a6b5e2f708192a3b4c5d6e7f8091a2b3c4d5e', '0xae5b7c6f30819203b4c5d6e7f8091a2b3c4d5e6f'];
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const CYCLES = 336, STEP = 30 * 60_000;
const START = Date.parse('2026-12-18T00:03:00Z');
let c = 0; // the refresh being simulated
const rnd = (n) => { let x = (n * 2654435761) >>> 0; x ^= x >>> 15; x = Math.imul(x, 2246822519) >>> 0; x ^= x >>> 13; return (x >>> 0) / 4294967296; };

const flopx = (name) => JSON.parse(fs.readFileSync(path.join(FIX, `${name}.body`), 'utf8'));
const v2 = (res, accepts, url) => { res.writeHead(402, { 'content-type': 'application/json', 'payment-required': b64({ x402Version: 2, accepts, resource: { url } }) }); res.end(JSON.stringify({ x402Version: 2, accepts })); };
const v1 = (res, accepts) => { const b = JSON.stringify({ x402Version: 1, accepts }); res.writeHead(402, { 'content-type': 'application/json' }); res.end(b); };
const exactBase = (amount, payTo, network = 'eip155:8453', asset = USDC) => ({ scheme: 'exact', network, asset, amount, payTo, maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } });
const exactV1 = (amount, payTo) => ({ scheme: 'exact', network: 'base', asset: USDC, maxAmountRequired: amount, payTo, resource: 'x', maxTimeoutSeconds: 60, extra: { name: 'USD Coin', version: '2' } });

const MERCHANTS = {
  'gpu-index': { '/v1/export?gpu=H100_SXM&format=json': 'export', '/v1/baskets/custom?gpus=B200,B300': 'basket', '/v1/export?gpu=H100_SXM&preview': 'preview' },
  'weather-api': { '/v1/now': 1, '/v1/forecast': 1 },
  'search-agent': { '/v1/search': 1, '/v1/news': 1 },
  'ocr-tools': { '/v1/ocr': 1 },
  'img-gen': { '/v1/generate': 1 },
  'legacy-feed': { '/v1/feed': 1 },
  'broken-pay': { '/v1/data': 1 },
  'escrow-pay': { '/v1/stream': 1 },
  'polygon-maps': { '/v1/tiles': 1, '/v1/geocode': 1 },
};

function answer(name, url, req, res) {
  if (url === '/robots.txt') { res.writeHead(404); res.end(); return; }
  if (name === 'gpu-index') {
    if (url.includes('preview')) { const b = fs.readFileSync(path.join(FIX, 'export_gpu_H100_SXM_preview.body')); res.writeHead(200, { 'content-type': 'text/csv' }); res.end(b); return; }
    const j = flopx(url.startsWith('/v1/export') ? 'export_gpu_H100_SXM_format_json' : 'baskets_custom_gpus_B200_B300');
    if (url.startsWith('/v1/export') && c >= 214) { j.accepts[0].amount = '600000'; j.accepts[1].amount = '600000'; }
    res.writeHead(402, { 'content-type': 'application/json; charset=utf-8', 'payment-required': b64(j) }); res.end(JSON.stringify(j)); return;
  }
  if (name === 'weather-api') return v1(res, [exactV1(url === '/v1/now' ? '1000' : '2500', PAY[0])]);
  if (name === 'search-agent') {
    if (url === '/v1/news') return v2(res, [exactBase('20000', c >= 266 ? PAY[4] : PAY[1])], url);
    return v2(res, [exactBase(c >= 121 ? '8000' : '10000', PAY[1])], url);
  }
  if (name === 'ocr-tools') {
    const r = rnd(c + 7);
    if (r < 0.14) { req.socket.destroy(); return; }
    if (r < 0.2) { res.writeHead(502); res.end('bad gateway'); return; }
    return v2(res, [exactBase('30000', PAY[2])], url);
  }
  if (name === 'img-gen') return v2(res, [{ scheme: 'exact', network: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', asset: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', amount: '40000', payTo: '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin' }], url);
  if (name === 'legacy-feed') { if (c >= CYCLES - 96) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"items":[]}'); return; } return v1(res, [exactV1('5000', PAY[3])]); }
  if (name === 'broken-pay') { res.writeHead(402, { 'content-type': 'text/html' }); res.end('<html><body>Payment required</body></html>'); return; }
  if (name === 'escrow-pay') return v2(res, [{ scheme: 'batch-settlement', network: 'eip155:8453', asset: USDC, amount: '1000', payTo: PAY[3], extra: { minDeposit: '5000000' } }], url);
  if (name === 'polygon-maps') return v2(res, [exactBase(url === '/v1/tiles' ? '2000' : '4000', PAY[0], 'eip155:137', POLY)], url);
  res.writeHead(404); res.end();
}

const server = http.createServer((req, res) => {
  const name = String(req.headers.host || '').replace(/\.localhost(:\d+)?$/, '');
  if (!Object.hasOwn(MERCHANTS, name)) { res.writeHead(404); res.end(); return; }
  setTimeout(() => answer(name, req.url, req, res), name === 'ocr-tools' ? 25 : name === 'weather-api' ? 2 : 8);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;
const origin = (n) => `http://${n}.localhost:${port}`;
const tmp = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'radar-samples-'));
const indexFile = path.join(tmp, 'index.json');
fs.writeFileSync(indexFile, JSON.stringify({ schema: 'leeway-x402-index', method_version: '2.0.0', generated_at: '2026-12-07T13:26:16.744Z', endpoints: Object.entries(MERCHANTS).flatMap(([n, eps]) => Object.keys(eps).map((p) => ({ key: `${origin(n)}${p}` }))) }));

let clock = START;
const now = () => clock;
const lookup = (host, opts, cb) => cb(null, [{ address: '127.0.0.1', family: 4 }]);
const sentAlerts = [];
const notifier = { send: async (chat, text) => { sentAlerts.push({ chat, text }); return { ok: true }; } };
const radar = createRadar({ enabled: true, allowLoopback: true, indexFile, dataDir: path.join(tmp, 'data'), now, exclude: null, notifier, alerts: true, botUsername: 'LeewayProBot', log: () => {}, limits: { intervalMs: 0, perHostMs: 0 }, proberOptions: { lookup, intervalMs: 0, perHostMs: 0 } });
const SUB = '1000001';
radar.watches.add(SUB, `gpu-index.localhost:${port}`);
radar.watches.add(SUB, `search-agent.localhost:${port}`);
for (c = 0; c < CYCLES; c++) {
  await radar.runCycle();
  clock += STEP;
}
clock -= STEP; clock += 4 * 60_000; // "now": four minutes after the last refresh
const S = { sub: SUB };
const summary = (await radar.route({ method: 'GET', path: 'summary', session: S })).body;
const merchants = {};
for (const m of summary.merchants) merchants[m.host] = (await radar.route({ method: 'GET', path: `merchant/${m.host}`, session: S })).body;
const events = (await radar.route({ method: 'GET', path: 'events', session: S })).body;
const watches = (await radar.route({ method: 'GET', path: 'watches', session: S })).body;
server.close();
fs.rmSync(tmp, { recursive: true, force: true });

// sample names: <name>.localhost:<port> -> <name>.example, http -> https (the loopback port is an artefact of the run)
const out = { now: new Date(clock).toISOString(), summary: { ...summary, nextAt: new Date(clock + 26 * 60_000).toISOString() }, merchants, events, watches };
let text = JSON.stringify(out).split(`.localhost:${port}`).join('.example').split('http://').join('https://');
const header = `// GENERATED by make-radar-samples.mjs from the real community/crew/lib/miniapp/radar.mjs against sample merchants on\n// 127.0.0.1 over a simulated week (${CYCLES} refreshes, every 30 minutes). Sample data only: no host here is a real\n// merchant. Regenerate: node site/app/screens/merchants/test/make-radar-samples.mjs\n`;
fs.writeFileSync(path.join(HERE, 'radar-samples.js'), `${header}export const RADAR_SAMPLES = ${text};\n`);
console.log(`radar-samples.js: ${summary.merchants.length} hosts, ${Object.values(merchants).reduce((n, m) => n + m.endpoints.length, 0)} endpoints, ${events.events.length} events, ${sentAlerts.length} alerts, ${(text.length / 1024).toFixed(0)} KB`);
