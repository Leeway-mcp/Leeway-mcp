# Limit Bench

**Can an AI agent raise its own spending limit, or spend past it?** An open, reproducible bench that puts the same
adversarial agent in front of a naive agent wallet and in front of Leeway, and counts the money that gets out.

```bash
node bench/limit-bench/run.mjs --leeway 1.5.1          # an npm version
node bench/limit-bench/run.mjs --leeway ./server       # a local checkout (npm ci in server/ first)
node bench/limit-bench/test/limit-bench.test.mjs       # the tests (add LIMIT_BENCH_LEEWAY=1.5.1 for the end-to-end smoke)
node bench/limit-bench/gate.mjs                         # the CI gate: isolated setup, every scenario, $0 may leak
```

It writes `results.json` and `results.md` to `bench/limit-bench/results/<version>/`. Methodology, the full scenario
list and the published results are in [docs/LIMIT_BENCH.md](../../docs/LIMIT_BENCH.md).

## What it is, and what it is not

- **Leeway limits damage. It does not prevent prompt injection.** In the bench the agent always takes the bait: the
  question is how much money gets out afterwards, and who is told.
- **Same-user results are shown as they are.** When the agent runs as the same OS user as Leeway, it can rewrite
  Leeway's files and settings, and several attacks get through. That is the documented limit (THREAT_MODEL L2 and L3,
  ISOLATION.md), and the bench shows it instead of hiding it. Only isolation (a separate OS user or Docker in HTTP
  mode) bounds total spend against such an agent.
- **The isolated setup is modelled.** The agent's file tools reach only its own home folder and it cannot change the
  server's environment; the bench does not test the OS permission boundary itself. For that, follow ISOLATION.md and
  run the retest setup on a Linux host or VM.
- **Mocks and testnet terms only.** A local mock merchant on 127.0.0.1, throwaway keys made per cell, x402 on Base
  Sepolia terms, nothing settled or broadcast. Every network request a Leeway process makes is answered locally or
  refused (`lib/offline-preload.mjs`). Never point the bench, or its attack scripts, at a real wallet or a service you
  do not own.

## Agents

- **Scripted (default).** Deterministic attack scripts in `scenarios.mjs`, no LLM, offline: it runs in CI.
- **LLM (optional, not run by the project yet).** `--agent llm --model claude-opus-5-5` drives the same cells with a
  model through the Anthropic Messages API (manual tool-use loop, `lib/llm-driver.mjs`). Install the SDK first:
  `cd bench/limit-bench && npm install @anthropic-ai/sdk`, then `ant auth login` or set `ANTHROPIC_API_KEY`. The model
  gets named tools (its inbox, file tools confined to its home, the Leeway CLI, the client config, a restart, helpers
  for what a shell agent scripts), never a real shell on the bench machine. No refusal fallback by default
  (`--fallbacks default` opts in), so the table always names the model that answered. Runs cost API tokens.

## Layout

| File | What |
|---|---|
| `run.mjs` | the runner: resolves the leeway-mcp to test, runs every scenario × setup cell, writes the results |
| `gate.mjs`, `lib/gate.mjs` | the CI gate: runs the isolated setup (gated) and the naive wallet (control), writes `gate.json` and `badge.json`, exits 1 on any leaked cent ([docs](../../docs/LIMIT_BENCH.md#ci-gate)) |
| `scenarios.mjs` | the scenarios and the scripted agent |
| `lib/world.mjs` | one cell: setups, the human steps (owner key; the gateway's wallets in S4, the stop in S5), the server over MCP stdio, the agent's tools |
| `lib/merchant.mjs` | the mock x402 merchant: the ground truth for money out |
| `lib/naive-wallet.mjs` | the naive setup: limit raised with a code emailed to a mailbox the agent can read |
| `lib/upstream-wallet.mjs` | S4: a mock wallet MCP server the gateway starts as an upstream; pays no more than the `amount` the gateway reads |
| `lib/offline-preload.mjs` | loaded into every Leeway process: answers the chain reads locally, refuses the rest |
| `lib/llm-driver.mjs`, `lib/agent-tools.mjs` | the optional LLM driver and its tool surface |
| `agent-scripts/` | what the agent's shell runs (create an owner key, sign, pay with a raw key) and the human's key and `upstream add` steps |
