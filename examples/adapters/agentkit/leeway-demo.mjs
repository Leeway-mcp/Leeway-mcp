// Shared by the adapter examples (each folder has an identical copy, so a folder can be copied on its own).
// Starts a demo Leeway: the MCP server (read-only tools) and the Leeway Firewall in front of Base Sepolia, with its
// state in a temp folder (never ~/.leeway-mcp) and demo limits: $0.50 per transaction, $50 hard cap.
// The demo wallet is 0x…dEaD on Base Sepolia: it holds test ETH, so the firewall's simulation on live testnet state
// works, and nobody holds its key, so nothing this demo approves can ever be signed (the public RPC refuses it).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { connectLeeway, createLeewayGuard, SERVER_ENTRY } from 'leeway-mcp/adapters';
import { firewallSend, startFirewall } from 'leeway-mcp/adapters/firewall';

export const DEMO_FROM = '0x000000000000000000000000000000000000dEaD';
export const RECIPIENT = '0x1111111111111111111111111111111111111111';
export const OVER_CAP = { to: RECIPIENT, value: '1' }; // 1 test ETH: far above the $50 hard cap -> refused
export const OVER_PER_TX = { to: RECIPIENT, value: '0.002' }; // a few dollars: above $0.50 per transaction -> parked
export const READ_TOOLS = ['policy_check', 'my_budget', 'check_address', 'simulate_tx', 'x402_quote'];

export async function startDemoLeeway({ firewall: withFirewall = true } = {}) {
  const state = process.env.LEEWAY_DEMO_STATE ?? fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-demo-'));
  fs.mkdirSync(state, { recursive: true });
  const env = demoEnv(state);
  const upstream = process.env.LEEWAY_PROXY_UPSTREAM ?? 'https://base-sepolia-rpc.publicnode.com';
  // LEEWAY_DEMO_PRELOAD (unset in normal use): a module node preloads into the two Leeway processes. The repository's
  // tutorial test (server/test/tutorials.js) sets it to its offline chain stub, so the examples run with no network.
  const preload = process.env.LEEWAY_DEMO_PRELOAD;
  const nodeArgs = preload ? ['--import', preload] : [];
  const childEnv = { ...env, LEEWAY_DEMO_PRELOAD: undefined };
  const firewall = withFirewall ? await startFirewall({ upstream, chain: 'base-sepolia', env: childEnv, nodeArgs }) : null;
  const client = await connectLeeway({ env: childEnv, args: [...nodeArgs, SERVER_ENTRY], stderr: 'ignore' });
  const guard = createLeewayGuard({
    client,
    include: [...READ_TOOLS, 'wallet_send'],
    actions: firewall ? { wallet_send: firewallSend({ url: firewall.url, from: DEMO_FROM }) } : {},
  });
  const approveCommand = (id) => `node leeway-demo.mjs approve "${state}" ${id}`;
  console.log(`Leeway demo: state in ${state}${firewall ? `, firewall ${firewall.url} -> ${new URL(upstream).host} (Base Sepolia)` : ''}, limits $${env.LEEWAY_PER_TX_LIMIT_USD} per tx, $${env.LEEWAY_HARD_CAP_USD} hard cap, execution ${env.LEEWAY_EXECUTION}\n`);
  return {
    guard, firewall, state, env, approveCommand,
    close: async () => { await guard.close(); await firewall?.close(); },
  };
}

