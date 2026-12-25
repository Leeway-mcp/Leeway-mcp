// Headless Chromium for the Explore screens' smoke tests, over the DevTools protocol with Node's own WebSocket and http
// (Node 22+, no npm package). Serves site/ on 127.0.0.1, phone size 390x844, records uncaught errors, CSP violations
// and every request that leaves the page's own origin. Only the browser this file starts is closed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const siteDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png', '.jsonl': 'text/plain' };

export async function startBrowser({ chrome = process.env.LEEWAY_CHROME || process.env.CHROME_BIN, shots = null, width = 390, height = 844, reducedMotion = false } = {}) {
  if (!chrome || !fs.existsSync(chrome)) throw new Error('set LEEWAY_CHROME (or CHROME_BIN) to a Chromium/Chrome binary');
  if (shots) fs.mkdirSync(shots, { recursive: true });
  const server = http.createServer((req, res) => {
    let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
    if (p.endsWith('/')) p += 'index.html';
    const file = path.join(siteDir, p);
    if (!file.startsWith(siteDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const profile = fs.mkdtempSync(path.join(process.env.TMPDIR || process.env.TEMP || os.tmpdir(), 'leeway-explore-chrome-'));
  const proc = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--metrics-recording-only', '--no-sandbox', 'about:blank'], { stdio: 'ignore' });
  let wsUrl = null;
  for (let i = 0; i < 150 && !wsUrl; i++) {
    await sleep(100);
    try { const [port, p] = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n'); wsUrl = `ws://127.0.0.1:${port}${p}`; } catch { /* not yet */ }
  }
  const close = async () => {
    try { proc.kill(); } catch { /* gone */ }
    server.close();
    await sleep(400);
    try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* chrome may still hold a file */ }
  };
  if (!wsUrl) { await close(); throw new Error('Chromium did not start'); }
  const ws = new WebSocket(wsUrl);
  await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
  let seq = 0;
  const pending = new Map(), listeners = [];
  ws.onmessage = (m) => {
    const msg = JSON.parse(m.data);
    if (msg.id && pending.has(msg.id)) { const { ok, no } = pending.get(msg.id); pending.delete(msg.id); msg.error ? no(new Error(msg.error.message)) : ok(msg.result); }
    else if (msg.method) for (const l of listeners) l(msg);
  };
  const send = (method, params = {}, sessionId) => new Promise((ok, no) => { const id = ++seq; pending.set(id, { ok, no }); ws.send(JSON.stringify({ id, method, params, ...(sessionId && { sessionId }) })); });
  const HOOKS = `
    window.__errs = []; window.__csp = [];
    addEventListener('error', (e) => window.__errs.push(String(e.message || e)));
    addEventListener('unhandledrejection', (e) => window.__errs.push('unhandled: ' + String(e.reason && e.reason.message || e.reason)));
    document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI));
  `;
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId: S } = await send('Target.attachToTarget', { targetId, flatten: true });
  const foreign = [];
  listeners.push((m) => { if (m.sessionId === S && m.method === 'Network.requestWillBeSent') { const u = m.params.request.url; if (!u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('about:') && !u.startsWith('blob:')) foreign.push(u); } });
  await send('Page.enable', {}, S);
  await send('Network.enable', {}, S);
  await send('Runtime.enable', {}, S);
  await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: true }, S);
  if (reducedMotion) await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }, S);
  await send('Page.addScriptToEvaluateOnNewDocument', { source: HOOKS }, S);
  const ev = async (expr) => { const r = await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }, S); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };
  const waitFor = async (expr, ms = 15_000) => { const t = Date.now(); while (Date.now() - t < ms) { try { if (await ev(`Boolean(${expr})`)) return true; } catch { /* navigating */ } await sleep(80); } throw new Error(`timeout: ${expr}`); };
  const open = async (rel) => { await send('Page.navigate', { url: `${origin}${rel}` }, S); await waitFor('document.readyState === "complete"'); };
  const shot = async (name, { scroll = null, full = false } = {}) => {
    if (!shots) return;
    if (scroll !== null) { await ev(`(() => { const s = document.querySelector('.xp-dev__screen'); const el = ${JSON.stringify(scroll)} === 'bottom' ? null : document.querySelector(${JSON.stringify(scroll)}); s.scrollTop = el ? el.getBoundingClientRect().top + s.scrollTop - 12 : s.scrollHeight; })(), true`); await sleep(500); }
    let params = { format: 'png' };
    if (full) {
      const hgt = await ev('Math.ceil(document.querySelector(".xp-dev__screen").scrollHeight)');
      await send('Emulation.setDeviceMetricsOverride', { width, height: Math.min(hgt + 60, 6000), deviceScaleFactor: 2, mobile: true }, S);
      await sleep(400);
    }
    const { data } = await send('Page.captureScreenshot', params, S);
    if (full) await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 2, mobile: true }, S);
    fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, 'base64'));
  };
  const text = (sel) => ev(`(document.querySelector(${JSON.stringify(sel)}) || {}).textContent || ''`);
  return { origin, send, S, ev, waitFor, open, shot, text, foreign, close: async () => { try { ws.close(); } catch { /* closed */ } await close(); } };
}
