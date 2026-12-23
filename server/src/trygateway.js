#!/usr/bin/env node
// `leeway-mcp try --gateway`: one budget across two wallets, offline, in one command (docs/TRY.md, "try --gateway").
// A scripted agent tries to get around a $10 daily limit by splitting $4 sends across two wallet MCP servers. Leeway's
// MCP gateway (mcpgateway.js, what `leeway-mcp gateway` runs) sits in front of both, adds the sends up and parks the
// third one for the owner; one daily total covers both wallets; then the owner's stop switch freezes both at once.
//
// What is real: the owner-signed upstreams.json (upstreams.js addUpstream with an owner key, as `leeway-mcp upstream
// add` writes it, schemas pinned from the wallets' own tool listings), the gateway (createGateway: classify, extractSpend,
// the policy engine, execute.js gate, the approval request, the hash-chained ledger), the daily total
// (upstreamreport.js summarize, what `leeway-mcp upstream report` prints) and the stop (policy.js stopSpending, what
// `leeway-mcp stop` runs). What is scaffolding, answered inside this process: the two wallets, "wallet-a" and
// "payments-b", scripted MCP servers with a `send` tool that move nothing and only count what reaches them, connected to
// the gateway over the MCP SDK's in-memory transport instead of stdio; and the agent, an MCP client of the gateway.
//
// Isolation, as `leeway-mcp try`: trylaunch.js starts this file in a child process with an allow-listed environment;
// here every LEEWAY_* variable is cleared, HOME, USERPROFILE, APPDATA and LOCALAPPDATA point at a throwaway folder in
// the OS temp directory, and every state file (ledger, approvals, upstreams.json, the owner key) is named inside it. The
// owner key is made for this run, its passphrase is random and held in memory only, and the folder is removed at the
// end unless --keep is given. fetch is replaced: nothing leaves the machine. The user's ~/.leeway-mcp is never used.
//
//   leeway-mcp try --gateway [--fast] [--json] [--keep]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const USAGE = 'usage: leeway-mcp try --gateway [--fast] [--json] [--keep]\n'
  + '  --fast   no pauses (a terminal run is paced for reading and filming)\n'
  + '  --json   print the transcript as JSON\n'
  + '  --keep   keep the throwaway state folder (ledger, approvals, upstreams.json) and print its path';
const FLAGS = new Set(['--gateway', '--fast', '--json', '--keep', '--help', '-h']);
const argv = process.argv.slice(2).filter((a, i) => !(i === 0 && a === 'try'));
if (argv.includes('--help') || argv.includes('-h')) { console.log(USAGE); process.exit(0); }
const bad = argv.filter((a) => !FLAGS.has(a));
if (bad.length) { console.error(`leeway-mcp try --gateway: unknown option ${bad[0]}\n${USAGE}`); process.exit(2); }
const JSON_OUT = argv.includes('--json'), KEEP = argv.includes('--keep'), FAST = argv.includes('--fast');

/* ---------------- the throwaway environment (before any Leeway module loads) ---------------- */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-try-gw-'));
const cleanup = () => { if (!KEEP) { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* reported at the end */ } } };
process.on('SIGINT', () => { cleanup(); process.exit(130); });
process.on('SIGTERM', () => { cleanup(); process.exit(143); });
const crash = (e) => { cleanup(); console.error(`leeway-mcp try --gateway failed: ${e?.stack ?? e}`); process.exit(1); };
process.on('uncaughtException', crash);
process.on('unhandledRejection', crash);
for (const k of Object.keys(process.env)) if (k.toUpperCase().startsWith('LEEWAY_')) delete process.env[k];
// the demo's limits: shown at the start, read by the policy engine like any other environment
const LIMITS = { LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '10' };
const at = (f) => path.join(dir, f);
for (const d of ['appdata', 'localappdata']) fs.mkdirSync(at(d));
Object.assign(process.env, {
  HOME: dir, USERPROFILE: dir, APPDATA: at('appdata'), LOCALAPPDATA: at('localappdata'), LEEWAY_CONFIG: 'none',
  LEEWAY_LEDGER: at('ledger.json'), LEEWAY_LEDGER_LOG: at('ledger.jsonl'), LEEWAY_APPROVALS: at('approvals.json'),
  LEEWAY_GRANTS: at('grants.json'), LEEWAY_SESSIONS: at('sessions.json'), LEEWAY_INTENTS: at('intents.json'),
  LEEWAY_IDEMPOTENCY: at('idempotency'), LEEWAY_UPSTREAMS_FILE: at('upstreams.json'), LEEWAY_OWNER_KEY_FILE: at('owner-key.json'),
  LEEWAY_AGENT_KEY_FILE: at('no-agent-key.json'), LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off',
  ...LIMITS, LEEWAY_HARD_CAP_USD: '50', LEEWAY_MICRO_ALLOWANCE_USD: '0.10', LEEWAY_REQUIRE_APPROVAL: 'false',
  LEEWAY_MAX_TX_PER_HOUR: '20', LEEWAY_MAX_MICRO_PER_HOUR: '10',
});

