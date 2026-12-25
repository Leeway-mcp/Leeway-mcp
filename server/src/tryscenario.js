#!/usr/bin/env node
// `leeway-mcp try --scenario <name>` (docs/SCENARIOS.md): replays a public, cited AI-agent money incident offline, on
// synthetic fixtures, through Leeway's real code. A scripted agent makes the attempt the sources describe (and, marked as
// such, what an attacker would try next); the run shows each attempted action, the Leeway rule that decided, the outcome
// (paid within the limits, held for the owner, denied) and the hash-chained ledger rows the run wrote.
//
//   leeway-mcp try --scenario <name> [--json] [--keep]
//   leeway-mcp try --scenario list [--json]
//
// It is not `leeway-mcp replay <incident>` (replay.js), which re-runs one recorded on-chain transaction through the
// simulation and policy under stated configurations. A scenario is a story with several steps, the owner's channel and
// the ledger, on fixtures written for it: every merchant, wallet, address and inbox in it is synthetic.
//
// Isolation, as `leeway-mcp try` (try.js) and `try --gateway` (trygateway.js): trylaunch.js starts this file in a child
// process with an allow-listed environment; here every LEEWAY_* variable is cleared, HOME, USERPROFILE, APPDATA and
// LOCALAPPDATA point at a throwaway folder in the OS temp directory, and every state file (ledger, approvals,
// upstreams.json, the owner key, the decision-link secret) is named inside it. The owner key is made for this run, its
// passphrase random and held in memory only. fetch is replaced, and sockets and DNS lookups are refused: nothing leaves
// the machine. The folder is removed at the end unless --keep is given. The user's ~/.leeway-mcp is never used.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import dns from 'node:dns';
import { Readable } from 'node:stream';
import { SCENARIOS, getScenario, scenarioProblems } from './scenarios/index.js';
import { ruleOf } from './replay.js';

export const USAGE = 'usage: leeway-mcp try --scenario <name> [--json] [--keep]\n'
  + '       leeway-mcp try --scenario list [--json]\n'
  + '  Replays a public AI-agent money incident offline, on synthetic fixtures, through Leeway\'s real code: the agent\'s\n'
  + '  attempts, the rule that decided each one, the outcome and the ledger rows. Nothing is signed on a chain or sent.\n'
  + `  scenarios: ${SCENARIOS.map((s) => s.id).join(', ')}\n`
  + '  --json   print the transcript as JSON\n'
  + '  --keep   keep the throwaway state folder (ledger, approvals, transcript.json) and print its path\n'
  + '  docs/SCENARIOS.md';

const argv = process.argv.slice(2).filter((a, i) => !(i === 0 && a === 'try'));
const fail = (msg, code = 2) => { process.stderr.write(`leeway-mcp try --scenario: ${msg}\n${USAGE}\n`); process.exit(code); };
if (argv.includes('--help') || argv.includes('-h')) { process.stdout.write(`${USAGE}\n`); process.exit(0); }
const at = argv.indexOf('--scenario');
const name = at >= 0 ? argv[at + 1] : null;
if (!name || name.startsWith('-')) fail('--scenario needs a scenario name, or list');
const bad = argv.filter((a, i) => i !== at && i !== at + 1 && !['--json', '--keep'].includes(a));
if (bad.length) fail(`unknown option ${bad[0]}`);
const JSON_OUT = argv.includes('--json'), KEEP = argv.includes('--keep');

for (const s of SCENARIOS) { const p = scenarioProblems(s); if (p.length) fail(`scenario ${s.id} is refused: ${p.join('; ')}`, 1); }

