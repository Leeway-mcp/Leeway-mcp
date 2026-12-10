// The ElizaOS example's Leeway (this folder's own variant of the adapter examples' leeway-demo.mjs: it uses the MCP
// server's spend tools, not the firewall). Starts the Leeway MCP server with execution on for Base Sepolia, its state in
// a temp folder (never ~/.leeway-mcp) and demo limits: $0.50 per transaction, $50 hard cap.
// The wallet key is made by Leeway itself (`leeway-mcp init-wallet`) inside the demo folder, which is the Leeway
// process's HOME: the agent never sees it. It is a fresh Base Sepolia key: fund it with a little faucet ETH for a live run
// (Leeway simulates every send, and with an empty wallet it refuses each one as WILL_REVERT before any limit applies).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { connectLeeway, createLeewayGuard, SERVER_ENTRY } from 'leeway-mcp/adapters';

export const RECIPIENT = '0x1111111111111111111111111111111111111111';
export const OVER_CAP = { chain: 'base-sepolia', to: RECIPIENT, value: '0.03' }; // 0.03 test ETH: above the $50 hard cap -> refused
export const OVER_PER_TX = { chain: 'base-sepolia', to: RECIPIENT, value: '0.002' }; // a few dollars: above $0.50 per transaction -> parked
export const TOOLS = ['policy_check', 'send_transaction', 'execute_swap', 'x402_pay', 'approval_status'];

export async function startDemoLeeway() {
  const state = process.env.LEEWAY_DEMO_STATE ?? fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-demo-eliza-'));
  fs.mkdirSync(state, { recursive: true });
  const env = demoEnv(state);
  // LEEWAY_DEMO_PRELOAD (unset in normal use): a module node preloads into the Leeway processes. The repository's
  // tutorial test (server/test/tutorials.js) sets it to its offline chain stub, so the example runs with no network.
  const preload = process.env.LEEWAY_DEMO_PRELOAD;
  const nodeArgs = preload ? ['--import', preload] : [];
  const childEnv = { ...env, LEEWAY_DEMO_PRELOAD: undefined };
  // Leeway makes its own wallet key in its HOME (the demo folder); the agent process never reads it
  const init = spawnSync(process.execPath, [...nodeArgs, SERVER_ENTRY, 'init-wallet'], { env: { ...process.env, ...env, LEEWAY_DEMO_PRELOAD: '' }, encoding: 'utf8' });
  if (init.status !== 0) throw new Error(`leeway-mcp init-wallet failed: ${init.stderr || init.stdout}`);
  const address = /0x[0-9a-fA-F]{40}/.exec(init.stdout)?.[0] ?? '(see wallet_info)';
  const client = await connectLeeway({ env: childEnv, args: [...nodeArgs, SERVER_ENTRY], stderr: 'ignore' });
  const guard = createLeewayGuard({ client, include: TOOLS });
  const approveCommand = (id) => `node leeway-demo.mjs approve "${state}" ${id}`;
  console.log(`Leeway demo: state in ${state}, wallet ${address} on Base Sepolia (its key was made by Leeway and stays in Leeway), limits $${env.LEEWAY_PER_TX_LIMIT_USD} per tx, $${env.LEEWAY_HARD_CAP_USD} hard cap, execution ${env.LEEWAY_EXECUTION}\n`);
  return {
    guard, client, state, env, address, approveCommand,
    close: async () => { await guard.close(); },
  };
}