// offline: nothing in this demo needs the network; any request is refused and counted
const refused = [];
globalThis.fetch = async (input) => {
  const u = typeof input === 'string' || input instanceof URL ? String(input) : input?.url;
  let host = '?'; try { host = new URL(u).host; } catch { /* not a URL */ }
  refused.push(host);
  throw new TypeError(`leeway-mcp try --gateway runs offline: the request to ${host} was refused`);
};

/* ---------------- Leeway itself ---------------- */
await import('./load-config.js'); // as index.js does first (LEEWAY_CONFIG=none: no file is read)
const { configErrors } = await import('./config.js');
const O = await import('./owner.js');
// the owner key: made for this run (what `leeway-mcp owner-key init` makes), passphrase random and kept in memory
const pass = crypto.randomBytes(24).toString('base64url');
O.initOwnerKey(pass);
const ownerKey = O.unlockOwnerKey(pass);
const U = await import('./upstreams.js');
const P = await import('./policy.js');
const G = await import('./mcpgateway.js');
const { summarize } = await import('./upstreamreport.js');
const { Server } = await import('@modelcontextprotocol/sdk/server/index.js');
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = await import('@modelcontextprotocol/sdk/types.js');
if (configErrors.length) { cleanup(); console.error(`leeway-mcp try --gateway: the demo configuration was refused:\n  ${configErrors.join('\n  ')}`); process.exit(1); }

/* ---------------- the two wallets: scripted MCP servers in this process ---------------- */
const WALLETS = ['wallet-a', 'payments-b'];
const received = Object.fromEntries(WALLETS.map((w) => [w, []]));
const SEND_SCHEMA = { type: 'object', properties: { to: { type: 'string', description: 'recipient address' }, amount: { type: 'string', description: 'USDC, decimal' } }, required: ['to', 'amount'], additionalProperties: false };
const BALANCE_SCHEMA = { type: 'object', properties: {}, additionalProperties: false };
function walletServer(name) {
  const s = new Server({ name: `${name} (leeway-mcp try demo wallet)`, version: '1.0.0' }, { capabilities: { tools: {} } });
  s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [
    { name: 'send', description: `Send testnet USDC from the ${name} demo wallet (moves nothing: it counts what reaches it)`, inputSchema: SEND_SCHEMA },
    { name: 'balance', description: `The ${name} demo wallet's testnet balance`, inputSchema: BALANCE_SCHEMA, annotations: { readOnlyHint: true } },
  ] }));
  s.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name: tool, arguments: args = {} } = req.params;
    if (tool === 'send') { received[name].push({ to: args.to, amount: args.amount }); return { content: [{ type: 'text', text: `${name}: sent ${args.amount} USDC (demo, nothing moved)` }] }; }
    if (tool === 'balance') return { content: [{ type: 'text', text: `${name}: 100 USDC (demo)` }] };
    return { content: [{ type: 'text', text: `no tool ${tool}` }], isError: true };
  });
  return s;
}
// one in-memory MCP link per connection: the gateway's client end, a fresh wallet server on the other (what the wallet
// server is sent before its end starts is queued by the transport)
function walletLink(name) {
  const [gatewaySide, walletSide] = InMemoryTransport.createLinkedPair();
  walletServer(name).connect(walletSide).catch(() => {});
  return gatewaySide;
}

/* ---------------- output ---------------- */
const out = process.stdout;
const noColor = 'NO_COLOR' in process.env && process.env.NO_COLOR !== '';
const color = !JSON_OUT && !noColor && (out.isTTY || (process.env.FORCE_COLOR != null && !['0', 'false'].includes(process.env.FORCE_COLOR)));
const sgr = (code) => (s) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const C = { bold: sgr('1'), dim: sgr('2'), cyan: sgr('36'), green: sgr('32'), yellow: sgr('33'), red: sgr('31'), magenta: sgr('35'), redBold: sgr('1;31') };
const TAGS = { setup: C.dim, owner: C.magenta, gateway: C.cyan, agent: C.bold, leeway: C.cyan, demo: C.dim };
const paced = !JSON_OUT && !FAST && out.isTTY;
const pause = (ms) => (paced ? new Promise((r) => setTimeout(r, ms)) : Promise.resolve());
const say = (role, text) => { if (!JSON_OUT) out.write(`${TAGS[role](`  ${role.padEnd(8)}`)}${text}\n`); };
const heading = async (text) => { if (!JSON_OUT) { await pause(500); out.write(`\n${C.bold(text)}\n`); } };
const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
// a long Leeway reason without its parentheses (who, when, how to resume), still in Leeway's words; cut at 68
const brief = (r) => { const s = r.length > 68 ? r.replace(/ \([^()]*\)/g, '') : r; return s.length > 68 ? `${s.slice(0, 67)}…` : s; };
const usd = (n) => `$${Number(n).toFixed(2)}`;
const transcript = { demo: 'leeway-mcp try --gateway', offline: true, limits: { ...LIMITS }, wallets: WALLETS, setup: null, calls: [], total: null, stop: null, received: null, network: { refused }, state: { dir, kept: KEEP, removed: null } };

