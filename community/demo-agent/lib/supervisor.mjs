// The demo-agent supervisor: starts, watches and removes demo instances (lib/instance.mjs), one per visitor.
// HTTP on loopback only, called by the crew service's Mini App module (community/crew/lib/miniapp/demo.mjs), which
// signs the visitor in with Telegram and passes a keyed hash of the Telegram id as `user` (never the id itself).
//
//   GET  /v1/health                      -> { ok, off, active, max, settlement }
//   POST /v1/start   { user }            -> { demo }   starts (or returns) this visitor's instance; waits for its pairing string
//   GET  /v1/status?user=&after=<seq>    -> { demo | null }   phase, timeline events after <seq>, summary
//   POST /v1/code    { user, code }      -> { ok }     the code the visitor typed into the demo terminal (one try)
//   POST /v1/end     { user }            -> { ok }     ends the instance now
// Auth: Authorization: Bearer <DEMO_AGENT_KEY> (24+ characters, shared with the crew service). Errors: { error, message }.
//
// Abuse limits (DEMO_LIMITS, all overridable for tests): one live instance per visitor, a few starts per visitor per
// hour and per day, a global cap on live instances and on starts per minute (kept under the relay's 10 pairings per
// network per minute), a hard TTL, a CPU-time and a memory ceiling per instance (killed past either), a pairing that
// must finish within PAIR_MS. DEMO_AGENT_OFF=1 is the kill switch: no start is accepted and running ones are ended.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PAIRING_VERSIONS, PAIRING_STRING_RE, MACHINE_CODE_RE } from './pairing.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const INSTANCE_ENTRY = path.join(HERE, 'instance.mjs');

export const DEMO_LIMITS = Object.freeze({
  maxInstances: 6, startsPerMinute: 6,
  startsPerUserHour: 3, startsPerUserDay: 6,
  ttlMs: 20 * 60_000, pairMs: 6 * 60_000, startWaitMs: 45_000,
  cpuMsMax: 90_000, rssMax: 400 * 1024 * 1024, heapMb: 256,
  eventsKept: 400, endedKeptMs: 30 * 60_000, codeTries: 1,
});
const USER_RE = /^[A-Za-z0-9_-]{8,64}$/;
const CODE_RE = /^[A-Za-z2-9]{5}-?[A-Za-z2-9]{5}$/;
const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' };

export class DemoError extends Error { constructor(status, code, message, retryMs = 0) { super(message); this.status = status; this.code = code; this.retryMs = retryMs; } }

function windowCounter(now) {
  const m = new Map();
  return {
    count(key, windowMs) { const t = now(); const xs = (m.get(key) || []).filter((x) => t - x < windowMs); m.set(key, xs); return xs.length; },
    add(key) { const xs = m.get(key) || []; xs.push(now()); if (xs.length > 64) xs.splice(0, xs.length - 64); m.set(key, xs); },
    retryMs(key, windowMs, max) { const t = now(); const xs = (m.get(key) || []).filter((x) => t - x < windowMs); return xs.length < max ? 0 : xs[xs.length - max] + windowMs - t; },
  };
}

/** Checks a leeway-mcp tree: it must have the Owner Console with a pairing version lib/pairing.mjs knows (v2). Returns its absolute path or throws. */
export function checkMcpDir(dir) {
  const d = path.resolve(String(dir || ''));
  const need = ['package.json', 'src/tools.js', 'src/ownerconsole/link.js', 'src/ownerconsole/wire.js', 'node_modules/viem/package.json', 'node_modules/@modelcontextprotocol/sdk/package.json'];
  for (const f of need) if (!fs.existsSync(path.join(d, f))) throw new Error(`DEMO_MCP_DIR=${d} is not a leeway-mcp tree with the Owner Console (missing ${f})`);
  const w = fs.readFileSync(path.join(d, 'src/ownerconsole/wire.js'), 'utf8');
  const v = Number(/export const PAIR_PV\s*=\s*(\d+)\b/.exec(w)?.[1] ?? /export const PAIR_V\s*=\s*(\d+)\b/.exec(w)?.[1]);
  if (!PAIRING_VERSIONS.includes(v)) throw new Error(`DEMO_MCP_DIR=${d}: its Owner Console pairing is v${v || '?'}; the demo knows v${PAIRING_VERSIONS.join(', v')} (lib/pairing.mjs)`);
  return d;
}

