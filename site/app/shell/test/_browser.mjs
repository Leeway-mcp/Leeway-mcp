// Headless Chromium over the DevTools protocol, with Node's own WebSocket and http (Node 22+, no npm package), and a
// static server shaped like leeway.icu (site/ on 127.0.0.1) with an optional fake /app-api. Used by shell.smoke.mjs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.png': 'image/png', '.txt': 'text/plain' };

/** Serves siteDir; `api(req, body)` answers /app-api/* (return { status, json }); requests are recorded. */
export async function startServer(siteDir, { api = null } = {}) {
  const log = [];
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, 'http://x');
    let p = decodeURIComponent(u.pathname);
    if (p.startsWith('/app-api/')) {
      let body = '';
      for await (const c of req) body += c;
      log.push({ method: req.method, path: p, auth: req.headers.authorization || '', body });
      const r = api ? await api({ method: req.method, path: p, headers: req.headers, body }) : { status: 404, json: { error: { code: 'not_found', message: 'no api here' } } };
      res.writeHead(r.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(r.json === undefined ? '' : JSON.stringify(r.json));
      return;
    }
    if (p.endsWith('/')) p += 'index.html';
    const file = path.join(siteDir, p);
    if (!file.startsWith(siteDir) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] || 'application/octet-stream', 'cache-control': 'no-store' });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { origin: `http://127.0.0.1:${server.address().port}`, log, close: () => server.close() };
}

export async function launchChrome(chrome) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-shell-chrome-'));
  const proc = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--no-default-browser-check',
    '--disable-extensions', '--disable-background-networking', '--disable-component-update', '--disable-sync', '--metrics-recording-only', '--no-sandbox', 'about:blank'], { stdio: 'ignore' });
  let wsUrl = null;
  for (let i = 0; i < 100 && !wsUrl; i++) {
    await sleep(100);
    try { const [port, p] = fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8').split('\n'); wsUrl = `ws://127.0.0.1:${port}${p}`; } catch { /* not yet */ }
  }
  if (!wsUrl) { proc.kill(); throw new Error('Chromium did not start'); }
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
  const close = async () => { ws.close(); proc.kill(); await sleep(300); try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* still held */ } };
  return { send, listeners, close };
}

export const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
export const PAGE_HOOKS = `
  window.__errs = []; window.__csp = []; window.__opened = [];
  addEventListener('error', (e) => window.__errs.push(String(e.message || e)));
  addEventListener('unhandledrejection', (e) => window.__errs.push('unhandled: ' + String(e.reason && e.reason.message || e.reason)));
  document.addEventListener('securitypolicyviolation', (e) => window.__csp.push(e.violatedDirective + ' ' + e.blockedURI));
  window.open = (u) => { window.__opened.push(String(u)); return null; };
`;
/** A fake Telegram.WebApp (default 8.0, dark, notch insets) recording every call; no request to telegram.org. */
export const fakeTelegram = ({ version = '8.0', scheme = 'dark', firstName = 'Ada', initData = 'query_id=x&user=%7B%7D&hash=y', bottom = 34, userId = 424242424 } = {}) => `
  (() => {
    const calls = []; const rec = (n) => (...a) => { calls.push([n, ...a]); };
    const button = (p) => { const hs = new Set(); return { hs, setParams: (o) => { calls.push([p + '.setParams', o]); if (o && o.text) b[p].text = o.text; }, show: () => { calls.push([p + '.show']); b[p].visible = true; }, hide: () => { calls.push([p + '.hide']); b[p].visible = false; }, onClick: (h) => hs.add(h), offClick: (h) => hs.delete(h), visible: false, text: '', click: () => hs.forEach((h) => h()) }; };
    const b = { main: button('main'), back: button('back') };
    const cmp = (a, c) => { const x = a.split('.').map(Number), y = c.split('.').map(Number); return (x[0] - y[0]) || ((x[1] || 0) - (y[1] || 0)); };
    window.Telegram = { WebApp: { calls, version: ${JSON.stringify(version)}, platform: 'ios', colorScheme: ${JSON.stringify(scheme)}, initData: ${JSON.stringify(initData)}, initDataUnsafe: { user: { first_name: ${JSON.stringify(firstName)}, id: ${Number(userId) || 0} }, start_param: '' },
      themeParams: { bg_color: '#ffffff', text_color: '#000000', button_color: 'javascript:alert(1)' }, isVersionAtLeast: (v) => cmp(${JSON.stringify(version)}, v) >= 0,
      ready: rec('ready'), expand: rec('expand'), setHeaderColor: rec('setHeaderColor'), setBackgroundColor: rec('setBackgroundColor'), setBottomBarColor: rec('setBottomBarColor'),
      disableVerticalSwipes: rec('disableVerticalSwipes'), openLink: rec('openLink'), openTelegramLink: rec('openTelegramLink'), onEvent: () => {},
      HapticFeedback: { impactOccurred: rec('impact'), notificationOccurred: rec('notify'), selectionChanged: rec('selection') },
      MainButton: b.main, BackButton: b.back, safeAreaInset: { top: 47, bottom: ${Number(bottom) || 0}, left: 0, right: 0 }, contentSafeAreaInset: { top: 46, bottom: 0, left: 0, right: 0 } } };
  })();
`;

