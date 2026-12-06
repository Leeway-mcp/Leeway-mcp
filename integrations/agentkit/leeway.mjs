// Leeway MCP for Coinbase AgentKit:
//  - leewayActionProvider(): Leeway's guard tools (policy_check, simulate_tx, x402_quote, check_address)
//    as AgentKit actions, through an MCP client connected to leeway-mcp;
//  - guardActions(): wraps AgentKit's own native transfer so it runs Leeway simulate_tx + policy first,
//    and drops the other fund-moving AgentKit actions it cannot check.
import { customActionProvider } from '@coinbase/agentkit';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport, getDefaultEnvironment } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';

export const LEEWAY_PACKAGE = 'leeway-mcp@latest';

const executionOn = () => ['on', 'true', '1', 'yes'].includes(String(process.env.LEEWAY_EXECUTION ?? 'off').toLowerCase());

// Only LEEWAY_* settings (and the npm cache location) reach the server, never the LLM key.
// This example only uses Leeway's read-only guard tools, so execution stays off unless set.
function leewayEnv() {
  const env = { ...getDefaultEnvironment() };
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && (k.startsWith('LEEWAY_') || k.toLowerCase() === 'npm_config_cache')) env[k] = v;
  }
  env.LEEWAY_EXECUTION = executionOn() ? 'on' : 'off';
  return env;
}

// stdio by default; Streamable HTTP when LEEWAY_MCP_URL is set (server: `npx leeway-mcp@latest http`).
export async function connectLeeway() {
  const client = new Client({ name: 'leeway-agentkit', version: '1.0.0' });
  const transport = process.env.LEEWAY_MCP_URL
    ? new StreamableHTTPClientTransport(new URL(process.env.LEEWAY_MCP_URL), {
      requestInit: { headers: { Authorization: `Bearer ${process.env.LEEWAY_HTTP_TOKEN ?? ''}` } },
    })
    : new StdioClientTransport({ command: 'npx', args: ['-y', LEEWAY_PACKAGE], env: leewayEnv() });
  await client.connect(transport);
  return client;
}

export async function callLeeway(client, name, args) {
  const res = await client.callTool({ name, arguments: args });
  const text = res.content?.find((c) => c.type === 'text')?.text;
  let out;
  try { out = JSON.parse(text); } catch { out = text; }
  if (res.isError) throw new Error(`leeway ${name}: ${typeof out === 'string' ? out : JSON.stringify(out)}`);
  return out;
}

const Address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'must be a 0x address');

// AgentKit network ids -> Leeway chain names.
const NETWORKS = {
  'ethereum-mainnet': 'ethereum', 'base-mainnet': 'base', 'arbitrum-mainnet': 'arbitrum',
  'optimism-mainnet': 'optimism', 'polygon-mainnet': 'polygon',
  'base-sepolia': 'base-sepolia', 'ethereum-sepolia': 'sepolia',
};
export function leewayChain(walletProvider) {
  const id = walletProvider.getNetwork().networkId;
  if (!NETWORKS[id]) throw new Error(`network ${id} is not mapped to a Leeway chain`);
  return NETWORKS[id];
}

