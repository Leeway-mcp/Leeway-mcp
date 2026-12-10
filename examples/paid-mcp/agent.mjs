// Leeway as the payer for paid MCP tools (preview, LEEWAY_PAID_MCP=preview). An agent's MCP client calls x402-priced
// tools through @x402/mcp; every payment comes from Leeway (policy, approvals, ledger), never from a key in this process.
//
//   npm install
//   npm run agent:offline            # no network at all (the repository's chain stub answers the chain reads)
//   npm run agent                    # Leeway reads Base Sepolia from its public RPC (read-only)
//   npm run agent -- --approve       # also approve the parked $0.40 call as the owner (Leeway's CLI) and retry it
//
// What runs: a local paid MCP server (paid-server.mjs, @x402/mcp server side, stub facilitator: nothing settles), and
// a demo Leeway in a temp folder with a throwaway agent key holding no funds, Base Sepolia only, a $0.05
// micro-allowance. Testnet terms, no real payment: the signed authorizations go to the local stub and nowhere else.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generatePrivateKey } from 'viem/accounts';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import * as x402mcp from '@x402/mcp';
import * as x402core from '@x402/core/client';
import { connectLeeway, SERVER_ENTRY } from 'leeway-mcp/adapters';
import { withLeewayPayments, LeewayPaymentError } from 'leeway-mcp/adapters/x402-mcp';
import { startPaidServer } from './paid-server.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const offline = process.argv.includes('--offline');
const approve = process.argv.includes('--approve');
const show = (label, v) => console.log(`${label}\n${typeof v === 'string' ? v : JSON.stringify(v, null, 2)}\n`);

// the demo Leeway's environment: every state file in a temp folder (HOME too), a throwaway key, no channels, no config file
const state = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-paid-mcp-'));
const env = {
  // throwaway demo state with no owner key: --approve needs this opt-out (1.3.0); a real setup sets an owner key
  LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
  HOME: state, USERPROFILE: state, LEEWAY_CONFIG: 'none',
  LEEWAY_LEDGER: path.join(state, 'ledger.json'), LEEWAY_LEDGER_LOG: '', LEEWAY_APPROVALS: path.join(state, 'approvals.json'), LEEWAY_GRANTS: path.join(state, 'grants.json'), LEEWAY_SESSIONS: path.join(state, 'sessions.json'), LEEWAY_INTENTS: '', LEEWAY_POLICY_FILE: '',
  LEEWAY_PAID_MCP: 'preview', LEEWAY_PAID_MCP_LOCAL: 'on' /* the demo server is on loopback */, LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa', LEEWAY_SIGNER: '',
  LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_AGENT_KEY_FILE: path.join(state, 'no-key-file.json'), LEEWAY_AGENTS: '',
  LEEWAY_MICRO_ALLOWANCE_USD: '0.05', LEEWAY_PER_TX_LIMIT_USD: '1', LEEWAY_DAILY_LIMIT_USD: '5', LEEWAY_HARD_CAP_USD: '10', LEEWAY_REQUIRE_APPROVAL: 'true',
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_SLACK_WEBHOOK_URL: '', LEEWAY_DISCORD_WEBHOOK_URL: '', LEEWAY_SMTP_HOST: '',
};
const nodeArgs = offline ? ['--import', pathToFileURL(path.join(HERE, 'offline.mjs')).href] : [];

const paidServer = await startPaidServer();
const leeway = await connectLeeway({ env, args: [...nodeArgs, SERVER_ENTRY], stderr: process.env.LEEWAY_DEMO_STDERR ? 'inherit' : 'ignore' });
console.log(`paid MCP server ${paidServer.url} (stub facilitator); Leeway state in ${state}${offline ? ' (offline)' : ''}\n`);
try {
  // the agent's MCP client, with Leeway as its only payer
  const mcp = new Client({ name: 'paid-mcp-example-agent', version: '1.0.0' });
  const paid = await withLeewayPayments(mcp, { leeway, serverUrl: paidServer.url, modules: { mcp: x402mcp, core: x402core } });
  await paid.connect(new StreamableHTTPClientTransport(new URL(paidServer.url)));

  const w = await paid.callTool('get_weather', { city: 'Lisbon' });
  show('get_weather ($0.01, inside the micro-allowance): paid through Leeway', { paymentMade: w.paymentMade, content: w.content?.[0]?.text, settlement: w.paymentResponse });

  const key = `deep-report-${Date.now()}`;
  let parked = null;
  try { await paid.callTool('deep_report', { topic: 'x402' }, { idempotencyKey: key }); } catch (e) {
    if (!(e instanceof LeewayPaymentError)) throw e;
    parked = e;
    show('deep_report ($0.40, above the micro-allowance): Leeway parked it, nothing was signed', { status: e.status, approval_id: e.approvalId, reasons: e.outcome.reasons });
  }
  if (parked?.approvalId && approve) {
    // the owner's side: Leeway's own CLI against the demo state (in real use: Telegram, a decision link, the console)
    const r = spawnSync(process.execPath, [SERVER_ENTRY, 'approve', parked.approvalId], { env: { ...process.env, ...env }, encoding: 'utf8' });
    console.log(`owner: leeway-mcp approve ${parked.approvalId} -> exit ${r.status}\n`);
    const d = await paid.callTool('deep_report', { topic: 'x402' }, { idempotencyKey: key, approvalId: parked.approvalId });
    show('deep_report again, same idempotency key, with the approval: paid once', { paymentMade: d.paymentMade, content: d.content?.[0]?.text });
  } else if (parked) {
    console.log('Rerun with --approve to approve it as the owner and retry.\n');
  }

  const report = JSON.parse((await leeway.callTool('spending_report', {})).content[0].text);
  show('Leeway ledger today (spending_report):', { spent_usd: report.spentUsd, entries: (report.entries ?? []).map((e) => ({ usd: e.valueUsd, counterparty: e.counterparty, memo: e.memo })) });
  show(`stub facilitator settlements (on paper): ${paidServer.settlements.length}`, paidServer.settlements);
  await paid.close();
} finally {
  await leeway.close();
  await paidServer.close();
}
