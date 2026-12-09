# Paid MCP tools, paid by Leeway (preview)

MCP servers can charge per tool call over x402: an unpaid `tools/call` answers with a payment request, and the client calls again with a signed payment in `_meta["x402/payment"]`. Here the agent's MCP client uses [`@x402/mcp`](https://www.npmjs.com/package/@x402/mcp), and the payment comes from Leeway: its limits, approvals and ledger apply to every paid call, and the agent's process holds no key.

**Preview:** the Leeway server needs `LEEWAY_PAID_MCP=preview` (in the MCP client config env; a config file can only turn it off). A paid server on this machine or a private network (like this demo's, on loopback) also needs `LEEWAY_PAID_MCP_LOCAL=on`. Not released; it needs a red team first. Design and threat model: [docs/design/paid-mcp-tools.md](../../docs/design/paid-mcp-tools.md).

```js
import { connectLeeway } from 'leeway-mcp/adapters';
import { withLeewayPayments, LeewayPaymentError } from 'leeway-mcp/adapters/x402-mcp';

const leeway = await connectLeeway();                 // a Leeway server running with LEEWAY_PAID_MCP=preview
const paid = await withLeewayPayments(new Client({ name: 'my-agent', version: '1.0.0' }), { leeway, serverUrl });
await paid.connect(new StreamableHTTPClientTransport(new URL(serverUrl)));
try {
  const r = await paid.callTool('get_weather', { city: 'Lisbon' });           // paid through Leeway
} catch (e) {
  if (e instanceof LeewayPaymentError && e.status === 'pending_approval') {
    // the owner approves e.approvalId; then the same call with the same key:
    // paid.callTool('get_weather', { city: 'Lisbon' }, { idempotencyKey: e.idempotencyKey, approvalId: e.approvalId })
  }
}
```

On an `x402MCPClient` you built yourself: `x402Mcp.onPaymentRequired(leewayPaymentHook({ leeway, serverUrl }))`. Without `@x402/mcp` (any MCP SDK client, servers built with Cloudflare's `agents/x402` too): `callPaidTool(client, { leeway, serverUrl, name, args })`.

What Leeway does for each payment: it asks `serverUrl` for the price of the same tool and arguments itself, pays only an option the client also saw, and runs it through the same gate as `x402_pay` (USDC at its pinned address, schemes `exact` and `upto` only, no splits, pay-to reputation and look-alike checks, policy, budget sessions for the server host, approvals, ledger). A pay-to switch or a raised price since the last paid call to that server goes to the owner. One idempotency key per call: a retry gets the same payment back, never a second one.

## Run it

```
npm install
npm run agent:offline            # no network: the repository's chain stub answers the chain reads
npm run agent                    # Leeway reads Base Sepolia USDC from its public RPC (read-only)
npm run agent -- --approve       # also approve the parked $0.40 call as the owner and retry it
```

- `paid-server.mjs`: a local paid MCP server built with `@x402/mcp`'s own `createPaymentWrapper` (tools `get_weather` at $0.01 and `deep_report` at $0.40, Base Sepolia USDC). Its facilitator is a **stub**: it verifies the signature, amount, pay-to, validity and nonce, then "settles" on paper. Nothing is broadcast.
- `agent.mjs`: a demo Leeway in a temp folder (its own `HOME`, a throwaway agent key that holds nothing, Base Sepolia only, a $0.05 micro-allowance) and an agent that calls both tools. `get_weather` is paid by policy; `deep_report` is parked for the owner.

Testnet terms only, no real payment: the signed authorizations go to the local stub and nowhere else.
