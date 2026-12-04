#!/usr/bin/env node
// Leeway MCP · gives AI agents safe, policy-guarded access to on-chain value.
//
//   leeway-mcp                       MCP over stdio (Claude Desktop, Cursor, Claude Code…)
//   leeway-mcp http [--port 3333]    MCP over Streamable HTTP for remote agents
//   leeway-mcp init-wallet           create the agent hot wallet
//   leeway-mcp approvals             list approval requests
//   leeway-mcp approve <id> | deny <id>
//   leeway-mcp grants                list spend grants
//   leeway-mcp grant <counterparty> <usd> <hours> [--per-tx <usd>]   (swaps: kyberswap:<chain>:<sellToken>)
//   leeway-mcp revoke-grant <id>
//   leeway-mcp session start --budget <usd> --per-payment <usd> --merchant <host> --hours <h> [--max-payments <n>] [--template <name>]
//   leeway-mcp session list | end <id> | templates     x402 budget sessions
//   leeway-mcp doctor                check config, RPC, approval channel and ledger (exit 1 on a problem)
//   leeway-mcp owner-key init|show   owner approval key: approvals and grants must then be signed with it
//   leeway-mcp init                  interactive setup wizard: writes ~/.leeway-mcp/config.env, prints client configs
//   leeway-mcp agents add <id> [--name N] [--profile P | --tools a,b] [--daily USD] [--per-tx USD] [--hard-cap USD]
//                    [--max-tx-per-hour N] [--max-micro-per-hour N] [--allowlist h1,h2] [--chains c1,c2]
//   leeway-mcp agents list | rotate <id> | disable <id>     multi-agent mode (docs/MULTI_AGENT.md)
//
// Settings: environment variables, then ~/.leeway-mcp/config.env for anything the environment leaves unset.
// LEEWAY_PROFILE (readonly | payments | full) or LEEWAY_TOOLS (comma list) choose the tools the agent sees.
import './load-config.js'; // first: the config file fills process.env before any module reads it
import http from 'node:http';
import crypto from 'node:crypto';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createServer } from './tools.js';
import { initWallet, loadAccount, execution, keyFile } from './wallet.js';
import { decide, listApprovals } from './approvals.js';
import { createGrant, revokeGrant, listGrants, createSession, endSession, listSessions, sessionTemplates, policy } from './policy.js';
import { startTelegramPolling, telegramEnabled } from './telegram.js';
import { doctor, serveDashboard, ownerAuthGate } from './console.js';
import { ownerKeyConfigured, ownerKeyFile, ownerPublicKeyB64, initOwnerKeyInteractive, ownerKeyFingerprint, unlockOwnerKey, promptPassphrase } from './owner.js';
import { configErrors } from './config.js';
import { activeTools } from './profiles.js';
import { agentsEnabled, authenticate, stdioAgent, singleAgent, tokenIsAgentToken, listAgents, addAgent, rotateAgent, disableAgent, registryErrors, registrySource, DEFAULT_AGENTS_FILE } from './agents.js';

