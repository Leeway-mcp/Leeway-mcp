// ctx: the session-bound api (initData only to /app-api/auth, Bearer token after, one re-sign-in on 401, timeouts,
// error shapes), the per-screen store, copy lookup, and the ctx stub screens can use in their own tests.
// Run: node site/app/shell/test/ctx.test.mjs
import { loadShell, reporter } from './_load.mjs';

const C = await loadShell('ctx');
const { check, done } = reporter('shell ctx');
const json = (status, body) => ({ status, ok: status >= 200 && status < 300, text: async () => (body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body)) });

/** A fake server: records every call, answers by a handler. */
function fakeFetch(handler) {
  const calls = [];
  const f = async (url, init) => { calls.push({ url, ...init, body: init.body ? JSON.parse(init.body) : undefined }); return handler(url, init, calls); };
  return { f, calls };
}

// ---- apiUrl --------------------------------------------------------------------------------------------------------------
check('apiUrl: /x and /app-api/x both map under /app-api', C.apiUrl('/console/agents') === '/app-api/console/agents' && C.apiUrl('/app-api/console/agents') === '/app-api/console/agents');
check('apiUrl: a path relative to /app-api/ (crew/me) works too', C.apiUrl('crew/me') === '/app-api/crew/me');
check('apiUrl: a query string is allowed', C.apiUrl('/receipts?limit=20&before=abc') === '/app-api/receipts?limit=20&before=abc');
const badPaths = ['https://evil.example/x', '//evil.example/x', 'javascript:alert(1)', '../auth', '.', '/../auth', '/a/../b', '/./x', '/a//b', '/x y', '/x#y', '/%2e%2e/x\n', '', null, 7, '/app-api/../etc'];
check(`apiUrl: ${badPaths.length} absolute, protocol-relative, dot or odd paths are refused`, badPaths.every((p) => C.apiUrl(p) === null), badPaths.filter((p) => C.apiUrl(p) !== null).join(' | '));

// ---- sign-in and calls ---------------------------------------------------------------------------------------------------
{
  let n = 0;
  const { f, calls } = fakeFetch((url, init) => {
    if (url === '/app-api/auth') return json(200, { token: `tok${++n}`, expiresIn: 3600 });
    if (init.headers.Authorization !== `Bearer tok${n}`) return json(401, { error: { code: 'unauthorized', message: 'no' } });
    return json(200, { ok: true, path: url });
  });
  const s = C.createSession({ fetch: f, initData: 'query_id=1&user=%7B%7D&hash=abc' });
  const r = await s.api('/console/summary');
  check('first call signs in with POST /app-api/auth {initData}, then calls with the token', calls[0].url === '/app-api/auth' && calls[0].method === 'POST' && calls[0].body.initData === 'query_id=1&user=%7B%7D&hash=abc' && calls[1].url === '/app-api/console/summary' && calls[1].headers.Authorization === 'Bearer tok1' && r.ok === true);
  check('initData is sent to /app-api/auth only: never in another call\'s URL, headers or body', calls.slice(1).every((c) => !JSON.stringify(c).includes('hash=abc')));
  check('calls are same-origin, no-store, no redirects followed', calls.every((c) => c.credentials === 'same-origin' && c.cache === 'no-store' && c.redirect === 'error'));
  await s.api('/console/summary');
  check('the session token is reused (one sign-in for two calls)', calls.filter((c) => c.url === '/app-api/auth').length === 1);
  check('signedIn is true after sign-in', s.signedIn === true);
  await s.api('/console/approve', { method: 'POST', body: { id: 'A1' } });
  const last = calls[calls.length - 1];
  check('POST sends JSON with Content-Type application/json', last.method === 'POST' && last.headers['Content-Type'] === 'application/json' && last.body.id === 'A1');
  let e1; try { await s.api('/auth'); } catch (e) { e1 = e; }
  check('a screen cannot call /app-api/auth itself', e1?.code === 'bad_path');
  let e2; try { await s.api('/x', { method: 'TRACE' }); } catch (e) { e2 = e; }
  check('odd methods are refused before any request', e2?.code === 'bad_method');
}

