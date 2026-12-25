// x402 POST preview (1.10, LEEWAY_X402_POST=preview): what shipping it adds on top of the prototype and the red team.
//   - the policy file's http_method condition (version 2): a rule can park or refuse every POST, which also takes a
//     budget session's cover away from a POST (sessions price the merchant, not the agent-written body); an existing
//     contract `method` rule keeps not applying to x402 payments; history and fixtures read a POST from the entry
//   - a POST refused for an unlisted host (LEEWAY_X402_POST_HOSTS) is recorded (outbound_refused, guard post_host)
//   - radar's x402 price series is per method (a GET and a POST on one URL are two series)
//   - ledger export v3: http_method and body_sha256 appended to v2's 18 columns; a v2 export still verifies
//   - form-encoded bodies that readers can read differently are refused (repeated names, case, a raw ";")
//   - a deeply nested body under an idempotency key gives a clean error, nothing is requested, the server keeps answering
//   - an x402 POST hold that lapses is booked with its method and body digest
//   - doctor names the POST host list (unset: no POST at all)
// Loopback mock merchant through the real guarded fetch; test/fixtures/chain-stub.mjs for the chain. Offline.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto, { createHash } from 'node:crypto';
import { generatePrivateKey } from 'viem/accounts';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-x402post-ship-'));
const home = path.join(dir, 'home');
for (const d of [path.join(home, 'AppData', 'Local'), path.join(home, 'AppData', 'Roaming')]) fs.mkdirSync(d, { recursive: true });
const policyPath = path.join(dir, 'leeway.policy.json');
fs.writeFileSync(policyPath, JSON.stringify({ version: 2, description: 'every x402 POST needs the owner', rules: [{ name: 'post-needs-owner', description: 'an agent-written body goes with the payment', when: { action: 'x402', http_method: 'POST' }, effect: 'needs_approval' }] }), { mode: 0o600 });
Object.assign(process.env, { HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local') });
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_MPP: 'off', LEEWAY_X402_INDEX: '', LEEWAY_POLICY_FILE: policyPath,
  LEEWAY_X402_ALLOW_LOOPBACK: 'on', LEEWAY_X402_POST: 'preview',
  LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_IDEMPOTENCY: path.join(dir, 'idempotency'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '0.001',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_AGENTS: '', LEEWAY_AGENTS_FILE: '', LEEWAY_AGENT_ID: '', LEEWAY_TOOLS: '', LEEWAY_PROFILE: '',
});
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_RADAR') || k.startsWith('LEEWAY_INTENT_') || k.startsWith('LEEWAY_SESSION_') || k.startsWith('LEEWAY_GRANT_MAX') || k === 'STUB_TOKEN_VERSION' || k === 'LEEWAY_SIGNER' || k === 'LEEWAY_CIRCLE') delete process.env[k];
process.env.LEEWAY_SESSION_HTTP_LOOPBACK = 'on'; // budget sessions cover the plain-http loopback merchant (tests only)

await import('./fixtures/chain-stub.mjs');
const { merchantTransport } = await import('../src/outbound.js');
merchantTransport.fetch = null;
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const X = await import('../src/x402-post.js');
const P = await import('../src/policyfile.js');
const { payX402, quoteX402 } = await import('../src/execute.js');
const { createSession, openReservation, activePolicyFile } = await import('../src/policy.js');
const { decide } = await import('../src/approvals.js');
const { contextFor, createServer } = await import('../src/tools.js');
const radar = await import('../src/radar.js');
const E = await import('../src/ledgerexport.js');
const { doctor } = await import('../src/console.js');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };
const why = (r) => `${r?.status} ${r?.reason ?? ''} ${(r?.reasons ?? []).join('; ')}`.trim().slice(0, 300);
const sha = (s) => createHash('sha256').update(s).digest('hex');
const ledgerText = () => (fs.existsSync(path.join(dir, 'ledger.jsonl')) ? fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8') : '');
const lines = () => ledgerText().trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
const spends = () => lines().filter((e) => e.valueUsd != null && e.tool === 'x402');

/* ================= the policy engine: http_method ================= */
{
  const v = (doc) => P.validatePolicy(doc);
  const ok = v({ version: 2, rules: [{ name: 'p', when: { action: 'x402', http_method: 'post' }, effect: 'deny' }] });
  check('http_method: version 2, any case, canonical "POST"', !ok.errors.length && JSON.stringify(ok.doc.rules[0].when.http_method) === '["POST"]', ok.errors.join('; '));
  check('http_method: a version 1 file is refused with the reason (needs version 2)', /needs "version": 2/.test(v({ version: 1, rules: [{ name: 'p', when: { http_method: 'POST' }, effect: 'deny' }] }).errors.join(' ')));
  check('http_method: an unknown method (PUT, a selector) is refused', /unknown HTTP method/.test(v({ version: 2, rules: [{ name: 'p', when: { http_method: 'PUT' }, effect: 'deny' }] }).errors.join(' ')) && /unknown HTTP method/.test(v({ version: 2, rules: [{ name: 'p', when: { http_method: ['0xa9059cbb'] }, effect: 'deny' }] }).errors.join(' ')));
  check('http_method: in / not_in lists like the other list conditions', !v({ version: 2, rules: [{ name: 'p', when: { http_method: { not_in: ['GET'] } }, effect: 'needs_approval' }] }).errors.length);
  check('describeRule names it', /http method POST/.test(P.describeRule(ok.doc.rules[0])), P.describeRule(ok.doc.rules[0]));
  const rule = ok.doc.rules[0];
  const post = P.normAction({ type: 'x402', chain: 'base', httpMethod: 'POST' }), get = P.normAction({ type: 'x402', chain: 'base' });
  check('normAction: an x402 POST says so; a GET adds no field (1.9.0 actions and hashes unchanged)', post.httpMethod === 'POST' && !('httpMethod' in get) && !('httpMethod' in P.normAction({ type: 'transfer', httpMethod: 'POST' })));
  check('match: the rule matches an x402 POST, not an x402 GET (an action without a method is a GET)', P.matchRule(rule, post).matched && !P.matchRule(rule, get).matched);
  check('match: an MPP charge (x402 type, protocol mpp) is a GET', !P.matchRule(rule, P.normAction({ type: 'x402', protocol: 'mpp' })).matched);
  check('match: not for other action types; an unknown type fails closed for a restricting rule', !P.matchRule(rule, { type: 'transfer' }, { failClosed: true }).matched && P.matchRule(rule, {}, { failClosed: true }).matched);
  // the reason it is not `method`: an existing "every contract method but transfer" rule must keep not applying to x402
  const legacy = v({ version: 2, rules: [{ name: 'only-transfer', when: { method: { not_in: ['transfer(address,uint256)'] } }, effect: 'deny' }] }).doc.rules[0];
  check('a contract `method: {not_in}` rule still does not apply to x402 GET or POST payments', !P.matchRule(legacy, post, { failClosed: true }).matched && !P.matchRule(legacy, get, { failClosed: true }).matched);
  const hist = P.entryContext({ action: { type: 'x402', chain: 'base' }, tool: 'x402', httpMethod: 'POST', bodyDigest: 'a'.repeat(64), counterparty: 'm.example', valueUsd: 1, at: new Date().toISOString() });
  check('history: an x402 POST entry reads as a POST even when its action does not say so (budgets, replay)', hist.httpMethod === 'POST' && P.matchRule(rule, hist).matched);
  check('history: a 1.9.0 x402 entry reads as a GET', !P.matchRule(rule, P.entryContext({ action: { type: 'x402' }, tool: 'x402', valueUsd: 1, at: new Date().toISOString() })).matched);
  const fx = P.fixtureInput({ action: 'x402', http_method: 'POST', value_usd: 1 }, 'case');
  let fxBad = null; try { P.fixtureInput({ action: 'transfer', http_method: 'POST', value_usd: 1 }, 'case'); } catch (e) { fxBad = e.message; }
  check('policy test fixtures: input.http_method (x402 only)', fx.httpMethod === 'POST' && /http_method must be one of GET, POST, for action x402 only/.test(fxBad ?? ''), fxBad);
  check('the file in force is the one this test wrote (version 2, one http_method rule)', activePolicyFile().doc?.rules?.[0]?.name === 'post-needs-owner');
}

/* ================= the mock merchant: sells on GET and on POST at a price it can change ================= */
const USDC_BS = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const PAY_TO = '0x2222222222222222222222222222222222222222';
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64');
const seen = [];
const price = { GET: '20000', POST: '20000' };
const merchant = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const u = new URL(req.url, 'http://x');
    const body = Buffer.concat(chunks).toString('utf8');
    const sig = req.headers['payment-signature'];
    seen.push({ path: u.pathname, method: req.method, body, paid: Boolean(sig) });
    const amount = price[req.method] ?? '20000';
    if (!sig) {
      res.writeHead(402, { 'PAYMENT-REQUIRED': b64({ x402Version: 2, resource: { url: `http://${req.headers.host}${u.pathname}` }, accepts: [{ scheme: 'exact', network: 'eip155:84532', amount, asset: USDC_BS, payTo: PAY_TO, maxTimeoutSeconds: 60, extra: { name: 'USDC', version: '2' } }] }) });
      res.end('{}');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json', 'PAYMENT-RESPONSE': b64({ success: true, transaction: '0x' + 'cd'.repeat(32), network: 'eip155:84532' }) });
    res.end('{"done":true}');
  });
});
await new Promise((r) => merchant.listen(0, '127.0.0.1', r));
const port = merchant.address().port;
const host = `127.0.0.1:${port}`;
const base = `http://${host}`;
process.env.LEEWAY_X402_POST_HOSTS = host;
const ctx = { ...contextFor(null), addressSecurity: async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' }) };
const pay = (p, extra = {}) => payX402(ctx, { url: base + p, ...extra });

/* ================= a session covers GETs; the policy file parks every POST ================= */
let postSpend = null;
{
  const s = createSession({ merchants: [host], budgetUsd: 1, perPaymentUsd: 0.1, hours: 1, maxPayments: 20 });
  const g = await pay('/api/v1/outputs');
  check('session: a GET at the merchant is covered by the session', g.status === 'paid' && g.approved_by === `session:${s.id}`, why(g));
  const qp = await quoteX402(ctx, { url: base + '/api/v1/outputs', method: 'POST', body: { model: 'flux', prompt: 'a' } });
  const qg = await quoteX402(ctx, { url: base + '/api/v1/outputs' });
  check('quote: the POST is decided needs_approval by the rule, the GET allowed by the session', qp.policy?.decision === 'needs_approval' && (qp.policy.reasons ?? []).some((r) => /post-needs-owner/.test(r)) && qg.policy?.decision === 'allow', JSON.stringify({ p: qp.policy?.decision, g: qg.policy?.decision }));
  const n0 = seen.filter((x) => x.paid).length;
  const p = await pay('/api/v1/outputs', { method: 'POST', body: { model: 'flux', prompt: 'a lighthouse' } });
  check('the same session does not cover a POST: parked for the owner, the rule named, nothing paid', p.status === 'pending_approval' && (p.reasons ?? []).some((r) => /policy rule "post-needs-owner"/.test(r)) && seen.filter((x) => x.paid).length === n0, why(p));
  decide(p.approval_id, 'approve', 'test');
  const ok = await pay('/api/v1/outputs', { method: 'POST', body: { prompt: 'a lighthouse', model: 'flux' }, approvalId: p.approval_id });
  check('approved: paid with the approval (not the session), the rule recorded on the spend', ok.status === 'paid' && ok.approved_by === p.approval_id && !ok.session, why(ok));
  postSpend = spends().at(-1);
  check('the POST spend carries the method in its action and the matched rule', postSpend?.action?.httpMethod === 'POST' && postSpend.rules?.matched?.includes('post-needs-owner') && postSpend.bodyDigest === sha('{"model":"flux","prompt":"a lighthouse"}'), JSON.stringify({ a: postSpend?.action, r: postSpend?.rules }));
  const g2 = await pay('/api/v1/outputs');
  check('GETs stay covered by the session afterwards', g2.status === 'paid' && g2.approved_by === `session:${s.id}`, why(g2));
}

/* ================= a POST hold that lapses is booked with its method and digest ================= */
const digest = sha('{"prompt":"lapsed"}');
{
  openReservation({ usd: 0.004, counterparty: host, action: { type: 'x402', chain: 'base-sepolia', httpMethod: 'POST' }, protocol: 'x402-gateway', ttlMs: 1000, meta: { tool: 'x402', httpMethod: 'POST', bodyDigest: digest, sessionHost: host }, now: Date.now() - 2 * 86_400_000 }); // past its until (at most a day)
}

/* ================= an unlisted host: refused before anything is requested, and recorded ================= */
{
  const n0 = seen.length;
  process.env.LEEWAY_X402_POST_HOSTS = 'texel.example';
  const r = await pay('/api/v1/outputs', { method: 'POST', body: { prompt: 'exfil' } });
  const q = await quoteX402(ctx, { url: base + '/hook', method: 'POST', body: { data: 'exfil' } });
  process.env.LEEWAY_X402_POST_HOSTS = '';
  const r2 = await pay('/api/v1/outputs', { method: 'POST', body: { prompt: 'exfil' } });
  process.env.LEEWAY_X402_POST_HOSTS = host;
  check('unlisted host (pay, quote) and no list at all: refused, nothing requested', r.status === 'blocked' && q.status === 'blocked' && r2.status === 'blocked' && seen.length === n0, `${why(r)} | ${q.error}`);
  const ev = lines().filter((e) => e.kind === 'outbound_refused' && e.guard === 'post_host');
  check('each refusal is in the ledger (outbound_refused, guard post_host), naming the host, never the body', ev.length === 3 && ev.every((e) => e.counterparty === '127.0.0.1' && e.tool === 'x402' && e.reasons[0].includes(host) && /not in LEEWAY_X402_POST_HOSTS/.test(e.reasons?.[0] ?? '')) && !ledgerText().includes('exfil'), JSON.stringify(ev.at(-1)));
  check('the last one says no host is listed at all', /none is listed/.test(ev.at(-1)?.reasons?.[0] ?? ''));
  const a = radar.analyze({ days: 1 });
  check('radar shows them by class (post_host) and host', a.guard?.byClass?.post_host === 3 && a.guard.byHost.some((h) => h.counterparty === '127.0.0.1'), JSON.stringify(a.guard));
}

/* ================= the lapsed POST hold was booked ================= */
{
  const booked = lines().find((e) => e.valueUsd === 0.004 && /lapsed|recorded from its reservation/.test(e.memo ?? ''));
  check('a lapsed x402 POST hold is booked as a spend with tool x402, its method and body digest', booked?.tool === 'x402' && booked.httpMethod === 'POST' && booked.bodyDigest === digest && booked.action?.httpMethod === 'POST', JSON.stringify(booked));
}

/* ================= radar: one price series per method ================= */
{
  price.GET = '30000'; // the GET price changes: an alert on the GET series
  await pay('/api/v1/outputs');
  price.POST = '90000'; // a POST at another price than the GETs: its own series, no alert against the GETs
  const h = await pay('/api/v1/outputs', { method: 'POST', body: { prompt: 'b', model: 'flux' } });
  decide(h.approval_id, 'approve', 'test');
  await pay('/api/v1/outputs', { method: 'POST', body: { prompt: 'b', model: 'flux' }, approvalId: h.approval_id });
  const alerts = radar.detect({ hours: 24 }).filter((a) => a.rule === 'x402_price_change');
  const texts = alerts.map((a) => a.message ?? a.text ?? JSON.stringify(a));
  check('radar: the GET price change is an alert on the GET series', alerts.some((a) => !/POST/.test(JSON.stringify(a)) && /\$0\.02 to \$0\.03/.test(JSON.stringify(a))), texts.join(' | '));
  check('radar: a POST priced differently from the GETs on the same URL is not a GET price change', !alerts.some((a) => !/POST, key/.test(JSON.stringify(a)) && /\$0\.09/.test(JSON.stringify(a))), texts.join(' | '));
  check('radar: a POST price change on the POST series is (and says POST)', alerts.some((a) => /POST, key/.test(JSON.stringify(a)) && /\$0\.02 to \$0\.09/.test(JSON.stringify(a))), texts.join(' | '));
}

/* ================= ledger export v3; a v2 export still verifies ================= */
{
  const ex = E.exportLedger({ format: 'json' });
  const rows = ex.export.rows;
  const postRow = rows.find((r) => r.seq === postSpend.seq);
  const getRow = rows.find((r) => r.kind === 'spend' && r.http_method === 'GET');
  const nonX402 = rows.find((r) => r.kind !== 'spend' && !['x402', 'mpp'].includes(r.action) && r.http_method === '');
  check('export v3: the format, and http_method + body_sha256 after v2\'s 18 columns', ex.export.header.format === 'leeway-ledger-export/v3' && ex.export.columns.slice(0, 18).join() === E.COLUMNS_V2.join() && ex.export.columns.slice(18).join() === 'http_method,body_sha256');
  check('export v3: a POST spend row names POST and its body digest; a GET row GET; other rows neither', postRow?.http_method === 'POST' && postRow.body_sha256 === postSpend.bodyDigest && getRow?.body_sha256 === '' && Boolean(nonX402), JSON.stringify({ postRow, getRow: getRow?.http_method }));
  const csv = E.exportLedger({ format: 'csv' });
  check('export v3 CSV: the header line has the two columns', csv.data.includes(`${E.COLUMNS.join(',')}\r\n`) && csv.data.includes(`,POST,${postSpend.bodyDigest}`));
  const key = crypto.generateKeyPairSync('ed25519').privateKey;
  const fp = (() => { const der = crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }); return createHash('sha256').update(der).digest('hex').toUpperCase().match(/../g).join(':'); })();
  for (const format of ['csv', 'json', 'ndjson', 'pdf']) {
    const v3 = E.exportLedger({ format });
    const m3 = E.signManifest(E.buildManifest(v3.export, v3.data, { format }), key, 'issuer');
    const r3 = await E.verifyExportManifest(m3, v3.data, { key: fp, ledger: ledgerText() });
    // a v2 export of the same ledger, as 1.9.0 wrote it: the v2 format name and its 18 columns
    const x2 = { ...v3.export, header: { ...v3.export.header, format: 'leeway-ledger-export/v2' }, columns: E.COLUMNS_V2, rows: v3.export.rows.map((r) => Object.fromEntries(E.COLUMNS_V2.map((c) => [c, r[c]]))) };
    const d2 = format === 'csv' ? E.toCsv(x2) : format === 'json' ? E.toJson(x2) : format === 'ndjson' ? E.toNdjson(x2) : E.toPdf(x2, { now: Date.parse(x2.header.generated_at) });
    const m2 = E.signManifest(E.buildManifest(x2, d2, { format }), key, 'issuer');
    const r2 = await E.verifyExportManifest(m2, d2, { key: fp, ledger: ledgerText() });
    check(`verify-export --ledger (${format}): a v3 export and a v2 export of the same ledger both rebuild and verify`, r3.verdict === 'valid' && r2.verdict === 'valid', JSON.stringify([r3.checks.filter((c) => c.status !== 'pass'), r2.checks.filter((c) => c.status !== 'pass')]));
    if (format === 'csv') {
      const tampered = v3.data.replace(`,POST,${postSpend.bodyDigest}`, `,GET,`);
      const mt = E.signManifest(E.buildManifest(v3.export, tampered, { format }), key, 'issuer');
      const rt = await E.verifyExportManifest(mt, tampered, { key: fp, ledger: ledgerText() });
      check('verify-export --ledger: a v3 file whose POST row was turned into a GET fails and names the columns', rt.verdict === 'invalid' && /http_method/.test(JSON.stringify(rt.checks)), JSON.stringify(rt.checks.filter((c) => c.status !== 'pass')));
      const unknown = E.signManifest({ ...E.buildManifest(v3.export, v3.data, { format }), export: { ...m3.payload.export, export_format: 'leeway-ledger-export/v9' } }, key, 'issuer');
      const ru = await E.verifyExportManifest(unknown, v3.data, { key: fp, ledger: ledgerText() });
      check('verify-export --ledger: an export format this version does not know is a clear failure', ru.verdict === 'invalid' && /does not read/.test(JSON.stringify(ru.checks)), JSON.stringify(ru.checks.filter((c) => c.status !== 'pass')));
    }
  }
}