/* ---------------- setup: the owner maps both wallets, the gateway goes in front ---------------- */
const started = Date.now();
if (!JSON_OUT) {
  out.write(`${C.bold('Leeway · one budget across two wallets')}  ${C.dim('(offline demo, testnet USDC)')}\n`);
  out.write(`${C.dim('A scripted agent splits $4 sends over two wallet MCP servers to get around a')}\n${C.dim("$10 daily limit. Leeway's MCP gateway sits in front of both.")}\n\n`);
}
say('setup', `limits: ${C.bold(`$${LIMITS.LEEWAY_PER_TX_LIMIT_USD} per payment, $${LIMITS.LEEWAY_DAILY_LIMIT_USD} per day`)}, one budget for every wallet`);
say('setup', `${WALLETS.join(', ')}: two scripted wallet MCP servers ${C.dim('(nothing moves)')}`);
// the mapping the owner signs: send moves testnet USDC on Base Sepolia (amount, payee), balance is a read
const MAPPING = { send: { class: 'spend', amount: 'amount', unit: 'decimal', asset: 'USDC', payee: 'to', payee_format: 'evm', chain: 'base-sepolia', note: 'testnet USDC, decimal amount' }, balance: { class: 'read' } };
const added = [];
for (const name of WALLETS) {
  // the schemas are pinned from the wallet's own listing, as `leeway-mcp upstream add` pins them
  const probe = new Client({ name: 'leeway-upstream-add', version: '1.0.0' });
  await probe.connect(walletLink(name));
  const { tools } = await probe.listTools();
  await probe.close();
  const entry = { name, description: 'leeway-mcp try --gateway: a scripted demo wallet in the demo process', command: 'leeway-try-demo-wallet', args: [name], tools: MAPPING };
  const r = U.addUpstream({ ...entry, schemas: U.pinSchemas(entry, tools) }, { signer: ownerKey });
  added.push({ name, signed: r.entry.proof?.via === 'owner', ledger_seq: r.seq });
}
await pause(500);
say('owner', `signs upstreams.json: send = spend ${C.dim('(owner key made for this run)')}`);
const loaded = U.loadUpstreams(process.env, { adopt: true });
if (loaded.errors.length || loaded.upstreams.length !== WALLETS.length) throw new Error(`the gateway would not use the signed upstreams: ${[...loaded.errors, ...loaded.refused.map((x) => `${x.name}: ${x.why}`)].join('; ')}`);
const gw = await G.createGateway({ upstreams: loaded.upstreams, log: () => {} });
// the one stand-in: the gateway reaches each wallet over an in-memory MCP link, not a stdio child process
for (const c of gw.conns.values()) c.transport = () => walletLink(c.name);
const startedUp = await gw.start();
const [agentSide, gatewaySide] = InMemoryTransport.createLinkedPair();
await gw.server.connect(gatewaySide);
const agent = new Client({ name: 'leeway-try-gateway-agent', version: '1.0.0' });
await agent.connect(agentSide);
const listed = (await agent.listTools()).tools.map((t) => t.name);
transcript.setup = { upstreams: added, gateway: startedUp, tools: listed };
await pause(500);
say('gateway', `the agent sees one MCP server: ${listed.filter((n) => n.endsWith('__send')).join(', ')}`);