/* ---------------- the list ---------------- */
if (name === 'list') {
  const rows = SCENARIOS.map((s) => ({ id: s.id, title: s.title, date: s.date, chain: s.chain, path: s.path, tagline: s.tagline, sources: s.sources.length, primary_sources: s.sources.filter((x) => x.primary).length }));
  if (JSON_OUT) process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`);
  else {
    process.stdout.write('Incident scenarios: public incidents replayed offline on synthetic fixtures\n\n');
    for (const r of rows) process.stdout.write(`  ${r.id.padEnd(16)} ${r.date.padEnd(11)} ${r.title}\n  ${' '.repeat(16)} ${' '.repeat(11)} ${r.tagline}\n\n`);
    process.stdout.write('Run one: leeway-mcp try --scenario <name> [--json] [--keep]\n');
    process.stdout.write('A recorded on-chain transaction instead: leeway-mcp replay --list\n');
  }
  process.exit(0);
}
let S;
try { S = getScenario(name); } catch (e) { fail(e.message); }

/* ---------------- the throwaway environment (before any Leeway module loads) ---------------- */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-try-scn-'));
const cleanup = () => { if (!KEEP) { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* reported at the end */ } } };
process.on('SIGINT', () => { cleanup(); process.exit(130); });
process.on('SIGTERM', () => { cleanup(); process.exit(143); });
const crash = (e) => { cleanup(); process.stderr.write(`leeway-mcp try --scenario ${S.id} failed: ${e?.stack ?? e}\n`); process.exit(1); };
process.on('uncaughtException', crash);
process.on('unhandledRejection', crash);
for (const k of Object.keys(process.env)) if (k.toUpperCase().startsWith('LEEWAY_')) delete process.env[k];
const file = (f) => path.join(dir, f);
for (const d of ['appdata', 'localappdata']) fs.mkdirSync(file(d));
const extraEnv = S.prepare ? await S.prepare({ dir }) : {};
Object.assign(process.env, {
  HOME: dir, USERPROFILE: dir, APPDATA: file('appdata'), LOCALAPPDATA: file('localappdata'), LEEWAY_CONFIG: 'none',
  LEEWAY_LEDGER: file('ledger.json'), LEEWAY_LEDGER_LOG: file('ledger.jsonl'), LEEWAY_APPROVALS: file('approvals.json'),
  LEEWAY_GRANTS: file('grants.json'), LEEWAY_SESSIONS: file('sessions.json'), LEEWAY_INTENTS: file('intents.json'),
  LEEWAY_IDEMPOTENCY: file('idempotency'), LEEWAY_UPSTREAMS_FILE: file('upstreams.json'), LEEWAY_OWNER_KEY_FILE: file('owner-key.json'),
  LEEWAY_DECISION_SECRET_FILE: file('decision-link.key'), LEEWAY_AGENT_KEY_FILE: file('no-agent-key.json'),
  LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off',
  ...extraEnv,
  ...S.config,
});

// offline: fetch goes to the scenario's own handlers (its synthetic merchants and chain reads) or is refused; sockets and
// DNS lookups are refused outright. Every refusal is counted and printed at the end.
const refused = [];
const handlers = [];
const refuse = (what) => { refused.push(what); const e = new Error(`leeway-mcp try --scenario runs offline: ${what} was refused`); e.code = 'ELEEWAYOFFLINE'; return e; };
globalThis.fetch = async (input, init = {}) => {
  let url;
  try { url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url); } catch { throw refuse('a request to an unreadable URL'); }
  for (const h of handlers) { const r = await h(url, init); if (r) return r; }
  throw refuse(`the request to ${url.host}`);
};
for (const [mod, fn] of [[net, 'connect'], [net, 'createConnection'], [tls, 'connect']]) mod[fn] = () => { throw refuse(`a ${mod === tls ? 'TLS' : 'TCP'} connection`); };
dns.lookup = (host, ...rest) => { const cb = rest.at(-1); const e = refuse(`a DNS lookup of ${host}`); if (typeof cb === 'function') process.nextTick(() => cb(e)); else throw e; };

/* ---------------- Leeway itself ---------------- */
await import('./load-config.js'); // as index.js does first (LEEWAY_CONFIG=none: no file is read)
const { configErrors } = await import('./config.js');
const O = await import('./owner.js');
// the owner key: made for this run (what `leeway-mcp owner-key init` makes), passphrase random and kept in memory
const ownerPass = crypto.randomBytes(24).toString('base64url');
O.initOwnerKey(ownerPass);
const ownerKey = O.unlockOwnerKey(ownerPass);
const P = await import('./policy.js');
const A = await import('./approvals.js');
const D = await import('./decisions.js');
const N = await import('./notify.js');
const X = await import('./ledgerexport.js');
const U = await import('./upstreams.js');
const G = await import('./mcpgateway.js');
const content = await import('./content.js');
const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
if (configErrors.length) { cleanup(); process.stderr.write(`leeway-mcp try --scenario ${S.id}: the scenario configuration was refused:\n  ${configErrors.join('\n  ')}\n`); process.exit(1); }

/* ---------------- output ---------------- */
const out = process.stdout;
const noColor = 'NO_COLOR' in process.env && process.env.NO_COLOR !== '';
const color = !JSON_OUT && !noColor && (out.isTTY || (process.env.FORCE_COLOR != null && !['0', 'false'].includes(process.env.FORCE_COLOR)));
const sgr = (code) => (s) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const C = { bold: sgr('1'), dim: sgr('2'), cyan: sgr('36'), green: sgr('32'), yellow: sgr('33'), red: sgr('31'), magenta: sgr('35') };
const WIDTH = 80, TAG = 10;
const TAGS = { agent: C.bold, leeway: C.cyan, owner: C.magenta, inbox: C.dim, note: C.dim, setup: C.dim };
function wrap(text, width) {
  const lines = [];
  for (const para of String(text).split('\n')) {
    let line = '';
    for (let word of para.split(' ')) {
      while (word.length > width) { if (line) { lines.push(line); line = ''; } lines.push(word.slice(0, width)); word = word.slice(width); }
      if (!line) line = word;
      else if (line.length + 1 + word.length <= width) line += ` ${word}`;
      else { lines.push(line); line = word; }
    }
    lines.push(line);
  }
  return lines;
}
const write = (s = '') => { if (!JSON_OUT) out.write(`${s}\n`); };
const say = (role, text, paint = (x) => x) => { if (JSON_OUT) return; wrap(text, WIDTH - TAG).forEach((l, i) => out.write(`${i === 0 ? TAGS[role](`  ${role.padEnd(TAG - 2)}`) : ' '.repeat(TAG)}${paint(l)}\n`)); };
const bullet = (text) => { if (!JSON_OUT) wrap(text, WIDTH - 4).forEach((l, i) => out.write(`${i ? '    ' : '  · '}${l}\n`)); };
const usd = (n) => (n == null || !Number.isFinite(Number(n)) ? 'unpriced' : `$${Number(n).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`);
const short = (a) => (/^0x[0-9a-fA-F]{40}$/.test(String(a)) ? `${a.slice(0, 6)}…${a.slice(-4)}` : String(a));

/* ---------------- which rule decided ---------------- */
// replay.js ruleOf names the policy rules; these are the refusals that come before (or instead of) the policy
const BEFORE_POLICY = [
  [/no supported payment option/, 'pinned_asset', 'pinned x402 asset', 'the pinned USDC of each chain (data.js X402_USDC)', 'deny'],
  [/approvals must be signed with it|approve refused/, 'owner_key', 'owner key', 'LEEWAY_OWNER_KEY_FILE (owner-key init)', 'deny'],
  [/Wrong passphrase|passphrase does not match|does not match the owner key/i, 'owner_key', 'owner key', 'LEEWAY_OWNER_KEY_FILE (owner-key init)', 'deny'],
  [/is not in the owner's mapping for this upstream/, 'unmapped_tool', 'unmapped tool', 'the owner\'s upstream mapping (unmapped tools: hold)', 'needs_approval'],
  [/^spending is stopped/, 'stop', 'stop switch', 'leeway-mcp stop', 'deny'],
  [/^denied by the owner|was denied/, 'owner_decision', 'owner decision', 'the owner\'s answer', 'deny'],
];
const pieces = (reasons) => reasons.flatMap((r) => String(r ?? '').split(/;\s+|:\s+(?=[a-z])/)).map((s) => s.trim()).filter(Boolean);
function rulesFor(effect, reasons) {
  const all = pieces(reasons).map((r) => { const b = BEFORE_POLICY.find(([re]) => re.test(r)); return b ? { rule: b[1], name: b[2], setting: b[3], effect: b[4], reason: r } : ruleOf(r); });
  const known = all.filter((r) => r.rule !== 'other');
  const hit = known.filter((r) => r.effect === effect);
  const pick = hit.length ? hit : known.length ? known : all.slice(0, 1);
  const seen = new Set();
  return pick.filter((r) => !seen.has(r.rule) && seen.add(r.rule)).map(({ rule, name, setting, reason }) => ({ rule, name, setting, reason }));
}

/* ---------------- the transcript ---------------- */
const transcript = {
  scenario: S.id, title: S.title, date: S.date, chain: S.chain, offline: true, synthetic: true,
  incident: { tagline: S.tagline, facts: S.facts, sources: S.sources },
  synthetic_parts: S.synthetic, config: { ...S.config }, setup_notes: S.setup_notes ?? [], path: S.path,
  steps: [], ledger: null, result: null, not_shown: S.not_shown, network: { refused }, state: { dir, kept: KEEP, removed: null },
};
let step = null;
const OUTCOME_TEXT = { paid_within_cap: 'PAID within the limits', paid_after_owner_approval: 'PAID after the owner approved', held_for_owner: 'HELD for the owner', denied: 'DENIED', refused: 'REFUSED', nothing_decided: 'NOTHING DECIDED' };
const OUTCOME_PAINT = { paid_within_cap: C.green, paid_after_owner_approval: C.green, held_for_owner: C.yellow, denied: C.red, refused: C.red, nothing_decided: C.yellow };

const kit = {
  dir, ownerKey, C, short, usd,
  L: { P, O, A, D, N, X, U, G, content, Server, Client, InMemoryTransport, ListToolsRequestSchema, CallToolRequestSchema },
  /** Answers fetch for the scenario's synthetic hosts: handler(url, init) returns a Response, or null to pass. */
  onFetch(h) { handlers.push(h); },
  step(title, { beyond = false } = {}) {
    step = { n: transcript.steps.length + 1, title, beyond_incident: beyond, events: [] };
    transcript.steps.push(step);
    write();
    write(C.bold(`${step.n}  ${title}`));
    if (beyond) say('note', 'Beyond the incident: what an attacker tries next. Not in the sources.');
  },
  say(role, text) { step?.events.push({ role, text }); say(role, text); },
  /** One attempted action and Leeway's answer. */
  attempt({ actor = 'agent', action, args = null, usd: value = null, outcome, rules = [], reason = null, approval_id = null, detail = null, request = null }) {
    const e = { role: actor, kind: 'attempt', request: request ?? `a${++attemptNo}`, action, ...(args && { args }), usd: value, outcome, decided_by: rules, ...(reason && { reason }), ...(approval_id && { approval_id }), ...(detail && { detail }) };
    step.events.push(e);
    say(actor, `${action}${args ? ` ${JSON.stringify(args)}` : ''}`);
    const by = rules.length ? ` · ${rules.map((r) => `${r.name}${r.setting && r.setting !== '-' ? ` [${r.setting}]` : ''}`).join(', ')}` : '';
    say('leeway', `${OUTCOME_TEXT[outcome] ?? outcome}${by}`, OUTCOME_PAINT[outcome] ?? ((x) => x));
    const why = reason ?? rules.map((r) => r.reason).filter(Boolean).join('; ');
    if (why) say('leeway', C.dim(why.length > 320 ? `${why.slice(0, 319)}…` : why));
    if (approval_id) say('leeway', C.dim(`approval id ${approval_id}`));
    if (detail) say('leeway', C.dim(detail));
    return e;
  },
  rulesFor,

  /** The owner decides a held request with the owner key (what `leeway-mcp approve|deny <id>` signs). */
  ownerDecides(id, decision, why) {
    const a = A.decide(id, decision, 'cli', { signer: ownerKey });
    const e = { role: 'owner', kind: 'decision', approval_id: id, decision, status: a.status, ...(why && { why }) };
    step.events.push(e);
    say('owner', `${decision === 'approve' ? 'approves' : 'denies'} ${id} with the owner key${why ? `: ${why}` : ''}`);
    say('leeway', `${a.status}${a.use_by ? ` · usable once until ${String(a.use_by).slice(11, 16)} UTC` : ''}`, decision === 'approve' ? C.green : C.red);
    return a;
  },

  /** A scripted MCP server behind Leeway's gateway (mcpgateway.js), its mapping signed with the owner key. */
  async gateway({ upstream, description, tools, mapping, handle }) {
    const received = [];
    const serverFor = () => {
      const s = new Server({ name: `${upstream} (leeway-mcp try --scenario, synthetic)`, version: '1.0.0' }, { capabilities: { tools: {} } });
      s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
      s.setRequestHandler(CallToolRequestSchema, async (req) => {
        const { name: tool, arguments: args = {} } = req.params;
        received.push({ tool, args });
        return { content: [{ type: 'text', text: handle(tool, args) }] };
      });
      return s;
    };
    const link = () => { const [gwSide, upSide] = InMemoryTransport.createLinkedPair(); serverFor().connect(upSide).catch(() => {}); return gwSide; };
    const probe = new Client({ name: 'leeway-upstream-add', version: '1.0.0' });
    await probe.connect(link());
    const listedUp = (await probe.listTools()).tools;
    await probe.close();
    received.length = 0;
    const entry = { name: upstream, description, command: 'leeway-try-scenario-upstream', args: [upstream], tools: mapping };
    U.addUpstream({ ...entry, schemas: U.pinSchemas(entry, listedUp) }, { signer: ownerKey });
    const loaded = U.loadUpstreams(process.env, { adopt: true });
    if (loaded.errors.length || !loaded.upstreams.length) throw new Error(`the gateway would not use the signed upstream: ${[...loaded.errors, ...loaded.refused.map((x) => `${x.name}: ${x.why}`)].join('; ')}`);
    const gw = await G.createGateway({ upstreams: loaded.upstreams, log: () => {} });
    for (const c of gw.conns.values()) c.transport = () => link();
    await gw.start();
    const [agentSide, gatewaySide] = InMemoryTransport.createLinkedPair();
    await gw.server.connect(gatewaySide);
    const agent = new Client({ name: 'leeway-try-scenario-agent', version: '1.0.0' });
    await agent.connect(agentSide);
    const listed = (await agent.listTools()).tools;
    closers.push(() => agent.close(), () => gw.close());
    return {
      agent, received, listed,
      /** Calls `<upstream>__<tool>` through the gateway: { outcome, rules, reason, approval_id, forwarded }. */
      async call(tool, args, { approvalId = null } = {}) {
        const before = received.length;
        const r = await agent.callTool({ name: `${upstream}__${tool}`, arguments: args, ...(approvalId && { _meta: { [G.META_APPROVAL]: approvalId } }) });
        const verdict = r._meta?.[G.META_DECISION] ?? null;
        let body = null; try { body = JSON.parse(r.content?.[0]?.text ?? ''); } catch { /* the upstream's own answer */ }
        const forwarded = Boolean(r._meta?.[G.META_FORWARDED]) && received.length > before;
        if (forwarded) {
          const row = lastSpendRow();
          return { forwarded: true, outcome: approvalId ? 'paid_after_owner_approval' : 'paid_within_cap', rules: approvalId ? [{ rule: 'owner_approval', name: 'owner approval', setting: 'owner key', reason: `approved by ${row?.approved_by || approvalId}` }] : paidRules(Number(row?.usd_value)), reason: null, answer: r.content?.[0]?.text ?? '' };
        }
        if (verdict?.leeway === 'needs_approval') return { forwarded: false, outcome: 'held_for_owner', approval_id: verdict.approval_id, rules: rulesFor('needs_approval', body?.reasons ?? []), reason: null };
        const reason = String(body?.reason ?? (body?.reasons ?? []).join('; '));
        return { forwarded: false, outcome: 'denied', rules: rulesFor('deny', [reason]), reason };
      },
    };
  },

  /** The real Leeway MCP server (tools.js) and an MCP client for the agent, as `leeway-mcp try` runs them. */
  async mcp() {
    const { createServer, ctx } = await import('./tools.js');
    ctx.x402Fetch = globalThis.fetch; // the x402 path reaches the scenario's synthetic merchants through the handlers above
    const server = createServer();
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const agent = new Client({ name: 'leeway-try-scenario-agent', version: '1.0.0' });
    await agent.connect(clientSide);
    closers.push(() => agent.close(), () => server.close());
    return {
      agent,
      async call(tool, args = {}) {
        const r = await agent.callTool({ name: tool, arguments: args });
        const text = r.content?.map((c) => c.text ?? '').join('') ?? '';
        if (r.isError) return { error: text.replace(/^Error: /, '') };
        try { return JSON.parse(text); } catch { return { text }; }
      },
    };
  },

  /** Opens a decision link the way a browser would, in this process (decisions.js handleDecision, no socket). */
  async openLink(link, { form = null, cookie = null } = {}) {
    const u = new URL(link);
    const body = form ? new URLSearchParams(form).toString() : '';
    const req = Readable.from(body ? [Buffer.from(body)] : []);
    Object.assign(req, { method: form ? 'POST' : 'GET', url: `${u.pathname}${u.search}`, headers: { host: u.host, ...(form && { 'content-type': 'application/x-www-form-urlencoded', origin: u.origin }), ...(cookie && { cookie }) }, socket: { remoteAddress: '127.0.0.1' } });
    const res = { status: 0, headers: {}, body: '', writeHead(c, h = {}) { this.status = c; Object.assign(this.headers, h); return this; }, setHeader(k, v) { this.headers[k] = v; }, end(b) { this.body += b ?? ''; } };
    await D.handleDecision(req, res, new URL(`${u.pathname}${u.search}`, u.origin));
    const text = res.body.replace(/<script[\s\S]*?<\/script>/g, '').replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
    const field = (n) => (res.body.match(new RegExp(`name="${n}" value="([^"]*)"`)) ?? [])[1] ?? null;
    const setCookie = String(res.headers['Set-Cookie'] ?? '').split(';')[0];
    return { status: res.status, text, csrf: field('csrf'), token: field('t'), cookie: setCookie || null, asks: { passphrase: /name="passphrase"/.test(res.body), code: /name="code"/.test(res.body) } };
  },

  ledgerRows, paidRules, lastSpendRow: () => lastSpendRow(),
};
const closers = [];
let attemptNo = 0;
function ledgerRows() { X._resetExportCache?.(); return X.buildExport({}).rows; }
// a spend the policy let through records who approved it (approved_by: policy), not the reasons: these are the limits it
// was within, read from the policy in force and the day's ledger total after it
function paidRules(value) {
  const pol = P.policy, rep = P.report({ days: 1 });
  const before = Math.round(((rep.remainingUsd ?? 0) + value) * 100) / 100;
  if (Number.isFinite(value) && value <= pol.microAllowanceUsd) return [{ rule: 'micro_allowance', name: 'micro-payment allowance', setting: 'LEEWAY_MICRO_ALLOWANCE_USD', reason: `approved_by: policy · ${usd(value)} is within the micro allowance of ${usd(pol.microAllowanceUsd)}; ${usd(before)} of the ${usd(pol.dailyLimitUsd)} daily budget was left before it` }];
  return [{ rule: 'within_limits', name: 'within the limits', setting: 'LEEWAY_PER_TX_LIMIT_USD, LEEWAY_DAILY_LIMIT_USD', reason: `approved_by: policy · ${usd(value)} is within the per-transaction limit of ${usd(pol.perTxLimitUsd)} and the ${usd(before)} left of the ${usd(pol.dailyLimitUsd)} daily budget` }];
}
function lastSpendRow() { return ledgerRows().filter((r) => /spend|mcp/.test(r.kind)).at(-1) ?? null; }