/* ================= form-encoded bodies that readers can read differently ================= */
{
  const form = (b) => X.x402Request({ method: 'POST', body: b, contentType: 'application/x-www-form-urlencoded' });
  check('form: distinct names are sent as written', form('prompt=a+cat&model=flux').post && form('prompt=a+cat&model=flux').bytes.toString() === 'prompt=a+cat&model=flux');
  check('form: a repeated name is refused (parameter pollution)', /appears twice/.test(form('payer=0xA11ce&prompt=x&payer=0xdEaD').error ?? ''));
  check('form: a name repeated in another percent-encoding is refused', /appears twice/.test(form('pay%65r=1&payer=2').error ?? ''));
  check('form: names equal up to case (Kelvin sign included) are refused', /differ only in case/.test(form('Payer=1&payer=2').error ?? '') && /differ only in case/.test(form('k=1&%E2%84%AA=2').error ?? ''));
  check('form: a raw ";" is refused, an encoded one is not', /%3B/.test(form('a=1;a=2').error ?? '') && form('a=1%3B2').post);
  const n0 = seen.length;
  const r = await pay('/api/v1/outputs', { method: 'POST', body: 'payer=me&payer=you', contentType: 'application/x-www-form-urlencoded' });
  check('form: x402_pay refuses it before anything is requested', r.status === 'blocked' && /readers can read differently/.test(r.reason ?? '') && seen.length === n0, why(r));
}