export function leewayActionProvider(client) {
  return customActionProvider([
    {
      name: 'leeway_policy_check',
      description: 'Ask the Leeway policy engine whether a spend is allowed: allow, needs_approval or deny, with reasons and the remaining daily budget. Call before moving any funds and respect the decision.',
      schema: z.object({
        value_usd: z.number().nonnegative().describe('USD value of the proposed spend'),
        recipient: Address.optional().describe('Recipient address, if any; its reputation is checked'),
        merchant: z.string().optional().describe('Merchant, domain or protocol, e.g. "api.example.com"'),
      }),
      invoke: async (args) => JSON.stringify(await callLeeway(client, 'policy_check', args)),
    },
    {
      name: 'leeway_simulate_tx',
      description: 'Dry-run a transaction from this wallet on live chain state with Leeway: assets in and out with USD values, approvals, revert reason and the policy decision. Returns SAFE_TO_SIGN, REVIEW, NEEDS_APPROVAL, DO_NOT_SIGN, WILL_REVERT or SIMULATION_UNAVAILABLE (never treat that as safe). Nothing is signed.',
      schema: z.object({
        to: Address.describe('Destination contract or wallet'),
        value: z.string().regex(/^\d+(\.\d+)?$/).default('0').describe('Native token value in whole units, e.g. "0.01"'),
        data: z.string().max(1024 * 1024).regex(/^0x[0-9a-fA-F]*$/).refine((s) => s.length % 2 === 0, 'calldata must be whole bytes').default('0x').describe('Calldata, "0x" for a plain transfer'),
      }),
      invoke: async (walletProvider, args) => JSON.stringify(await callLeeway(client, 'simulate_tx', {
        chain: leewayChain(walletProvider), from: walletProvider.getAddress(), ...args,
      })),
    },
    {
      name: 'leeway_x402_quote',
      description: 'Request a URL and, if it answers HTTP 402 Payment Required (x402), return each payment option with the Leeway policy decision. Never pays.',
      schema: z.object({ url: z.string().url() }),
      invoke: async (args) => JSON.stringify(await callLeeway(client, 'x402_quote', args)),
    },
    {
      name: 'leeway_check_address',
      description: 'Check whether an address is linked to phishing, drainers, sanctions or mixers before sending anything to it.',
      schema: z.object({ address: Address }),
      invoke: async (args) => JSON.stringify(await callLeeway(client, 'check_address', args)),
    },
  ]);
}

const NATIVE_TRANSFER = /(^|_)native_transfer$/;
const MOVES_FUNDS = /(transfer|swap|trade|send|wrap|approve|deploy|mint|bridge|withdraw|supply|borrow|repay|buy|sell|claim|stake)/i;

// A native transfer only runs when Leeway simulates it as SAFE_TO_SIGN and the policy says allow.
// needs_approval, deny, REVIEW, a revert or an unavailable simulation all mean: refused.
// Other fund-moving AgentKit actions are dropped (this wrapper cannot price them), unless listed in keepUnguarded.
export function guardActions(actions, client, walletProvider, { keepUnguarded = [] } = {}) {
  return actions.flatMap((action) => {
    if (NATIVE_TRANSFER.test(action.name)) {
      return [{
        ...action,
        invoke: async (args) => {
          const sim = await callLeeway(client, 'simulate_tx', {
            chain: leewayChain(walletProvider), from: walletProvider.getAddress(), to: args.to, value: String(args.value),
          });
          if (sim.verdict === 'SAFE_TO_SIGN' && sim.policy?.decision === 'allow') return action.invoke(args);
          const reasons = [...(sim.policy?.reasons ?? []), ...(sim.warnings ?? []).map((w) => w.message ?? String(w))];
          if (sim.error) reasons.push(sim.error);
          return `Refused by Leeway before signing: verdict ${sim.verdict ?? 'none'}, policy ${sim.policy?.decision ?? 'unknown'}` +
            ` (${reasons.join('; ') || 'no reason given'}). The AgentKit wallet cannot park a spend for the owner's` +
            ' approval; to get a Telegram approval, send it through Leeway send_transaction instead.';
        },
      }];
    }
    const isLeeway = action.name.includes('leeway_');
    if (!isLeeway && MOVES_FUNDS.test(action.name) && !keepUnguarded.includes(action.name)) return [];
    return [action];
  });
}

export const GUARD_INSTRUCTIONS = `You control an AgentKit wallet, guarded by Leeway. Rules:
1. Before any payment or transfer, call leeway_policy_check with the USD value and the merchant or recipient.
2. Before any transaction, call leeway_simulate_tx and report its verdict.
3. Before paying any URL, call leeway_x402_quote; it never pays.
4. If a decision is "deny" or a verdict is DO_NOT_SIGN / WILL_REVERT / SIMULATION_UNAVAILABLE, stop and explain why.
5. If a decision is "needs_approval", stop: only the owner can approve, in Telegram or the Leeway CLI. You cannot approve.
6. Never ask for, accept or print private keys or seed phrases.`;