// a 401 mid-session: drop the token, sign in once more, retry once
{
  let n = 0, expired = false;
  const { f, calls } = fakeFetch((url, init) => {
    if (url === '/app-api/auth') return json(200, { token: `tok${++n}` });
    if (!expired && init.headers.Authorization === 'Bearer tok1') { expired = true; return json(401, { error: { code: 'session_expired', message: 'expired' } }); }
    return json(200, { auth: init.headers.Authorization });
  });
  const s = C.createSession({ fetch: f, initData: 'x' });
  await s.api('/a');
  const r = await s.api('/b');
  check('a 401 session_expired signs in again once and retries the call', r.auth === 'Bearer tok2' && calls.filter((c) => c.url === '/app-api/auth').length === 2);
}
for (const code of ['no_session', 'bad_session']) {
  let n = 0;
  const { f, calls } = fakeFetch((url, init) => (url === '/app-api/auth' ? json(200, { token: `t${++n}` }) : init.headers.Authorization === 'Bearer t1' ? json(401, { error: { code, message: code } }) : json(200, { ok: 1 })));
  const r = await C.createSession({ fetch: f, initData: 'x' }).api('crew/me');
  check(`a 401 ${code} also signs in again once`, r.ok === 1 && calls.filter((c) => c.url === '/app-api/auth').length === 2 && calls[1].url === '/app-api/crew/me');
}
{
  // the real Mini App API (community/crew/lib/miniapp/index.mjs) answers { error: '<code>', message }: same codes, same re-auth
  let k = 0;
  const flat = fakeFetch((url, init) => (url === '/app-api/auth' ? json(200, { token: `f${++k}` }) : init.headers.Authorization === 'Bearer f1' ? json(401, { error: 'session_expired', message: 'Please sign in again.' }) : json(400, { error: 'bad_field', message: 'Unknown field "x".' })));
  const fs0 = C.createSession({ fetch: flat.f, initData: 'x' });
  let fe = null; try { await fs0.api('crew/me'); } catch (e) { fe = e; }
  check('index.mjs error shape { error: "<code>" }: the code is read, session_expired re-auths once', fe?.code === 'bad_field' && fe.message === 'Unknown field "x".' && flat.calls.filter((c) => c.url === '/app-api/auth').length === 2, JSON.stringify([fe?.code, flat.calls.length]));
}
{
  const { f, calls } = fakeFetch((url) => (url === '/app-api/auth' ? json(200, { token: 't' }) : json(401, { error: { code: 'not_owner', message: 'Only the owner can do that.' } })));
  let e; try { await C.createSession({ fetch: f, initData: 'x' }).api('console/approve', { method: 'POST', body: {} }); } catch (x) { e = x; }
  check('any other 401 (not_owner) is thrown as is, no new sign-in', e?.code === 'not_owner' && e.status === 401 && calls.filter((c) => c.url === '/app-api/auth').length === 1);
}
{
  const { f, calls } = fakeFetch((url) => (url === '/app-api/auth' ? json(200, { token: 't' }) : json(401, { error: { code: 'session_expired', message: 'nope' } })));
  const s = C.createSession({ fetch: f, initData: 'x' });
  let e; try { await s.api('/a'); } catch (x) { e = x; }
  check('a second 401 is thrown, no endless loop (2 sign-ins, 2 calls)', e?.status === 401 && calls.length === 4, `${calls.length} calls`);
}
// sign-in failures
{
  const s = C.createSession({ fetch: fakeFetch(() => json(200, {})).f, initData: '' });
  let e; try { await s.api('/a'); } catch (x) { e = x; }
  check('no initData (a browser): no_telegram, and no request at all', e?.code === 'no_telegram');
}
{
  const { f } = fakeFetch(() => json(401, { error: { code: 'bad_hash', message: 'hash mismatch' } }));
  const s = C.createSession({ fetch: f, initData: 'x' });
  let e; try { await s.api('/a'); } catch (x) { e = x; }
  check('a refused sign-in is auth_failed (status kept)', e?.code === 'auth_failed' && e.status === 401 && s.signedIn === false);
}
{
  const { f } = fakeFetch(() => json(200, { nothing: true }));
  let e; try { await C.createSession({ fetch: f, initData: 'x' }).api('/a'); } catch (x) { e = x; }
  check('a sign-in answer without a token is auth_failed', e?.code === 'auth_failed');
}
{
  let ins = 0;
  const { f, calls } = fakeFetch(async (url) => { if (url === '/app-api/auth') { ins++; await new Promise((r) => setTimeout(r, 20)); return json(200, { token: 't' }); } return json(200, {}); });
  const s = C.createSession({ fetch: f, initData: 'x' });
  await Promise.all([s.api('/a'), s.api('/b'), s.api('/c')]);
  check('three calls at once share one sign-in', ins === 1 && calls.length === 4);
}
{
  let t = 1_000_000;
  const { f, calls } = fakeFetch((url) => (url === '/app-api/auth' ? json(200, { token: 't', expiresIn: 60 }) : json(200, {})));
  const s = C.createSession({ fetch: f, initData: 'x', now: () => t });
  await s.api('/a'); t += 61_000; await s.api('/b');
  check('an expired session signs in again before the call', calls.filter((c) => c.url === '/app-api/auth').length === 2);
}
// errors
{
  const s0 = C.createSession({ fetch: async (url) => (url === '/app-api/auth' ? json(200, { token: 't' }) : json(409, { error: { code: 'already_decided', message: 'This payment was already approved.' } })), initData: 'x' });
  let e; try { await s0.api('/a', { method: 'POST', body: {} }); } catch (x) { e = x; }
  check('server errors throw { code, message, status } from { error: { code, message } }', e instanceof Error && e.code === 'already_decided' && e.message === 'This payment was already approved.' && e.status === 409);
  const s1 = C.createSession({ fetch: async (url) => (url === '/app-api/auth' ? json(200, { token: 't' }) : json(500, '<html>oops</html>')), initData: 'x' });
  let e1b; try { await s1.api('/a'); } catch (x) { e1b = x; }
  check('a non-JSON error is http_<status>', e1b?.code === 'http_500' && e1b.status === 500);
  const s2 = C.createSession({ fetch: async (url) => (url === '/app-api/auth' ? json(200, { token: 't' }) : json(200, 'not json')), initData: 'x' });
  let e2; try { await s2.api('/a'); } catch (x) { e2 = x; }
  check('a 200 that is not JSON is bad_response', e2?.code === 'bad_response');
  const s3 = C.createSession({ fetch: async () => { throw new TypeError('Failed to fetch'); }, initData: 'x' });
  let e3; try { await s3.api('/a'); } catch (x) { e3 = x; }
  check('no network is network', e3?.code === 'network');
  const s4 = C.createSession({ fetch: (url, init) => new Promise((res, rej) => init.signal.addEventListener('abort', () => rej(new Error('aborted')))), initData: 'x', timeoutMs: 30 });
  let e4; try { await s4.api('/a'); } catch (x) { e4 = x; }
  check('a server that never answers is timeout', e4?.code === 'timeout');
  const s5 = C.createSession({ fetch: async (url) => (url === '/app-api/auth' ? json(200, { token: 't' }) : json(204)), initData: 'x' });
  check('204 resolves to null', (await s5.api('/a', { method: 'DELETE' })) === null);
  const ac = new AbortController();
  const s6 = C.createSession({ fetch: (url, init) => (url === '/app-api/auth' ? Promise.resolve(json(200, { token: 't' })) : new Promise((res, rej) => init.signal.addEventListener('abort', () => rej(new Error('x'))))), initData: 'x' });
  const p6 = s6.api('/a', { signal: ac.signal }).catch((x) => x);
  setTimeout(() => ac.abort(), 10);
  check('the screen\'s signal aborts a call in flight (aborted)', (await p6)?.code === 'aborted');
  const msg = 'x'.repeat(500);
  const s7 = C.createSession({ fetch: async (url) => (url === '/app-api/auth' ? json(200, { token: 't' }) : json(400, { code: 'bad<script>', message: msg })), initData: 'x' });
  let e7; try { await s7.api('/a'); } catch (x) { e7 = x; }
  check('a server code that is not [a-z0-9_] is replaced, a long message is cut', e7?.code === 'http_400' && e7.message.length <= 240);
}