/**
 * @param {object} o
 * @param {string} o.mcpDir        a leeway-mcp tree (checkMcpDir)
 * @param {string} o.relayUrl      the machine side of the relay on loopback, e.g. http://127.0.0.1:8787/app-api/console/v1
 * @param {string} o.dataDir       instance folders go to <dataDir>/instances (emptied at start)
 * @param {boolean} [o.off]        kill switch (DEMO_AGENT_OFF=1)
 * @param {object} [o.limits]      DEMO_LIMITS overrides
 * @param {object} [o.instanceEnv] extra DEMO_* settings for the instances (DEMO_PACE, DEMO_SETTLEMENT, ...)
 */
export function createSupervisor(o) {
  const now = o.now || Date.now;
  const log = o.log || ((m) => console.log(`[demo-agent] ${m}`));
  const L = { ...DEMO_LIMITS, ...(o.limits || {}) };
  const off = Boolean(o.off);
  const root = path.join(path.resolve(o.dataDir), 'instances');
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const starts = windowCounter(now);
  const byId = new Map(), byUser = new Map();
  const live = () => [...byId.values()].filter((x) => !x.endedAt);
  let closed = false;

  function view(x, after = 0) {
    const ev = x.events.filter((e) => e.seq > after);
    return {
      id: x.id, phase: x.phase, startedAt: x.startedAt, expiresAt: x.expiresAt, endedAt: x.endedAt ?? null, why: x.why ?? null,
      pairing: !x.endedAt && ['pairing', 'committed'].includes(x.phase) ? x.pairing : null, pairExp: x.pairExp ?? null,
      device: x.device ?? null, rule: x.rule ?? null, codeTried: x.codeTries > 0,
      // how this pairing version confirms (lib/pairing.mjs): who shows a code to whom; machineCode only while it is asked for
      flow: x.flow ?? { phoneCode: true, machineCode: false, v: null }, machineCode: !x.endedAt && x.phase === 'code' ? x.machineCode ?? null : null,
      events: ev.slice(-L.eventsKept), lastSeq: x.events.at(-1)?.seq ?? 0,
      summary: x.summary ?? null, error: x.error ?? null,
      machine: { label: 'Leeway demo agent' }, demo: true,
    };
  }
  function cleanDir(x) {
    try { fs.rmSync(x.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); x.removed = !fs.existsSync(x.dir); } catch (e) { x.removed = false; log(`could not remove an instance folder: ${String(e.message).slice(0, 120)}`); }
  }
  function kill(x, why) {
    if (x.endedAt) return;
    x.why ||= why;
    try { x.child.send({ t: 'end', why }); } catch { /* gone */ }
    // the instance drops its mailbox and exits; if it does not within 5 s it is killed
    x.killTimer = setTimeout(() => { try { x.child.kill('SIGKILL'); } catch { /* gone */ } }, 5000);
    x.killTimer.unref?.();
  }
  function onExit(x, code) {
    clearTimeout(x.killTimer); clearTimeout(x.ttlTimer); clearTimeout(x.pairTimer);
    x.endedAt = now(); x.exitCode = code;
    if (x.phase !== 'ended') x.phase = 'ended';
    x.why ||= code === 0 ? 'ended' : 'crashed';
    cleanDir(x);
    for (const w of x.waiters.splice(0)) w();
    const t = setTimeout(() => { byId.delete(x.id); if (byUser.get(x.user) === x.id) byUser.delete(x.user); }, L.endedKeptMs);
    t.unref?.();
    log(`instance ${x.id.slice(0, 6)} ended (${x.why}), folder ${x.removed ? 'removed' : 'NOT removed'}; ${live().length} live`);
  }

  async function start(user) {
    if (closed) throw new DemoError(503, 'closing', 'The demo service is restarting. Try again in a minute.');
    if (off) throw new DemoError(503, 'demo_off', 'The live demo is switched off right now.');
    if (!USER_RE.test(String(user))) throw new DemoError(400, 'bad_user', 'Bad user.');
    const cur = byId.get(byUser.get(user));
    if (cur && !cur.endedAt) return view(cur);
    if (starts.count(`u:${user}`, 3_600_000) >= L.startsPerUserHour) throw new DemoError(429, 'rate_limited', 'You started the demo a few times in the last hour. Try again later.', starts.retryMs(`u:${user}`, 3_600_000, L.startsPerUserHour));
    if (starts.count(`d:${user}`, 86_400_000) >= L.startsPerUserDay) throw new DemoError(429, 'rate_limited', 'That is enough demos for today. Install Leeway on your own agent to keep going.', starts.retryMs(`d:${user}`, 86_400_000, L.startsPerUserDay));
    if (live().length >= L.maxInstances) throw new DemoError(503, 'busy', 'All demo agents are busy. Try again in a few minutes.', 60_000);
    if (starts.count('g', 60_000) >= L.startsPerMinute) throw new DemoError(503, 'busy', 'Many people are starting the demo right now. Try again in a minute.', starts.retryMs('g', 60_000, L.startsPerMinute));
    starts.add(`u:${user}`); starts.add(`d:${user}`); starts.add('g');
    const id = crypto.randomBytes(12).toString('base64url');
    const dir = path.join(root, id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const t0 = now();
    const x = { id, user, dir, phase: 'starting', startedAt: t0, expiresAt: t0 + L.ttlMs, events: [], waiters: [], codeTries: 0, usage: null };
    // a minimal environment: nothing of this service's own settings (DEMO_AGENT_KEY, CREW_*, tokens) reaches an instance
    const base = Object.fromEntries(['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'LANG', 'TZ'].filter((k) => process.env[k] != null).map((k) => [k, process.env[k]]));
    const env = {
      ...base, HOME: dir, USERPROFILE: dir, TEMP: path.join(dir, 'tmp'), TMP: path.join(dir, 'tmp'), TMPDIR: path.join(dir, 'tmp'), NODE_ENV: 'production', NO_COLOR: '1',
      DEMO_INSTANCE_ID: id, DEMO_INSTANCE_DIR: dir, DEMO_MCP_DIR: o.mcpDir, DEMO_RELAY_URL: o.relayUrl, DEMO_INSTANCE_TTL_MS: String(L.ttlMs),
      ...Object.fromEntries(Object.entries(o.instanceEnv || {}).filter(([k, v]) => /^DEMO_[A-Z_]+$/.test(k) && v != null).map(([k, v]) => [k, String(v)])),
    };
    const child = (o.forkImpl || fork)(INSTANCE_ENTRY, [], { env, cwd: dir, execArgv: [`--max-old-space-size=${L.heapMb}`], stdio: ['ignore', 'pipe', 'pipe', 'ipc'], serialization: 'json' });
    x.child = child;
    try { os.setPriority(child.pid, 10); } catch { /* not allowed here: the unit's CPUWeight still applies */ }
    byId.set(id, x); byUser.set(user, id);
    const tail = (s) => s?.on?.('data', (b) => { const line = String(b).trim().split('\n').at(-1)?.slice(0, 200); if (line) log(`instance ${id.slice(0, 6)}: ${line}`); });
    tail(child.stdout); tail(child.stderr);
    child.on('message', (m) => {
      if (!m || typeof m !== 'object') return;
      if (m.t === 'pairing' && typeof m.pairing === 'string' && PAIRING_STRING_RE.test(m.pairing)) { x.pairing = m.pairing; x.pairExp = Number(m.exp) || null; x.phase = 'pairing'; }
      else if (m.t === 'phase' && typeof m.phase === 'string') {
        x.phase = m.phase === 'ended' ? x.phase : m.phase;
        if (m.phase === 'pairing' && m.flow && typeof m.flow === 'object') x.flow = { phoneCode: m.flow.phoneCode !== false, machineCode: m.flow.machineCode === true, v: Number(m.pairV) || null };
        if (m.phase === 'code' && m.device) x.device = { id: String(m.device.id ?? '').slice(0, 8), label: String(m.device.label ?? '').slice(0, 40), fingerprint: String(m.device.fingerprint ?? '').slice(0, 40) };
        if (m.phase === 'code') x.machineCode = typeof m.machineCode === 'string' && MACHINE_CODE_RE.test(m.machineCode) ? m.machineCode : null;
        if (m.phase === 'paired') x.machineCode = null;
        if (m.phase === 'paired') { x.rule = m.rule ?? null; clearTimeout(x.pairTimer); }
        if (m.phase === 'ended') x.why ||= String(m.why ?? 'ended').slice(0, 40);
      } else if (m.t === 'event' && m.e && typeof m.e === 'object') {
        const e = m.e;
        x.events.push({ seq: Number(e.seq) || x.events.length + 1, at: Number(e.at) || now(), kind: String(e.kind ?? 'demo').slice(0, 12), status: e.status == null ? null : String(e.status).slice(0, 16), text: String(e.text ?? '').slice(0, 300), detail: e.detail == null ? null : String(e.detail).slice(0, 300), usd: Number.isFinite(Number(e.usd)) ? Number(e.usd) : null, ref: e.ref == null ? null : String(e.ref).slice(0, 32) });
        if (x.events.length > L.eventsKept) x.events.splice(0, x.events.length - L.eventsKept);
      } else if (m.t === 'summary' && m.summary && typeof m.summary === 'object') x.summary = m.summary;
      else if (m.t === 'error') { x.error = { code: String(m.code ?? 'error').slice(0, 32), message: String(m.message ?? '').slice(0, 300) }; }
      else if (m.t === 'usage') {
        x.usage = { cpuMs: Number(m.cpuMs) || 0, rss: Number(m.rss) || 0, refused: Number(m.refused) || 0 };
        if (x.usage.cpuMs > L.cpuMsMax) { log(`instance ${id.slice(0, 6)} over its CPU budget: ended`); kill(x, 'cpu'); }
        else if (x.usage.rss > L.rssMax) { log(`instance ${id.slice(0, 6)} over its memory budget: ended`); kill(x, 'memory'); }
      }
      for (const w of x.waiters.splice(0)) w();
    });
    child.on('exit', (code) => onExit(x, code));
    child.on('error', (e) => { x.error = { code: 'spawn', message: String(e.message).slice(0, 200) }; });
    x.ttlTimer = setTimeout(() => kill(x, 'ttl'), L.ttlMs + 2000); x.ttlTimer.unref?.();
    x.pairTimer = setTimeout(() => { if (!['paired', 'running', 'done'].includes(x.phase)) kill(x, 'pair_timeout'); }, L.pairMs); x.pairTimer.unref?.();
    log(`instance ${id.slice(0, 6)} started; ${live().length} live`);
    // answer once the pairing string exists (or the start failed)
    const until = now() + L.startWaitMs;
    while (!x.pairing && !x.endedAt && !x.error && now() < until) await new Promise((ok) => { x.waiters.push(ok); setTimeout(ok, 250).unref?.(); });
    if (!x.pairing) { log(`instance ${x.id.slice(0, 6)} did not start: ${x.error ? `${x.error.code}: ${x.error.message}` : 'no pairing string in time'}`); kill(x, 'start_failed'); throw new DemoError(502, 'start_failed', x.error?.message ? `The demo agent did not start: ${x.error.message}` : 'The demo agent did not start. Try again.'); }
    return view(x);
  }
  function mine(user) {
    if (!USER_RE.test(String(user))) throw new DemoError(400, 'bad_user', 'Bad user.');
    return byId.get(byUser.get(user)) || null;
  }
  function status(user, after = 0) { const x = mine(user); return x ? view(x, Number(after) || 0) : null; }
  function code(user, c) {
    const x = mine(user);
    if (!x || x.endedAt) throw new DemoError(404, 'no_demo', 'No demo is running for you.');
    if (x.phase !== 'code') throw new DemoError(409, 'not_now', x.phase === 'pairing' || x.phase === 'committed' ? 'The phone has not finished its part yet.' : 'The pairing is already done.');
    if (x.codeTries >= L.codeTries) throw new DemoError(409, 'tried', 'The code was already typed once.');
    if (!CODE_RE.test(String(c ?? '').trim())) throw new DemoError(400, 'bad_code', 'The code is 10 letters and digits, like ABCDE-FGHJK.');
    x.codeTries++;
    x.child.send({ t: 'code', code: String(c).trim().toUpperCase() });
    return { ok: true };
  }
  function end(user) { const x = mine(user); if (x && !x.endedAt) kill(x, 'visitor'); return { ok: true }; }
  function health() { return { ok: true, off, active: live().length, max: L.maxInstances }; }
  /** Ends every live instance and waits (up to `ms`) for them to exit and their folders to go. */
  async function close(ms = 8000) {
    closed = true;
    for (const x of live()) kill(x, 'shutdown');
    const until = Date.now() + ms;
    while (live().length && Date.now() < until) await new Promise((ok) => setTimeout(ok, 100));
    for (const x of live()) { try { x.child.kill('SIGKILL'); } catch { /* */ } }
  }
  if (off) log('DEMO_AGENT_OFF=1: the live demo is off (no instance starts)');

  /* ---- HTTP ---- */
  const keyHash = o.key ? crypto.createHash('sha256').update(String(o.key)).digest() : null;
  const authOk = (req) => {
    if (!keyHash) return false;
    const m = /^Bearer (.{24,200})$/.exec(String(req.headers.authorization || ''));
    return Boolean(m) && crypto.timingSafeEqual(crypto.createHash('sha256').update(m[1]).digest(), keyHash);
  };
  const reply = (res, status, body, headers = {}) => { res.writeHead(status, { ...JSON_HEADERS, ...headers }); res.end(JSON.stringify(body)); };
  async function readJson(req) {
    const chunks = []; let n = 0;
    for await (const c of req) { n += c.length; if (n > 4096) throw new DemoError(413, 'too_large', 'Too large.'); chunks.push(c); }
    try { const v = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error('x'); return v; } catch { throw new DemoError(400, 'bad_json', 'Send a JSON object.'); }
  }
  async function handle(req, res) {
    try {
      const u = new URL(req.url, 'http://local');
      if (u.pathname === '/v1/health' && req.method === 'GET') return reply(res, 200, health());
      if (!authOk(req)) { req.resume(); return reply(res, 401, { error: 'auth', message: 'Not allowed.' }); }
      if (u.pathname === '/v1/start' && req.method === 'POST') { const b = await readJson(req); return reply(res, 200, { demo: await start(b.user) }); }
      if (u.pathname === '/v1/status' && req.method === 'GET') return reply(res, 200, { demo: status(u.searchParams.get('user'), u.searchParams.get('after')) });
      if (u.pathname === '/v1/code' && req.method === 'POST') { const b = await readJson(req); return reply(res, 200, code(b.user, b.code)); }
      if (u.pathname === '/v1/end' && req.method === 'POST') { const b = await readJson(req); return reply(res, 200, end(b.user)); }
      req.resume();
      return reply(res, 404, { error: 'not_found', message: 'Not found.' });
    } catch (e) {
      if (e instanceof DemoError) return reply(res, e.status, { error: e.code, message: e.message }, e.retryMs ? { 'retry-after': String(Math.max(1, Math.ceil(e.retryMs / 1000))) } : {});
      log(`error: ${String(e?.message ?? e).slice(0, 200)}`);
      return reply(res, 500, { error: 'internal', message: 'Something went wrong.' });
    }
  }
  return { start, status, code, end, health, close, handle, _instances: byId, limits: L };
}