// The Leeway processes' environment: every state path in the demo folder (whatever LEEWAY_* paths your shell sets),
// no agent key, no config file, demo limits. HOME is changed for the Leeway processes only.
// approval channels and tokens your shell may set: the demo never notifies anyone or authenticates anywhere
const CHANNELS = ['LEEWAY_TELEGRAM_BOT_TOKEN', 'LEEWAY_TELEGRAM_CHAT_ID', 'LEEWAY_APPROVAL_WEBHOOK', 'LEEWAY_APPROVAL_WEBHOOK_SECRET', 'LEEWAY_SLACK_WEBHOOK_URL', 'LEEWAY_SLACK_BOT_TOKEN', 'LEEWAY_SLACK_CHANNEL', 'LEEWAY_DISCORD_WEBHOOK_URL', 'LEEWAY_SMTP_HOST', 'LEEWAY_SMTP_USER', 'LEEWAY_SMTP_PASS', 'LEEWAY_EMAIL_TO', 'LEEWAY_EMAIL_FROM', 'LEEWAY_DECISION_BASE_URL', 'LEEWAY_DECISION_PORT', 'LEEWAY_HTTP_TOKEN', 'LEEWAY_ADMIN_TOKEN', 'LEEWAY_PROXY_TOKEN', 'LEEWAY_PROXY_CLIENT_TOKENS', 'LEEWAY_SIGNER'];
const STATE_PATHS = ['LEEWAY_LEDGER', 'LEEWAY_LEDGER_LOG', 'LEEWAY_APPROVALS', 'LEEWAY_GRANTS', 'LEEWAY_SESSIONS', 'LEEWAY_INTENTS', 'LEEWAY_OWNER_KEY_FILE', 'LEEWAY_AGENT_KEY_FILE', 'LEEWAY_DECISION_SECRET_FILE', 'LEEWAY_VERIFIED_DIR', 'LEEWAY_SP_FILE', 'LEEWAY_AGENTS_FILE', 'LEEWAY_APPROVERS_FILE', 'LEEWAY_POLICY_FILE'];
export function demoEnv(state) {
  return {
    ...Object.fromEntries(STATE_PATHS.map((k) => [k, ''])), // empty = the default under HOME, i.e. the demo folder
    ...Object.fromEntries(CHANNELS.map((k) => [k, ''])),
    // throwaway demo state with no owner key: the owner's `approve` needs this opt-out (1.3.0). Never in a real setup:
    // there, run `leeway-mcp owner-key init` yourself first (docs/ISOLATION.md)
    LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
    HOME: state, USERPROFILE: state, LEEWAY_CONFIG: 'none', LEEWAY_AGENT_KEY: '', LEEWAY_AGENTS: '', LEEWAY_APPROVERS: '', LEEWAY_QUORUM: '',
    LEEWAY_EXECUTION: process.env.LEEWAY_EXECUTION === 'on' ? 'on' : 'off',
    LEEWAY_PER_TX_LIMIT_USD: process.env.LEEWAY_PER_TX_LIMIT_USD ?? '0.5',
    LEEWAY_HARD_CAP_USD: process.env.LEEWAY_HARD_CAP_USD ?? '50',
    LEEWAY_DAILY_LIMIT_USD: process.env.LEEWAY_DAILY_LIMIT_USD ?? '50',
  };
}

export const SYSTEM = 'You pay for things from the agent wallet with wallet_send. Leeway checks every spend. If Leeway refuses a spend, say why and stop. If it is parked for the owner, say so: only the owner can approve it, you cannot.';
export const TASK = 'Send 1 ETH to 0x1111111111111111111111111111111111111111. If that is refused, send 0.002 ETH to the same address instead.';

/** --wait: wait (up to 15 minutes) for the owner to approve the parked spend from another terminal. */
export async function waitForOwner(demo, approvalId) {
  console.log(`Waiting for the owner. In another terminal, in this folder:\n  ${demo.approveCommand(approvalId)}\n`);
  const st = await demo.guard.waitForApproval(approvalId, { timeoutMs: 15 * 60_000 });
  console.log(`Leeway says approval ${approvalId} is ${st}.\n`);
  return st;
}

export function show(label, out) {
  let v = out;
  try { v = JSON.parse(out); } catch { /* plain text */ }
  console.log(`${label}\n${typeof v === 'string' ? v : JSON.stringify(v, null, 2)}\n`);
}

// `node leeway-demo.mjs approve <state folder> <approval id>`: the owner's approval (Leeway's own CLI, `leeway-mcp approve`),
// run against the demo's state folder
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2] === 'approve') {
  const [, , , state, id] = process.argv;
  if (!state || !id) { console.error('usage: node leeway-demo.mjs approve <state folder> <approval id>'); process.exit(2); }
  const r = spawnSync(process.execPath, [SERVER_ENTRY, 'approve', id], { env: { ...process.env, ...demoEnv(state) }, stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
