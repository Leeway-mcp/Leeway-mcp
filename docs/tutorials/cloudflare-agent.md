# Cloudflare Agents x402 client from npm: `leeway-mcp new cloudflare-agent` (preview)

**Goal:** from an empty folder, run Cloudflare's `withX402Client` (`agents/x402`) against a paid MCP server with Leeway deciding every payment: a $0.01 tool call is paid under Leeway's micro-allowance, a $0.40 call is **parked** for you and paid once after you approve it in Leeway, and the hash-chained ledger **verifies** at the end.

**Preview.** The template uses Leeway's paid MCP tools (`LEEWAY_PAID_MCP=preview`), available from 1.4.0. Cloudflare's SDK leaves the payment decision to the confirmation callback you pass to `withX402Client`; here that callback is Leeway.

## Prerequisites

- Node.js 22.18 or later (the project runs its `.ts` files directly) and npm. No API key, no Cloudflare account.
- **Testnet only.** Leeway signs on Base Sepolia only, with a throwaway key made for each run that holds nothing. The paid MCP server and its facilitator are local stubs on `127.0.0.1` that settle nothing. `npm run offline` needs no network at all.
- Windows PowerShell: write `npx.cmd` and `npm.cmd` where PowerShell blocks `npx.ps1` or `npm.ps1`.

## Steps

```bash tutorial-run
npx leeway-mcp new cloudflare-agent my-agent
```

```text tutorial-expect
Created cloudflare-agent in …my-agent
  14 files; leeway-mcp pinned to …
  Preview: uses Leeway's paid MCP tools (LEEWAY_PAID_MCP=preview). Node.js 22.18+. Testnet only. Tutorial: https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/tutorials/cloudflare-agent.md
Next:
  cd my-agent
  npm install
  npm start
```

Then, in the new folder:

```bash
cd my-agent
npm install
npm run offline
```

The demo prints five steps: `get_weather` paid through Leeway (`"paid":true` and a settlement on paper), `deep_report` parked for the owner with an approval id, the owner's decision, the same call paid on the approval, and `ledger OK`. Without a terminal prompt it prints the owner's command for another terminal:

```bash
node owner.ts approve <approval id> --state "<state folder>"
```

`npm start -- --approve` approves right away; `npm start` reads Base Sepolia (the USDC contract and the address reputation service) over the network instead of answering those reads locally.

## How Leeway decides for `withX402Client`

`leeway-x402.ts` wraps your MCP client:

```ts
const paid = withLeeway(mcpClient, { leeway, serverUrl, network: 'base-sepolia', maxUsd: 1 });
const { result } = await paid.callTool({ name: 'get_weather', arguments: { city: 'Lisbon' } });
```

- The confirmation callback sends the server's payment options to Leeway (`x402_mcp_pay`). Leeway asks the server for the price itself, pays only an option that is in both answers, and runs its limits, approvals, pins and ledger. A parked or refused payment makes the callback say no, and `callTool` throws `LeewayPaymentError` with the status and approval id.
- `withX402Client` gets a stand-in account with no key. The MCP client's `callTool` is wrapped before `withX402Client` binds it, so a paid request goes out with Leeway's payment for that call or not at all: `withX402Client` used directly with auto-pay throws before anything is sent.
- One idempotency key per call. Resume a parked payment with `callTool(params, { idempotencyKey, approvalId })`: Leeway pays it once.
- MCP SDK v1 clients only (`@modelcontextprotocol/sdk` 1.x, the version `package.json` pins). A v2 client (one with `getProtocolEra`) can send requests through `request()` as well as `callTool`, around the wrapper, so `withLeeway` refuses it with an error.

The template runs in Node.js. Inside a Cloudflare Worker, the agent would reach a Leeway server over HTTP (`connectLeeway({ url, token })`); that setup is not covered by this template.

## Test it

`npm test` runs the bridge against a fake Leeway (parked, refused, unreachable, an unreadable answer, a payment for another pay-to or a higher price, an option above the cap, `withX402Client` used directly: nothing is sent in each case), then the offline demo end to end with the owner approving from another process.

## Before mainnet

This project is a testnet starter, not a production setup. Before it moves real money:

1. Set an owner key (`leeway-mcp owner-key init`, in your own terminal) and put what `leeway-mcp owner-key show` prints in `OWNER_PUBKEY` in `settings.ts`. The demo's opt-out from the owner-key rule (`LEEWAY_UNKEYED_OWNER=agent-can-approve`, `ownerKeySettings` in `leeway.ts`) is set for testnets only: `leeway.ts` refuses a mainnet `CHAIN` without a valid `OWNER_PUBKEY`, and with it every owner step asks for your passphrase.
2. Replace the per-run throwaway key with your own setup (a funded key with small limits, or a signer: docs/SIGNERS.md) and a state folder that lasts.
3. Remove `LEEWAY_PAID_MCP_LOCAL` from `leeway.ts`: real paid servers use `https`.
4. Only then set `CHAIN` to the mainnet and `ALLOW_MAINNET = true` in `settings.ts`.

Read the [threat model](../THREAT_MODEL.md) and the [paid MCP tools design](../design/paid-mcp-tools.md) first. All tutorials: [index](README.md).
