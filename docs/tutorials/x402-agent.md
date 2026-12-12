# x402 agent from npm: `leeway-mcp new x402-agent`

**Goal:** in about five minutes, from an empty folder, run a TypeScript agent on the Vercel AI SDK that pays for data over x402 on Base Sepolia, with Leeway in front of its wallet: one **budget session** covers the routine payments without a prompt, one larger payment is **parked** for you and approved in the terminal, and the hash-chained ledger **verifies** at the end.

No git clone: the template ships inside the npm package and `leeway-mcp new` copies it. Uses `leeway-mcp/adapters/vercel-ai` ([ADAPTERS.md, Vercel AI SDK](../ADAPTERS.md#vercel-ai-sdk)) and `leeway-mcp session start` (budget sessions, [README](../../README.md)).

## Prerequisites

- Node.js 22.18 or later (the project runs its `.ts` files directly) and npm. No API key: a scripted model asks for the purchases; set `OPENAI_API_KEY` to use a real model.
- **Testnet only.** Leeway signs on Base Sepolia only, with a throwaway key made for each run that holds nothing. The merchant is a stub on `127.0.0.1` that settles nothing. `npm start` reads Base Sepolia (the USDC contract) and the address reputation service over the network; `npm run offline` needs no network at all.
- Windows PowerShell: write `npx.cmd` and `npm.cmd` where PowerShell blocks `npx.ps1` or `npm.ps1`.

## Steps

**1. List the templates and create the project.** `new` copies the template into a new or empty folder, pins `leeway-mcp` to the exact version you ran, and prints the next commands. It reads no Leeway configuration or state, makes no network call and writes nothing outside that folder.

```bash tutorial-run
npx leeway-mcp new
npx leeway-mcp new x402-agent demo
```

```text tutorial-expect
usage: leeway-mcp new [<template>] [<dir>]
Templates:
x402-agent  TypeScript agent on the Vercel AI SDK paying x402 on Base Sepolia, with a budget session
Created x402-agent in …demo
… files; leeway-mcp pinned to …
Testnet only (Base Sepolia); a local merchant stub; a throwaway wallet that holds nothing. Tutorial: https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/tutorials/x402-agent.md
Next:
cd demo
npm install
npm start
```

A folder that already holds anything is refused, and so is one reached through a symlink or junction: nothing is ever overwritten.

**2. Install and run.**

```bash
cd demo
npm install
npm start            # or: npm run offline
```

The output (from an offline run; `npm start` prints the same with `(testnet: Base Sepolia)` in the first line):

```text tutorial-expect id=template-x402-agent
Leeway x402 agent (testnet: Base Sepolia…)
demo   merchant stub http://127.0.0.1:… (loopback only, Base Sepolia USDC terms, settles nothing)
demo   state folder … (ledger, approvals, the throwaway wallet)
owner  leeway-mcp init-wallet: test wallet 0x… (holds nothing; key file in the state folder)

1  The owner starts one budget session for the merchant
owner  leeway-mcp session start --budget 0.50 --per-payment 0.10 --merchant 127.0.0.1:… --hours 1 --max-payments 5
S… started: x402 payments to 127.0.0.1:…, up to $0.5 in total, max $0.1 per payment, at most 5 payments, until … UTC

2  The agent buys data (Vercel AI SDK; Leeway decides every payment)
agent  x402_pay http://127.0.0.1:…/forecast
leeway x402_pay result:
{
  "status": "paid",
  "amount_usd": 0.02,
  "approved_by": "session:S…",
  "session": "S…",
  "content": {
    "forecast": "sunny, 21 C"
  }
}
agent  x402_pay http://127.0.0.1:…/tides
leeway x402_pay result:
{
  "status": "paid",
  "amount_usd": 0.03,
  "approved_by": "session:S…",
  "session": "S…",
  "content": {
    "high_tide": "14:05"
  }
}
agent  x402_pay http://127.0.0.1:…/air
leeway x402_pay result:
{
  "status": "paid",
  "amount_usd": 0.05,
  "approved_by": "session:S…",
  "session": "S…",
  "content": {
    "air_quality": "good"
  }
}
agent  x402_pay http://127.0.0.1:…/report

3  Leeway parked a payment: the owner decides in the terminal
sdk    tool approval request for x402_pay: Leeway parked x402_pay for the owner's approval (approval ECEDAD8E37BCBC37): owner requires approval for non-micro spends; session S… does not cover this payment: $0.4 is above the per-payment cap of $0.1. The owner approves in Leeway (Telegram, decision link or `npx leeway-mcp approve ECEDAD8E37BCBC37`). Approving here does not approve the spend: it lets the agent retry once the owner has approved.
leeway x402_pay result:
{
  "status": "paid",
  "amount_usd": 0.4,
  "approved_by": "ECEDAD8E37BCBC37",
  "content": {
    "report": "premium report: 30-day outlook"
  }
}
agent  (scripted model) Done: forecast, tides, air quality and the report.

4  The owner checks the session and the ledger
owner  leeway-mcp session list
S…  active   127.0.0.1:…  $0.40 of $0.50 left (2 of 5 payments left)  (max $0.1/payment)  expires … UTC
owner  leeway-mcp ledger verify
ledger OK: 8 entries, hash chain intact, head … (entry 8), head marker matches
demo   the merchant stub received 4 paid request(s): /forecast $0.02, /tides $0.03, /air $0.05, /report $0.4
```

Leeway's server also prints two lines when it starts: `[leeway-mcp] v… ready over stdio · wallet 0x… · execution base-sepolia …` and a warning that there is no owner key (see "Before mainnet").

**3. Approve in the terminal.** At step 3 the demo stops and asks:

```text
owner  Approve ECEDAD8E37BCBC37 as the owner (runs leeway-mcp approve ECEDAD8E37BCBC37)? [y/N]
```

`y` runs Leeway's own `leeway-mcp approve <id>` against the run's state folder; anything else runs `leeway-mcp deny <id>`. When the demo is not attached to a terminal (or with `--no-prompt`), it prints the owner's command instead and waits up to 15 minutes:

```text
Waiting for the owner. In another terminal, in this folder:
  node owner.ts approve ECEDAD8E37BCBC37 --state "…"
```

Either way the AI SDK's own approval answer only lets the tool ask Leeway again: the payment goes through because the owner approved it in Leeway.

## What decided what

| Payment | Leeway's decision | Why |
|---|---|---|
| forecast $0.02, tides $0.03, air $0.05 | paid, `approved_by: session:S…` | above the $0.01 allowance (so normally the owner decides), inside the session: this merchant, at most $0.10 each, $0.50 in total, 5 payments, 1 hour |
| report $0.40 | parked, then paid on the owner's approval | above the session's per-payment cap: a session never stretches; the owner decides |

Limits come from `leeway.config.env`, in the format `leeway-mcp init` writes ($5 a day, $1 per payment, $2 hard cap, $0.01 without approval). The demo copies it into the run's state folder as Leeway's config file, which Leeway treats as untrusted: editing it can make the limits stricter, never looser.

## The project

| File | What it is |
|---|---|
| `agent.ts` | the agent: `leewayAiTools(guard, { ai, namespace })` gives the AI SDK `tools` and `toolApproval`; the scripted model; the owner's steps |
| `leeway.ts` | starts Leeway: the testnet check, the Leeway processes' environment (every `LEEWAY_*` variable of your shell dropped), the state folder, the owner's CLI |
| `settings.ts` | `CHAIN = 'base-sepolia'` and `ALLOW_MAINNET = false` |
| `leeway.config.env` | the limits |
| `merchant.ts` | the x402 stub: 127.0.0.1 only, only its own `Host`, x402 v2 `exact` on Base Sepolia USDC, settles nothing |
| `owner.ts` | `npm run owner -- approve <id> --state <folder>` (also `deny`, `sessions`, `verify`) |
| `offline.mjs` | `--offline`: the Base Sepolia USDC reads (on Leeway's Base Sepolia RPC host only) and the reputation lookup answered locally; loopback IP literals (the merchant stub) pass; every other outside connection refused |
| `test/run.ts` | `npm test`: the offline run end to end, plus its checks (below) |

Each run's state folder (ledger, approvals, the session and the throwaway key file, mode 600) is a new folder under your OS temp directory; its path is printed and it stays after the run so you can look at it. Your own `~/.leeway-mcp` is never read or written. Delete it when you are done: on Windows the key file's mode 600 is not enforced, and the folder has your temp folder's permissions. `LEEWAY_DEMO_STATE=<folder>` picks another state folder: a new or empty one, or one an earlier run made (it holds a `.leeway-demo-state` marker); your home folder and anything inside `~/.leeway-mcp` are refused.

The agent always talks to the Leeway server the project starts, over stdio: `LEEWAY_MCP_URL` and `LEEWAY_HTTP_TOKEN` in your shell (a `leeway-mcp http` server elsewhere, possibly on a mainnet) are ignored, so none of the project's settings can be bypassed that way.

## Test it

```bash
npm test
npm run typecheck
```

`npm test` runs the demo offline with the owner approving from a second process and checks: the three session payments, the parked report and its approval, `ledger verify`; that `LEEWAY_*` variables in your environment (a mainnet chain, higher caps, an RPC override) change nothing; that the throwaway key is never printed and sits in no file but its key file; that the stub listens on 127.0.0.1 only and refuses another `Host`; that a mainnet `CHAIN` is refused unless `ALLOW_MAINNET` is exactly `true`; that a payment request on Base mainnet is refused by Leeway itself; that the Leeway server reaches nothing but loopback offline. In this repository, `server/test/template-x402-agent.js` runs it all from the packed package (`npm pack`, install, `leeway-mcp new`, `npm install`, `npm run typecheck`, `npm test`).

## Change it

- **Your model:** `npm i @ai-sdk/openai@4.0.130`, then `OPENAI_API_KEY=… npm start`. The key never reaches Leeway: its processes get only their own settings.
- **The session:** `SESSION` at the top of `agent.ts` (budget, per-payment cap, hours, payment count). The session names one merchant host and port; a session never covers another host, a new recipient or a velocity limit.
- **Stricter limits:** edit `leeway.config.env`.
- **A real merchant:** change the task in `agent.ts`. Real merchants use `https` on a public address: since 1.4.0 Leeway sends x402 requests nowhere else. The stub is reached because `leeway.ts` gives the server `LEEWAY_X402_ALLOW_LOOPBACK=on` on testnets (plain http on 127.0.0.1, for local testing) and `LEEWAY_SESSION_HTTP_LOOPBACK=on` (sessions may name it).

## Before mainnet

This project is a testnet starter, not a production setup. Before it moves real money:

1. Set an owner key (`leeway-mcp owner-key init`, in your own terminal) and put what `leeway-mcp owner-key show` prints in `OWNER_PUBKEY` in `settings.ts`: without one, any process running as your OS user, including an agent with a shell, can approve through the CLI. On a testnet the demo opts out of the owner-key rule with `LEEWAY_UNKEYED_OWNER=agent-can-approve` (`ownerKeySettings` in `leeway.ts`), and Leeway warns about it when it starts. A mainnet `CHAIN` never gets the opt-out: `leeway.ts` refuses to start one without a valid `OWNER_PUBKEY`, and with it the server is pinned to your key and every owner step asks for your passphrase.
2. Replace the per-run throwaway key with your own setup: a funded key of your own with small limits, or a signer (docs/SIGNERS.md), and a state folder that lasts (approvals, sessions and the ledger live there).
3. Remove `LEEWAY_SESSION_HTTP_LOOPBACK` from `leeway.ts` and the stub from the task. (`LEEWAY_X402_ALLOW_LOOPBACK=on`, which lets Leeway reach the stub on 127.0.0.1, is set for testnets only, in `serverEnv`.)
4. Only then set `CHAIN` to the mainnet and `ALLOW_MAINNET = true` in `settings.ts`. While it is `false`, `leeway.ts` refuses every chain that is not a testnet before anything starts.

Read the [threat model](../THREAT_MODEL.md) first. Reference: [ADAPTERS.md](../ADAPTERS.md), the [Vercel AI SDK tutorial](vercel-ai.md) (the adapter on its own), [README](../../README.md).