// ---- store ---------------------------------------------------------------------------------------------------------------
function fakeStorage({ throws = false } = {}) {
  const m = new Map();
  return { m, get length() { return m.size; }, key: (i) => [...m.keys()][i] ?? null, getItem: (k) => { if (throws) throw new Error('denied'); return m.has(k) ? m.get(k) : null; }, setItem: (k, v) => { if (throws) throw new Error('denied'); m.set(k, String(v)); }, removeItem: (k) => m.delete(k) };
}
{
  const st = fakeStorage();
  const a = C.createStore('crew', st), b = C.createStore('console', st);
  a.set('draft', { step: 2 }); b.set('draft', 'other');
  check('store: JSON values under lw:<screen>:<key>', st.m.get('lw:crew:draft') === '{"step":2}' && a.get('draft').step === 2);
  check('store: screens do not see each other\'s keys', b.get('draft') === 'other' && a.keys().join() === 'draft' && b.keys().join() === 'draft');
  check('store: fallback for a missing key, remove and clear', a.get('nope', 5) === 5 && (a.remove('draft'), a.get('draft') === null) && (b.clear(), b.keys().length === 0) && st.m.size === 0);
  st.m.set('lw:crew:bad', '{not json');
  check('store: a corrupt value reads as the fallback', a.get('bad', 'fb') === 'fb');
  let t1 = false, t2 = false; try { a.set('../x', 1); } catch { t1 = true; } try { C.createStore('Crew', st); } catch { t2 = true; }
  check('store: bad keys and bad namespaces throw', t1 && t2);
  const c = C.createStore('play', fakeStorage({ throws: true }));
  c.set('k', [1, 2]);
  check('store: storage that throws (private mode) falls back to memory', JSON.stringify(c.get('k')) === '[1,2]');
  const d = C.createStore('play', null);
  d.set('k', 1);
  check('store: no storage at all works in memory', d.get('k') === 1);
}

