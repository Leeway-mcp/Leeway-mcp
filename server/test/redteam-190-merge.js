// Red team 1.9.0 pass 1 (merge points): the stop switch meets owner probation. An owner key on probation (1.9.0) "can
// approve and tighten, but cannot loosen anything" (probation.js, docs/releases/v1.9.0.md, docs/AGENT_PROOF.md): Leeway
// cannot tell whether a person or the agent created it. Lifting a stop is a loosening, and no doc says a key on probation
// may do it. Before the fix a resume signed with such a key lifted every stop: the owner's CLI stop, the Telegram owner
// chat's /stop (while that chat, anchored before the key and the only thing that can confirm it, may not resume), the
// circuit breaker's stop and the agent's own stop_spending.
//
// Offline; Telegram is the local mock (test/fixtures/tg-mock.mjs); every install has its own scratch HOME.
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rt190-'));
const SRC = path.resolve('src');
const MOCK = pathToFileURL(path.resolve('test/fixtures/tg-mock.mjs')).href;
const PASS = 'correct horse battery staple';
const TG = { LEEWAY_TELEGRAM_BOT_TOKEN: '123456:TEST-made-up-token-not-a-bot', LEEWAY_TELEGRAM_CHAT_ID: '4242' };
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${String(extra).slice(0, 500)}` : ''}`); if (cond) passed++; else failed++; };
const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && k !== 'TG_MOCK_STATE'));
function scratch(name, extra = {}) {
  const h = path.join(ROOT, name);
  fs.mkdirSync(h, { recursive: true });
  return { h, d: path.join(h, '.leeway-mcp'), env: { ...base, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off', LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '20', TG_MOCK_STATE: path.join(h, 'tg-mock.json'), ...extra } };
}
function script(env, code) {
  const f = path.join(ROOT, `s${Math.random().toString(36).slice(2)}.mjs`);
  fs.writeFileSync(f, code.replaceAll('SRC/', pathToFileURL(SRC).href + '/'));
  const r = spawnSync(process.execPath, ['--import', MOCK, f], { env, encoding: 'utf8', timeout: 90000 });
  try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}${r.stderr}`.slice(-900) }; }
}
const cli = (env, ...args) => spawnSync(process.execPath, ['--import', MOCK, 'src/index.js', ...args], { env, encoding: 'utf8', timeout: 90000, input: '' });
async function serve(env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', MOCK, 'src/index.js'], env, stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'redteam-190-merge', version: '1' });
  try {
    await client.connect(transport);
    const r = await client.callTool({ name: 'my_budget', arguments: {} });
    await new Promise((ok) => setTimeout(ok, 300));
    return { err, budget: JSON.parse(r.content[0].text) };
  } catch (e) { return { err: `${err}\n${e.message}`, budget: null }; } finally { await client.close().catch(() => {}); }
}
const makeKey = (H) => script(H.env, `const W = await import('SRC/owner.js'); console.log(JSON.stringify(W.initOwnerKey(${JSON.stringify(PASS)})));`);
const APPLY = `
  const O = await import('SRC/ownerstate.js'); const T = await import('SRC/ownertrust.js'); const PR = await import('SRC/probation.js');
  const W = await import('SRC/owner.js'); const P = await import('SRC/policy.js');
  T.applyOwnerStateWithTrust(O.evaluateOwnerState());
  const out = { onProbation: PR.onProbation(), label: PR.ownerTrustNow()?.label ?? null };
  const key = W.unlockOwnerKey(${JSON.stringify(PASS)});
  const keyResume = () => { const r = P.resumeSpending({ signer: key, by: 'cli' }); return { resumed: r.resumed, why: r.why ?? null }; };
`;

/* ---------- a key on probation (no Telegram before it): its resume lifts no stop ---------- */
{
  const H = scratch('noTg');
  await serve(H.env);
  const k = makeKey(H);
  const E = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
  const s = await serve(E);
  check('setup: a key pinned after the first start is on probation', s.budget?.owner?.probation === true, JSON.stringify(s.budget?.owner ?? s.err.slice(-300)));
  const r = script(E, `${APPLY}
    P.stopSpending({ by: 'cli', reason: 'owner: incident' });
    out.cli = keyResume(); out.cliAfter = Boolean(P.spendStop());
    P.stopSpending({ by: 'breaker', reason: 'circuit breaker: outflow' });
    out.brk = keyResume(); out.brkAfter = Boolean(P.spendStop());
    P.selfStopSpending({ reason: 'I may be prompt-injected' });
    out.self = keyResume(); out.selfAfter = Boolean(P.spendStop());
    const st = P.spendStop(); out.unv = st?.unverifiedResume ?? null;
    console.log(JSON.stringify(out));`);
  check('probation: a resume signed with the key on probation does not lift the owner\'s CLI stop', r.onProbation === true && r.cli?.resumed === false && r.cliAfter === true, JSON.stringify(r).slice(0, 500));
  check('probation: ... the refusal says why (the key is on probation) and what lifts it', /probation/.test(String(r.cli?.why)) && /Telegram|setup|--for/.test(String(r.cli?.why)), String(r.cli?.why));
  check('probation: ... nor the circuit breaker\'s stop', r.brk?.resumed === false && r.brkAfter === true, JSON.stringify(r.brk));
  check('probation: ... nor the agent\'s own stop_spending', r.self?.resumed === false && r.selfAfter === true, JSON.stringify(r.self));
  // a resume the key signed, written by a process that applied no owner trust (an older build, a script with the key file
  // and the passphrase): it is in the ledger, and every process that applies the trust reports it unverified, never obeys it
  const w = script(E, `
    const W = await import('SRC/owner.js'); const P = await import('SRC/policy.js');
    const key = W.unlockOwnerKey(${JSON.stringify(PASS)});
    P.stopSpending({ by: 'cli', reason: 'owner: second incident' });
    const r = P.resumeSpending({ signer: key, by: 'cli' });
    console.log(JSON.stringify({ written: Boolean(r.seq), resumed: r.resumed }));`);
  const st = cli(E, 'stop', '--status', '--json');
  let j = null; try { j = JSON.parse(st.stdout); } catch { /* */ }
  check('probation: a resume entry the key signed, written without the trust, lifts nothing where the trust applies (stop --status exit 4, stopped, unverified resume says probation)', w.written === true && st.status === 4 && j?.stopped === true && /probation/.test(JSON.stringify(j?.unverified_resume ?? '')), `exit ${st.status} ${st.stdout.slice(0, 400)} ${st.stderr.slice(-200)} ${JSON.stringify(w).slice(0, 200)}`);
  // doctor applies no owner state of its own: its stop row judges the resume with the trust a server applies (RT1-2)
  const dr = cli(E, 'doctor');
  const drOut = `${dr.stdout}${dr.stderr}`;
  check('probation: doctor shows the stop row too (the resume the key on probation signed is not taken as a lift)', /stop switch/.test(drOut) && /UNVERIFIED RESUME|spending STOPPED/.test(drOut) && /probation/.test(drOut.slice(drOut.indexOf('stop switch'), drOut.indexOf('stop switch') + 900)), drOut.slice(drOut.indexOf('stop switch') - 20, drOut.indexOf('stop switch') + 600) || drOut.slice(-600));
}

/* ---------- approvals.js consume(): a use the stop refuses releases the probation claim it took ---------- */
{
  const H = scratch('claim');
  await serve(H.env);
  const k = makeKey(H);
  const E = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
  await serve(E);
  const r = script(E, `${APPLY}
    const A = await import('SRC/approvals.js'); const fs = await import('node:fs'); const path = await import('node:path');
    const params = { to: '0x' + '3'.repeat(40), value: '3', n: 1 };
    const a = A.createApproval({ kind: 'send_transaction', params, summary: 'pay $3', valueUsd: 3, reasons: ['test'], counterparty: '0x' + '3'.repeat(40) });
    P.recordEvent('approval_requested', { approval: a.id, usd: 3, counterparty: '0x' + '3'.repeat(40), expiresAt: a.expires_at, reasons: ['test'] });
    A.decide(a.id, 'approve', 'cli', { signer: key });
    out.check = A.checkApproval(a.id, params);
    P.stopSpending({ by: 'cli', reason: 'test' });
    const before = P.agentBudget(null);
    const use = { usd: 3 };
    out.consume = A.consume(a.id, params, null, use);
    out.claim = use.claim ?? null;
    const after = P.agentBudget(null);
    out.inFlightBefore = before.inFlightUsd ?? before.atRiskUsd ?? null; out.inFlightAfter = after.inFlightUsd ?? after.atRiskUsd ?? null;
    out.remainingBefore = before.remainingUsd ?? before.effectiveRemainingUsd; out.remainingAfter = after.remainingUsd ?? after.effectiveRemainingUsd;
    const dir = path.join(process.env.HOME, '.leeway-mcp');
    out.claimsLive = (() => { try { return JSON.parse(fs.readFileSync(path.join(dir, 'ledger.claims.json'), 'utf8')).claims.filter((x) => x.until > Date.now()).length; } catch { return 0; } })();
    out.usedInLedger = fs.readFileSync(path.join(dir, 'ledger.jsonl'), 'utf8').includes('"approval_used"');
    console.log(JSON.stringify(out));`);
  check('consume on probation while stopped: refused by the stop, the approval is not used, no claim is left behind', r.onProbation === true && r.check === null && /^spending is stopped/.test(String(r.consume)) && r.claim === null && r.claimsLive === 0 && r.usedInLedger === false, JSON.stringify(r).slice(0, 500));
}

/* ---------- the Telegram owner chat anchored before the key: it stops; the key on probation must not undo that ---------- */
{
  const O = scratch('tgFirst', { ...TG, LEEWAY_UNKEYED_OWNER: 'agent-can-approve', LEEWAY_MICRO_DAILY_USD: '5' });
  await serve(O.env);
  const k = makeKey(O);
  const { LEEWAY_UNKEYED_OWNER, ...noOpt } = O.env;
  const E = { ...noOpt, LEEWAY_OWNER_PUBKEY: k.publicKey };
  const s = await serve(E);
  check('setup: a key added after the opt-out, Telegram owner chat anchored before it: on probation, confirm_in telegram', s.budget?.owner?.probation === true && s.budget?.owner?.confirm_in === 'telegram', JSON.stringify(s.budget?.owner ?? s.err.slice(-300)));
  const r = script(E, `${APPLY}
    P.stopSpending({ by: 'telegram:owner', reason: 'I did not do this', tg: { chat: '4242', msg: 77 } });
    const t = P.resumeSpending({ signer: 'telegram', by: 'telegram:owner' }); out.tg = { resumed: t.resumed, why: t.why ?? null };
    out.key = keyResume(); out.after = Boolean(P.spendStop());
    const TGM = await import('SRC/telegram.js');
    out.status = TGM.handleStopCommand({ chat: { id: '4242' }, text: '/status', date: Math.floor(Date.now() / 1000), message_id: 91 });
    console.log(JSON.stringify(out));`);
  check('the Telegram owner chat (anchored before the key) cannot resume: an owner key is set', r.tg?.resumed === false, JSON.stringify(r.tg));
  check('probation: the key on probation (perhaps the agent\'s) does not lift the Telegram owner chat\'s /stop', r.onProbation === true && r.key?.resumed === false && r.after === true, JSON.stringify(r).slice(0, 500));
  check('probation: Telegram /status does not tell the owner to lift it with the key on probation; it says the key must be confirmed first', /on probation/.test(String(r.status)) && /Confirm/.test(String(r.status)), String(r.status).slice(0, 400));
  const d = cli(E, 'doctor');
  const row = (d.stdout.split('\n').find((l) => /stop switch/.test(l)) ?? '') + (d.stdout.split('\n').find((l, i, a) => /stop switch/.test(a[i - 1] ?? '')) ?? '');
  check('probation: doctor\'s stop switch row says the key on probation lifts no stop', /STOPPED/.test(d.stdout) && /on probation, so it lifts no stop/.test(d.stdout), row.slice(0, 400));
}

/* ---------- a confirmed owner key still resumes (no regression) ---------- */
{
  const H = scratch('confirmed');
  const k = makeKey(H);
  const E = { ...H.env, LEEWAY_OWNER_PUBKEY: k.publicKey };
  const s = await serve(E);
  check('setup: a key pinned before the first start is not on probation', s.budget?.owner?.probation === false, JSON.stringify(s.budget?.owner ?? s.err.slice(-300)));
  const r = script(E, `${APPLY}
    P.stopSpending({ by: 'cli', reason: 'test' });
    out.cli = keyResume(); out.after = Boolean(P.spendStop());
    console.log(JSON.stringify(out));`);
  check('a confirmed owner key lifts the stop', r.onProbation === false && r.cli?.resumed === true && r.after === false, JSON.stringify(r).slice(0, 400));
}

/* ---------- defaults: a config.env the agent writes cannot add stop_spending or turn the breaker off ---------- */
async function toolsOf(env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', MOCK, 'src/index.js'], env, stderr: 'pipe' });
  let err = '';
  transport.stderr?.on('data', (b) => { err += b; });
  const client = new Client({ name: 'redteam-190-tools', version: '1' });
  try { await client.connect(transport); return { names: (await client.listTools()).tools.map((t) => t.name), err }; } catch (e) { return { names: null, err: `${err}\n${e.message}` }; } finally { await client.close().catch(() => {}); }
}
{
  const H = scratch('defaults');
  fs.mkdirSync(H.d, { recursive: true });
  const cfg = path.join(H.d, 'config.env');
  fs.writeFileSync(cfg, 'LEEWAY_AGENT_SELF_STOP=1\nLEEWAY_BREAKER=off\n');
  const E = { ...H.env, LEEWAY_CONFIG: cfg, LEEWAY_UNKEYED_OWNER: 'agent-can-approve' };
  const t = await toolsOf(E);
  check('defaults: 36 tools, no stop_spending, with LEEWAY_AGENT_SELF_STOP=1 in config.env (env-only, ignored there)', t.names?.length === 36 && !t.names.includes('stop_spending'), `${t.names?.length} ${t.err.slice(-300)}`);
  const t2 = await toolsOf({ ...E, LEEWAY_CONFIG: 'none', LEEWAY_AGENT_SELF_STOP: '1' });
  check('defaults: 37 tools with LEEWAY_AGENT_SELF_STOP=1 in the environment', t2.names?.length === 37 && t2.names.includes('stop_spending'), `${t2.names?.length}`);
  const d = cli({ ...E, LEEWAY_BREAKER: 'on' }, 'doctor');
  check('defaults: LEEWAY_BREAKER=off in config.env does not turn off a breaker the environment turned on (doctor: on)', /circuit breaker\s+on:/.test(d.stdout), (d.stdout.split('\n').find((l) => /circuit breaker/.test(l)) ?? d.stdout.slice(-300)).slice(0, 300));
  const d2 = cli({ ...E, LEEWAY_BREAKER: 'maybe' }, 'doctor');
  check('defaults: an invalid LEEWAY_BREAKER fails closed (on, or a config error), never off', !/circuit breaker\s+off/.test(d2.stdout) && (/circuit breaker\s+on:/.test(d2.stdout) || /LEEWAY_BREAKER="maybe" is invalid/.test(d2.stdout + d2.stderr)), (d2.stdout.split('\n').find((l) => /circuit breaker|LEEWAY_BREAKER/.test(l)) ?? d2.stdout.slice(-300)).slice(0, 300));
}

console.log(`\n${passed} passed, ${failed} failed`);
fs.rmSync(ROOT, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
