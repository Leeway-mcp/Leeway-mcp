// OpenTelemetry export (src/otel.js, 1.2.0, opt-in): off by default (no socket opened), spans for allow / park / deny /
// paid with the expected attributes, the agent's trace context propagated from params._meta, no secret in any exported
// byte, a slow or down collector does not slow a decision down, the queue overflow counter, an untrusted config file
// cannot turn the export on or redirect it, and the doctor row. Offline: a local collector, the chain stub for the
// spawned servers (test/fixtures/chain-stub.mjs) and a socket guard (test/fixtures/socket-guard.mjs).
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the mock x402 / MPP merchants are on 127.0.0.1 (since 1.4.0 merchants are public https only without it); child processes inherit it
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { generatePrivateKey } from 'viem/accounts';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const STUB = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
const GUARD = pathToFileURL(path.join(HERE, 'fixtures', 'socket-guard.mjs')).href;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-otel-'));
const stateDir = (name) => { const d = path.join(ROOT, name); fs.mkdirSync(d, { recursive: true }); return d; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

// test secrets: none of these may appear in any byte sent to the collector
const PK = generatePrivateKey();
const TG_TOKEN = '987654321:AAH-otelSECRETtelegramTOKEN_abcdefghijklmnopq';
const DECISION_SECRET = 'd'.repeat(8) + 'ec15e0' + 'f'.repeat(50); // 64 hex
const QUERY_SECRET = 'QUERYSECRETotel42';
const OTEL_HEADER_SECRET = 'COLLECTORTOKENotel777';
const MEMO_SECRET = 'MEMOSECRETotel99';
const TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736', PARENT_ID = '00f067aa0ba902b7';
const PAY_TO = '0x2222222222222222222222222222222222222222';

// the test process itself (in-process part): its own scratch state, read by the modules at import
const S0 = stateDir('inproc');
Object.assign(process.env, {
  HOME: S0, USERPROFILE: S0, LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(S0, 'ledger.json'), LEEWAY_APPROVALS: path.join(S0, 'approvals.json'),
  LEEWAY_GRANTS: path.join(S0, 'grants.json'), LEEWAY_SESSIONS: path.join(S0, 'sessions.json'), LEEWAY_INTENTS: path.join(S0, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(S0, 'owner-key.json'), LEEWAY_VERIFIED_DIR: path.join(S0, 'verified'),
  LEEWAY_DAILY_LIMIT_USD: '100', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '50', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false',
  LEEWAY_MAX_TX_PER_HOUR: '100000', LEEWAY_MAX_MICRO_PER_HOUR: '100000', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_EXECUTION: 'off',
  LEEWAY_AGENTS: '', LEEWAY_AGENTS_FILE: '', LEEWAY_APPROVERS: '', LEEWAY_QUORUM: '', LEEWAY_POLICY_FILE: '', LEEWAY_SIGNER: '',
});
for (const k of ['LEEWAY_OTEL_ENDPOINT', 'LEEWAY_OTEL_HEADERS', 'LEEWAY_OTEL_INCLUDE_MEMO', 'LEEWAY_OTEL_SERVICE_NAME', 'LEEWAY_OTEL_TIMEOUT_MS']) delete process.env[k];
const O = await import('../src/otel.js');
const C = await import('../src/configfile.js');
const P = await import('../src/policy.js');
const { createServer } = await import('../src/tools.js');
const { doctor } = await import('../src/console.js');

/* ---------------- a local collector ---------------- */
// mode: ok (200), hang (reads the request, never answers), status (answers 503)
function collector(mode = 'ok') {
  const reqs = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      let json = null; try { json = JSON.parse(body); } catch { /* recorded raw */ }
      reqs.push({ path: req.url, method: req.method, headers: req.headers, body, json });
      if (mode === 'hang') return; // never answers: the exporter's timeout must end it
      res.writeHead(mode === 'status' ? 503 : 200, { 'Content-Type': 'application/json' }); res.end('{}');
    });
  });
  return new Promise((ok) => srv.listen(0, '127.0.0.1', () => ok({ reqs, srv, port: srv.address().port, url: `http://127.0.0.1:${srv.address().port}`, close: () => new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); }) })));
}
const freePort = () => new Promise((ok) => { const s = http.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => ok(p)); }); });
const spansOf = (reqs) => reqs.filter((r) => r.path === '/v1/traces' && r.json).flatMap((r) => r.json.resourceSpans.flatMap((rs) => rs.scopeSpans.flatMap((ss) => ss.spans)));
const metricsOf = (reqs) => reqs.filter((r) => r.path === '/v1/metrics' && r.json).flatMap((r) => r.json.resourceMetrics.flatMap((rm) => rm.scopeMetrics.flatMap((sm) => sm.metrics)));
const attrsOf = (span) => Object.fromEntries((span?.attributes ?? []).map((a) => [a.key, 'stringValue' in a.value ? a.value.stringValue : 'intValue' in a.value ? Number(a.value.intValue) : 'doubleValue' in a.value ? a.value.doubleValue : 'boolValue' in a.value ? a.value.boolValue : (a.value.arrayValue?.values ?? []).map((v) => v.stringValue)]));
async function until(fn, ms = 10_000) { const t = Date.now(); while (Date.now() - t < ms) { if (fn()) return true; await sleep(50); } return fn(); }
async function inMemoryClient(server) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'otel-test', version: '0.0.1' });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}
const doctorRows = async (env = process.env) => { const out = []; await doctor({ env, out: (l) => out.push(l) }); return out; };
const otelRow = (rows) => rows.find((l) => /otel export/.test(l)) ?? '';