const VERSION = '0.7.4';
const argv = process.argv.slice(2);
const cmd = argv.includes('--help') || argv.includes('-h') ? 'help' : argv[0] && !argv[0].startsWith('-') ? argv[0] : argv.includes('--http') ? 'http' : 'stdio';
const opt = (name, def) => { const i = argv.indexOf(`--${name}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : def; };
// every value of a repeatable option: --merchant a.com --merchant b.com (each may also be a comma list)
const opts = (name) => argv.flatMap((a, i) => (a === `--${name}` && argv[i + 1] ? argv[i + 1].split(',') : [])).map((x) => x.trim()).filter(Boolean);
const log = (...a) => console.error('[leeway-mcp]', ...a);
// Fail closed on configuration: a limit, window or grant cap that is not a valid number stops every command
// (server and CLI) instead of silently disabling the check it controls.
if (configErrors.length && !['doctor', 'init', 'help', '--help'].includes(cmd)) { // doctor and help still run (doctor lists them); init can rewrite the file
  console.error(`[leeway-mcp] refusing to start: invalid configuration\n  ${configErrors.join('\n  ')}`);
  process.exit(1);
}
// With an owner key, approving and granting from the CLI needs the owner passphrase, typed in a terminal.
const ownerSigner = async () => (ownerKeyConfigured() ? unlockOwnerKey(await promptPassphrase('Owner passphrase (signs this decision): ')) : null);

switch (cmd) {
  case 'init-wallet': {
    const w = initWallet();
    console.log(w.created ? 'Created a new agent wallet.' : 'An agent wallet already exists.');
    console.log(`  address   ${w.address}`);
    console.log(`  key file  ${w.keyFile}  (keep it private; it never leaves this machine)`);
    console.log(`  executes  ${execution.chains.join(', ') || 'nowhere'}  (LEEWAY_EXECUTION_CHAINS)`);
    console.log('\nFund it with a small amount only. For testing use Base Sepolia ETH and USDC from a faucet.');
    break;
  }
  case 'approvals': {
    const items = listApprovals();
    if (!items.length) console.log('No approval requests.');
    for (const a of items) console.log(`${a.id}  ${a.status.padEnd(9)} $${String(a.value_usd ?? '?').padEnd(8)} ${a.agent_id ? `[${a.agent_id}] ` : ''}${a.summary}`);
    break;
  }
  case 'approve':
  case 'deny': {
    if (!argv[1]) { console.error(`usage: leeway-mcp ${cmd} <id>`); process.exit(1); }
    try {
      const signer = cmd === 'approve' ? await ownerSigner() : null;
      const a = decide(argv[1], cmd, 'cli', { signer });
      console.log(`${a.id} ${a.status}: ${a.summary}${a.use_by ? ` (use by ${a.use_by.slice(11, 16)} UTC)` : ''}`);
    } catch (e) { console.error(e.message); process.exit(1); }
    break;
  }
  case 'grants': {
    const items = listGrants();
    if (!items.length) console.log('No spend grants.');
    for (const g of items) console.log(`${g.id}  ${g.status.padEnd(8)} ${g.agentId ? `[${g.agentId}] ` : ''}${g.counterparty}${g.status === 'unscoped' ? ' (pre-0.7.1 swap grant: covers nothing)' : ''}  $${g.remainingUsd} of $${g.maxUsdTotal} left${g.maxUsdPerTx != null ? ` (max $${g.maxUsdPerTx}/tx)` : ''}  expires ${g.expiresAt.slice(0, 16).replace('T', ' ')} UTC`);
    break;
  }
  case 'grant': {
    // owner-only: the agent has no tool that creates or extends a grant
    const [who, usd, hours] = argv.slice(1).filter((a, i, all) => !a.startsWith('--') && all[i - 1] !== '--per-tx' && all[i - 1] !== '--agent');
    if (!who || !usd || !hours) { console.error(`usage: leeway-mcp grant <counterparty> <usd> <hours> [--per-tx <usd>] [--agent <id>]   (counterparty: merchant host, 0x address or kyberswap:<chain>:<sellTokenAddress>; max $${Math.min(policy.grantMaxUsd, policy.hardCapUsd)}, ${policy.grantMaxHours}h)`); process.exit(1); }
    try {
      const g = createGrant({ counterparty: who, maxUsdTotal: usd, hours, maxUsdPerTx: opt('per-tx'), agent: opt('agent'), createdVia: 'cli', signer: await ownerSigner() });
      console.log(`${g.id} granted: up to $${g.maxUsdTotal} to ${g.counterparty}${g.maxUsdPerTx != null ? ` (max $${g.maxUsdPerTx}/tx)` : ''} until ${g.expiresAt.slice(0, 16).replace('T', ' ')} UTC${g.agentId ? ` for agent ${g.agentId}` : ''}`);
    } catch (e) { console.error(e.message); process.exit(1); }
    break;
  }
  case 'revoke-grant': {
    if (!argv[1]) { console.error('usage: leeway-mcp revoke-grant <id>'); process.exit(1); }
    try {
      const g = revokeGrant(argv[1], 'cli');
      console.log(`${g.id} revoked: ${g.counterparty}, $${g.spentUsd} of $${g.maxUsdTotal} was used`);
    } catch (e) { console.error(e.message); process.exit(1); }
    break;
  }
  case 'sessions':
  case 'session': {
    // owner-only: the agent has no tool that starts, extends or ends a session
    const sub = cmd === 'sessions' ? 'list' : argv[1] || 'list';
    const when = (iso) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;
    const line = (s) => `${s.id}  ${s.status.padEnd(8)} ${s.merchants.join(', ')}  $${s.remainingUsd} of $${s.maxUsdTotal} left  (max $${s.maxUsdPerPayment}/payment${s.maxPayments != null ? `, ${s.paymentsLeft} of ${s.maxPayments} payments left` : `, ${s.payments} payments`})  ${s.status === 'ended' ? `ended ${when(s.endedAt ?? s.expiresAt)}` : `expires ${when(s.expiresAt)}`}${s.template ? `  [${s.template}]` : ''}`;
    const usage = () => `usage: leeway-mcp session start --budget <usd> --per-payment <usd> --merchant <host> [--merchant <host>...] --hours <h> [--max-payments <n>]\n       leeway-mcp session start --template <name> --merchant <host>   (templates: ${sessionTemplates().map((t) => t.name).join(', ')})\n       leeway-mcp session list | end <id> | templates\nmerchant: api.example.com, api.example.com:8443 or *.api.example.com; max $${Math.min(policy.grantMaxUsd, policy.hardCapUsd)}, ${policy.sessionMaxHours}h`;
    try {
      if (sub === 'list') {
        const items = listSessions();
        if (!items.length) console.log('No budget sessions.');
        for (const s of items) console.log(line(s));
      } else if (sub === 'templates') {
        for (const t of sessionTemplates()) console.log(`${t.name.padEnd(12)} ${t.description}${t.merchants.length ? `  merchants: ${t.merchants.join(', ')}` : ''}`);
      } else if (sub === 'end') {
        if (!argv[2]) throw new Error('usage: leeway-mcp session end <id>');
        const s = endSession(argv[2], 'cli');
        console.log(`${s.id} ended: ${s.merchants.join(', ')}, $${s.spentUsd} of $${s.maxUsdTotal} was used in ${s.payments} payment(s)`);
      } else if (sub === 'start') {
        const template = opt('template');
        const merchants = opts('merchant');
        const tplMerchants = template ? sessionTemplates().find((t) => t.name === template.toLowerCase())?.merchants.length : 0;
        if (template ? !merchants.length && !tplMerchants : !merchants.length || !opt('budget') || !opt('per-payment') || !opt('hours')) throw new Error(usage());
        const s = createSession({ merchants: merchants.length ? merchants : undefined, budgetUsd: opt('budget'), perPaymentUsd: opt('per-payment'), hours: opt('hours'), maxPayments: opt('max-payments'), template, agent: opt('agent'), createdVia: 'cli', signer: await ownerSigner() });
        console.log(`${s.id} started: x402 payments to ${s.merchants.join(', ')}, up to $${s.maxUsdTotal} in total, max $${s.maxUsdPerPayment} per payment${s.maxPayments != null ? `, at most ${s.maxPayments} payments` : ''}, until ${when(s.expiresAt)}${s.signed_via ? ` (signed: ${s.signed_via})` : ''}`);
      } else throw new Error(usage());
    } catch (e) { console.error(e.message); process.exit(1); }
    break;
  }
  case 'doctor': {
    // exitCode, not exit(): a hard exit while fetch sockets close can abort on Windows
    process.exitCode = await doctor({ host: opt('host'), port: opt('port'), version: VERSION });
    break;
  }
  case 'owner-key': {
    try {
      if (argv[1] === 'init') {
        const k = await initOwnerKeyInteractive();
        console.log(`Owner key created: ${k.file}`);
        console.log(`  public key ${k.publicKey}`);
        console.log(`  fingerprint ${ownerKeyFingerprint(k.publicKey)}`);
        console.log('From the next server start, approvals and grants count only when signed with it (CLI on a terminal) or pressed in the Telegram owner chat.');
        console.log('Pin it in the MCP client config env (not in config.env) so a changed key file is not trusted: LEEWAY_OWNER_PUBKEY=' + k.publicKey);
      } else if (argv[1] === 'show') {
        console.log(ownerKeyConfigured() ? `owner key ${ownerPublicKeyB64()} (${process.env.LEEWAY_OWNER_PUBKEY ? 'LEEWAY_OWNER_PUBKEY' : ownerKeyFile})
  fingerprint ${ownerKeyFingerprint(ownerPublicKeyB64())} (SHA-256 of the public key)` : 'no owner key: approvals from the CLI, the admin endpoint or the approvals file are not authenticated. Run `leeway-mcp owner-key init`.');
      } else throw new Error('usage: leeway-mcp owner-key init | show');
    } catch (e) { console.error(e.message); process.exit(1); }
    break;
  }
  case 'agents': {
    // owner-only: the agents have no tool that adds, rotates or disables an agent. With an owner key, add, rotate
    // and disable sign the registry entry with it (passphrase from a terminal, like approve).
    const sub = argv[1] || 'list';
    const money = (v) => `$${Number(v).toFixed(2)}`;
    const show = (a) => `${a.id.padEnd(16)} ${String(a.status).padEnd(9)} ${a.name !== a.id ? `"${a.name}" ` : ''}${a.profile} (${a.tools.length} tools)  daily ${money(a.limits.dailyLimitUsd)}  per-tx ${money(a.limits.perTxLimitUsd)}  hard cap ${money(a.limits.hardCapUsd)}  ${a.limits.maxTxPerHour} tx/h  chains ${a.chains.join(',') || 'none'}${a.limits.allowlist ? `  allowlist ${a.limits.allowlist.join(',') || '(empty)'}` : ''}`;
    try {
      if (sub === 'list') {
        const src = registrySource();
        if (!src.kind) console.log(`Multi-agent mode is off (single agent). Add one with "leeway-mcp agents add <id>", then set LEEWAY_AGENTS_FILE=${DEFAULT_AGENTS_FILE} in the server env.`);
        for (const e of registryErrors()) console.error(`registry error: ${e}`);
        const items = src.kind ? listAgents() : [];
        if (src.kind && !items.length) console.log('No agents registered.');
        for (const a of items) console.log(show(a) + (a.refusedBecause ? `  (refused: ${a.refusedBecause})` : ''));
      } else if (sub === 'add') {
        const id = argv[2] && !argv[2].startsWith('--') ? argv[2] : null;
        if (!id) throw new Error('usage: leeway-mcp agents add <id> [--name "Research bot"] [--profile readonly|payments|full | --tools a,b] [--daily USD] [--per-tx USD] [--hard-cap USD] [--max-tx-per-hour N] [--max-micro-per-hour N] [--allowlist host1,host2] [--chains base-sepolia]');
        const signer = await ownerSigner();
        const r = addAgent(id, { name: opt('name'), profile: opt('profile'), tools: opt('tools'), daily: opt('daily'), perTx: opt('per-tx'), hardCap: opt('hard-cap'), maxTxPerHour: opt('max-tx-per-hour'), maxMicroPerHour: opt('max-micro-per-hour'), allowlist: opt('allowlist'), chains: opt('chains') }, { signer });
        console.log(`Agent ${r.agent.id} added to ${r.file}. Its token (shown ONCE, only its SHA-256 is stored):\n\n  ${r.token}\n`);
        console.log(`Effective settings (clamped by the global limits): ${r.agent.profile}, ${r.agent.tools.length} tools, daily ${money(r.agent.limits.dailyLimitUsd)}, per-tx ${money(r.agent.limits.perTxLimitUsd)}, hard cap ${money(r.agent.limits.hardCapUsd)}`);
        console.log(`HTTP: the agent sends "Authorization: Bearer <token>". stdio: run the server with LEEWAY_AGENT_ID=${r.agent.id}.`);
        if (!registrySource().kind) console.log(`Turn multi-agent mode on: set LEEWAY_AGENTS_FILE=${r.file} in the server env (env only, never config.env).`);
      } else if (sub === 'rotate') {
        if (!argv[2]) throw new Error('usage: leeway-mcp agents rotate <id>');
        const r = rotateAgent(argv[2], { signer: await ownerSigner() });
        console.log(`Agent ${r.agent.id}: new token (shown ONCE; the old one is revoked now):\n\n  ${r.token}\n`);
      } else if (sub === 'disable') {
        if (!argv[2]) throw new Error('usage: leeway-mcp agents disable <id>');
        const r = disableAgent(argv[2], { signer: await ownerSigner() });
        console.log(`Agent ${r.agent.id} disabled: its token is refused from now on (recorded in the ledger).`);
      } else throw new Error('usage: leeway-mcp agents add <id> [options] | list | rotate <id> | disable <id>');
    } catch (e) { console.error(e.message); process.exit(1); }
    break;
  }
  case 'init': {
    const { wizardMain } = await import('./init.js');
    process.exitCode = await wizardMain();
    break;
  }
  case 'help':
  case '--help':
    console.log('usage: leeway-mcp [http [--port 3333] [--host 127.0.0.1] | init | init-wallet | approvals | approve <id> | deny <id> | grants | grant <counterparty> <usd> <hours> [--per-tx <usd>] [--agent <id>] | revoke-grant <id> | session start|list|end <id>|templates | agents add|list|rotate|disable | owner-key init|show | doctor]');
    console.log('settings: environment variables, then ~/.leeway-mcp/config.env (LEEWAY_CONFIG=<file> or none). Tools: LEEWAY_PROFILE=readonly|payments|full or LEEWAY_TOOLS=<comma list>');
    break;
  case 'http':
    await serveHttp();
    break;
  default: {
    // multi-agent mode: this stdio process is one registered agent (LEEWAY_AGENT_ID), with its own tools and limits
    let agent;
    try { agent = stdioAgent(); } catch (e) { console.error(`[leeway-mcp] refusing to start: ${e.message}`); process.exit(1); }
    const server = createServer({ agent });
    await server.connect(new StdioServerTransport());
    startTelegramPolling();
    banner('stdio', agent);
  }
}

function banner(mode, agent = null) {
  const a = loadAccount();
  const tools = agent?.bindId ? `agent ${agent.id} · tools ${agent.profile} (${agent.tools.length})` : agentsEnabled() ? `multi-agent (${listAgents().filter((x) => x.status === 'active').length} active agents)` : `tools ${activeTools.profile} (${activeTools.tools.length})`;
  log(`v${VERSION} ready over ${mode} · wallet ${a ? a.address : 'none (read-only)'} · execution ${execution.enabled && a ? execution.chains.join(', ') : 'off'} · approvals ${telegramEnabled ? 'telegram + cli' : 'cli'}${ownerKeyConfigured() ? ' · owner key on' : ''} · ${tools}`);
  if (!ownerKeyConfigured()) log('warning: no owner key. Any process running as this OS user (an agent with a shell, for example) can approve through the CLI, the admin endpoint or the approvals file. Run `leeway-mcp owner-key init`, and run the server as a separate OS user.');
}

async function serveHttp() {
  const port = Number(opt('port', process.env.PORT || 3333));
  const host = opt('host', process.env.LEEWAY_HTTP_HOST || '127.0.0.1');
  const agentToken = process.env.LEEWAY_HTTP_TOKEN;
  const adminToken = process.env.LEEWAY_ADMIN_TOKEN;
  // multi-agent mode: every request authenticates as one registered agent; the single shared token is refused, so
  // no request can act without an identity of its own
  const multi = agentsEnabled();
  if (multi) {
    if (agentToken) { log('refusing to start: multi-agent mode (LEEWAY_AGENTS / LEEWAY_AGENTS_FILE) uses one token per agent; unset LEEWAY_HTTP_TOKEN'); process.exit(1); }
    if (adminToken && tokenIsAgentToken(adminToken)) { log('refusing to start: LEEWAY_ADMIN_TOKEN is also an agent token, so that agent could approve its own spends'); process.exit(1); }
  } else if (!agentToken || agentToken.length < 16) { log('refusing to start: set LEEWAY_HTTP_TOKEN (16+ chars) for agent access'); process.exit(1); }
  if (adminToken && agentToken && adminToken === agentToken) { log('refusing to start: LEEWAY_ADMIN_TOKEN must differ from LEEWAY_HTTP_TOKEN, or the agent could approve its own spends'); process.exit(1); }
  if (adminToken && adminToken.length < 16) { log('refusing to start: LEEWAY_ADMIN_TOKEN is shorter than 16 characters; use a long random token (openssl rand -hex 24) or unset it'); process.exit(1); }

  const same = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && crypto.timingSafeEqual(x, y); };
  const bearer = (req) => (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  const send = (res, code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
  const body = (req) => new Promise((ok, bad) => {
    let s = '';
    req.on('data', (c) => { s += c; if (s.length > 1e6) { bad(new Error('body too large')); req.destroy(); } });
    req.on('end', () => { try { ok(s ? JSON.parse(s) : undefined); } catch (e) { bad(e); } });
  });

  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname === '/health') return send(res, 200, { ok: true, name: 'leeway-mcp', version: VERSION });

      // owner-only: approve / deny. Uses a separate token the agent never sees.
      if (url.pathname.startsWith('/approvals')) {
        if (!adminToken) return send(res, 401, { error: 'admin token required' });
        // wrong tokens are throttled per address and globally (shared with the dashboard); the right token never is
        const auth = ownerAuthGate(req, same(bearer(req), adminToken));
        if (auth.status === 429) { res.setHeader('Retry-After', String(auth.wait)); return send(res, 429, { error: `too many failed owner-token attempts: retry in ${auth.wait}s` }); }
        if (auth.status !== 200) return send(res, 401, { error: 'admin token required' });
        if (req.method === 'GET' && url.pathname === '/approvals') return send(res, 200, listApprovals());
        const m = url.pathname.match(/^\/approvals\/([0-9A-Fa-f]{16}|[0-9A-Fa-f]{6})\/(approve|deny)$/);
        // with an owner key, approving needs the owner's signature: the admin endpoint can only deny
        if (req.method === 'POST' && m && m[2] === 'approve' && ownerKeyConfigured()) return send(res, 403, { error: 'an owner key is configured: approve with `leeway-mcp approve <id>` in a terminal (owner passphrase) or in the Telegram owner chat. This endpoint can still deny.' });
        if (req.method === 'POST' && m) return send(res, 200, decide(m[1], m[2], 'admin-http'));
        return send(res, 404, { error: 'not found' });
      }

      // owner console: read-only dashboard, same owner token, 404 when none is set
      if (url.pathname === '/dashboard' || url.pathname === '/dashboard/data') return await serveDashboard(req, res, url, adminToken, VERSION);

      if (url.pathname === '/mcp') {
        // multi-agent mode: the bearer token decides which agent this request is (constant-time, agents.js)
        let agent = null;
        if (multi) { const r = authenticate(bearer(req)); if (r.ok) agent = r.agent; }
        else if (same(bearer(req), agentToken)) agent = singleAgent();
        if (!agent) return send(res, 401, { jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null });
        if (req.method !== 'POST') return send(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed: stateless server, use POST' }, id: null });
        const payload = await body(req);
        const server = createServer({ agent });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on('close', () => { transport.close(); server.close(); });
        await server.connect(transport);
        return transport.handleRequest(req, res, payload);
      }
      send(res, 404, { error: 'not found' });
    } catch (e) {
      if (!res.headersSent) send(res, 400, { error: e.message });
    }
  });
  await new Promise((ok) => srv.listen(port, host, ok));
  startTelegramPolling();
  banner(`http://${host}:${port}/mcp`);
  if (!adminToken) log('admin endpoint and dashboard disabled (set LEEWAY_ADMIN_TOKEN to approve over HTTP)');
  else log(`owner console: http://${host}:${port}/dashboard?token=<LEEWAY_ADMIN_TOKEN>`);
}
export { keyFile };
