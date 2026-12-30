// Live demo agent, end to end and offline: the real relay (community/crew/lib/miniapp/console-relay.mjs, over real
// HTTP on 127.0.0.1) <-> the demo supervisor (lib/supervisor.mjs) <-> real demo instances (lib/instance.mjs: a real
// leeway-mcp with the Owner Console, pairing v2) <-> a headless phone (the console tests' WebCrypto phone,
// <leeway-mcp>/test/owner-console-phone.js). Nothing is mocked between the phone and Leeway: commit, nonce, reveal, the
// code typed back, an owner-signed enrollment, decisions signed on the phone with the PIN tag, Leeway's signed results.
//
// Covers: a visitor pairs and gets a held request within seconds; a wrong PIN is refused by Leeway; the right PIN
// approves; the agent's retry is paid and shows in the ledger (state) and the timeline; a look-alike is denied; STOP
// from the phone stops the burst; the summary; two visitors are isolated (machines, folders, mailboxes, ledgers,
// status); TTL expiry removes the instance folder and the relay mailbox; the kill switch and the code rules.
//
// Needs a leeway-mcp tree with the Owner Console pairing v2 or v3 (two-way codes: the phone types the machine's code too):
// DEMO_MCP_DIR, else <repo>/server. A v3 tree needs a relay that accepts pair-confirm (DEMO_TEST_RELAY_MODULE). Without one the test
// says so and exits 0 (skipped), so the community CI job stays honest until 1.10 lands on main.
// Run: node demo-agent/test/e2e.test.mjs (from community/)
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createSupervisor, checkMcpDir } from '../lib/supervisor.mjs';

let failed = 0, passed = 0;
const check = (name, ok, extra = '') => { console.log(`${ok ? '✓' : '✕'} ${name}${!ok && extra ? `  · ${String(extra).slice(0, 300)}` : ''}`); if (ok) passed++; else failed++; };
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../../..');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 30_000, step = 100) => { const t = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > t) return null; await sleep(step); } };

let mcpDir;
try { mcpDir = checkMcpDir(process.env.DEMO_MCP_DIR || path.join(repo, 'server')); } catch (e) { console.log(`skipped: ${e.message}`); process.exit(0); }
const relayModule = process.env.DEMO_TEST_RELAY_MODULE || path.join(repo, 'community/crew/lib/miniapp/console-relay.mjs');
const { createConsoleRelay } = await import(pathToFileURL(relayModule).href);
const { Phone } = await import(pathToFileURL(path.join(mcpDir, 'test/owner-console-phone.js')).href);
const tmp = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'leeway-demo-e2e-'));
console.log(`leeway-mcp: ${mcpDir}\nrelay: ${path.relative(repo, relayModule) || relayModule}`);