/* ================= a deeply nested body under an idempotency key (red team I1) ================= */
{
  const server = createServer({});
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: 'x402-post-ship', version: '0.0.1' });
  await client.connect(a);
  let deep = {}; const root = deep; for (let i = 0; i < 5000; i++) { deep.x = {}; deep = deep.x; }
  const n0 = seen.length;
  let res, threw = null;
  try { res = await client.callTool({ name: 'x402_pay', arguments: { url: base + '/api/v1/outputs', method: 'POST', body: root, idempotency_key: 'deep-1' } }); } catch (e) { threw = e; }
  const text = res?.content?.[0]?.text ?? threw?.message ?? '';
  check('deep nesting + idempotency key: an error answer (no crash), nothing requested', (res?.isError || threw || /error|blocked|nests deeper/i.test(text)) && seen.length === n0, text.slice(0, 200));
  const after = JSON.parse((await client.callTool({ name: 'x402_quote', arguments: { url: base + '/api/v1/outputs' } })).content[0].text);
  check('the server keeps answering afterwards', after.paywalled === true, JSON.stringify(after).slice(0, 200));
  await client.close(); await server.close();
}

/* ================= doctor: the POST host list ================= */
{
  const run = async (extra) => { const out = []; await doctor({ env: { ...process.env, ...extra }, out: (l) => out.push(String(l)) }); return out.join('\n'); };
  const unset = await run({ LEEWAY_X402_POST: 'preview', LEEWAY_X402_POST_HOSTS: '' });
  const listed = await run({ LEEWAY_X402_POST: 'preview', LEEWAY_X402_POST_HOSTS: 'texel.example, api.idlex.example:8443' });
  const bad = await run({ LEEWAY_X402_POST: 'preview', LEEWAY_X402_POST_HOSTS: 'https://texel.example/api, texel.example:443' });
  const offListed = await run({ LEEWAY_X402_POST: '', LEEWAY_X402_POST_HOSTS: 'texel.example' });
  const off = await run({ LEEWAY_X402_POST: '', LEEWAY_X402_POST_HOSTS: '' });
  check('doctor: preview on, no host listed: no POST at all, says how to list hosts', /x402 POST.*LEEWAY_X402_POST_HOSTS is unset: no POST is sent at all/.test(unset), unset.split('\n').filter((l) => /x402 POST/.test(l)).join(' | '));
  check('doctor: preview on with hosts: names them', /x402 POST.*2 listed hosts only: texel\.example, api\.idlex\.example:8443/.test(listed), listed.split('\n').filter((l) => /x402 POST/.test(l)).join(' | '));
  check('doctor: an entry that is not host[:port] (a URL, a default port) is named as never matching', /not host or host:port: never matched/.test(bad) && /texel\.example:443/.test(bad), bad.split('\n').filter((l) => /x402 POST/.test(l)).join(' | '));
  check('doctor: hosts listed with the preview off: the list is not used', /lists 1 host but the preview is off/.test(offListed));
  check('doctor: neither set: no x402 POST line (a 1.9.0 setup reads as before)', !/x402 POST/.test(off));
}

merchant.close();
fs.rmSync(dir, { recursive: true, force: true });
if (failed) { console.log(`\n${failed} of ${failed + passed} x402 POST ship checks FAILED`); process.exit(1); }
console.log(`\nall ${passed} x402 POST ship checks passed`);
process.exit(0);
