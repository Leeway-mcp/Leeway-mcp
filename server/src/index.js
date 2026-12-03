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
//   leeway-mcp doctor                check config, RPC, approval channel and ledger (exit 1 on a problem)
//   leeway-mcp owner-key init|show   owner approval key: approvals and grants must then be signed with it
//   leeway-mcp decision-secret init|show   secret that signs decision links (Slack, Discord, email)
//   leeway-mcp decisions [--port 3334] [--host 127.0.0.1]   serve decision links only (/decide)
import http from 'node:http';
import crypto from 'node:crypto';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createServer } from './tools.js';
import { initWallet, loadAccount, execution, keyFile } from './wallet.js';
import { decide, listApprovals } from './approvals.js';
import { createGrant, revokeGrant, listGrants, policy } from './policy.js';
import { startTelegramPolling } from './telegram.js';
import { doctor, serveDashboard } from './console.js';
import { ownerKeyConfigured, ownerKeyFile, ownerPublicKeyB64, initOwnerKey, unlockOwnerKey, promptPassphrase } from './owner.js';
import { handleDecision, startDecisionServer, initDecisionSecret, decisionSecretFile, decisionSecretLoaded, decisionLinksEnabled, decisionBaseUrl } from './decisions.js';
import { enabledChannels } from './notify.js';

const VERSION = '0.7.3';
const argv = process.argv.slice(2);
const cmd = argv[0] && !argv[0].startsWith('--') ? argv[0] : argv.includes('--http') ? 'http' : 'stdio';
const opt = (name, def) => { const i = argv.indexOf(`--${name}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : def; };
const log = (...a) => console.error('[leeway-mcp]', ...a);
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
    for (const a of items) console.log(`${a.id}  ${a.status.padEnd(9)} $${String(a.value_usd ?? '?').padEnd(8)} ${a.summary}`);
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
    for (const g of items) console.log(`${g.id}  ${g.status.padEnd(8)} ${g.counterparty}${g.status === 'unscoped' ? ' (pre-0.7.1 swap grant: covers nothing)' : ''}  $${g.remainingUsd} of $${g.maxUsdTotal} left${g.maxUsdPerTx != null ? ` (max $${g.maxUsdPerTx}/tx)` : ''}  expires ${g.expiresAt.slice(0, 16).replace('T', ' ')} UTC`);
    break;
  }
  case 'grant': {
    // owner-only: the agent has no tool that creates or extends a grant
    const [who, usd, hours] = argv.slice(1).filter((a, i, all) => !a.startsWith('--') && all[i - 1] !== '--per-tx');
    if (!who || !usd || !hours) { console.error(`usage: leeway-mcp grant <counterparty> <usd> <hours> [--per-tx <usd>]   (counterparty: merchant host, 0x address or kyberswap:<chain>:<sellTokenAddress>; max $${Math.min(policy.grantMaxUsd, policy.hardCapUsd)}, ${policy.grantMaxHours}h)`); process.exit(1); }
    try {
      const g = createGrant({ counterparty: who, maxUsdTotal: usd, hours, maxUsdPerTx: opt('per-tx'), createdVia: 'cli', signer: await ownerSigner() });
      console.log(`${g.id} granted: up to $${g.maxUsdTotal} to ${g.counterparty}${g.maxUsdPerTx != null ? ` (max $${g.maxUsdPerTx}/tx)` : ''} until ${g.expiresAt.slice(0, 16).replace('T', ' ')} UTC`);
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
  case 'doctor': {
    // exitCode, not exit(): a hard exit while fetch sockets close can abort on Windows
    process.exitCode = await doctor({ host: opt('host'), port: opt('port'), version: VERSION });
    break;
  }
  case 'owner-key': {
    try {
      if (argv[1] === 'init') {
        if (ownerKeyConfigured()) throw new Error(`an owner key is already configured (${process.env.LEEWAY_OWNER_PUBKEY ? 'LEEWAY_OWNER_PUBKEY' : ownerKeyFile})`);
        const pass = await promptPassphrase('New owner passphrase (10+ chars): ');
        if (pass !== await promptPassphrase('Repeat it: ')) throw new Error('the passphrases differ');
        const k = initOwnerKey(pass);
        console.log(`Owner key created: ${k.file}`);
        console.log(`  public key ${k.publicKey}`);
        console.log('From the next server start, approvals and grants count only when signed with it (CLI on a terminal) or pressed in the Telegram owner chat.');
        console.log('Pin it in the server config so a changed key file is not trusted: LEEWAY_OWNER_PUBKEY=' + k.publicKey);
      } else if (argv[1] === 'show') {
        console.log(ownerKeyConfigured() ? `owner key ${ownerPublicKeyB64()} (${process.env.LEEWAY_OWNER_PUBKEY ? 'LEEWAY_OWNER_PUBKEY' : ownerKeyFile})` : 'no owner key: approvals from the CLI, the admin endpoint or the approvals file are not authenticated. Run `leeway-mcp owner-key init`.');
      } else throw new Error('usage: leeway-mcp owner-key init | show');
    } catch (e) { console.error(e.message); process.exit(1); }
    break;
  }
  case 'decision-secret': {
    try {
      if (argv[1] === 'init') {
        const f = initDecisionSecret();
        console.log(`Decision-link secret created: ${f} (mode 600)`);
        console.log('Keep it where the agent cannot read it (run the server as a separate OS user). Set LEEWAY_DECISION_BASE_URL to the address you open links on (e.g. http://127.0.0.1:3334), then run `leeway-mcp decisions` (or set LEEWAY_DECISION_PORT).');
      } else if (argv[1] === 'show') {
        if (!decisionSecretLoaded()) console.log(`no decision-link secret at ${decisionSecretFile}: run \`leeway-mcp decision-secret init\``);
        else console.log(`decision-link secret loaded from ${decisionSecretFile} · ${decisionBaseUrl() ? `links point to ${decisionBaseUrl()}/decide` : 'LEEWAY_DECISION_BASE_URL is not set, so messages carry no links'}`);
      } else throw new Error('usage: leeway-mcp decision-secret init | show');
    } catch (e) { console.error(e.message); process.exit(1); }
    break;
  }
  case 'decisions': {
    if (!decisionSecretLoaded()) { log(`refusing to start: no decision-link secret at ${decisionSecretFile} (run \`leeway-mcp decision-secret init\`)`); process.exit(1); }
    await startDecisionServer({ port: opt('port', process.env.LEEWAY_DECISION_PORT || 3334), host: opt('host', process.env.LEEWAY_DECISION_HOST || '127.0.0.1'), log });
    if (!decisionBaseUrl()) log('warning: LEEWAY_DECISION_BASE_URL is not set, so approval messages carry no links');
    if (ownerKeyConfigured()) log('owner key on: approving from a link needs the owner passphrase on the confirmation page');
    break;
  }
  case 'help':
  case '--help':
    console.log('usage: leeway-mcp [http [--port 3333] [--host 127.0.0.1] | init-wallet | approvals | approve <id> | deny <id> | grants | grant <counterparty> <usd> <hours> [--per-tx <usd>] | revoke-grant <id> | owner-key init|show | decision-secret init|show | decisions [--port 3334] [--host 127.0.0.1] | doctor]');
    break;
  case 'http':
    await serveHttp();
    break;
  default: {
    const server = createServer();
    await server.connect(new StdioServerTransport());
    startTelegramPolling();
    await startStdioDecisions();
    banner('stdio');
  }
}

