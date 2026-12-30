// Mini App live demo routes (/app-api/demo/*, lib/miniapp/demo.mjs) mounted in the Mini App API the way server.mjs
// mounts them, against a stand-in demo-agent service on loopback: sign-in required, the visitor reaches the service
// only as a keyed hash (never the Telegram id), off without URL and key, loopback only, fields and code checked here,
// the service's own refusals passed through with their code and Retry-After, an unreachable service is a 503.
// Run: node crew/test/miniapp-demo.test.mjs (from community/)
import http from 'node:http';
import { createMiniAppApi } from '../lib/miniapp/index.mjs';
import { AuthError } from '../lib/miniapp/auth.mjs';
import { createDemoRoutes } from '../lib/miniapp/demo.mjs';

let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${String(extra).slice(0, 300)}` : ''}`); if (ok) passed++; else failed++; };
const KEY = 'demo-agent-key-for-tests-0123456789';

// the stand-in demo-agent service (community/demo-agent/lib/supervisor.mjs speaks the same routes)
const seen = [];
let mode = 'ok';
const svc = http.createServer(async (req, res) => {
  const chunks = []; for await (const c of req) chunks.push(c);
  const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
  seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body });
  const send = (s, b, h = {}) => { res.writeHead(s, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(b)); };
  if (req.headers.authorization !== `Bearer ${KEY}`) return send(401, { error: 'auth', message: 'Not allowed.' });
  if (mode === 'busy') return send(503, { error: 'busy', message: 'All demo agents are busy. Try again in a few minutes.' }, { 'retry-after': '60' });
  if (mode === 'weird') return send(500, { error: 'internal', message: 'stack trace with /secret/paths' });
  const u = new URL(req.url, 'http://x');
  if (u.pathname === '/v1/health') return send(200, { ok: true, off: false, active: 2, max: 6 });
  if (u.pathname === '/v1/start') return send(200, { demo: { id: 'd1', phase: 'pairing', pairing: `lc2_${'A'.repeat(196)}`, demo: true } });
  if (u.pathname === '/v1/status') return send(200, { demo: { id: 'd1', phase: 'running', events: [{ seq: 3, text: 'x' }] } });
  if (u.pathname === '/v1/code') return send(200, { ok: true });
  if (u.pathname === '/v1/end') return send(200, { ok: true });
  send(404, { error: 'not_found' });
});
await new Promise((r) => svc.listen(0, '127.0.0.1', r));
const svcUrl = `http://127.0.0.1:${svc.address().port}`;

const fakeSession = (req) => { const m = /^Bearer (\d+)$/.exec(String(req.headers.authorization ?? '')); if (!m) throw new AuthError(401, 'no_session', 'Please sign in again.'); return { sub: m[1] }; };
const mount = (demo) => createMiniAppApi({ store: {}, cfg: {}, linker: {}, allowedOrigins: ['https://leeway.icu'], auth: { requireSession: fakeSession, exchange: () => { throw new Error('not used'); } }, modules: { demo }, log: () => {} });
let api = mount(createDemoRoutes({ url: svcUrl, key: KEY, secret: 's'.repeat(40), log: () => {} }));
const srv = http.createServer((req, res) => api.handle(req, res));
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${srv.address().port}`;
const call = async (p, { method = 'GET', body, auth = 'Bearer 4242' } = {}) => {
  const res = await fetch(`${base}/app-api/demo/${p}`, { method, headers: { ...(auth && { authorization: auth }), ...(body !== undefined && { 'content-type': 'application/json' }) }, ...(body !== undefined && { body: JSON.stringify(body) }) });
  return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
};

let r = await call('start', { method: 'POST', body: {} });
check('POST /app-api/demo/start: proxied, the pairing string comes back', r.status === 200 && r.body.demo?.pairing?.startsWith('lc2_'));
const user = seen.at(-1).body.user;
check('the service gets a keyed hash of the visitor, never the Telegram id', /^[A-Za-z0-9_-]{32}$/.test(user) && !JSON.stringify(seen).includes('4242') && seen.at(-1).auth === `Bearer ${KEY}`);
await call('start', { method: 'POST', body: {}, auth: 'Bearer 5151' });
check('another visitor: another hash', seen.at(-1).body.user !== user);
r = await call('status?after=2');
check('GET status?after: proxied with the visitor and the cursor', r.status === 200 && r.body.demo.phase === 'running' && /user=[A-Za-z0-9_-]{32}&after=2$/.test(seen.at(-1).url));
r = await call('code', { method: 'POST', body: { code: 'ABCDE-FGHJK' } });
check('POST code: proxied', r.status === 200 && seen.at(-1).body.code === 'ABCDE-FGHJK' && seen.at(-1).body.user === user);
const n = seen.length;
r = await call('code', { method: 'POST', body: { code: '<script>' } });
check('POST code: a malformed code is refused here, never sent on', r.status === 400 && r.body.error === 'bad_code' && seen.length === n);
r = await call('code', { method: 'POST', body: { code: 'ABCDE-FGHJK', user: 'someone-else' } });
check('POST code: an extra field (a forged user) is refused by the field list', r.status === 400 && r.body.error === 'bad_field' && seen.length === n);
r = await call('end', { method: 'POST', body: {} });
check('POST end: proxied', r.status === 200 && seen.at(-1).url === '/v1/end');
r = await call('health');
check('GET health: on, with the live count', r.status === 200 && r.body.on === true && r.body.active === 2);
r = await call('start', { method: 'POST', body: {}, auth: null });
check('no session: 401, nothing sent', r.status === 401);
r = await call('start');
check('GET start: 405', r.status === 405);
r = await call('nope');
check('unknown route: 404', r.status === 404);
mode = 'busy';
r = await call('start', { method: 'POST', body: {} });
check('the service\'s refusal passes through with its code, message and Retry-After', r.status === 503 && r.body.error === 'busy' && r.headers.get('retry-after') === '60');
mode = 'weird';
r = await call('status');
check('an unknown service error is not passed through (no internal text)', r.status === 502 && r.body.error === 'demo_error' && !JSON.stringify(r.body).includes('secret'));
mode = 'ok';

const off1 = createDemoRoutes({ url: '', key: KEY, log: () => {} });
const off2 = createDemoRoutes({ url: svcUrl, key: 'short', log: () => {} });
const off3 = createDemoRoutes({ url: 'http://demo.example.com:8791', key: KEY, log: () => {} });
check('off without a URL, with a short key, or with a non-loopback URL', !off1.on && !off2.on && !off3.on);
api = mount(off1);
r = await call('start', { method: 'POST', body: {} });
check('off: start is 503 demo_off; health says on:false', r.status === 503 && r.body.error === 'demo_off' && (await call('health')).body.on === false);
api = mount(createDemoRoutes({ url: 'http://127.0.0.1:1', key: KEY, log: () => {} }));
r = await call('start', { method: 'POST', body: {} });
check('the service down: 503 demo_unreachable', r.status === 503 && r.body.error === 'demo_unreachable');

srv.close(); svc.close();
console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