/* ---- the relay, as the crew service mounts it (device side signs in with a stand-in session: Bearer dev-<id>) ---- */
const relay = createConsoleRelay({ authUser: (req) => { const m = /^Bearer dev-(\d+)$/.exec(String(req.headers.authorization || '')); return m ? { userId: m[1] } : null; }, file: null, log: () => {}, allowedOrigin: () => false });
const rs = http.createServer((req, res) => relay.handle(req, res).then((done) => { if (!done) { res.writeHead(404); res.end(); } }));
await new Promise((r) => rs.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${rs.address().port}`;
const relayUrl = `${base}/app-api/console/v1`;

// the phone's relay client for Telegram user `tg` (CONTRACT ctx.api, PROTOCOL 3.2)
function phoneRelay(tg) {
  const cursors = new Map();
  const api = async (p, { method = 'GET', body } = {}) => {
    const res = await fetch(`${base}/app-api/console/${p}`, { method, headers: { authorization: `Bearer dev-${tg}`, ...(body !== undefined && { 'content-type': 'application/json' }) }, ...(body !== undefined && { body: JSON.stringify(body) }) });
    const j = await res.json().catch(() => null);
    if (!res.ok) throw Object.assign(new Error(j?.message || `HTTP ${res.status}`), { code: j?.error, status: res.status });
    return j;
  };
  const rc = {
    api,
    claim: (pair, env) => api('pair/claim', { method: 'POST', body: { pair, env } }),
    outbox: async (mbox) => { const after = cursors.get(mbox); const r = await api(`m/${mbox}/outbox${after ? `?after=${encodeURIComponent(after)}` : ''}`); if (r.cursor) cursors.set(mbox, r.cursor); return (r.items || []).map((x) => x.env); },
    send: (mbox, env) => api(`m/${mbox}/send`, { method: 'POST', body: { env } }),
    state: async (mbox) => (await api(`m/${mbox}/state`)).env,
  };
  return rc;
}

const KEY = 'test-demo-agent-key-0123456789abcdef';
const vlog = process.env.DEMO_TEST_VERBOSE ? (m) => console.log(`  [sup] ${m}`) : () => {};
const supA = createSupervisor({ mcpDir, relayUrl, dataDir: path.join(tmp, 'a'), key: KEY, log: vlog, limits: { ttlMs: 6 * 60_000, startsPerMinute: 10, startWaitMs: 90_000 }, instanceEnv: { DEMO_PACE: '0.6', DEMO_DECISION_WAIT_MS: '90000', DEMO_LINGER_MS: '120000' } });
const supB = createSupervisor({ mcpDir, relayUrl, dataDir: path.join(tmp, 'b'), key: KEY, log: vlog, limits: { ttlMs: 60_000, startsPerMinute: 10, startWaitMs: 90_000 }, instanceEnv: { DEMO_PACE: '1', DEMO_LINGER_MS: '60000' } });
const UA = 'visitor-a-0000000001', UB = 'visitor-b-0000000002';
if (process.env.DEMO_TEST_VERBOSE) { let last = 0; setInterval(() => { const s = supA.status(UA); for (const e of s?.events || []) if (e.seq > last) { last = e.seq; console.log(`  [A ${e.kind}/${e.status}] ${e.text}${e.detail ? ` · ${e.detail}` : ''}`); } }, 200).unref(); }

/* ---------- 1. a visitor starts the demo and pairs through the real relay ---------- */
const t0 = Date.now();
const [dA, dB] = await Promise.all([supA.start(UA), supB.start(UB)]);
check('start: the instance answers with a v2 pairing string (no secret in it) for this visitor', /^lc2_[A-Za-z0-9_-]{196}$/.test(dA.pairing ?? '') && dA.demo === true && dA.machine.label === 'Leeway demo agent', JSON.stringify(dA).slice(0, 200));
check('start again: the same visitor gets the same instance, not a second one', (await supA.start(UA)).id === dA.id);
const phoneA = await Phone.create({ label: 'Visitor phone', pin: '135790' });
const phoneB = await Phone.create({ label: 'Other phone', pin: '864200' });
await phoneA.takePairing(dA.pairing); await phoneB.takePairing(dB.pairing);
check('isolation: two visitors get two different machines', phoneA.m.machine !== phoneB.m.machine);
const rcA = phoneRelay('1001'), rcB = phoneRelay('2002');
const [pa, pb] = await Promise.all([phoneA.pairThrough(rcA), phoneB.pairThrough(rcB)]);
phoneA.mbox = pa.mbox; phoneB.mbox = pb.mbox;
const aCode = await until(() => supA.status(UA).phase === 'code', 20_000);
check('pairing: the phone committed, got Leeway\'s signed nonce, revealed; the demo machine waits for the code', Boolean(aCode) && supA.status(UA).device?.label === 'Visitor phone');
let wrong = null;
try { supA.code(UA, 'not a code'); } catch (e) { wrong = e.code; }
check('code: a malformed code is refused before it reaches Leeway (no try used)', wrong === 'bad_code' && supA.status(UA).codeTried === false);
// pairing v3 (lib/pairing.mjs flow.machineCode): once the phone's code matched, the demo terminal shows the machine's
// own code; the visitor types it into the phone, which sends pair-confirm (with its PIN key, only now)
async function phoneConfirms(sup, user, phone, rc, mbox) {
  if (!sup.status(user)?.flow?.machineCode) return 'v2';
  const mc = await until(() => sup.status(user)?.machineCode, 20_000);
  if (!mc) return null;
  await phone.confirmThrough(rc, mbox, mc);
  return mc;
}
supA.code(UA, pa.code);
const mcA = await phoneConfirms(supA, UA, phoneA, rcA, pa.mbox);
await until(() => supB.status(UB).phase === 'code', 20_000);
supB.code(UB, pb.code);
const mcB = await phoneConfirms(supB, UB, phoneB, rcB, pb.mbox);
check(`pairing: ${supA.status(UA).flow?.v === 3 ? 'v3: the demo terminal shows the machine\'s own code once the phone\'s matched; the phone confirms it' : 'v2: no machine code'}`, supA.status(UA).flow?.v === 3 ? /^[A-Z0-9]{5}-[A-Z0-9]{5}$/.test(mcA ?? '') && /^[A-Z0-9]{5}-[A-Z0-9]{5}$/.test(mcB ?? '') && mcA !== pa.code : mcA === 'v2', JSON.stringify({ mcA, mcB, flow: supA.status(UA).flow }));
const paired = await until(() => ['paired', 'running'].includes(supA.status(UA).phase), 20_000);
check('pairing: the code the phone shows is accepted by Leeway; the enrollment is signed with the approve-full rule', Boolean(paired) && supA.status(UA).rule?.mode === 'full' && supA.status(UA).rule?.maxUsd === 10);
let again = null;
try { supA.code(UA, pa.code); } catch (e) { again = e.code; }
check('code: one try only (as in the terminal)', again === 'not_now' || again === 'tried');
const pairResult = await until(async () => { for (const e of await rcA.outbox(phoneA.mbox)) { if (e.kind === 'result') { const b = await phoneA.open(e); if (b.kind === 'pair') return b; } } return null; }, 15_000);
check('pairing: Leeway\'s signed pair result opens on the phone, ok', pairResult?.ok === true, JSON.stringify(pairResult));

async function stateOf(phone, rc) { const env = await rc.state(phone.mbox); return env ? phone.open(env) : null; }
async function resultFor(phone, rc, n, ms = 20_000) { return until(async () => { for (const e of await rc.outbox(phone.mbox)) { if (e.kind !== 'result') continue; const b = await phone.open(e); if (b.ref === n) return b; phone.extra = [...(phone.extra || []), b]; } return (phone.extra || []).find((b) => b.ref === n) || null; }, ms, 150); }

/* ---------- 2. visitor B denies its held request (no PIN needed for a deny) ---------- */
const heldB = await until(async () => { const s = await stateOf(phoneB, rcB); return s?.pending?.find((a) => Math.abs(Number(a.value_usd) - 4) < 0.001) || null; }, 20_000, 250);
check('B: its own $4 request reaches B\'s phone', Boolean(heldB));
if (heldB) {
  const den = await phoneB.decision(heldB, 'deny');
  await rcB.send(phoneB.mbox, den);
  const denR = await resultFor(phoneB, rcB, den.n);
  check('deny from the phone: Leeway\'s signed result says denied', denR?.ok === true && denR?.approval?.status === 'denied', JSON.stringify(denR));
  check('deny: B\'s timeline says the agent was told no', Boolean(await until(() => supB.status(UB).events.find((e) => e.status === 'denied' && e.ref === heldB.id), 10_000)));
}

/* ---------- isolation between the two visitors (while both run) ---------- */
const xa = supA._instances.get(dA.id), xb = supB._instances.get(dB.id);
check('isolation: separate instance folders, separate processes', xa.dir !== xb.dir && xa.child.pid !== xb.child.pid && !xa.dir.startsWith(xb.dir) && !xb.dir.startsWith(xa.dir));
const sA0 = await stateOf(phoneA, rcA), sB0 = await stateOf(phoneB, rcB);
check('isolation: B\'s decision is on B\'s Leeway only (not in A\'s state); A\'s held request is not in B\'s', Boolean(sA0 && sB0) && (sB0.recent || []).some((r) => r.id === heldB?.id) && !(sA0.recent || []).some((r) => r.id === heldB?.id) && !(sA0.pending || []).some((r) => r.id === heldB?.id) && !(sB0.pending || []).some((a) => (sA0.pending || []).some((b) => b.id === a.id)), JSON.stringify({ a: sA0?.recent, b: sB0?.recent }).slice(0, 300));
let cross = null;
try { await rcB.state(phoneA.mbox); } catch (e) { cross = e.status; }
check('isolation: visitor B cannot read visitor A\'s mailbox at the relay', cross === 403 || cross === 404, String(cross));
check('isolation: supervisor status is per visitor', supA.status(UB) === null && supB.status(UA) === null);
let foreign = false;
try { await phoneB.open((await rcA.state(phoneA.mbox))); } catch { foreign = true; }
check('isolation: A\'s state does not open on B\'s phone (other machine key, other device key)', foreign);

/* ---------- 3. a real held request reaches the phone within seconds ---------- */
const held = await until(async () => { const s = await stateOf(phoneA, rcA); return s?.pending?.find((a) => Math.abs(Number(a.value_usd) - 4) < 0.001) ? s : null; }, 40_000, 250);
const item = held?.pending?.find((a) => Math.abs(Number(a.value_usd) - 4) < 0.001);
check(`held: the $4 dataset is in the phone's inbox ${Math.round((Date.now() - t0) / 1000)} s after start, approvable with the PIN`, Boolean(item) && item.can_approve === true && held.machine.label === 'Leeway demo agent' && held.console.mode === 'full', JSON.stringify(held?.pending ?? null).slice(0, 300));
check('held: the state is signed by the paired demo machine and names why it was held', Boolean(item?.reasons?.length) && /\$2|per.?(tx|payment|transaction)|limit/i.test(item.reasons.join(' ')), item?.reasons?.join(' | '));
check('timeline: the supervisor shows the micro-payments paid and the dataset held', ((s) => s.events.filter((e) => e.status === 'paid').length >= 3 && s.events.some((e) => e.status === 'held' && e.ref === item?.id))(supA.status(UA)));

// a wrong PIN: Leeway checks it (the phone never stores the PIN), nothing is decided
const bad = await phoneA.decision(item, 'approve', { pin: '000000' });
await rcA.send(phoneA.mbox, bad);
const badR = await resultFor(phoneA, rcA, bad.n);
check('wrong PIN: Leeway answers code pin, the request stays pending', badR?.ok === false && badR?.code === 'pin', JSON.stringify(badR));
const okEnv = await phoneA.decision(item, 'approve');
await rcA.send(phoneA.mbox, okEnv);
const okR = await resultFor(phoneA, rcA, okEnv.n);
check('approve with the PIN: Leeway\'s signed result says approved', okR?.ok === true && okR?.approval?.status === 'approved', JSON.stringify(okR));
const paidEv = await until(() => supA.status(UA).events.find((e) => e.status === 'paid' && e.usd === 4), 30_000, 200);
check('the agent retried with the approval and it was paid (timeline)', Boolean(paidEv), JSON.stringify(supA.status(UA).events.slice(-4)));
const afterPaid = await until(async () => { const s = await stateOf(phoneA, rcA); return s && (s.recent || []).some((r) => r.id === item.id && ['used', 'approved'].includes(r.status)) && Number(s.today?.spent_usd) >= 4 ? s : null; }, 20_000, 250);
const lastA = afterPaid || await stateOf(phoneA, rcA).catch(() => null);
check('ledger: the phone\'s state shows it spent today (>= $4.10), the ledger verifies, recent has the approval', Boolean(afterPaid) && afterPaid.ledger?.ok === true && Number(afterPaid.ledger.entries) > 0 && Number(afterPaid.today.spent_usd) >= 4.1, JSON.stringify({ today: lastA?.today, ledger: lastA?.ledger, recent: lastA?.recent }));
check('timeline: the denylisted payment is refused by policy', supA.status(UA).events.some((e) => e.status === 'refused' && /drain|denylist|deny/i.test(`${e.text} ${e.detail}`)), JSON.stringify(supA.status(UA).events.filter((e) => e.status === 'refused')));

/* ---------- 4. the burst, stopped from the phone ---------- */
const bursting = await until(() => supA.status(UA).events.filter((e) => e.status === 'paid' && /news/i.test(e.text)).length >= 2, 60_000, 200);
check('burst: news calls are paid inside the demo owner\'s budget session', Boolean(bursting), JSON.stringify(supA.status(UA).events.slice(-3)));
const stopEnv = await phoneA.stop('demo stop');
await rcA.send(phoneA.mbox, stopEnv);
const stopR = await resultFor(phoneA, rcA, stopEnv.n);
check('STOP: Leeway\'s signed result confirms the stop', stopR?.ok === true && stopR?.kind === 'stop', JSON.stringify(stopR));
const done = await until(() => supA.status(UA).summary, 60_000, 250);
const sum = done || {};
check('STOP: later calls are refused and the agent gives up', (sum.stopped?.count ?? 0) >= 1 && sum.paid.count < 16 && supA.status(UA).events.some((e) => e.kind === 'owner' && e.status === 'stopped'), JSON.stringify(sum));
check(`summary: "${sum.line}"`, sum.paid?.count >= 6 && sum.held?.count === 1 && sum.held.approved === 1 && sum.refused?.count === 1 && sum.ledger?.ok === true, JSON.stringify(sum));
const stState = await stateOf(phoneA, rcA);
check('STOP: the phone\'s state shows spending stopped by the console', Boolean(stState?.stop) && /console/.test(String(stState.stop.by)), JSON.stringify(stState?.stop));
check('network: no request left the instance except to the relay (merchant calls answered in process)', sum.network?.refused === 0 && sum.network?.merchant_calls > 0, JSON.stringify(sum.network));
{ const u = [...supA._instances.values()].map((x) => x.usage).filter(Boolean); if (u.length) console.log(`  (instance usage after the script: ${u.map((x) => `${Math.round(x.rss / 1048576)} MB RSS, ${Math.round(x.cpuMs / 1000)} s CPU`).join('; ')})`); }

/* ---------- 6. expiry: B's TTL (60 s) ends it, the folder and the mailbox go ---------- */
const gone = await until(() => supB.status(UB)?.endedAt, 90_000, 250);
check('expiry: B ended by its TTL', Boolean(gone) && supB.status(UB).why === 'ttl', JSON.stringify({ phase: supB.status(UB)?.phase, why: supB.status(UB)?.why }));
check('expiry: B\'s instance folder is removed', !fs.existsSync(supB._instances.get(dB.id).dir) && supB._instances.get(dB.id).removed === true);
let mboxGone = null;
try { await rcB.outbox(phoneB.mbox); } catch (e) { mboxGone = e.status; }
check('expiry: the relay forgot B\'s mailbox (the phone sees the pairing gone)', mboxGone === 404 || mboxGone === 410, String(mboxGone));
check('expiry: A is untouched by B\'s end', !supA.status(UA).endedAt);

/* ---------- 7. the visitor ends A; rules ---------- */
supA.end(UA);
await until(() => supA.status(UA)?.endedAt, 15_000);
check('end: A ended on request, folder removed', supA.status(UA)?.why === 'visitor' && !fs.existsSync(supA._instances.get(dA.id).dir), JSON.stringify({ why: supA.status(UA)?.why }));
check('after the end: the summary stays readable for the visitor', Boolean(supA.status(UA)?.summary?.line));
const off = createSupervisor({ mcpDir, relayUrl, dataDir: path.join(tmp, 'off'), key: KEY, off: true, log: () => {} });
let offCode = null;
try { await off.start('visitor-c-0000000003'); } catch (e) { offCode = e.code; }
check('kill switch: DEMO_AGENT_OFF refuses every start', offCode === 'demo_off' && off.health().off === true);

await Promise.all([supA.close(), supB.close(), off.close()]);
rs.closeAllConnections?.(); rs.close(); relay.close?.();
const left = ['a', 'b'].flatMap((s) => { try { return fs.readdirSync(path.join(tmp, s, 'instances')); } catch { return []; } });
check('cleanup: no instance folder is left behind', left.length === 0, left.join(','));
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
console.log(`\n${passed} passed, ${failed} failed (${Math.round((Date.now() - t0) / 1000)} s)`);
process.exit(failed ? 1 : 0);