// approval channels and tokens your shell may set: the demo never notifies anyone or authenticates anywhere
const CHANNELS = ['LEEWAY_TELEGRAM_BOT_TOKEN', 'LEEWAY_TELEGRAM_CHAT_ID', 'LEEWAY_APPROVAL_WEBHOOK', 'LEEWAY_APPROVAL_WEBHOOK_SECRET', 'LEEWAY_SLACK_WEBHOOK_URL', 'LEEWAY_SLACK_BOT_TOKEN', 'LEEWAY_SLACK_CHANNEL', 'LEEWAY_DISCORD_WEBHOOK_URL', 'LEEWAY_SMTP_HOST', 'LEEWAY_SMTP_USER', 'LEEWAY_SMTP_PASS', 'LEEWAY_EMAIL_TO', 'LEEWAY_EMAIL_FROM', 'LEEWAY_DECISION_BASE_URL', 'LEEWAY_DECISION_PORT', 'LEEWAY_HTTP_TOKEN', 'LEEWAY_ADMIN_TOKEN', 'LEEWAY_PROXY_TOKEN', 'LEEWAY_PROXY_CLIENT_TOKENS', 'LEEWAY_SIGNER', 'LEEWAY_MCP_URL'];
const STATE_PATHS = ['LEEWAY_LEDGER', 'LEEWAY_LEDGER_LOG', 'LEEWAY_APPROVALS', 'LEEWAY_IDEMPOTENCY', 'LEEWAY_GRANTS', 'LEEWAY_SESSIONS', 'LEEWAY_INTENTS', 'LEEWAY_OWNER_KEY_FILE', 'LEEWAY_AGENT_KEY_FILE', 'LEEWAY_DECISION_SECRET_FILE', 'LEEWAY_VERIFIED_DIR', 'LEEWAY_SP_FILE', 'LEEWAY_AGENTS_FILE', 'LEEWAY_APPROVERS_FILE', 'LEEWAY_POLICY_FILE'];
// The Leeway process's environment: every state path in the demo folder (whatever LEEWAY_* paths your shell sets),
// its own key file there, no config file, demo limits. HOME is changed for the Leeway processes only.
export function demoEnv(state) {
  return {
    ...Object.fromEntries(STATE_PATHS.map((k) => [k, ''])), // empty = the default under HOME, i.e. the demo folder
    ...Object.fromEntries(CHANNELS.map((k) => [k, ''])),
    // throwaway demo state with no owner key: the owner's `approve` needs this opt-out (1.3.0). Never in a real setup:
    // there, run `leeway-mcp owner-key init` yourself first (docs/ISOLATION.md)
    LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
    HOME: state, USERPROFILE: state, LEEWAY_CONFIG: 'none', LEEWAY_AGENT_KEY: '', LEEWAY_AGENTS: '', LEEWAY_APPROVERS: '', LEEWAY_QUORUM: '',
    LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia',
    LEEWAY_PER_TX_LIMIT_USD: process.env.LEEWAY_PER_TX_LIMIT_USD ?? '0.5',
    LEEWAY_HARD_CAP_USD: process.env.LEEWAY_HARD_CAP_USD ?? '50',
    LEEWAY_DAILY_LIMIT_USD: process.env.LEEWAY_DAILY_LIMIT_USD ?? '50',
    LEEWAY_MICRO_ALLOWANCE_USD: '0.1', // below the per-transaction limit, so 0.002 ETH is parked, not waved through
    LEEWAY_REQUIRE_APPROVAL: 'false',
  };
}

/** --wait: wait (up to 15 minutes) for the owner to approve the parked spend from another terminal. */
export async function waitForOwner(demo, approvalId) {
  console.log(`Waiting for the owner. In another terminal, in this folder:\n  ${demo.approveCommand(approvalId)}\n`);
  const st = await demo.guard.waitForApproval(approvalId, { timeoutMs: 15 * 60_000 });
  console.log(`Leeway says approval ${approvalId} is ${st}.\n`);
  return st;
}

// `node leeway-demo.mjs approve <state folder> <approval id>`: the owner's approval (Leeway's own CLI, `leeway-mcp approve`),
// run against the demo's state folder
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url) && process.argv[2] === 'approve') {
  const [, , , state, id] = process.argv;
  if (!state || !id) { console.error('usage: node leeway-demo.mjs approve <state folder> <approval id>'); process.exit(2); }
  const r = spawnSync(process.execPath, [SERVER_ENTRY, 'approve', id], { env: { ...process.env, ...demoEnv(state) }, stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
