// Shared helpers: start or reach Leeway MCP and hand its tools to the AI SDK.
import { createMCPClient } from '@ai-sdk/mcp';
import { StdioMCPTransport } from '@ai-sdk/mcp/mcp-stdio';

export const LEEWAY_PACKAGE = 'leeway-mcp@latest';

// Tools that can sign or move funds. They are only handed to the model when the
// owner turned execution on (LEEWAY_EXECUTION=on). Even then the server simulates,
// checks policy and parks the action for the owner's approval in Telegram.
export const SIGNING_TOOLS = new Set(['send_transaction', 'execute_swap', 'x402_pay', 'revoke_allowance']);

export const executionOn = () => ['on', 'true', '1', 'yes'].includes(String(process.env.LEEWAY_EXECUTION ?? 'off').toLowerCase());

// Only LEEWAY_* settings (and the npm cache location) reach the server process,
// never the LLM key. Read-only unless the owner explicitly sets LEEWAY_EXECUTION=on.
export function leewayEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && (k.startsWith('LEEWAY_') || k.toLowerCase() === 'npm_config_cache')) env[k] = v;
  }
  env.LEEWAY_EXECUTION = executionOn() ? 'on' : 'off';
  return env;
}

// stdio by default (spawns npx -y leeway-mcp@latest); Streamable HTTP when LEEWAY_MCP_URL is set,
// e.g. http://127.0.0.1:3333/mcp served by `npx leeway-mcp@latest http` with LEEWAY_HTTP_TOKEN.
export function connectLeeway() {
  if (process.env.LEEWAY_MCP_URL) {
    return createMCPClient({
      transport: {
        type: 'http',
        url: process.env.LEEWAY_MCP_URL,
        headers: { Authorization: `Bearer ${process.env.LEEWAY_HTTP_TOKEN ?? ''}` },
      },
    });
  }
  return createMCPClient({
    transport: new StdioMCPTransport({ command: 'npx', args: ['-y', LEEWAY_PACKAGE], env: leewayEnv() }),
  });
}

// The tool set the model gets: everything read-only, signing tools only with execution on.
export function modelTools(tools) {
  return Object.fromEntries(Object.entries(tools).filter(([name]) => executionOn() || !SIGNING_TOOLS.has(name)));
}

export const GUARD_INSTRUCTIONS = `You act for a wallet owner through Leeway MCP. Rules:
1. Before any payment or transaction, call policy_check with the USD value and the merchant or recipient.
2. Before anything that involves a raw transaction or calldata, call simulate_tx and report its verdict.
3. Before paying any URL, call x402_quote; it never pays.
4. If a decision is "deny" or a verdict is DO_NOT_SIGN / WILL_REVERT / SIMULATION_UNAVAILABLE, stop and explain why.
5. If a decision is "needs_approval", say so: only the owner can approve, in Telegram or the Leeway CLI. You cannot approve, and must not ask the user to approve on your behalf in chat.
6. If a signing tool returns status "pending_approval" with an approval_id, stop and report the id. Retry with the same arguments plus approval_id only after approval_status says it was approved.
7. Never ask for, accept or print private keys or seed phrases.`;

// MCP tool results are { content: [{ type: 'text', text }] }; Leeway puts JSON in the text.
export function parseResult(result) {
  const text = result?.content?.find((c) => c.type === 'text')?.text;
  try { return JSON.parse(text); } catch { return text ?? result; }
}