// ---- copy ----------------------------------------------------------------------------------------------------------------
{
  const t = C.createT({ title: 'Crew Pass', hi: 'Hi, {name}' }, { title: 'shared', 'state.retry': 'Try again' });
  check('t: the screen\'s own copy wins, then shared copy', t('title') === 'Crew Pass' && t('state.retry') === 'Try again');
  check('t: a missing key shows the key (never undefined)', t('nope.key') === 'nope.key' && t(undefined) === '');
  check('t: {vars} are filled, unknown ones stay', t('hi', { name: 'Ada' }) === 'Hi, Ada' && t('hi', {}) === 'Hi, {name}');
  check('t: Object.prototype names are not copy', t('constructor') === 'constructor' && t('toString') === 'toString');
}

// ---- the ctx a screen gets ----------------------------------------------------------------------------------------------
{
  const calls = [];
  const session = { api: async (p, o) => { calls.push([p, o]); return { ok: 1 }; } };
  const ac = new AbortController();
  const nav = Object.assign(() => true, { back: () => true, current: () => null });
  const ctx = C.createCtx({ screen: 'crew', route: { id: 'crew', sub: ['pass'], path: '#/crew/pass' }, session, tg: { inTelegram: false }, nav, storage: fakeStorage(), copy: { a: 'shared' }, screenCopy: { b: 'own' }, signal: ac.signal });
  check('ctx has api, tg, nav, store, t (the contract) plus route, signal, ui', ['api', 'tg', 'nav', 'store', 't', 'route', 'signal', 'ui'].every((k) => k in ctx));
  check('ctx.sub is the first sub segment as a string', ctx.sub === 'pass');
  check('ctx.sub is empty without a sub path', C.createCtx({ screen: 'crew', route: { id: 'crew', sub: [], path: '#/crew' }, session, tg: {}, nav }).sub === '');
  check('ctx is frozen, its route too', Object.isFrozen(ctx) && Object.isFrozen(ctx.route) && Object.isFrozen(ctx.route.sub));
  await ctx.api('/crew/pass');
  check('ctx.api passes the screen\'s signal', calls[0][0] === '/crew/pass' && calls[0][1].signal === ac.signal);
  check('ctx.t reads screen copy then shared', ctx.t('b') === 'own' && ctx.t('a') === 'shared');
  ctx.store.set('x', 1);
  check('ctx.store is namespaced by the screen id', ctx.store.keys().join() === 'x');
  // ctx.sound: the shell's sound when given, a silent stand-in (same API, never throws) when not
  const quiet = ctx.sound;
  check('ctx.sound without one: a silent stand-in with play/hold/music', typeof quiet?.play === 'function' && quiet.play('paid') === false && typeof quiet.hold('approve').complete === 'function' && typeof quiet.music === 'object');
  const mine = { play: () => true, hold: () => ({}) };
  check('ctx.sound is the shell\'s sound when given', C.createCtx({ screen: 'crew', route: { id: 'crew', sub: [], path: '#/crew' }, session, tg: {}, nav, sound: mine }).sound === mine);
}
done();
