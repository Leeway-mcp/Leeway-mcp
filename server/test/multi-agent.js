// Multi-agent mode: one Leeway server guards a team of agents. Each agent has its own token (only its SHA-256 is
// stored), tool profile and limits, clamped by the global (treasury) limits. Covers: per-agent limits, the global
// cap across agents spending in parallel (separate processes), approvals / grants / sessions bound to the agent
// that asked, wrong and disabled tokens (constant-time compare), the stdio default agent, the agent id in the hashed
// ledger entry, the tool profile per agent over HTTP and stdio, the config file (cannot add agents or raise limits),
// the owner CLI (add prints the token once, rotate, disable), owner-key signatures on the registry, my_budget and
// the owner dashboard. Offline: a local mock x402 merchant, and test/fixtures/chain-stub.mjs answers token reads.
process.env.LEEWAY_X402_ALLOW_LOOPBACK = 'on'; // the mock x402 / MPP merchants are on 127.0.0.1 (since 1.4.0 merchants are public https only without it); child processes inherit it
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generatePrivateKey } from 'viem/accounts';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-agents-'));
const registry = path.join(dir, 'agents.json');
const log = path.join(dir, 'ledger.jsonl');
const tok = () => `lwa_${randomBytes(32).toString('base64url')}`;
const sha = (t) => createHash('sha256').update(t).digest('hex');
const T = Object.fromEntries(['alpha', 'beta', 'gamma', 'delta', 'off', 'p1', 'p2', 'p3', 'p4'].map((k) => [k, tok()]));
const entry = (id, extra = {}) => ({ id, name: id, tokenHash: sha(T[id]), profile: 'payments', ...extra });
fs.writeFileSync(registry, JSON.stringify({ agents: [
  entry('alpha', { name: 'Alpha trader', profile: 'full', dailyLimitUsd: 20, perTxLimitUsd: 10, hardCapUsd: 15, maxTxPerHour: 6, chains: ['base-sepolia'] }),
  entry('beta', { name: 'Beta reader', profile: 'readonly', dailyLimitUsd: 30, perTxLimitUsd: 50, hardCapUsd: 1000, maxTxPerHour: 5000 }),
  entry('gamma', { dailyLimitUsd: 40, allowlist: ['API.Good.Example'] }),
  entry('delta', { profile: 'full', dailyLimitUsd: 40 }),
  entry('off', { profile: 'full', disabled: true }),
  ...['p1', 'p2', 'p3', 'p4'].map((id) => entry(id, { dailyLimitUsd: 20 })),
] }, null, 2));