export async function openPage(browser, { width, height, mobile, scale = 2, reducedMotion = true, extraScript = '', shots = null }) {
  const { send, listeners } = browser;
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const s = (m, p) => send(m, p, sessionId);
  const requests = [], exceptions = [], consoleErrors = [];
  listeners.push((msg) => {
    if (msg.sessionId !== sessionId) return;
    if (msg.method === 'Network.requestWillBeSent') requests.push(msg.params.request.url);
    if (msg.method === 'Runtime.exceptionThrown') exceptions.push(msg.params.exceptionDetails?.exception?.description || msg.params.exceptionDetails?.text);
    if (msg.method === 'Log.entryAdded' && msg.params.entry.level === 'error') consoleErrors.push(`${msg.params.entry.source}: ${msg.params.entry.text} ${msg.params.entry.url || ''}`);
    if (msg.method === 'Runtime.consoleAPICalled' && msg.params.type === 'error') consoleErrors.push(`console: ${msg.params.args.map((a) => a.value ?? a.description ?? '').join(' ')}`);
  });
  await s('Network.enable'); await s('Runtime.enable'); await s('Log.enable'); await s('Page.enable');
  await s('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: scale, mobile });
  if (mobile) { await s('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }); await s('Emulation.setUserAgentOverride', { userAgent: IPHONE_UA }); }
  await s('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: reducedMotion ? 'reduce' : 'no-preference' }] });
  await s('Page.addScriptToEvaluateOnNewDocument', { source: PAGE_HOOKS + extraScript });
  const ev = async (expr) => { const r = await s('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text); return r.result.value; };
  const until = async (expr, ms = 8000) => { const t = Date.now(); while (Date.now() - t < ms) { try { if (await ev(expr)) return true; } catch { /* page navigating */ } await sleep(50); } return false; };
  const go = async (url) => { await s('Page.navigate', { url }); await until('document.readyState === "complete"'); };
  const shot = async (name, settleMs = reducedMotion ? 200 : 900) => { if (!shots) return; await sleep(settleMs); const { data } = await s('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(shots, `${name}.png`), Buffer.from(data, 'base64')); };
  const metrics = async () => (await s('Performance.getMetrics').catch(() => ({ metrics: [] }))).metrics;
  await s('Performance.enable').catch(() => {});
  const close = () => send('Target.closeTarget', { targetId });
  return { ev, until, go, shot, close, requests, exceptions, consoleErrors, metrics, cdp: s };
}

export const pageErrors = async (p) => [...p.exceptions, ...(await p.ev('window.__errs')), ...(await p.ev('window.__csp')).map((c) => `CSP ${c}`), ...p.consoleErrors.filter((e) => !/favicon/.test(e))];

/**
 * A control's tap area (review 18ba F13): its box or the invisible ::before that pads it, and real hit tests at its
 * centre and 21 px up, down, left and right (a 44 px target). Scrolled to the centre first; null when not on screen.
 */
export const HIT = (sel) => `(() => { const e = [...document.querySelectorAll(${JSON.stringify(sel)})].find((x) => x.getClientRects().length); if (!e) return null;
  e.scrollIntoView({ block: 'center', behavior: 'instant' });
  const r = e.getBoundingClientRect(), b = getComputedStyle(e, '::before');
  const pad = b.content && b.content !== 'none' && b.position === 'absolute';
  const w = Math.max(r.width, pad ? parseFloat(b.width) || 0 : 0), h = Math.max(r.height, pad ? parseFloat(b.height) || 0 : 0);
  const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  const taps = [[0, 0], [0, -21], [0, 21], [-21, 0], [21, 0]].filter(([dx, dy]) => { const at = document.elementFromPoint(cx + dx, cy + dy); return !!at && (at === e || e.contains(at)); }).length;
  return { size: Math.round(w) + 'x' + Math.round(h), taps, ok: w >= 44 && h >= 44 && taps === 5 }; })()`;