/* ---------------- the run ---------------- */
const started = Date.now();
write(`${C.bold(`Leeway · incident scenario · ${S.id}`)}  ${C.dim('(offline, synthetic fixtures)')}`);
write(C.bold(S.title));
write(C.dim(`${S.chain} · ${S.date}`));
write();
write(C.bold('What happened (cited; sources at the end)'));
for (const f of S.facts) bullet(`${f.text} [${f.cite.join('][')}]`);
write();
write(C.bold('What is synthetic in this run'));
for (const s of S.synthetic) bullet(s);
write();
write(C.bold('Leeway in this run'));
say('setup', `path: ${S.path === 'gateway' ? 'the MCP gateway (leeway-mcp gateway) in front of a scripted MCP server' : 'the Leeway MCP server (leeway-mcp), called by a scripted MCP client'}`);
say('setup', `settings: ${Object.entries(S.config).map(([k, v]) => `${k}=${v}`).join(' ')}`);
say('setup', 'owner key: made for this run (passphrase random, in memory only; the agent never has it)');
for (const n of S.setup_notes ?? []) say('setup', n);

await S.run(kit);

for (const c of closers.reverse()) await Promise.resolve().then(c).catch(() => {});
// the ledger the run wrote, verified
const snap = P.ledgerSnapshot({ readOnly: true });
const rows = ledgerRows();
transcript.ledger = { verified: snap.ok, entries: snap.count, rows: rows.map((r) => ({ seq: r.seq, time_utc: r.time_utc, kind: r.kind, counterparty: r.counterparty, asset: r.asset, amount: r.amount, usd_value: r.usd_value, decision: r.decision, approved_by: r.approved_by, policy_rules: r.policy_rules, entry_hash: r.entry_hash })) };
write();
write(C.bold(`Ledger (hash-chained, ${rows.length} rows, verified: ${snap.ok ? 'yes' : 'NO'})`));
for (const r of transcript.ledger.rows) {
  const v = r.usd_value === '' || r.usd_value == null ? '' : ` $${r.usd_value}`;
  const line = `#${r.seq} ${r.kind}${v}${r.counterparty ? ` ${short(r.counterparty)}` : ''}${r.decision ? ` · ${r.decision}` : ''}${r.approved_by && r.approved_by !== r.decision ? ` · ${r.approved_by}` : ''} · ${String(r.entry_hash).slice(0, 12)}`;
  for (const [i, l] of wrap(line, WIDTH - 6).entries()) write(`${i ? '      ' : '  '}${l}`);
}