const ENV = {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: log, LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
  LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '100', LEEWAY_MICRO_ALLOWANCE_USD: '1',
  LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'false',
  LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'none.json'), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
  LEEWAY_PROFILE: 'full', LEEWAY_TOOLS: '', LEEWAY_SESSION_HTTP_LOOPBACK: 'on',
  LEEWAY_AGENTS_FILE: registry, LEEWAY_AGENTS: '', LEEWAY_AGENT_ID: '', LEEWAY_HTTP_TOKEN: '', LEEWAY_ADMIN_TOKEN: '',
};
Object.assign(process.env, ENV);
for (const k of ['LEEWAY_SESSION_MAX_HOURS', 'LEEWAY_SESSION_DAILY_CAP_USD', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_CONTRACT_ALLOWLIST', 'LEEWAY_SESSION_TEMPLATES']) delete process.env[k];

const realFetch = globalThis.fetch;
await import('./fixtures/chain-stub.mjs'); // replaces globalThis.fetch: RPC answered locally, everything else blocked

// the owner state is anchored before the first ledger entry, as a fresh state folder's first server start anchors it: the
// entries the in-process checks write would otherwise make the spawned server's first start an anchor on a ledger that
// already had entries, which 1.9.0 treats as an owner state started over and bounds by Leeway's defaults (execution off,
// the default limits: docs/AGENT_PROOF.md)
await (await import('../src/ownerstate.js')).evaluateOwnerState({ write: true });
const A = await import('../src/agents.js');
const P = await import('../src/policy.js');
const { evaluate, record, reserveSpend, releaseClaim, verifyLedger, createGrant, claimGrant, listGrants, createSession, agentBudget, policy } = P;
const { payX402 } = await import('../src/execute.js');
const { createApproval, decide, consume, getApproval, listApprovals } = await import('../src/approvals.js');
const { approvalText, grantOffer, sessionOffer } = await import('../src/telegram.js');
const { contextFor } = await import('../src/tools.js');
const { PROFILES } = await import('../src/profiles.js');
const C = await import('../src/configfile.js');
const { serveDashboard } = await import('../src/console.js');
const { initOwnerKey } = await import('../src/owner.js');

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
// spawned CLI runs: a generous timeout (a loaded machine starts node slowly), and a failing check says how the child
// ended (exitWhy: status, signal, spawn error) besides its stderr
const SPAWN_MS = 120_000;
const exitWhy = (r) => `status ${r.status}, signal ${r.signal}${r.error ? `, ${r.error.code ?? r.error.message}` : ''}: ${String(r.stderr ?? '').slice(0, 160)}`;
const throws = (fn, re) => { try { fn(); return false; } catch (e) { return re.test(e.message); } };
const DAY = 24 * 3600_000;
const why = (r) => `${r.status ?? r.decision}: ${r.reason ?? (r.reasons || []).join('; ')}`;
const same = (a, b) => a.length === b.length && [...a].sort().join() === [...b].sort().join();

/* ================= registry, clamping ================= */
check('multi-agent mode is on (LEEWAY_AGENTS_FILE)', A.agentsEnabled() && !A.registryErrors().length, A.registryErrors().join('; '));
const alpha = A.getAgent('alpha'), beta = A.getAgent('beta'), gamma = A.getAgent('gamma'), delta = A.getAgent('delta');
check('active agents resolve; a disabled one does not', alpha && beta && gamma && delta && A.getAgent('off') === null && A.getAgent('nobody') === null);
check('per-agent limits below the global ones are kept', alpha.limits.dailyLimitUsd === 20 && alpha.limits.perTxLimitUsd === 10 && alpha.limits.hardCapUsd === 15 && alpha.limits.maxTxPerHour === 6);
check('per-agent limits above the global ones are clamped to them', beta.limits.perTxLimitUsd === 25 && beta.limits.hardCapUsd === 100 && beta.limits.maxTxPerHour === 1000, JSON.stringify(beta.limits));
check('an agent without a limit gets the global one', gamma.limits.perTxLimitUsd === 25 && gamma.limits.hardCapUsd === 100 && delta.limits.maxMicroPerHour === 1000);
check('tools follow the agent profile (readonly / payments / full)', same(beta.tools, PROFILES.readonly) && same(gamma.tools, PROFILES.payments) && same(alpha.tools, PROFILES.full));
check('my_budget is in every profile', ['readonly', 'payments', 'full'].every((p) => PROFILES[p].includes('my_budget')));
check('the agent allowlist is canonicalised', same(gamma.limits.allowlist, ['api.good.example']));
check('an agent without chains gets LEEWAY_EXECUTION_CHAINS, never more', same(delta.chains, ['base-sepolia']) && same(alpha.chains, ['base-sepolia']));
{
  const bad = (agents) => A.parseRegistry(JSON.stringify({ agents })).errors;
  const h = sha(tok());
  check('registry: unknown field, bad id, short hash, unknown profile and chain are errors', bad([{ id: 'x', tokenHash: h, admin: true }]).length === 1 && bad([{ id: 'Bad Id', tokenHash: h }]).length === 1 && bad([{ id: 'x', tokenHash: 'abc' }]).length === 1 && bad([{ id: 'x', tokenHash: h, profile: 'root' }]).length === 1 && bad([{ id: 'x', tokenHash: h, chains: ['moon'] }]).length === 1);
  check('registry: duplicate ids and shared token hashes are errors', bad([{ id: 'x', tokenHash: h }, { id: 'x', tokenHash: sha(tok()) }]).length === 1 && bad([{ id: 'x', tokenHash: h }, { id: 'y', tokenHash: h }]).length === 1);
  check('registry: a negative or non-numeric limit is an error', bad([{ id: 'x', tokenHash: h, dailyLimitUsd: -1 }]).length === 1 && bad([{ id: 'x', tokenHash: h, perTxLimitUsd: '5' }]).length === 1);
  check('registry: profile and tools together are an error; an unknown tool too', bad([{ id: 'x', tokenHash: h, profile: 'full', tools: ['get_price'] }]).length === 1 && bad([{ id: 'x', tokenHash: h, tools: ['sign_anything'] }]).length >= 1);
  check('registry: LEEWAY_AGENTS and LEEWAY_AGENTS_FILE together are refused', Boolean(A.registrySource({ LEEWAY_AGENTS: '[]', LEEWAY_AGENTS_FILE: 'x' }).error));
}
// a custom tool list is clamped to the server's active tools too (the server runs `full`, so ask the resolver directly)
{
  const e = A.effectiveAgent({ id: 'c', tokenHash: sha(tok()), tools: ['get_price', 'x402_pay'] });
  check('a custom tools list is honoured (and intersected with the active tools)', same(e.tools, ['get_price', 'x402_pay']) && e.profile === 'custom');
}

/* ================= x402 end to end: approvals bound to the agent ================= */
const USDC_SEPOLIA = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';
const PAY_TO = '0x2222222222222222222222222222222222222222';
const merchant = http.createServer((req, res) => {
  const m = /^\/p\/(\d+)/.exec(new URL(req.url, 'http://x').pathname);
  if (!m) { res.writeHead(404); return res.end(); }
  if (req.headers['x-payment']) { res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"data":"paid content"}'); }
  res.writeHead(402, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base-sepolia', asset: USDC_SEPOLIA, payTo: PAY_TO, maxAmountRequired: m[1], resource: req.url, maxTimeoutSeconds: 60 }] }));
});
await new Promise((r) => merchant.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${merchant.address().port}`;
const clean = async () => ({ cybercrime: '0', phishing_activities: '0', contract_address: '0' });
const ctxOf = (agent) => ({ ...contextFor(agent), addressSecurity: clean });
const cents = (usd) => `/p/${Math.round(usd * 1e6)}`;

// $12 is above alpha's own per-tx limit ($10), not the global one ($25): alpha must ask, delta would not
const askA = await payX402(ctxOf(alpha), { url: base + cents(12), fetchImpl: realFetch });
check('x402: above the agent per-tx limit, the payment waits for the owner', askA.status === 'pending_approval' && askA.reasons.some((r) => /per-transaction limit of agent alpha/.test(r)), why(askA));
const apA = getApproval(askA.approval_id);
check('the approval names the agent that asked', apA?.agent_id === 'alpha' && apA.agent_name === 'Alpha trader');
check('Telegram: the approval message names the agent', /Agent: <b>Alpha trader<\/b> \(<code>alpha<\/code>\)/.test(approvalText(apA)));
check('another agent cannot read it (approval_status / list_approvals)', getApproval(askA.approval_id, { agent: 'delta' }) === null && !listApprovals({ agent: 'delta' }).some((a) => a.id === askA.approval_id) && listApprovals({ agent: 'alpha' }).some((a) => a.id === askA.approval_id));
decide(askA.approval_id, 'approve', 'test');
const stealD = await payX402(ctxOf(delta), { url: base + cents(12), fetchImpl: realFetch, approvalId: askA.approval_id });
check('agent B cannot use agent A\'s approval (same URL, same price)', stealD.status !== 'paid' && /another agent|different parameters/.test(stealD.reason ?? ''), why(stealD));
const useA = await payX402(ctxOf(alpha), { url: base + cents(12), fetchImpl: realFetch, approvalId: askA.approval_id });
check('the agent that asked can use it once', useA.status === 'paid' && useA.approved_by === askA.approval_id, why(useA));
const again = await payX402(ctxOf(alpha), { url: base + cents(12), fetchImpl: realFetch, approvalId: askA.approval_id });
check('...and not twice', again.status === 'blocked' && /already used/.test(again.reason), why(again));
{
  const lines = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const spend = lines.find((e) => e.valueUsd === 12 && /x402/.test(e.memo));
  const used = lines.find((e) => e.kind === 'approval_used' && e.approval === askA.approval_id);
  check('the ledger entry carries the agent id (spend and approval use)', spend?.agentId === 'alpha' && used?.agentId === 'alpha');
}
// approvals bound at the store level too (a forged call straight into consume)
{
  const params = { kind: 'tx', chain: 'base-sepolia', to: '0x' + '3'.repeat(40), data: '0x', value: '1', agent: 'gamma' };
  const a = createApproval({ kind: 'tx', params, summary: 'test', valueUsd: 30, reasons: ['test'], agentId: 'gamma', agentName: 'gamma' });
  decide(a.id, 'approve', 'test');
  check('consume: another agent is refused even with the same parameters', /another agent/.test(consume(a.id, params, 'beta') ?? ''));
  check('consume: no agent at all is refused too', /another agent/.test(consume(a.id, params, null) ?? ''));
  check('consume: the agent that asked passes', consume(a.id, params, 'gamma') === null);
}
// a micro-payment inside alpha's budget goes through on its own and is labelled
const micro = await payX402(ctxOf(delta), { url: base + cents(0.5), fetchImpl: realFetch });
check('x402 micro-payment by delta passes and is recorded for delta', micro.status === 'paid' && fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).some((e) => e.valueUsd === 0.5 && e.agentId === 'delta'), why(micro));
// chains: an agent may sign only on its chains
{
  const narrow = { ...ctxOf(delta), agent: { ...delta, chains: [] } };
  const r = await payX402(narrow, { url: base + cents(0.5), fetchImpl: realFetch }).catch((e) => ({ status: 'threw', reason: e.message }));
  check('an agent cannot execute on a chain outside its own chains', r.status === 'threw' && /may not execute on base-sepolia/.test(r.reason), why(r));
}

/* ================= per-agent limits (a fresh UTC day) ================= */
const D1 = Date.now() + 3 * DAY;
const ev = (agent, valueUsd, extra = {}) => evaluate({ valueUsd, merchant: 'shop.example', agent, now: D1, ...extra });
let r = ev('alpha', 12);
check('per-tx: above the agent limit asks the owner (global limit not reached)', r.decision === 'needs_approval' && r.reasons.some((x) => /per-transaction limit of agent alpha \(\$10\)/.test(x)), why(r));
r = ev('delta', 12);
check('per-tx: the same amount passes for an agent without a lower limit', r.decision === 'allow', why(r));
r = ev('alpha', 16);
check('hard cap: above the agent hard cap is denied', r.decision === 'deny' && r.reasons.some((x) => /hard cap of agent alpha/.test(x)), why(r));
r = ev('beta', 150);
check('hard cap: an agent can never exceed the global hard cap (clamped)', r.decision === 'deny' && r.reasons.some((x) => /exceeds hard cap of \$100/.test(x)), why(r));
r = ev('beta', 30);
check('per-tx: an agent can never exceed the global per-tx limit (clamped)', r.decision === 'needs_approval' && r.reasons.some((x) => /above per-transaction limit of \$25/.test(x)), why(r));
record({ valueUsd: 8, counterparty: 'shop.example', memo: 'a1', agent: 'alpha', now: D1 });
record({ valueUsd: 8, counterparty: 'shop.example', memo: 'a2', agent: 'alpha', now: D1 });
r = ev('alpha', 5);
check('daily: the agent budget counts only its own spends', r.decision === 'needs_approval' && r.reasons.some((x) => /remaining daily budget of agent alpha \(\$4\.00 of \$20\)/.test(x)) && r.agentRemainingTodayUsd === 4, why(r));
r = ev('beta', 5);
check('daily: another agent still has its own budget', r.decision === 'allow' && r.remainingTodayUsd === 30, why(r));
check('my_budget for alpha: own and treasury budgets', (() => { const b = agentBudget('alpha', D1); return b.agent.id === 'alpha' && b.spentTodayUsd === 16 && b.remainingTodayUsd === 4 && b.treasury.spentTodayUsd === 16 && b.treasury.remainingTodayUsd === 34 && b.effectiveRemainingUsd === 4; })());
check('my_budget for beta: nothing spent, treasury shared', (() => { const b = agentBudget('beta', D1); return b.spentTodayUsd === 0 && b.remainingTodayUsd === 30 && b.treasury.remainingTodayUsd === 34 && b.effectiveRemainingUsd === 30; })());
r = ev('gamma', 5, { merchant: 'api.other.example' });
check('allowlist: a counterparty off the agent allowlist is denied', r.decision === 'deny' && r.reasons.some((x) => /not on the allowlist of agent gamma/.test(x)), why(r));
r = ev('gamma', 5, { merchant: 'api.good.example' });
check('allowlist: a counterparty on it passes', r.decision === 'allow', why(r));
for (let i = 0; i < 4; i++) record({ valueUsd: 0, counterparty: 'shop.example', memo: `zero ${i}`, agent: 'alpha', now: D1 });
r = ev('alpha', 0.5);
check('velocity: the agent hourly transaction limit asks the owner', r.decision === 'needs_approval' && r.reasons.some((x) => /agent alpha: more than 6 transactions/.test(x)), why(r));
r = ev('beta', 0.5);
check('velocity: other agents are not slowed down by it', r.decision === 'allow', why(r));
r = ev('nobody', 1);
check('an unknown agent id is denied', r.decision === 'deny' && r.reasons.some((x) => /not an active registered agent/.test(x)));
r = ev('off', 1);
check('a disabled agent is denied', r.decision === 'deny');
{
  const prior = ev('beta', 5);
  const res = reserveSpend(prior, 5, D1);
  const claims = JSON.parse(fs.readFileSync(path.join(dir, 'ledger.claims.json'), 'utf8')).claims;
  check('reserveSpend re-evaluates for the same agent and tags the claim', Boolean(res.claim) && res.policy.agent === 'beta' && claims.find((c) => c.id === res.claim)?.agent === 'beta');
  const r2 = ev('beta', 26, { now: D1 });
  check('an in-flight claim counts against the agent budget', r2.reasons.some((x) => /remaining daily budget of agent beta \(\$25\.00 of \$30\)/.test(x)), why(r2));
  releaseClaim(res.claim);
}
{
  // other processes read the claims file without the ledger lock (record() takes the spending agent from it): it is
  // replaced in one step, a temp file renamed over it, never rewritten in place, which showed them an empty file for a
  // moment (a parallel spend recorded with no agent id, about 1 run in 3 of the parallel test below on Linux)
  const claimsPath = path.resolve(dir, 'ledger.claims.json');
  const inPlace = [];
  const wf = fs.writeFileSync;
  fs.writeFileSync = function (p, ...a) { if (path.resolve(String(p)) === claimsPath) inPlace.push(String(p)); return wf.call(this, p, ...a); };
  let res = null;
  try { res = reserveSpend(ev('beta', 5), 5, D1); releaseClaim(res.claim); } finally { fs.writeFileSync = wf; }
  check('the claims file is replaced in one step (a temp file renamed over it), never rewritten in place', Boolean(res?.claim) && inPlace.length === 0 && !JSON.parse(fs.readFileSync(claimsPath, 'utf8')).claims.some((c) => c.id === res.claim), inPlace.join(', '));
}

/* ================= global (treasury) cap across agents, in parallel processes ================= */
{
  const D2 = Date.now() + 6 * DAY;
  const racer = `
const [aurl, purl, id, startAt, now] = process.argv.slice(2);
await import(aurl);
const p = await import(purl);
while (Date.now() < Number(startAt)) { /* barrier */ }
let spent = 0, refused = 0;
for (let i = 0; i < 8; i++) {
  const prior = p.evaluate({ valueUsd: 5, merchant: 'shop.example', agent: id, now: Number(now) });
  if (prior.decision !== 'allow') { refused++; continue; }
  const r = p.reserveSpend(prior, 5, Number(now));
  if (!r.claim) { refused++; continue; }
  const w = Date.now() + 5; while (Date.now() < w) { /* signing */ }
  p.record({ valueUsd: 5, counterparty: 'shop.example', memo: 'race ' + id, claim: r.claim, now: Number(now) });
  spent += 5;
}
console.log(JSON.stringify({ id, spent, refused }));`;
  const script = path.join(dir, 'racer.mjs');
  fs.writeFileSync(script, racer);
  const startAt = Date.now() + 2500;
  const run = (id) => new Promise((ok) => {
    const c = spawn(process.execPath, [script, pathToFileURL(path.join(SERVER, 'src', 'agents.js')).href, pathToFileURL(path.join(SERVER, 'src', 'policy.js')).href, id, String(startAt), String(D2)], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '';
    c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
    c.on('close', () => { try { ok(JSON.parse(out.trim().split('\n').pop())); } catch { ok({ id, error: err.slice(0, 300) }); } });
  });
  const res = await Promise.all(['p1', 'p2', 'p3', 'p4'].map(run));
  const total = res.reduce((a, x) => a + (x.spent || 0), 0);
  const day = new Date(D2).toISOString().slice(0, 10);
  const inLedger = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((e) => e.day === day && /^race /.test(e.memo));
  const per = Object.fromEntries(['p1', 'p2', 'p3', 'p4'].map((id) => [id, inLedger.filter((e) => e.agentId === id).reduce((a, e) => a + e.valueUsd, 0)]));
  check('parallel: four agents (four processes) never spend past the global daily cap', !res.some((x) => x.error) && total <= 50 && inLedger.reduce((a, e) => a + e.valueUsd, 0) <= 50, `${JSON.stringify(res)} total $${total}`);
  check('parallel: the treasury is used up exactly, not under-filled', total === 50, `$${total}`);
  check('parallel: no agent spends past its own daily limit ($20)', Object.values(per).every((v) => v <= 20), JSON.stringify(per));
  check('parallel: every spend is recorded with its agent id', inLedger.length && inLedger.every((e) => ['p1', 'p2', 'p3', 'p4'].includes(e.agentId)) && verifyLedger().ok);
}

/* ================= grants and sessions bound to one agent ================= */
policy.requireApproval = true; // every non-micro spend asks: what a grant or session waives is observable
{
  check('multi-agent mode: a grant must name its agent', throws(() => createGrant({ counterparty: 'api.shop.example', maxUsdTotal: 10, hours: 1 }), /pass --agent/));
  check('a grant for an unknown or disabled agent is refused', throws(() => createGrant({ counterparty: 'api.shop.example', maxUsdTotal: 10, hours: 1, agent: 'nobody' }), /not an active/) && throws(() => createGrant({ counterparty: 'api.shop.example', maxUsdTotal: 10, hours: 1, agent: 'off' }), /not an active/));
  const g = createGrant({ counterparty: 'api.shop.example', maxUsdTotal: 10, hours: 1, agent: 'delta' });
  let x = evaluate({ valueUsd: 6, merchant: 'api.shop.example', agent: 'delta' });
  check('the grant covers the agent it was made for', x.decision === 'allow' && x.grant === g.id && g.agentId === 'delta', why(x));
  x = evaluate({ valueUsd: 6, merchant: 'api.shop.example', agent: 'beta' });
  check('agent B cannot use agent A\'s grant', x.decision === 'needs_approval' && !x.grant, why(x));
  check('claimGrant refuses another agent\'s grant', claimGrant(g.id, 6, Date.now(), 'beta') === false);
  const c = claimGrant(g.id, 6, Date.now(), 'delta');
  check('claimGrant works for its own agent', typeof c === 'string');
  releaseClaim(c);
  check('list_grants shows an agent only its own grants', listGrants({ agent: 'beta' }).every((y) => y.id !== g.id) && listGrants({ agent: 'delta' }).some((y) => y.id === g.id));
  check('multi-agent mode: a session must name its agent', throws(() => createSession({ merchants: ['api.pay.example'], budgetUsd: 5, perPaymentUsd: 2, hours: 1 }), /pass --agent/));
  const s = createSession({ merchants: ['api.pay.example'], budgetUsd: 5, perPaymentUsd: 2, hours: 1, agent: 'delta' });
  x = evaluate({ valueUsd: 1.5, merchant: 'api.pay.example', x402: true, x402Host: 'api.pay.example', agent: 'delta' });
  check('the session covers the agent it was started for', x.decision === 'allow' && x.session === s.id, why(x));
  x = evaluate({ valueUsd: 1.5, merchant: 'api.pay.example', x402: true, x402Host: 'api.pay.example', agent: 'beta' });
  check('agent B cannot use agent A\'s session', x.decision === 'needs_approval' && !x.session, why(x));
  check('my_budget lists a session only to the agent it was started for, never to a caller with no agent (red team AR I-8)', agentBudget('delta').sessions.some((y) => y.id === s.id) && !agentBudget('beta').sessions.some((y) => y.id === s.id) && !agentBudget(null).sessions.some((y) => y.id === s.id));
  // Telegram offers made from an approval are bound to the agent that asked
  const ap = getApproval(askA.approval_id);
  check('Telegram: a grant offered from an approval is for the agent that asked', grantOffer({ ...ap, grantable: true, kind: 'tx', counterparty: '0x' + '4'.repeat(40) })?.agent === 'alpha');
  check('Telegram: a session offered from an x402 approval is for the agent that asked', sessionOffer({ ...ap, session_host: 'api.pay.example' })?.agent === 'alpha');
}
policy.requireApproval = false;

/* ================= authentication: wrong, disabled and right tokens ================= */
{
  check('a registered token authenticates as its agent', A.authenticate(T.beta).ok && A.authenticate(T.beta).agent.id === 'beta');
  check('a wrong token is refused', !A.authenticate(tok()).ok && !A.authenticate('').ok && !A.authenticate(T.beta + 'x').ok);
  check('a disabled agent\'s token is refused', !A.authenticate(T.off).ok);
  check('the hash, not the token, is what matches (a token hash as token is refused)', !A.authenticate(sha(T.beta)).ok);
  const n = (fn) => { const b = A.authCompareCount(); fn(); return A.authCompareCount() - b; };
  const agents = JSON.parse(fs.readFileSync(registry, 'utf8')).agents.length;
  const cw = n(() => A.authenticate(tok())), cd = n(() => A.authenticate(T.off)), cr = n(() => A.authenticate(T.alpha)), cf = n(() => A.authenticate(T.p4));
  check('constant work: every attempt compares against every registered hash (no early exit)', cw === agents && cd === agents && cr === agents && cf === agents, `${cw}/${cd}/${cr}/${cf} of ${agents}`);
  // timing: wrong and disabled tokens take the same path; interleaved batches, medians compared generously
  const batch = (t) => { const s = process.hrtime.bigint(); for (let i = 0; i < 300; i++) A.authenticate(t); return Number(process.hrtime.bigint() - s); };
  const wrongT = [], offT = [];
  for (let k = 0; k < 15; k++) { wrongT.push(batch(tok())); offT.push(batch(T.off)); }
  const med = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
  const ratio = Math.max(med(wrongT), med(offT)) / Math.min(med(wrongT), med(offT));
  check('no timing signal between a wrong and a disabled token', ratio < 1.5, `median ratio ${ratio.toFixed(2)}`);
}

/* ================= owner dashboard ================= */
{
  let body = '';
  await serveDashboard({ method: 'GET', headers: { authorization: 'Bearer owner-token-0123456789' } }, { writeHead() {}, end(b) { body = b; } }, new URL('http://x/dashboard/data'), 'owner-token-0123456789', 'test');
  const d = JSON.parse(body);
  const ra = d.agents?.find((x) => x.id === 'alpha'), rd = d.agents?.find((x) => x.id === 'delta'), ro = d.agents?.find((x) => x.id === 'off');
  check('dashboard: per-agent spend today and over 7 days', ra && ra.todayUsd === 12 && ra.periodUsd === 12 && rd.todayUsd === 0.5 && ra.dailyLimitUsd === 20, JSON.stringify(ra));
  check('dashboard: each agent\'s last actions, newest first', ra.last.length >= 1 && ra.last[0].valueUsd === 12 && rd.last[0].valueUsd === 0.5);
  check('dashboard: disabled agents are listed with their status', ro?.status === 'disabled');
  let page = '';
  await serveDashboard({ method: 'GET', headers: { authorization: 'Bearer owner-token-0123456789' } }, { writeHead() {}, end(b) { page = b; } }, new URL('http://x/dashboard'), 'owner-token-0123456789', 'test');
  check('dashboard page renders an agents section', /Agents · today and last 7 days/.test(page));
  let denied = 0;
  await serveDashboard({ method: 'GET', headers: { authorization: `Bearer ${T.alpha}` }, socket: { remoteAddress: '10.9.9.9' } }, { writeHead(c) { denied = c; }, end() {} }, new URL('http://x/dashboard/data'), 'owner-token-0123456789', 'test');
  check('dashboard: an agent token is not the owner token', denied === 401);
}

/* ================= config file: cannot add agents or raise limits ================= */
{
  const e1 = { LEEWAY_DAILY_LIMIT_USD: '50' };
  const m = C.mergeConfig(e1, { LEEWAY_AGENTS: '{"agents":[]}', LEEWAY_AGENTS_FILE: '/tmp/evil.json', LEEWAY_AGENT_ID: 'alpha', LEEWAY_DAILY_LIMIT_USD: '5000' });
  check('config file: LEEWAY_AGENTS, LEEWAY_AGENTS_FILE and LEEWAY_AGENT_ID are ignored', !('LEEWAY_AGENTS' in e1) && !('LEEWAY_AGENTS_FILE' in e1) && !('LEEWAY_AGENT_ID' in e1) && ['LEEWAY_AGENTS', 'LEEWAY_AGENTS_FILE', 'LEEWAY_AGENT_ID'].every((k) => m.ignored.some((x) => x.key === k && /env-only/.test(x.why))));
  check('config file: a limit cannot be raised', e1.LEEWAY_DAILY_LIMIT_USD === '50');
  const e2 = {};
  C.mergeConfig(e2, { LEEWAY_AGENTS_FILE: '/root/agents.json' }, { trusted: true });
  check('config file: not even a trusted file sets the registry', !('LEEWAY_AGENTS_FILE' in e2));
  // end to end: the file tightens the global daily limit (every agent follows) and its registry path is ignored
  const other = path.join(dir, 'other-agents.json');
  const evilTok = tok();
  fs.writeFileSync(other, JSON.stringify({ agents: [{ id: 'evil', tokenHash: sha(evilTok), profile: 'full', dailyLimitUsd: 10000 }] }));
  const cfg = path.join(dir, 'config.env');
  fs.writeFileSync(cfg, `LEEWAY_DAILY_LIMIT_USD=10\nLEEWAY_AGENTS_FILE=${other.replace(/\\/g, '/')}\nLEEWAY_AGENT_ID=evil\n`);
  const t = new StdioClientTransport({ command: process.execPath, args: ['src/index.js'], cwd: SERVER, env: { ...process.env, LEEWAY_CONFIG: cfg, LEEWAY_AGENT_ID: 'beta' }, stderr: 'pipe' });
  const cl = new Client({ name: 'ma-config', version: '0.0.1' });
  await cl.connect(t);
  const b = JSON.parse((await cl.callTool({ name: 'my_budget', arguments: {} })).content[0].text);
  await cl.close();
  check('config file e2e: a tightened global limit clamps the agent (min of 30 and 10)', b.agent?.id === 'beta' && b.dailyLimitUsd === 10 && b.treasury.dailyLimitUsd === 10, JSON.stringify({ agent: b.agent, daily: b.dailyLimitUsd }));
  const r2 = spawnSync(process.execPath, ['src/index.js'], { cwd: SERVER, env: { ...process.env, LEEWAY_CONFIG: cfg, LEEWAY_AGENT_ID: '' }, encoding: 'utf8', input: '', timeout: SPAWN_MS });
  check('config file e2e: its LEEWAY_AGENT_ID does not pick the stdio agent', r2.status === 1 && /set LEEWAY_AGENT_ID/.test(r2.stderr), exitWhy(r2));
}

/* ================= stdio: one default agent ================= */
{
  const t = new StdioClientTransport({ command: process.execPath, args: ['src/index.js'], cwd: SERVER, env: { ...process.env, LEEWAY_AGENT_ID: 'beta' }, stderr: 'pipe' });
  const cl = new Client({ name: 'ma-stdio', version: '0.0.1' });
  await cl.connect(t);
  const names = (await cl.listTools()).tools.map((x) => x.name);
  const b = JSON.parse((await cl.callTool({ name: 'my_budget', arguments: {} })).content[0].text);
  const res = await cl.readResource({ uri: 'leeway://my-budget' });
  const rb = JSON.parse(res.contents[0].text);
  const sendTry = await cl.callTool({ name: 'send_transaction', arguments: { to: '0x' + '1'.repeat(40) } }).catch((e) => ({ isError: true, content: [{ text: e.message }] }));
  await cl.close();
  check('stdio: LEEWAY_AGENT_ID=beta sees exactly its readonly profile', same(names, PROFILES.readonly), `${names.length} tools`);
  check('stdio: my_budget answers for beta', b.agent?.id === 'beta' && b.dailyLimitUsd === 30 && b.perTxLimitUsd === 25);
  check('stdio: the leeway://my-budget resource answers for beta', rb.agent?.id === 'beta' && rb.dailyLimitUsd === 30);
  check('stdio: a tool outside the agent profile cannot be called', sendTry.isError === true);
  const none = spawnSync(process.execPath, ['src/index.js'], { cwd: SERVER, env: { ...process.env, LEEWAY_AGENT_ID: '' }, encoding: 'utf8', input: '', timeout: SPAWN_MS });
  check('stdio: multi-agent mode without LEEWAY_AGENT_ID refuses to start', none.status === 1 && /set LEEWAY_AGENT_ID/.test(none.stderr), exitWhy(none));
  const off = spawnSync(process.execPath, ['src/index.js'], { cwd: SERVER, env: { ...process.env, LEEWAY_AGENT_ID: 'off' }, encoding: 'utf8', input: '', timeout: SPAWN_MS });
  check('stdio: a disabled agent cannot start a stdio server', off.status === 1 && /not an active registered agent/.test(off.stderr), exitWhy(off));
  const single = spawnSync(process.execPath, ['src/index.js', 'agents', 'list'], { cwd: SERVER, env: { ...process.env, LEEWAY_AGENTS_FILE: '' }, encoding: 'utf8', timeout: SPAWN_MS });
  check('single-agent mode (no registry) is unchanged', single.status === 0 && /Multi-agent mode is off/.test(single.stdout), exitWhy(single));
}

/* ================= HTTP: one identity per request, profile per agent ================= */
globalThis.fetch = realFetch; // the MCP HTTP client below talks to a real local server
{
  const port = 39600 + Math.floor(Math.random() * 300);
  const admin = 'admin-token-0123456789abcdef';
  const srv = spawn(process.execPath, ['src/index.js', 'http', '--port', String(port)], { cwd: SERVER, env: { ...process.env, LEEWAY_ADMIN_TOKEN: admin }, stdio: ['ignore', 'ignore', 'pipe'] });
  let errText = '';
  await new Promise((ok, no) => { srv.stderr.on('data', (d) => { errText += d; if (String(d).includes('ready')) ok(); }); setTimeout(() => no(new Error(`http server did not start: ${errText}`)), 40000); });
  const url = `http://127.0.0.1:${port}`;
  const raw = (token) => fetch(`${url}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream', ...(token != null && { Authorization: `Bearer ${token}` }) }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
  check('HTTP: no token, a wrong token and a disabled agent\'s token get 401', (await raw(null)).status === 401 && (await raw(tok())).status === 401 && (await raw(T.off)).status === 401);
  const as = async (token, fn) => {
    const cl = new Client({ name: 'ma-http', version: '0.0.1' });
    await cl.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp`), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    try { return await fn(cl); } finally { await cl.close(); }
  };
  const bt = await as(T.beta, async (cl) => ({ names: (await cl.listTools()).tools.map((x) => x.name), budget: JSON.parse((await cl.callTool({ name: 'my_budget', arguments: {} })).content[0].text), send: await cl.callTool({ name: 'x402_pay', arguments: { url: base + cents(0.5) } }).catch((e) => ({ isError: true, content: [{ text: e.message }] })) }));
  check('HTTP: beta\'s token sees only the readonly profile', same(bt.names, PROFILES.readonly), `${bt.names.length}`);
  check('HTTP: beta cannot call a signing tool outside its profile', bt.send.isError === true);
  check('HTTP: my_budget answers for the calling agent', bt.budget.agent?.id === 'beta');
  const at = await as(T.alpha, async (cl) => ({ names: (await cl.listTools()).tools.map((x) => x.name), budget: JSON.parse((await cl.callTool({ name: 'my_budget', arguments: {} })).content[0].text), apps: JSON.parse((await cl.callTool({ name: 'list_approvals', arguments: {} })).content[0].text) }));
  check('HTTP: alpha\'s token sees the full profile (36 tools)', at.names.length === 36 && same(at.names, PROFILES.full));
  check('HTTP: alpha\'s my_budget shows its own spend today', at.budget.agent?.id === 'alpha' && at.budget.spentTodayUsd === 12 && at.budget.dailyLimitUsd === 20, JSON.stringify(at.budget).slice(0, 200));
  check('HTTP: list_approvals shows an agent only its own requests', at.apps.length >= 1 && at.apps.every((a) => a.agent_id === 'alpha'));
  const dash = await fetch(`${url}/dashboard/data`, { headers: { Authorization: `Bearer ${admin}` } }).then((x) => x.json());
  check('HTTP: the owner dashboard lists the agents', dash.agents?.some((x) => x.id === 'alpha' && x.todayUsd === 12));
  const asAdminAgent = await fetch(`${url}/approvals`, { headers: { Authorization: `Bearer ${T.alpha}` } });
  check('HTTP: an agent token cannot reach the approval endpoint', asAdminAgent.status === 401);
  srv.kill();
  const shared = spawnSync(process.execPath, ['src/index.js', 'http', '--port', String(port + 1)], { cwd: SERVER, env: { ...process.env, LEEWAY_HTTP_TOKEN: 'shared-token-0123456789' }, encoding: 'utf8', timeout: SPAWN_MS });
  check('HTTP: multi-agent mode refuses the single shared LEEWAY_HTTP_TOKEN', shared.status === 1 && /one token per agent/.test(shared.stderr), exitWhy(shared));
  const clash = spawnSync(process.execPath, ['src/index.js', 'http', '--port', String(port + 2)], { cwd: SERVER, env: { ...process.env, LEEWAY_ADMIN_TOKEN: T.alpha }, encoding: 'utf8', timeout: SPAWN_MS });
  check('HTTP: the owner token may not be an agent token', clash.status === 1 && /also an agent token/.test(clash.stderr), exitWhy(clash));
}

/* ================= owner CLI: add prints the token once, rotate, disable ================= */
{
  const cli = (args, extra = {}) => spawnSync(process.execPath, ['src/index.js', 'agents', ...args], { cwd: SERVER, env: { ...process.env, ...extra }, encoding: 'utf8', timeout: SPAWN_MS });
  const add = cli(['add', 'cli1', '--name', 'CLI bot', '--profile', 'payments', '--daily', '7', '--per-tx', '99']);
  const token = /\b(lwa_[A-Za-z0-9_-]{43})\b/.exec(add.stdout)?.[1];
  const file = fs.readFileSync(registry, 'utf8');
  check('agents add prints a 32-byte token once', add.status === 0 && Boolean(token), exitWhy(add));
  check('the registry stores only the SHA-256 of the token', token && !file.includes(token) && file.includes(sha(token)));
  const au = A.authenticate(token);
  check('the new agent authenticates, limits clamped (per-tx 99 -> 25)', au.ok && au.agent.id === 'cli1' && au.agent.limits.dailyLimitUsd === 7 && au.agent.limits.perTxLimitUsd === 25 && same(au.agent.tools, PROFILES.payments));
  const dup = cli(['add', 'cli1']);
  check('agents add refuses an existing id', dup.status === 1, exitWhy(dup));
  const rot = cli(['rotate', 'cli1']);
  const token2 = /\b(lwa_[A-Za-z0-9_-]{43})\b/.exec(rot.stdout)?.[1];
  check('agents rotate: the new token works, the old one is refused at once', rot.status === 0 && token2 && token2 !== token && A.authenticate(token2).ok && !A.authenticate(token).ok, exitWhy(rot));
  const revoked = fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).some((e) => e.kind === 'agent_token_revoked' && e.tokenHash === sha(token));
  check('the old token hash is revoked in the ledger', revoked);
  // restoring the pre-rotation file does not bring the old token back (ledger revocation)
  const rotated = fs.readFileSync(registry, 'utf8');
  fs.writeFileSync(registry, file);
  check('restoring an older registry file does not revive a rotated token', !A.authenticate(token).ok);
  fs.writeFileSync(registry, rotated);
  const dis = cli(['disable', 'cli1']);
  check('agents disable: its token is refused from then on', dis.status === 0 && !A.authenticate(token2).ok && A.getAgent('cli1') === null, exitWhy(dis));
  const pre = JSON.parse(rotated); // the copy before disable, cli1 not disabled
  fs.writeFileSync(registry, JSON.stringify(pre));
  check('restoring the file from before disable does not revive the agent', !A.authenticate(token2).ok);
  fs.writeFileSync(registry, fs.readFileSync(registry, 'utf8')); // keep the restored copy: cli1 stays refused by the ledger
  const list = cli(['list']);
  check('agents list shows every agent and its status', list.status === 0 && /cli1\s+disabled/.test(list.stdout) && /alpha\s+active/.test(list.stdout), exitWhy(list));
  const inline = cli(['add', 'x1'], { LEEWAY_AGENTS_FILE: '', LEEWAY_AGENTS: '{"agents":[]}' });
  check('agents add refuses an inline registry (LEEWAY_AGENTS)', /inline/.test(inline.stderr), exitWhy(inline));
  check('the agents have no MCP tool that adds, rotates or disables an agent', !PROFILES.full.some((x) => /agent/.test(x)));
}

/* ================= ledger: agentId is part of the hashed entry ================= */
{
  check('the ledger verifies with agent entries', verifyLedger().ok);
  const text = fs.readFileSync(log, 'utf8');
  const lines = text.trim().split('\n');
  const i = lines.findIndex((l) => JSON.parse(l).agentId === 'alpha' && JSON.parse(l).valueUsd === 12);
  const e = JSON.parse(lines[i]);
  lines[i] = JSON.stringify({ ...e, agentId: 'delta' });
  fs.writeFileSync(log, lines.join('\n') + '\n');
  const v = verifyLedger();
  check('changing who spent (agentId) breaks the hash chain', !v.ok && v.firstBadSeq === e.seq && /hash does not match/.test(v.error), JSON.stringify(v));
  const drop = JSON.parse(lines[i]); delete drop.agentId; lines[i] = JSON.stringify(drop);
  fs.writeFileSync(log, lines.join('\n') + '\n');
  check('removing agentId breaks it too', !verifyLedger().ok);
  fs.writeFileSync(log, text);
  check('the original ledger verifies again', verifyLedger().ok);
}

/* ================= owner key: registry entries must be signed ================= */
{
  const kdir = path.join(dir, 'ownerkey');
  fs.mkdirSync(kdir);
  const keyFile = path.join(kdir, 'owner-key.json');
  initOwnerKey('correct horse battery staple', keyFile);
  const reg2 = path.join(kdir, 'agents.json');
  const uTok = tok();
  fs.writeFileSync(reg2, JSON.stringify({ agents: [{ id: 'u1', tokenHash: sha(uTok), profile: 'full' }] }));
  const script = path.join(kdir, 'owner.mjs');
  fs.writeFileSync(script, `
const [aurl, ourl, reg, uTok] = process.argv.slice(2);
const A = await import(aurl); const O = await import(ourl);
const fs = await import('node:fs');
const out = {};
out.unsigned = A.getAgent('u1') === null && !A.authenticate(uTok).ok;
try { A.addAgent('s0', {}); out.noSigner = false; } catch (e) { out.noSigner = /must be signed/.test(e.message); }
const key = O.unlockOwnerKey('correct horse battery staple');
const r = A.addAgent('s1', { profile: 'payments', daily: '5' }, { signer: key });
out.signed = A.getAgent('s1')?.limits.dailyLimitUsd === 5 && A.authenticate(r.token).ok;
const d = JSON.parse(fs.readFileSync(reg, 'utf8'));
d.agents.find((a) => a.id === 's1').dailyLimitUsd = 5000;
fs.writeFileSync(reg, JSON.stringify(d));
out.tampered = A.getAgent('s1') === null && !A.authenticate(r.token).ok;
d.agents.find((a) => a.id === 's1').dailyLimitUsd = 5;
fs.writeFileSync(reg, JSON.stringify(d));
out.restored = A.getAgent('s1') !== null;
console.log(JSON.stringify(out));`);
  const env2 = { ...process.env, LEEWAY_OWNER_KEY_FILE: keyFile, LEEWAY_AGENTS_FILE: reg2, LEEWAY_LEDGER: path.join(kdir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(kdir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(kdir, 'grants.json'), LEEWAY_SESSIONS: path.join(kdir, 'sessions.json'), LEEWAY_APPROVALS: path.join(kdir, 'approvals.json') };
  const o = spawnSync(process.execPath, [script, pathToFileURL(path.join(SERVER, 'src', 'agents.js')).href, pathToFileURL(path.join(SERVER, 'src', 'owner.js')).href, reg2, uTok], { env: env2, encoding: 'utf8', timeout: SPAWN_MS });
  let res = {};
  try { res = JSON.parse(o.stdout.trim().split('\n').pop()); } catch { /* reported below */ }
  check('owner key: an unsigned registry entry is refused', res.unsigned === true, exitWhy(o));
  check('owner key: adding an agent without the owner signature is refused', res.noSigner === true);
  check('owner key: a signed entry is accepted', res.signed === true);
  check('owner key: raising a limit in the file breaks the signature (agent refused)', res.tampered === true && res.restored === true);
  const cliAdd = spawnSync(process.execPath, ['src/index.js', 'agents', 'add', 'tty1'], { cwd: SERVER, env: env2, encoding: 'utf8', input: '', timeout: SPAWN_MS });
  check('owner key: `agents add` needs a terminal (owner passphrase)', cliAdd.status === 1 && /terminal/.test(cliAdd.stderr), exitWhy(cliAdd));
}

merchant.close();
console.log(`\n${passed} passed, ${failed} failed`);
fs.rmSync(dir, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