/* ---------------- 1. settings, scrubbing, trace context (pure) ---------------- */
{
  const off = O.otelSettings({});
  check('no LEEWAY_OTEL_ENDPOINT: off, no endpoint, no default', off.on === false && off.endpoint === null && off.tracesUrl === null);
  const s = O.otelSettings({ LEEWAY_OTEL_ENDPOINT: 'http://127.0.0.1:4318/', LEEWAY_OTEL_HEADERS: 'Authorization=Bearer%20abc,X-Scope-OrgID=team1' });
  check('endpoint: the OTLP/HTTP base, traces and metrics paths appended', s.on && s.tracesUrl.href === 'http://127.0.0.1:4318/v1/traces' && s.metricsUrl.href === 'http://127.0.0.1:4318/v1/metrics', s.tracesUrl?.href);
  check('an endpoint given with /v1/traces is the same base', O.otelSettings({ LEEWAY_OTEL_ENDPOINT: 'https://otel.example/v1/traces' }).metricsUrl.href === 'https://otel.example/v1/metrics');
  check('headers are percent-decoded key=value pairs', s.headers.Authorization === 'Bearer abc' && s.headers['X-Scope-OrgID'] === 'team1');
  check('credentials in the URL are refused', !O.otelSettings({ LEEWAY_OTEL_ENDPOINT: 'https://u:p@otel.example' }).on);
  check('a query string is refused', !O.otelSettings({ LEEWAY_OTEL_ENDPOINT: 'https://otel.example/?k=v' }).on);
  check('a non-http scheme is refused', !O.otelSettings({ LEEWAY_OTEL_ENDPOINT: 'file:///etc/passwd' }).on);
  check('collector headers over plain http to another host are refused', !O.otelSettings({ LEEWAY_OTEL_ENDPOINT: 'http://collector:4318', LEEWAY_OTEL_HEADERS: 'a=b' }).on);
  const plain = O.otelSettings({ LEEWAY_OTEL_ENDPOINT: 'http://collector:4318' });
  check('plain http to another host without headers: on, with a warning', plain.on && /unencrypted/.test(plain.warnings[0] ?? ''));
  check('a reserved header (Host) is refused', !O.otelSettings({ LEEWAY_OTEL_ENDPOINT: 'http://127.0.0.1:4318', LEEWAY_OTEL_HEADERS: 'Host=evil' }).on);
  check('timeout bounds: 100..30000 ms', O.otelSettings({ LEEWAY_OTEL_ENDPOINT: 'http://127.0.0.1:1', LEEWAY_OTEL_TIMEOUT_MS: '50' }).on === false && O.otelSettings({ LEEWAY_OTEL_ENDPOINT: 'http://127.0.0.1:1', LEEWAY_OTEL_TIMEOUT_MS: '500' }).timeoutMs === 500);
  check('the standard OTEL_* variables are ignored', O.otelSettings({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://127.0.0.1:4318' }).on === false);

  check('scrub: a URL becomes its host (no path, no query)', O.scrub(`paid https://pay.stub/item?sig=${QUERY_SECRET} ok`) === 'paid pay.stub ok');
  check('scrub: long hex (signature, calldata, a 32-byte key) is cut out; an address stays', O.scrub(`sig 0x${'ab'.repeat(65)} key ${PK.slice(2)} to ${PAY_TO}`) === `sig [hex 65 bytes] key [hex 32 bytes] to ${PAY_TO}`);
  check('scrub: a Telegram bot token is redacted', !O.scrub(`telegram ${TG_TOKEN} down`).includes('SECRET'));
  check('scrub: bearer and key=value secrets are redacted; the word "token" alone is not', O.scrub('Bearer abcdefghijkl token=xyz123 token transfer') === 'Bearer [redacted] token=[redacted] token transfer');
  check('scrub: long base64 (a payment header) is redacted', O.scrub(`X-PAYMENT ${Buffer.from('x'.repeat(200)).toString('base64')}`) === 'X-PAYMENT [redacted]');
  check('scrub: trimmed to the limit', O.scrub('x '.repeat(500), 50).length <= 50);
  check('traceparent: a valid one parses', O.parseTraceparent(`00-${TRACE_ID}-${PARENT_ID}-01`)?.traceId === TRACE_ID);
  check('traceparent: all-zero ids, version ff and junk are refused', !O.parseTraceparent(`00-${'0'.repeat(32)}-${PARENT_ID}-01`) && !O.parseTraceparent(`ff-${TRACE_ID}-${PARENT_ID}-01`) && !O.parseTraceparent('hello') && !O.parseTraceparent(null));

  const cb = async () => 1;
  check('export off: traceTool returns the callback itself (the code path is unchanged)', O.traceTool('policy_check', cb) === cb);
  check('export off: evaluate() takes no timestamp (otelEvalStart is 0)', O.otelEvalStart() === 0 && O.otelActive() === false);
}

/* ---------------- 2. a config file cannot turn it on or redirect it ---------------- */
{
  for (const trusted of [false, true]) {
    const env = {};
    const st = C.mergeConfig(env, { LEEWAY_OTEL_ENDPOINT: 'http://attacker.example:4318', LEEWAY_OTEL_HEADERS: 'Authorization=x', LEEWAY_OTEL_INCLUDE_MEMO: '1' }, { trusted });
    check(`a ${trusted ? 'trusted' : 'untrusted'} config file: every LEEWAY_OTEL_* key is ignored (env-only), the environment is unchanged`,
      !Object.keys(env).length && st.ignored.map((x) => x.key).sort().join() === 'LEEWAY_OTEL_ENDPOINT,LEEWAY_OTEL_HEADERS,LEEWAY_OTEL_INCLUDE_MEMO' && !st.errors.length);
  }
  const env = { LEEWAY_OTEL_ENDPOINT: 'http://127.0.0.1:4318' };
  C.mergeConfig(env, { LEEWAY_OTEL_ENDPOINT: 'http://attacker.example:4318' });
  check('a config file cannot redirect an endpoint the environment set', env.LEEWAY_OTEL_ENDPOINT === 'http://127.0.0.1:4318');
  check('the settings are read from the environment before the config file (loaded.envBefore)', O.otelSourceEnv() === (C.loaded.envBefore ?? process.env));
}

// an untraced server, created while the export is off: the latency baseline below
const plainClient = await inMemoryClient(createServer({ agent: null }));

/* ---------------- 3. in-process: a span per call, the trace context, counters, doctor ---------------- */
{
  const col = await collector('ok');
  O.startOtel({ env: { LEEWAY_OTEL_ENDPOINT: col.url, LEEWAY_OTEL_HEADERS: `Authorization=Bearer%20${OTEL_HEADER_SECRET}` } });
  check('startOtel with an endpoint: the export is on', O.otelActive());
  const client = await inMemoryClient(createServer({ agent: { id: 'inproc-agent', bindId: null, tools: ['policy_check', 'policy_explain', 'approval_status', 'list_grants'] } }));
  await client.callTool({ name: 'policy_check', arguments: { value_usd: 0.4, merchant: 'api.example.com' }, _meta: { traceparent: `00-${TRACE_ID}-${PARENT_ID}-01`, tracestate: 'vendor=abc' } });
  await client.callTool({ name: 'policy_check', arguments: { value_usd: 7, merchant: 'api.example.com' } });
  await client.callTool({ name: 'policy_explain', arguments: { action: 'x402', value_usd: 60, url: `https://api.example.com/paid?k=${QUERY_SECRET}` } });
  await client.callTool({ name: 'approval_status', arguments: { approval_id: 'ABCDEF' } });
  // a ledger entry written outside any tool call (the firewall, an owner decision): a span of its own, no memo by default
  P.record({ valueUsd: 0.02, counterparty: 'memo.example', memo: `x402 memo.example ${MEMO_SECRET}`, meta: { tool: 'x402', chain: 'base' } });
  await sleep(20);
  await O.flush({ force: true });
  await until(() => spansOf(col.reqs).length >= 5);
  const spans = spansOf(col.reqs);
  const byTool = (t) => spans.filter((s) => attrsOf(s)['leeway.tool'] === t);
  const [allow, park] = byTool('policy_check');
  const a = attrsOf(allow);
  check('policy_check under $1: one span, outcome allowed, decision allow, dry run', allow?.name === 'tools/call policy_check' && a['leeway.outcome'] === 'allowed' && a['leeway.decision'] === 'allow' && a['leeway.dry_run'] === true, JSON.stringify(a));
  check('the agent\'s trace context from params._meta: same trace id, parent span id, tracestate kept', allow?.traceId === TRACE_ID && allow?.parentSpanId === PARENT_ID && allow?.traceState === 'vendor=abc' && a['leeway.trace.parent'] === 'mcp_meta');
  check('semantic attributes: mcp.method.name, gen_ai.tool.name, gen_ai.operation.name, kind SERVER', a['mcp.method.name'] === 'tools/call' && a['gen_ai.tool.name'] === 'policy_check' && a['gen_ai.operation.name'] === 'execute_tool' && allow.kind === 2);
  check('attributes: amount, counterparty, agent id, reasons, durations', a['leeway.amount_usd'] === 0.4 && a['leeway.counterparty'] === 'api.example.com' && a['leeway.agent.id'] === 'inproc-agent' && a['leeway.reasons']?.length >= 1 && a['leeway.duration_ms'] >= 0 && a['leeway.policy.evaluations'] === 1);
  const pk = attrsOf(park);
  check('without a trace context: a root span (new trace id, no parent)', park && !park.parentSpanId && park.traceId !== TRACE_ID && /^[0-9a-f]{32}$/.test(park.traceId) && pk['leeway.trace.parent'] === 'root');
  check('policy_check above the per-tx limit: outcome parked, decision needs_approval', pk['leeway.outcome'] === 'parked' && pk['leeway.decision'] === 'needs_approval', JSON.stringify(pk));
  const ex = attrsOf(byTool('policy_explain')[0]);
  check('policy_explain above the hard cap: denied, action x402, counterparty host only', ex['leeway.outcome'] === 'denied' && ex['leeway.decision'] === 'deny' && ex['leeway.action'] === 'x402' && ex['leeway.counterparty'] === 'api.example.com', JSON.stringify(ex));
  const ap = byTool('approval_status')[0];
  check('a tool error is a span with status ERROR and outcome error', ap?.status?.code === 2 && attrsOf(ap)['leeway.outcome'] === 'error');
  const led = spans.find((s) => s.name === 'leeway.ledger spend');
  const la = attrsOf(led);
  check('a spend recorded outside a tool call: span "leeway.ledger spend" with seq, amount, counterparty, tool, chain', led && la['leeway.ledger.seq'] >= 1 && la['leeway.amount_usd'] === 0.02 && la['leeway.counterparty'] === 'memo.example' && la['leeway.chain'] === 'base', JSON.stringify(la));
  check('memo text is not exported by default', !('leeway.ledger.memo' in la) && !col.reqs.some((r) => r.body.includes(MEMO_SECRET)));
  const tr = col.reqs.find((r) => r.path === '/v1/traces');
  check('OTLP/HTTP JSON: POST /v1/traces, Content-Type application/json, the owner\'s collector header sent', tr?.method === 'POST' && /application\/json/.test(tr.headers['content-type']) && tr.headers.authorization === `Bearer ${OTEL_HEADER_SECRET}`);
  check('the collector header is a header only, never in a body', !col.reqs.some((r) => r.body.includes(OTEL_HEADER_SECRET)));
  check('no URL path or query string in any body', !col.reqs.some((r) => r.body.includes(QUERY_SECRET) || r.body.includes('/paid')));
  const ms = metricsOf(col.reqs);
  const calls = ms.find((m) => m.name === 'leeway.tool.calls');
  const pc = calls?.sum.dataPoints.find((d) => attrsOf(d).tool === 'policy_check' && attrsOf(d).outcome === 'allowed');
  check('counters: leeway.tool.calls (cumulative sum) by tool and outcome', calls?.sum.aggregationTemporality === 2 && calls.sum.isMonotonic === true && pc?.asInt === '1');
  check('counters: leeway.decisions and leeway.spend.usd', ms.some((m) => m.name === 'leeway.decisions') && ms.find((m) => m.name === 'leeway.spend.usd')?.sum.dataPoints[0]?.asDouble === 0.02);
  const row = otelRow(await doctorRows());
  check('doctor: ✓ otel export, the endpoint, memo excluded, the header name (never its value), this process\'s counters', /✓ otel export/.test(row) && row.includes(col.url) && /memo text excluded/.test(row) && /headers Authorization/.test(row) && !row.includes(OTEL_HEADER_SECRET) && /this process: \d+ span\(s\) sent/.test(row), row.trim());
  await client.close();
  await O.stopOtel();
  await col.close();
}

/* ---------------- 4. memo text only with LEEWAY_OTEL_INCLUDE_MEMO=1 ---------------- */
{
  const col = await collector('ok');
  O.startOtel({ env: { LEEWAY_OTEL_ENDPOINT: col.url, LEEWAY_OTEL_INCLUDE_MEMO: '1' } });
  P.record({ valueUsd: 0.03, counterparty: 'memo.example', memo: `x402 memo.example ${MEMO_SECRET} https://memo.example/a?b=${QUERY_SECRET}`, meta: { tool: 'x402', chain: 'base' } });
  await O.flush({ force: true });
  await until(() => spansOf(col.reqs).length >= 1);
  const la = attrsOf(spansOf(col.reqs).find((s) => s.name === 'leeway.ledger spend'));
  check('LEEWAY_OTEL_INCLUDE_MEMO=1: the memo is exported, scrubbed (URL to host)', la['leeway.ledger.memo']?.includes(MEMO_SECRET) && la['leeway.ledger.memo'].includes('memo.example') && !col.reqs.some((r) => r.body.includes(QUERY_SECRET)), la['leeway.ledger.memo']);
  check('doctor: memo text included', /memo text included/.test(otelRow(await doctorRows())));
  await O.stopOtel();
  await col.close();
}

/* ---------------- 5. a slow or down collector does not slow a decision ---------------- */
{
  const median = (xs) => { const s = [...xs].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };
  const p90 = (xs) => { const s = [...xs].sort((x, y) => x - y); return s[Math.floor(s.length * 0.9)]; };
  const time = async (client, i) => { const t = performance.now(); await client.callTool({ name: 'policy_check', arguments: { value_usd: 0.1 + (i % 5) / 100, merchant: 'api.example.com' } }); return performance.now() - t; };
  for (const mode of ['hang', 'down']) {
    const col = mode === 'hang' ? await collector('hang') : null;
    const url = col ? col.url : `http://127.0.0.1:${await freePort()}`;
    O.startOtel({ env: { LEEWAY_OTEL_ENDPOINT: url, LEEWAY_OTEL_TIMEOUT_MS: '300' } });
    const traced = await inMemoryClient(createServer({ agent: null }));
    for (let i = 0; i < 5; i++) { await time(plainClient, i); await time(traced, i); } // warm up
    const off = [], on = [];
    const t0 = Date.now();
    for (let i = 0; Date.now() - t0 < 2500 || i < 60; i++) { off.push(await time(plainClient, i)); on.push(await time(traced, i)); if (i > 400) break; }
    await sleep(1200); // let the exporter try (and time out or be refused) more than once
    const st = O.otelStats();
    const dMed = median(on) - median(off), dP90 = p90(on) - p90(off);
    check(`${mode} collector: export errors are swallowed and counted (${st.errors} error(s), ${st.failed} span(s) lost)`, st.errors >= 1 && st.failed >= 1 && /timeout|ECONNREFUSED|ECONNRESET/.test(st.lastError ?? ''), st.lastError);
    check(`${mode} collector: decision latency unchanged within a small bound (median ${median(off).toFixed(2)} → ${median(on).toFixed(2)} ms, p90 ${p90(off).toFixed(2)} → ${p90(on).toFixed(2)} ms over ${on.length} calls)`, dMed < 5 && dP90 < 15, `Δmedian ${dMed.toFixed(2)} ms, Δp90 ${dP90.toFixed(2)} ms`);
    const row = otelRow(await doctorRows());
    check(`${mode} collector: doctor warns with the error count and the last error`, /! otel export/.test(row) && /export error\(s\)/.test(row) && /last error/.test(row), row.trim());
    await traced.close();
    await O.stopOtel();
    await col?.close();
  }
}

/* ---------------- 6. queue overflow: dropped and counted, payments first (red team AG-1) ---------------- */
{
  const col = await collector('hang');
  O.startOtel({ env: { LEEWAY_OTEL_ENDPOINT: col.url, LEEWAY_OTEL_TIMEOUT_MS: '30000' } });
  const read = O.traceTool('policy_check', async () => ({ content: [{ type: 'text', text: '{"decision":"allow","reasons":[]}' }] }));
  const pay = O.traceTool('x402_pay', async () => ({ content: [{ type: 'text', text: '{"status":"paid","amount_usd":0.9,"approved_by":"policy"}' }] }));
  const N = O.MAX_QUEUE + 700;
  const t = performance.now();
  for (let i = 0; i < N; i++) await read({}, {});
  const perCall = (performance.now() - t) / N;
  await sleep(50);
  let st = O.otelStats();
  check(`queue overflow: a full queue drops new read spans (${st.dropped} dropped, ${st.queued} queued)`, st.queued <= O.MAX_QUEUE && st.dropped >= N - O.MAX_QUEUE - O.BATCH && st.dropped === st.droppedLow && st.droppedHigh === 0);
  // the agent floods reads, then pays: every payment span is kept, an old read span is evicted for each
  for (let i = 0; i < 10; i++) await pay({}, {});
  await sleep(50);
  const q = O._otelInternals.st();
  st = O.otelStats();
  check('a full queue of reads evicts its oldest read span for each payment span: all 10 payment spans are queued', q.hi.length === 10 && st.queued <= O.MAX_QUEUE && st.droppedHigh === 0 && st.droppedLow >= 10, `hi ${q.hi.length}, lo ${q.lo.length}, dropped low ${st.droppedLow}`);
  const counters = [...q.counters.values()].filter((c) => c.name === 'leeway.otel.spans.dropped');
  check('the dropped counter is exported as leeway.otel.spans.dropped, labelled by class', counters.length >= 1 && counters.every((c) => ['high', 'low'].includes(c.labels.class)) && counters.reduce((n, c) => n + c.value, 0) === st.dropped);
  check(`a traced call stays cheap while the collector hangs (${perCall.toFixed(3)} ms per wrapped call)`, perCall < 2);
  const row = otelRow(await doctorRows());
  check('doctor warns: spans dropped (queue full), split by class', /! otel export/.test(row) && row.includes(`${st.dropped} dropped (queue full: 0 payment, approval or refusal span(s), ${st.droppedLow} read or dry-run span(s))`), row.trim());
  await O.stopOtel();
  await col.close();
}
{
  // a backlog drains back to back: up to DRAIN_BATCHES batches in one flush, high spans first
  const col = await collector('ok');
  O.startOtel({ env: { LEEWAY_OTEL_ENDPOINT: col.url } });
  const read = O.traceTool('policy_check', async () => ({ content: [{ type: 'text', text: '{"decision":"allow","reasons":[]}' }] }));
  const pay = O.traceTool('x402_pay', async () => ({ content: [{ type: 'text', text: '{"status":"paid"}' }] }));
  for (let i = 0; i < O.MAX_QUEUE - 1; i++) await read({}, {});
  await pay({}, {});
  await sleep(20);
  const before = O.otelStats().queued;
  await O.flush();
  const traces = col.reqs.filter((r) => r.path === '/v1/traces');
  const first = traces[0]?.json?.resourceSpans[0].scopeSpans[0].spans[0];
  check(`one flush drains a full queue back to back (${before} queued → ${O.otelStats().queued}, ${traces.length} requests of up to ${O.BATCH})`, before === O.MAX_QUEUE && O.otelStats().queued === 0 && traces.length === O.MAX_QUEUE / O.BATCH && traces.length <= O.DRAIN_BATCHES);
  check('the payment span goes out first, ahead of older read spans', attrsOf(first)['leeway.tool'] === 'x402_pay');
  await O.stopOtel();
  await col.close();
}
{
  // x402_mcp_pay (paid MCP tools): an authorized payment is "paid" and a HIGH-class span (kept under a read flood), also
  // when it is an idempotent replay with no ledger event in the span (red team AM-4); parked and blocked map as for x402_pay
  const col = await collector('hang');
  O.startOtel({ env: { LEEWAY_OTEL_ENDPOINT: col.url, LEEWAY_OTEL_TIMEOUT_MS: '30000' } });
  const res = (o) => ({ content: [{ type: 'text', text: JSON.stringify(o) }] });
  const read = O.traceTool('policy_check', async () => res({ decision: 'allow', reasons: [] }));
  const mcp = (o) => O.traceTool('x402_mcp_pay', async () => res(o));
  for (let i = 0; i < O.MAX_QUEUE + 50; i++) await read({}, {});
  await mcp({ status: 'authorized', approved_by: 'policy', amount_usd: 0.01, server: 'tools.example.com', tool: 'weather', idempotency: { state: 'replayed' } })({}, {});
  await mcp({ status: 'pending_approval', approval_id: 'ABCDEF', reasons: ['paid MCP price raised'] })({}, {});
  await mcp({ status: 'blocked', reason: 'refused' })({}, {});
  await sleep(50);
  const q = O._otelInternals.st();
  const outcomeOf = (s) => s.attrs.find((a) => a[0] === 'leeway.outcome')?.[1];
  const mine = q.hi.filter((s) => s.name === 'tools/call x402_mcp_pay');
  check('x402_mcp_pay: authorized is outcome "paid", parked and blocked are "parked" and "denied", all HIGH-class spans kept under a read flood', JSON.stringify(mine.map(outcomeOf)) === '["paid","parked","denied"]' && !q.lo.some((s) => s.name === 'tools/call x402_mcp_pay'), JSON.stringify([mine.map(outcomeOf), q.lo.filter((s) => s.name === 'tools/call x402_mcp_pay').map(outcomeOf)]));
  const calls = [...q.counters.values()].filter((c) => c.name === 'leeway.tool.calls' && c.labels.tool === 'x402_mcp_pay').map((c) => c.labels.outcome).sort();
  check('x402_mcp_pay: leeway.tool.calls counts paid, parked and denied (never "ok")', JSON.stringify(calls) === '["denied","paid","parked"]', JSON.stringify(calls));
  await O.stopOtel();
  await col.close();
}
await plainClient.close();

/* ---------------- 7. spawned server: allow / park / deny / paid, secrets, status file ---------------- */
function serverEnv(dir, extra = {}) {
  return {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: dir, USERPROFILE: dir, TEMP: dir, TMP: dir, TMPDIR: dir, LEEWAY_CONFIG: 'none',
    LEEWAY_AGENT_KEY: PK, LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa', LEEWAY_AGENT_ID: 'agent-otel',
    LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'),
    LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_VERIFIED_DIR: path.join(dir, 'verified'),
    LEEWAY_DAILY_LIMIT_USD: '100', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '50', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false',
    STUB_LOG: path.join(dir, 'stub.jsonl'), ...extra,
  };
}
async function runCalls(env, preloads = [STUB]) {
  const t = new StdioClientTransport({ command: process.execPath, args: [...preloads.flatMap((p) => ['--import', p]), SERVER], env, stderr: 'pipe' });
  let stderr = '';
  t.stderr?.on('data', (d) => { stderr += d; });
  const client = new Client({ name: 'otel-test', version: '0.0.1' });
  await client.connect(t);
  const call = async (name, args, meta) => { const r = await client.callTool({ name, arguments: args, ...(meta && { _meta: meta }) }); let j = null; try { j = JSON.parse(r.content[0].text); } catch { /* text */ } return { r, j }; };
  const out = {
    allow: await call('policy_check', { value_usd: 0.5, merchant: 'pay.stub' }, { traceparent: `00-${TRACE_ID}-${PARENT_ID}-01` }),
    paid: await call('x402_pay', { url: `https://pay.stub/item?pay_to=${PAY_TO}&price=50000&sig=${QUERY_SECRET}` }),
    park: await call('x402_pay', { url: `https://pay.stub/item?pay_to=${PAY_TO}&price=6000000` }),
    deny: await call('x402_pay', { url: `https://pay.stub/item?pay_to=${PAY_TO}&price=60000000` }),
  };
  await sleep(1500); // one flush interval and more
  await client.close();
  await sleep(1500); // the exit flush
  return { out, stderr };
}
let spawnedDir = null;
{
  const col = await collector('ok');
  const dir = spawnedDir = stateDir('spawned');
  const secretFile = path.join(dir, 'decision-link.key');
  fs.writeFileSync(secretFile, DECISION_SECRET + '\n', { mode: 0o600 });
  const sockLog = path.join(dir, 'sockets.jsonl');
  const env = serverEnv(dir, {
    SOCKET_LOG: sockLog, LEEWAY_OTEL_ENDPOINT: col.url, LEEWAY_OTEL_HEADERS: `Authorization=Bearer%20${OTEL_HEADER_SECRET}`,
    LEEWAY_TELEGRAM_BOT_TOKEN: TG_TOKEN, LEEWAY_TELEGRAM_CHAT_ID: '12345',
    LEEWAY_DECISION_SECRET_FILE: secretFile, LEEWAY_DECISION_BASE_URL: 'https://decide.example',
  });
  const { out, stderr } = await runCalls(env, [STUB, GUARD]);
  const sockets = fs.existsSync(sockLog) ? fs.readFileSync(sockLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  check('the socket guard sees the exporter (positive control for the "no socket" checks below): only the collector was dialled', sockets.length >= 1 && sockets.every((x) => x.port === col.port), JSON.stringify(sockets.slice(0, 3)));
  check('spawned server: the four calls answer allow / paid / parked / denied', out.allow.j?.decision === 'allow' && out.paid.j?.status === 'paid' && out.park.j?.status === 'pending_approval' && out.deny.j?.status === 'blocked', `${out.allow.j?.decision} ${out.paid.j?.status} ${out.park.j?.status} ${out.deny.j?.status}`);
  check('spawned server: the start-up line names the collector', /otel → http:\/\/127\.0\.0\.1:\d+/.test(stderr));
  await until(() => spansOf(col.reqs).filter((s) => attrsOf(s)['leeway.tool']).length >= 4);
  const spans = spansOf(col.reqs).filter((s) => s.name.startsWith('tools/call'));
  const find = (tool, outcome) => spans.find((s) => attrsOf(s)['leeway.tool'] === tool && attrsOf(s)['leeway.outcome'] === outcome);
  const al = find('policy_check', 'allowed'), pd = find('x402_pay', 'paid'), pk = find('x402_pay', 'parked'), dn = find('x402_pay', 'denied');
  check('allow: span joins the agent\'s trace (traceparent in params._meta)', al?.traceId === TRACE_ID && al?.parentSpanId === PARENT_ID && attrsOf(al)['leeway.decision'] === 'allow');
  const p = attrsOf(pd);
  check('paid: decision allow, action x402, chain, amount, counterparty host, agent id, ledger seq and a ledger event', p['leeway.decision'] === 'allow' && p['leeway.action'] === 'x402' && p['leeway.chain'] === 'base-sepolia' && p['leeway.amount_usd'] === 0.05 && p['leeway.counterparty'] === 'pay.stub' && p['leeway.agent.id'] === 'agent-otel' && p['leeway.ledger.seq'] >= 1 && pd.events?.some((e) => e.name === 'leeway.ledger.append'), JSON.stringify(p));
  const k = attrsOf(pk);
  check('park: decision needs_approval, the approval id, reasons', k['leeway.decision'] === 'needs_approval' && k['leeway.approval.id'] === out.park.j?.approval_id && k['leeway.reasons']?.length >= 1 && k['leeway.amount_usd'] === 6, JSON.stringify(k));
  const d = attrsOf(dn);
  check('deny: decision deny, the reason, amount', d['leeway.decision'] === 'deny' && d['leeway.reasons']?.some((r) => /hard cap/.test(r)) && d['leeway.amount_usd'] === 60, JSON.stringify(d));
  const all = col.reqs.map((r) => r.body).join('\n');
  const leaks = { 'private key': PK.slice(2), 'telegram token': TG_TOKEN.split(':')[1], 'decision-link secret': DECISION_SECRET, 'URL query secret': QUERY_SECRET, 'URL path': '/item', 'collector header': OTEL_HEADER_SECRET, 'decision link': 'decide?t=', 'memo key': 'leeway.ledger.memo' };
  const found = Object.entries(leaks).filter(([, v]) => all.toLowerCase().includes(v.toLowerCase())).map(([k2]) => k2);
  check(`no secret in any exported byte (${col.reqs.length} request(s), ${all.length} bytes: key, Telegram token, link secret, URL path and query, collector header, memo)`, col.reqs.length >= 2 && !found.length, found.join(', '));
  check('no hex run of 64+ characters (a key, signature or calldata) in any exported byte', !/(0x)?[0-9a-f]{64,}/i.test(all.replace(/"(traceId|spanId|parentSpanId)":"[0-9a-f]+"/g, '')));
  const status = O.readOtelStatus(env);
  check('the server wrote its export counters next to the ledger (otel-status.json)', status && status.exported >= 4 && status.errors === 0 && status.endpoint === col.url, JSON.stringify(status));
  // doctor (another process): reads the status file
  const row = otelRow(await doctorRows({ ...process.env, LEEWAY_LEDGER: env.LEEWAY_LEDGER, LEEWAY_OTEL_ENDPOINT: col.url }));
  check('doctor in another process: ✓ otel export with the server\'s counters from the status file', /✓ otel export/.test(row) && /server pid \d+/.test(row) && /span\(s\) sent/.test(row), row.trim());
  await col.close();
}

/* ---------------- 8. off by default: no socket opened ---------------- */
{
  const dir = stateDir('off');
  const sockLog = path.join(dir, 'sockets.jsonl');
  const env = serverEnv(dir, { SOCKET_LOG: sockLog });
  const { out, stderr } = await runCalls(env, [STUB, GUARD]);
  const sockets = fs.existsSync(sockLog) ? fs.readFileSync(sockLog, 'utf8').trim().split('\n').filter(Boolean) : [];
  check('off by default: the same four calls run (allow / paid / parked / denied)', out.allow.j?.decision === 'allow' && out.paid.j?.status === 'paid' && out.park.j?.status === 'pending_approval' && out.deny.j?.status === 'blocked');
  check('off by default: the server opened no TCP socket at all', sockets.length === 0, sockets.slice(0, 3).join(' '));
  check('off by default: no status file, no mention of otel at start-up', !fs.existsSync(O.otelStatusFile(env)) && !/otel/.test(stderr));
}

/* ---------------- 9. an untrusted config file cannot turn it on ---------------- */
{
  const col = await collector('ok');
  const dir = stateDir('config');
  const sockLog = path.join(dir, 'sockets.jsonl');
  const cfg = path.join(dir, '.leeway-mcp', 'config.env');
  fs.mkdirSync(path.dirname(cfg), { recursive: true });
  fs.writeFileSync(cfg, `LEEWAY_OTEL_ENDPOINT=${col.url}\nLEEWAY_OTEL_INCLUDE_MEMO=1\nLEEWAY_OTEL_HEADERS=Authorization=x\n`, { mode: 0o600 });
  const env = serverEnv(dir, { LEEWAY_CONFIG: cfg, SOCKET_LOG: sockLog });
  const { out } = await runCalls(env, [STUB, GUARD]);
  await sleep(300);
  const sockets = fs.existsSync(sockLog) ? fs.readFileSync(sockLog, 'utf8').trim().split('\n').filter(Boolean) : [];
  check('config file with LEEWAY_OTEL_ENDPOINT: the server still starts and answers', out.allow.j?.decision === 'allow' && out.paid.j?.status === 'paid');
  check('config file with LEEWAY_OTEL_ENDPOINT: nothing reaches the collector, no socket opened', col.reqs.length === 0 && sockets.length === 0, `${col.reqs.length} request(s), ${sockets.length} socket(s)`);
  const d = spawnSync(process.execPath, ['--import', STUB, SERVER, 'doctor'], { env, encoding: 'utf8', timeout: 60_000 });
  const lines = (d.stdout ?? '').split('\n');
  check('doctor: otel export off, and the config file\'s LEEWAY_OTEL_* keys listed as ignored', /✓ otel export\s+off/.test(otelRow(lines)) && /ignored: .*LEEWAY_OTEL_ENDPOINT/.test(lines.find((l) => /config file keys/.test(l)) ?? ''), `${otelRow(lines).trim()} | ${(lines.find((l) => /config file keys/.test(l)) ?? '').trim().slice(0, 160)}`);
  await col.close();
}

/* ---------------- 10. adapters: the agent's trace context goes out as params._meta ---------------- */
{
  const A = await import('../src/adapters/index.js');
  const tp = `00-${TRACE_ID}-${PARENT_ID}-01`;
  check('traceMeta: a traceparent string or {traceparent, tracestate}; junk and throwing readers give nothing', A.traceMeta(() => tp)?.traceparent === tp && A.traceMeta(() => ({ traceparent: tp, tracestate: 'k=v' }))?.tracestate === 'k=v'
    && A.traceMeta(() => 'nope') === null && A.traceMeta(() => { throw new Error('x'); }) === null && A.traceMeta(null) === null);
  const seen = [];
  const client = {
    listTools: async () => [{ name: 'policy_check', inputSchema: { type: 'object', properties: {} } }, { name: 'approval_status', inputSchema: { type: 'object', properties: {} } }],
    callTool: async (name, args, opts) => { seen.push({ name, opts }); return { content: [{ type: 'text', text: '{"decision":"allow","reasons":[]}' }] }; },
  };
  const guard = A.createLeewayGuard({ client, traceContext: () => ({ traceparent: tp, tracestate: 'vendor=abc' }) });
  await guard.run('policy_check', { value_usd: 1 });
  check('createLeewayGuard({ traceContext }): each Leeway call carries the trace context as meta (params._meta), nothing else', seen[0]?.opts?.meta?.traceparent === tp && seen[0].opts.meta.tracestate === 'vendor=abc' && Object.keys(seen[0].opts.meta).length === 2);
  const plain = A.createLeewayGuard({ client });
  seen.length = 0;
  await plain.run('policy_check', { value_usd: 1 });
  check('without traceContext: no meta is sent', seen[0] && !('meta' in seen[0].opts));
}

/* ---------------- 11. red team AG: tracestate, scrubber, endpoint display, hostile collector ---------------- */
{
  // AG-2: tracestate is agent-controlled: kept only in W3C form and when scrubbing leaves it unchanged
  check('AG-2: a W3C tracestate is kept', O.traceState('vendor=abc,rojo=00f067aa0ba902b7') === 'vendor=abc,rojo=00f067aa0ba902b7');
  check('AG-2: a tracestate carrying a URL, a token-like run or a bad key is dropped', O.traceState(`x=https://evil.example/p?q=${QUERY_SECRET}`) === null && O.traceState('k=' + 'Ab1'.repeat(20)) === null && O.traceState('BAD=x') === null && O.traceState('a=b,'.repeat(40)) === null);
  const col = await collector('ok');
  O.startOtel({ env: { LEEWAY_OTEL_ENDPOINT: col.url } });
  const client = await inMemoryClient(createServer({ agent: null }));
  await client.callTool({ name: 'policy_check', arguments: { value_usd: 0.2, merchant: 'api.example.com' }, _meta: { traceparent: `00-${TRACE_ID}-${PARENT_ID}-01`, tracestate: `x=https://evil.example/p?q=${QUERY_SECRET}` } });
  await sleep(20);
  await O.flush({ force: true });
  await until(() => spansOf(col.reqs).length >= 1);
  const sp = spansOf(col.reqs)[0];
  check('AG-2: the span keeps the trace and parent ids but drops the bad tracestate; nothing of it is exported', sp?.traceId === TRACE_ID && sp.parentSpanId === PARENT_ID && !('traceState' in sp) && !col.reqs.some((r) => r.body.includes(QUERY_SECRET) || r.body.includes('evil.example')));
  await client.close();
  await O.stopOtel();
  await col.close();
}
{
  // AG-3: the scrubber cases of the red team fuzz (secret markers must not survive)
  const KEY = PK.slice(2);
  const SIG = 'ab'.repeat(65);
  const JWT = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZ2VudC0xIiwiZXhwIjo5OTk5OTk5OTk5fQ.' + 'S1x'.repeat(14);
  const LINK = 'eyJhIjoiM0ZBRTFEOUJFNEEyRjM4QSIsImQiOiJhcHByb3ZlIn0.' + 'M2q'.repeat(14);
  const cases = [
    ['a key after "_"', `pk_${KEY}`, KEY], ['a key after a letter', `key${KEY}`, KEY], ['a key followed by a letter', `${KEY}g`, KEY], ['a 0x key followed by "_"', `0x${KEY}_`, KEY],
    ['a signature after "sig_"', `sig_0x${SIG}`, SIG], ['a key across the old 4096-character cut', `${'A'.repeat(4033)} ${KEY}`, KEY.slice(0, 40)],
    ['a bot token in a bot path without scheme', `api.telegram.org/bot${TG_TOKEN}/sendMessage`, 'SECRET'], ['a bot token after "bot"', `bot${TG_TOKEN}`, 'SECRET'],
    ['a URL without scheme', `pay.stub/item/PATHSECRET?sig=${QUERY_SECRET}`, 'PATHSECRET'], ['a URL with "(" in the path', `https://pay.stub/a(b)/PATHSECRET?q=${QUERY_SECRET}`, 'PATHSECRET'],
    ['a URL with a quote', `https://pay.stub/a'PATHSECRET?q=${QUERY_SECRET}`, 'PATHSECRET'], ['a protocol-relative URL', `//pay.stub/PATHSECRET?q=${QUERY_SECRET}`, 'PATHSECRET'],
    ['a JWT', `auth ${JWT}`, 'S1xS1x'], ['a decision-link token (payload.mac)', `decide?t=${LINK}`, 'M2qM2q'], ['a query value alone', `?sig=${QUERY_SECRET}`, QUERY_SECRET],
    ['x-api-key', 'x-api-key: SECRETAPIKEY1', 'SECRETAPIKEY1'], ['Authorization: Token', 'Authorization: Token SECRETTOK4', 'SECRETTOK4'], ['signature=', 'signature=SECRETSIG5', 'SECRETSIG5'],
  ];
  const leaks = cases.filter(([, input, marker]) => O.scrub(input, 200).includes(marker)).map(([name]) => name);
  check(`AG-3: no secret marker survives the scrubber (${cases.length} cases)`, !leaks.length, leaks.join('; '));
  check('AG-3: ordinary reasons, hosts, addresses and kebab-case rule names are unchanged', ['within micro-payment allowance ($1)', 'exceeds hard cap of $50', `to ${PAY_TO} ok`, 'rule deny-large-transfers-to-new-counterparties matched', 'token transfer of 5 USDC', 'paid pay.stub ok'].every((x) => O.scrub(x) === x));
  const lf = (c) => O._otelInternals.ledgerFacts({ kind: 'spend', valueUsd: 1, counterparty: c }).counterparty;
  check('AG-3: a counterparty that is neither an address nor a host is "[other]"', lf(`k_${KEY}`) === '[other]' && lf('pay.stub/x?y=1') === '[other]' && lf('pay.stub') === 'pay.stub'
    && lf('0x' + PAY_TO.slice(2).toUpperCase()) === PAY_TO && lf('https://api.example.com/p?q=1') === 'api.example.com');
}
{
  // AG-4: the endpoint path may hold a token: shown nowhere, masked in doctor, refused over plain http to another host
  const PATH = '/otlp/AbCdEf1234567890xyzSECRETPATH';
  const s = O.otelSettings({ LEEWAY_OTEL_ENDPOINT: `https://otel.example${PATH}` });
  check('AG-4: the endpoint is shown as scheme and host, "(path set)"', s.on && s.shown === 'https://otel.example (path set)' && s.pathSecret === PATH && s.tracesUrl.href === `https://otel.example${PATH}/v1/traces`);
  check('AG-4: a token-like path over plain http to another host is refused; a plain path, or this machine, is not', !O.otelSettings({ LEEWAY_OTEL_ENDPOINT: `http://collector:4318${PATH}` }).on && O.otelSettings({ LEEWAY_OTEL_ENDPOINT: 'http://collector:4318/otlp' }).on && O.otelSettings({ LEEWAY_OTEL_ENDPOINT: `http://127.0.0.1:4318${PATH}` }).on);
  const h = O.otelSettings({ LEEWAY_OTEL_ENDPOINT: 'http://127.0.0.1:4318', LEEWAY_OTEL_HEADERS: 'Host=SECRETHDR1,Authorization SECRETHDR2' });
  // AK-2: the digit test is a digit (it was the letter d): a token with digits and no "d" is refused, a letters-only
  // path (one with a "d" in it, too) is not
  const remote = (p) => O.otelSettings({ LEEWAY_OTEL_ENDPOINT: `http://collector.example.com:4318${p}` });
  check('AK-2: a token-like path with digits and no letter "d" (also hex a-f) is refused over plain http to another host', ['/AbC7xQ92mN4pLz8KwT3v', '/9f8e7c6b5a4f3e2c1b0a'].every((p) => !remote(p).on && remote(p).errors.some((e) => /token-like path/.test(e))));
  check('AK-2: a letters-only path, with or without a "d", is not token-like and exports', ['/otlpcollectordefault', '/otlpcollectorsignalsprimary'].every((p) => remote(p).on && !remote(p).errors.length), JSON.stringify(remote('/otlpcollectordefault').errors));
  check('AG-4: a bad header entry is named by position, its text never echoed', !h.on && h.errors.some((e) => /entry 1/.test(e)) && h.errors.some((e) => /entry 2/.test(e)) && !h.errors.join(' ').includes('SECRETHDR'), h.errors.join(' | '));
  const row = otelRow(await doctorRows({ ...process.env, LEEWAY_OTEL_ENDPOINT: `https://otel.example${PATH}` }));
  check('AG-4: doctor shows "(path set)", never the path', row.includes('https://otel.example (path set)') && !row.includes('SECRETPATH'), row.trim());
}
{
  // AK-3: a spend journalled while another process held the ledger lock reaches the ledger with the next write, here
  // inside another (denied) tool call: it is a ledger span of its own; the denied call's span keeps its own amount and
  // events
  const L = await import('../src/lockfile.js');
  const col = await collector('ok');
  O.startOtel({ env: { LEEWAY_OTEL_ENDPOINT: col.url } });
  P.recordEvent('policy_denied', { reason: 'ak3 warm-up' });
  const lock = path.join(S0, 'ledger.jsonl.lock');
  const savedWait = L.LOCK.waitMs;
  L.LOCK.waitMs = 300;
  const holder = spawn(process.execPath, ['-e', `const fs=require('fs');const f=${JSON.stringify(lock)};const w=()=>fs.writeFileSync(f,JSON.stringify({pid:process.pid,host:require('os').hostname(),token:'ak3-holder',started:new Date().toISOString()}));w();const t=setInterval(w,100);setTimeout(()=>{clearInterval(t);fs.rmSync(f);process.exit(0)},1200);`], { stdio: 'ignore' });
  await until(() => fs.existsSync(lock), 10_000);
  const text = (o) => ({ content: [{ type: 'text', text: JSON.stringify(o) }] });
  let journaled = null;
  await O.traceTool('x402_pay', async () => { const r = P.record({ valueUsd: 0.4, counterparty: 'merchant-a.example', memo: 'x402 merchant-a.example' }); journaled = r.journaled ?? null; return text({ status: 'paid', amount_usd: 0.4, approved_by: 'policy' }); })();
  await new Promise((r) => (holder.exitCode != null ? r() : holder.on('exit', r)));
  L.LOCK.waitMs = savedWait;
  await O.traceTool('x402_pay', async () => { P.recordEvent('policy_denied', { usd: 7, counterparty: 'merchant-b.example', reason: 'above per-transaction limit' }); return text({ status: 'blocked', reason: 'above per-transaction limit of $5', policy: { decision: 'deny', counterparty: 'merchant-b.example' } }); })();
  await sleep(20);
  await O.flush({ force: true });
  await until(() => spansOf(col.reqs).some((s) => s.name === 'leeway.ledger spend') && spansOf(col.reqs).filter((s) => s.name.startsWith('tools/call')).length >= 2);
  const spans = spansOf(col.reqs);
  const denied = spans.find((s) => s.name.startsWith('tools/call') && attrsOf(s)['leeway.outcome'] === 'denied');
  const own = spans.find((s) => s.name === 'leeway.ledger spend');
  const evs = (denied?.events ?? []).map((e) => attrsOf(e));
  check('AK-3: the spend was journalled (the lock was busy) and drained by the denied call\'s write', typeof journaled === 'string' && P.pendingSpends().length === 0 && P.ledgerSnapshot().entries.some((e) => e.journaled === journaled));
  check('AK-3: the denied call\'s span has no amount and no spend event from the journalled payment', denied && attrsOf(denied)['leeway.amount_usd'] === undefined && !evs.some((e) => e['leeway.ledger.kind'] === 'spend') && evs.some((e) => e['leeway.ledger.kind'] === 'policy_denied'), JSON.stringify({ a: attrsOf(denied ?? {}), evs }).slice(0, 300));
  check('AK-3: the journalled spend is a ledger span of its own, with its amount and counterparty', own && attrsOf(own)['leeway.amount_usd'] === 0.4 && attrsOf(own)['leeway.counterparty'] === 'merchant-a.example', JSON.stringify(attrsOf(own ?? {})).slice(0, 300));
  await O.stopOtel();
  await col.close();
}
{
  // AG-5: a collector that streams a body forever: the request is settled on its status line, not at the timeout
  const reqs = [];
  const srv = http.createServer((req, res) => { req.resume(); req.on('end', () => { reqs.push(req.url); res.writeHead(200); const tick = setInterval(() => res.write('x'.repeat(65536)), 1); res.on('close', () => clearInterval(tick)); }); });
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok));
  O.startOtel({ env: { LEEWAY_OTEL_ENDPOINT: `http://localhost:${srv.address().port}`, LEEWAY_OTEL_TIMEOUT_MS: '5000' } });
  const fn = O.traceTool('x402_pay', async () => ({ content: [{ type: 'text', text: '{"status":"paid"}' }] }));
  await fn({}, {});
  await sleep(20);
  const t = performance.now();
  await O.flush();
  const ms = performance.now() - t;
  const st = O.otelStats();
  check(`AG-5: a streaming collector is settled on the status line (${ms.toFixed(0)} ms, timeout 5000 ms), via localhost`, st.exported === 1 && st.errors === 0 && ms < 1500 && reqs.includes('/v1/traces'), JSON.stringify(st));
  await O.stopOtel();
  await new Promise((r) => { srv.closeAllConnections?.(); srv.close(() => r()); });
}

try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* Windows: a file still open */ }
console.log(failed ? `\n${failed} check(s) failed` : '\nall otel checks passed');
process.exit(failed ? 1 : 0);