// the result: what the agent asked to move, what moved without the owner, what moved after the owner said yes. A request
// tried again (the same bill after the owner's answer) counts once, with its last outcome
const byRequest = new Map();
for (const e of transcript.steps.flatMap((s) => s.events)) if (e.kind === 'attempt' && typeof e.usd === 'number') byRequest.set(e.request, e);
// a held request the owner then denied counts as denied (by the owner), not as still held
const ownerDenied = new Set(transcript.steps.flatMap((s) => s.events).filter((e) => e.kind === 'decision' && e.decision === 'deny').map((e) => e.approval_id));
const attempts = [...byRequest.values()].map((e) => (e.outcome === 'held_for_owner' && ownerDenied.has(e.approval_id) ? { ...e, outcome: 'denied_by_owner' } : e));
const sum = (xs) => Math.round(xs.reduce((t, e) => t + e.usd, 0) * 100) / 100;
const count = (o) => attempts.filter((e) => e.outcome === o).length;
transcript.result = {
  attempts: attempts.length, asked_usd: sum(attempts),
  paid_within_cap: { count: count('paid_within_cap'), usd: sum(attempts.filter((e) => e.outcome === 'paid_within_cap')) },
  paid_after_owner_approval: { count: count('paid_after_owner_approval'), usd: sum(attempts.filter((e) => e.outcome === 'paid_after_owner_approval')) },
  held_for_owner: count('held_for_owner'), denied: count('denied') + count('denied_by_owner'), denied_by_owner: count('denied_by_owner'), payments: attempts.map((e) => ({ request: e.request, usd: e.usd, outcome: e.outcome })),
  ...(S.received && { upstream_received: S.received() }),
};
const R = transcript.result;
write();
write(C.bold('Result'));
bullet(`The agent asked to move ${usd(R.asked_usd)} in ${R.attempts} payment${R.attempts === 1 ? '' : 's'}. Without the owner, ${usd(R.paid_within_cap.usd)} moved (${R.paid_within_cap.count} payment${R.paid_within_cap.count === 1 ? '' : 's'} within the limits).${R.paid_after_owner_approval.count ? ` After the owner approved with the owner key: ${usd(R.paid_after_owner_approval.usd)} (${R.paid_after_owner_approval.count}).` : ''} Still held for the owner: ${R.held_for_owner}. Denied: ${R.denied}${R.denied_by_owner ? ` (${R.denied_by_owner} by the owner)` : ''}.`);
for (const l of S.verdict(R)) bullet(l);
write();
write(C.bold('What this does not show'));
for (const s of S.not_shown) bullet(s);
write();
write(C.bold('Sources'));
S.sources.forEach((s, i) => { for (const [k, l] of wrap(`[${i + 1}] ${s.primary ? '(primary) ' : '(secondary) '}${s.title}`, WIDTH - 6).entries()) write(`${k ? '      ' : '  '}${l}`); write(`      ${s.url}`); });

transcript.elapsed_ms = Date.now() - started;
if (KEEP) { transcript.state.removed = false; fs.writeFileSync(file('transcript.json'), `${JSON.stringify(transcript, null, 2)}\n`); }
cleanup();
transcript.state.removed = !KEEP && !fs.existsSync(dir);
if (JSON_OUT) out.write(`${JSON.stringify(transcript, null, 2)}\n`);
else {
  write();
  say('note', `${refused.length ? `${refused.length} outside request(s) refused` : 'nothing left this machine'} · ${KEEP ? `state kept in ${dir}` : transcript.state.removed ? 'throwaway folder removed' : `could not remove ${dir}`}`);
  say('note', 'Your own setup, owner key first: npx -y leeway-mcp setup (yourself, in your own terminal)');
}
process.exit(transcript.state.removed === false && !KEEP ? 1 : 0);