// stdio: serve decision links in-process when LEEWAY_DECISION_PORT is set. Several stdio servers can share
// one port: the first one listens, the others skip (they all share the approvals store).
async function startStdioDecisions() {
  const port = process.env.LEEWAY_DECISION_PORT;
  if (!port || !decisionSecretLoaded()) return;
  // unref: the listener never keeps the process alive after the MCP client goes away
  try { (await startDecisionServer({ port, host: process.env.LEEWAY_DECISION_HOST || '127.0.0.1', log })).unref(); } catch (e) {
    log(e.code === 'EADDRINUSE' ? `decision port ${port} is in use (another Leeway process serves decision links)` : `decision links not served: ${e.message}`);
  }
}

function banner(mode) {
  const a = loadAccount();
  log(`v${VERSION} ready over ${mode} · wallet ${a ? a.address : 'none (read-only)'} · execution ${execution.enabled && a ? execution.chains.join(', ') : 'off'} · approvals ${[...enabledChannels(), 'cli'].join(' + ')}${decisionLinksEnabled() ? ' · decision links on' : ''}${ownerKeyConfigured() ? ' · owner key on' : ''}`);
  if (!ownerKeyConfigured()) log('warning: no owner key. Any process running as this OS user (an agent with a shell, for example) can approve through the CLI, the admin endpoint or the approvals file. Run `leeway-mcp owner-key init`, and run the server as a separate OS user.');
}

async function serveHttp() {
  const port = Number(opt('port', process.env.PORT || 3333));
  const host = opt('host', process.env.LEEWAY_HTTP_HOST || '127.0.0.1');
  const agentToken = process.env.LEEWAY_HTTP_TOKEN;
  const adminToken = process.env.LEEWAY_ADMIN_TOKEN;
  if (!agentToken || agentToken.length < 16) { log('refusing to start: set LEEWAY_HTTP_TOKEN (16+ chars) for agent access'); process.exit(1); }
  if (adminToken && adminToken === agentToken) { log('refusing to start: LEEWAY_ADMIN_TOKEN must differ from LEEWAY_HTTP_TOKEN, or the agent could approve its own spends'); process.exit(1); }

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

      // decision links (Slack, Discord, email): authorised by the one-time link token alone, never by a
      // bearer token; GET only shows a confirmation page, POST decides (decisions.js)
      if (url.pathname === '/decide') return await handleDecision(req, res, url);

      // owner-only: approve / deny. Uses a separate token the agent never sees.
      if (url.pathname.startsWith('/approvals')) {
        if (!adminToken || !same(bearer(req), adminToken)) return send(res, 401, { error: 'admin token required' });
        if (req.method === 'GET' && url.pathname === '/approvals') return send(res, 200, listApprovals());
        const m = url.pathname.match(/^\/approvals\/([0-9A-Fa-f]{6})\/(approve|deny)$/);
        // with an owner key, approving needs the owner's signature: the admin endpoint can only deny
        if (req.method === 'POST' && m && m[2] === 'approve' && ownerKeyConfigured()) return send(res, 403, { error: 'an owner key is configured: approve with `leeway-mcp approve <id>` in a terminal (owner passphrase) or in the Telegram owner chat. This endpoint can still deny.' });
        if (req.method === 'POST' && m) return send(res, 200, decide(m[1], m[2], 'admin-http'));
        return send(res, 404, { error: 'not found' });
      }

      // owner console: read-only dashboard, same owner token, 404 when none is set
      if (url.pathname === '/dashboard' || url.pathname === '/dashboard/data') return await serveDashboard(req, res, url, adminToken, VERSION);

      if (url.pathname === '/mcp') {
        if (!same(bearer(req), agentToken)) return send(res, 401, { jsonrpc: '2.0', error: { code: -32001, message: 'Unauthorized' }, id: null });
        if (req.method !== 'POST') return send(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'Method not allowed: stateless server, use POST' }, id: null });
        const payload = await body(req);
        const server = createServer();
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
