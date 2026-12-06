// Shared helpers: Leeway MCP as an OpenAI Agents SDK MCP server.
import { MCPServerStdio, MCPServerStreamableHttp, createMCPToolStaticFilter } from '@openai/agents';

export const LEEWAY_PACKAGE = 'leeway-mcp@latest';

// Tools that can sign or move funds: only exposed to the agent when LEEWAY_EXECUTION=on.
// Even then the server simulates, checks policy and parks the action for the owner's approval.
export const SIGNING_TOOLS = ['send_transaction', 'execute_swap', 'x402_pay', 'revoke_allowance'];

export const executionOn = () => ['on', 'true', '1', 'yes'].includes(String(process.env.LEEWAY_EXECUTION ?? 'off').toLowerCase());

// Only LEEWAY_* settings (and the npm cache location) reach the server, never the LLM key.
export function leewayEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && (k.startsWith('LEEWAY_') || k.toLowerCase() === 'npm_config_cache')) env[k] = v;
  }
  env.LEEWAY_EXECUTION = executionOn() ? 'on' : 'off';
  return env;
}

// stdio by default; Streamable HTTP when LEEWAY_MCP_URL is set (server: `npx leeway-mcp@latest http`).
export function leewayServer() {
  const toolFilter = executionOn() ? undefined : createMCPToolStaticFilter({ blocked: SIGNING_TOOLS });
  if (process.env.LEEWAY_MCP_URL) {
    return new MCPServerStreamableHttp({
      name: 'leeway',
      url: process.env.LEEWAY_MCP_URL,
      requestInit: { headers: { Authorization: `Bearer ${process.env.LEEWAY_HTTP_TOKEN ?? ''}` } },
      toolFilter,
      cacheToolsList: true,
      clientSessionTimeoutSeconds: 60, // the first npx run downloads the package
    });
  }
  return new MCPServerStdio({
    name: 'leeway',
    command: 'npx',
    args: ['-y', LEEWAY_PACKAGE],
    env: leewayEnv(),
    toolFilter,
    cacheToolsList: true,
    clientSessionTimeoutSeconds: 60, // the first npx run downloads the package
  });
}

export const GUARD_INSTRUCTIONS = `You act for a wallet owner through Leeway MCP. Rules:
1. Before any payment or transaction, call policy_check with the USD value and the merchant or recipient.
2. Before anything that involves a raw transaction or calldata, call simulate_tx and report its verdict.
3. Before paying any URL, call x402_quote; it never pays.
4. If a decision is "deny" or a verdict is DO_NOT_SIGN / WILL_REVERT / SIMULATION_UNAVAILABLE, stop and explain why.
5. If a decision is "needs_approval", say so: only the owner can approve, in Telegram or the Leeway CLI. You cannot approve, and must not ask the user to approve on your behalf in chat.
6. If a signing tool returns status "pending_approval" with an approval_id, stop and report the id. Retry with the same arguments plus approval_id only after approval_status says it was approved.
7. Never ask for, accept or print private keys or seed phrases.`;

export function parseResult(content) {
  const text = (Array.isArray(content) ? content : content?.content ?? []).find((c) => c.type === 'text')?.text;
  try { return JSON.parse(text); } catch { return text ?? content; }
}
