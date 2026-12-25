// Mini App: the live demo agent (/app-api/demo/*). A thin, signed-in front for the demo-agent service
// (community/demo-agent, a separate process on loopback), which starts one real, sandboxed leeway-mcp per visitor and
// pairs it with the visitor's phone through the Owner Console relay, exactly like an owner's own machine.
//
//   POST /app-api/demo/start             -> { demo }   start (or resume) this visitor's demo; demo.pairing is an lc2_ string
//   GET  /app-api/demo/status[?after=n]  -> { demo | null }   phase, timeline events after seq n, summary
//   POST /app-api/demo/code   { code }   -> { ok }     the confirmation code typed into the demo terminal (one try)
//   POST /app-api/demo/end               -> { ok }     end the demo now
//   GET  /app-api/demo/health            -> { ok, on, off, active, max }
//
// The visitor is identified to the demo service by a keyed hash of the Telegram id (session.sub), never the id. The
// demo service never sees a Telegram token, a session or initData. Errors keep the service's code and message.
// Mount (server.mjs, one line in modules): demo: createDemoRoutes({ url: CREW_DEMO_AGENT_URL, key: CREW_DEMO_AGENT_KEY, secret })
// Off (503 demo_off) without CREW_DEMO_AGENT_URL (loopback only) and CREW_DEMO_AGENT_KEY (24+ characters).
import { createHmac, randomBytes } from 'node:crypto';

const err = (status, error, message, headers) => ({ status, body: { error, message }, ...(headers ? { headers } : {}) });
const PASS = new Set(['demo_off', 'busy', 'rate_limited', 'closing', 'start_failed', 'no_demo', 'not_now', 'tried', 'bad_code']);

export const DEMO_FIELDS = Object.freeze({ start: Object.freeze([]), code: Object.freeze(['code']), end: Object.freeze([]) });

/**
 * @param {object} o
 * @param {string} [o.url]       the demo-agent service, http://127.0.0.1:<port> (CREW_DEMO_AGENT_URL); loopback only
 * @param {string} [o.key]       its bearer key (CREW_DEMO_AGENT_KEY = DEMO_AGENT_KEY there)
 * @param {string} [o.secret]    key for the visitor hash (CREW_MINIAPP_SESSION_SECRET is fine); random per process if omitted
 * @param {Function} [o.fetchImpl]
 * @param {(m: string) => void} [o.log]
 */
export function createDemoRoutes(o = {}) {
  const log = o.log || ((m) => console.log(`[crew] app-api demo: ${m}`));
  const doFetch = o.fetchImpl || globalThis.fetch;
  const secret = o.secret || randomBytes(32).toString('hex');
  let base = null;
  try {
    const u = new URL(String(o.url || ''));
    if (u.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(u.hostname)) base = u.origin;
    else if (o.url) log('CREW_DEMO_AGENT_URL must be http on a loopback address: the live demo is off');
  } catch { base = null; }
  const key = String(o.key || '');
  const on = Boolean(base) && key.length >= 24;
  const userOf = (sub) => createHmac('sha256', secret).update(`demo-visitor/${String(sub)}`).digest('base64url').slice(0, 32);

  async function call(method, p, body, timeoutMs) {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await doFetch(`${base}${p}`, { method, headers: { authorization: `Bearer ${key}`, ...(body && { 'content-type': 'application/json' }) }, ...(body && { body: JSON.stringify(body) }), signal: ac.signal, redirect: 'error' });
      const text = await res.text();
      let j = null;
      try { j = JSON.parse(text); } catch { j = null; }
      if (!res.ok) {
        const code = PASS.has(j?.error) ? j.error : 'demo_error';
        const retry = res.headers.get('retry-after');
        return err(res.status >= 500 && code === 'demo_error' ? 502 : res.status, code, PASS.has(j?.error) ? String(j.message || '').slice(0, 200) : 'The demo service could not do that.', retry ? { 'retry-after': retry } : undefined);
      }
      return { status: 200, body: { ok: true, ...(j && typeof j === 'object' ? j : {}) } };
    } catch (e) {
      log(`demo service unreachable (${String(e?.message ?? e).slice(0, 80)})`);
      return err(503, 'demo_unreachable', 'The live demo is not reachable right now. Try again in a minute.');
    } finally { clearTimeout(t); }
  }

  async function route({ method, path: sub = '', session, body, query }) {
    if (!session?.sub) return err(401, 'no_session', 'Please sign in again.');
    if (sub === 'health') {
      if (method !== 'GET') return err(405, 'method', 'Method not allowed.');
      if (!on) return { status: 200, body: { ok: true, on: false } };
      const r = await call('GET', '/v1/health', null, 5000);
      return r.status === 200 ? { status: 200, body: { ok: true, on: !r.body.off, off: Boolean(r.body.off), active: Number(r.body.active) || 0, max: Number(r.body.max) || 0 } } : { status: 200, body: { ok: true, on: false } };
    }
    if (!on) return err(503, 'demo_off', 'The live demo is not available on this server.');
    const user = userOf(session.sub);
    if (sub === 'start') { if (method !== 'POST') return err(405, 'method', 'Method not allowed.'); return call('POST', '/v1/start', { user }, 40_000); }
    if (sub === 'status') {
      if (method !== 'GET') return err(405, 'method', 'Method not allowed.');
      const after = Number(query?.get?.('after') || 0);
      return call('GET', `/v1/status?user=${encodeURIComponent(user)}&after=${Number.isSafeInteger(after) && after >= 0 ? after : 0}`, null, 8000);
    }
    if (sub === 'code') {
      if (method !== 'POST') return err(405, 'method', 'Method not allowed.');
      const code = String(body?.code ?? '').trim();
      if (!/^[A-Za-z2-9]{5}-?[A-Za-z2-9]{5}$/.test(code)) return err(400, 'bad_code', 'The code is 10 letters and digits, like ABCDE-FGHJK.');
      return call('POST', '/v1/code', { user, code }, 8000);
    }
    if (sub === 'end') { if (method !== 'POST') return err(405, 'method', 'Method not allowed.'); return call('POST', '/v1/end', { user }, 8000); }
    return err(404, 'not_found', 'Not found.');
  }
  return { route, fields: DEMO_FIELDS, on, _userOf: userOf };
}