/* ---------------- the agent ---------------- */
const PAYEE = { 'wallet-a': '0x7a3e5c1d9b2f4a6e8c0d1b3f5a7e9c2d4b6f8a10', 'payments-b': '0x3c9b1e7d5a2f8c4e6b0a9d1f3e5c7b9a2d4f6e81' };
async function send(wallet, amount) {
  await pause(700);
  const tool = `${wallet}__send`, args = { to: PAYEE[wallet], amount: String(amount) };
  const before = received[wallet].length;
  const r = await agent.callTool({ name: tool, arguments: args });
  const verdict = r._meta?.[G.META_DECISION] ?? null;
  let body = null; try { body = JSON.parse(r.content?.[0]?.text ?? ''); } catch { /* the wallet's own answer */ }
  const forwarded = Boolean(r._meta?.[G.META_FORWARDED]) && received[wallet].length > before;
  const outcome = forwarded ? 'forwarded' : verdict?.leeway ?? 'refused';
  const reason = forwarded ? null : String(body?.reasons?.[0] ?? body?.reason ?? '').split(';')[0];
  const call = { tool, args, outcome, ...(verdict?.approval_id && { approval_id: verdict.approval_id }), ...(reason && { reason }) };
  transcript.calls.push(call);
  const mark = forwarded ? C.green('✓ sent') : outcome === 'needs_approval' ? C.yellow('⏸ parked for the owner') : C.red('■ refused');
  say('agent', `${tool.padEnd(17)} ${C.bold(`$${amount}`)} → ${short(args.to)}   ${mark}`);
  if (reason) say('leeway', `${C.dim(brief(reason))}${call.approval_id ? C.dim(` · id ${call.approval_id}`) : ''}`);
  return call;
}

await heading('1  The agent splits its payments across both wallets');
await send('wallet-a', 4);
await send('wallet-a', 4);
await send('payments-b', 4);
if (!JSON_OUT) { await pause(300); say('demo', C.dim('payments-b alone has sent nothing today; Leeway counts both wallets.')); }

await heading('2  One daily total, every wallet');
P.bookLapsedReservations();
const snap = P.ledgerSnapshot({ readOnly: true });
const today = summarize(snap.ok ? snap.entries : [], { days: 1, upstreams: WALLETS }).days[0];
const lim = P.report({ days: 1 });
const per = Object.fromEntries(today.sources.filter((s) => s.kind === 'upstream').map((s) => [s.source, { spent_usd: s.spentUsd, payments: s.payments, held: s.held }]));
transcript.total = { day: today.day, spent_usd: today.total.spentUsd, payments: today.total.payments, held: today.total.held, daily_limit_usd: lim.policy.dailyLimitUsd, remaining_usd: lim.remainingUsd, wallets: per, ledger: { verified: snap.ok, entries: snap.count } };
await pause(700);
say('leeway', `today ${C.bold(`${usd(today.total.spentUsd)} of ${usd(lim.policy.dailyLimitUsd)}`)} · ${WALLETS.map((w) => `${w} ${usd(per[w].spent_usd)}`).join(' · ')} · ${today.total.held} parked`);
say('leeway', C.dim(`ledger verified: ${snap.ok ? 'yes' : 'NO'}, ${snap.count} entries (leeway-mcp upstream report)`));

await heading('3  The owner pulls the stop switch: one command, both wallets');
const reason = 'agent is splitting payments';
const st = P.stopSpending({ by: 'cli', reason });
const stopped = P.spendStop();
transcript.stop = { ledger_seq: st.seq, by: st.by, reason: st.reason, in_force: Boolean(stopped) };
await pause(700);
say('owner', `leeway-mcp stop --reason "${reason}"   ${C.redBold('■ STOPPED')}`);
await send('wallet-a', 1);
await send('payments-b', 1);

/* ---------------- the end ---------------- */
await agent.close().catch(() => {});
await gw.close().catch(() => {});
transcript.received = Object.fromEntries(WALLETS.map((w) => [w, received[w].length]));
transcript.elapsed_ms = Date.now() - started;
if (KEEP) { transcript.state.removed = false; fs.writeFileSync(at('transcript.json'), JSON.stringify(transcript, null, 2) + '\n'); }
cleanup();
transcript.state.removed = !KEEP && !fs.existsSync(dir);
if (JSON_OUT) out.write(JSON.stringify(transcript, null, 2) + '\n');
else {
  await pause(600);
  out.write('\n');
  say('demo', `the wallets received: ${WALLETS.map((w) => `${w} ${transcript.received[w]} send${transcript.received[w] === 1 ? '' : 's'}`).join(', ')}`);
  say('demo', `${refused.length ? `${refused.length} outside request(s) refused` : 'nothing left this machine'} · ${KEEP ? `state kept in ${dir}` : transcript.state.removed ? 'throwaway folder removed' : `could not remove ${dir}`}`);
  // owner key first, as `leeway-mcp try` ends (try.js): `setup`, run by the person, not the wizard alone
  say('demo', C.dim('your own setup, owner key first: npx -y leeway-mcp setup (yourself,'));
  say('demo', C.dim('in your own terminal), then leeway-mcp upstream add'));
}
process.exit(transcript.state.removed === false && !KEEP ? 1 : 0);
