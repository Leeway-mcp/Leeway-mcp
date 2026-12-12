# Pydantic AI agent with Leeway (Python, Base Sepolia testnet)

A Pydantic AI agent that pays for data over x402, with Leeway deciding every payment before anything is signed. A payment Leeway parks for the owner becomes a Pydantic AI **deferred tool call**. Created by `npx leeway-mcp new pydantic-ai`. Walk-through: [docs/tutorials/pydantic-ai.md](https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/tutorials/pydantic-ai.md).

## Install

Python 3.11 or later, Node.js 18.17 or later (Leeway itself is the `leeway-mcp` npm package, pinned in `package.json`).

```bash
npm install                                   # this project's leeway-mcp (the server the agent talks to)
python -m pip install -r requirements.txt     # leeway-guard, pydantic-ai-slim, mcp, pytest (exact versions)
npm start                                     # live Base Sepolia reads; payments go to a local stub
npm run offline                               # the same with no network at all
npm test                                      # pytest: the guards, and the offline run end to end
```

**`leeway-guard` is not on PyPI yet.** Its first release is pending. Until it is there, install it from a checkout at the tag of the `leeway-mcp` version in `package.json` before `requirements.txt` (`leeway-mcp new` printed these steps): `git clone --branch v<version> https://github.com/Leeway-mcp/Leeway-mcp`, then `python -m pip install "./Leeway-mcp/python/leeway-guard[pydantic-ai]"`.

No API key: a scripted model asks for the purchases. `python agent.py --model openai:gpt-4.1-mini` runs your model instead (`pydantic-ai-slim[openai]` and `OPENAI_API_KEY`). `npm start` uses `python` on Windows and `python3` elsewhere; set `PYTHON` to use another one (a venv's, for example).

## What it does

1. The owner (you) starts one **budget session** with Leeway's CLI: up to $0.50 in total, at most $0.10 per payment, 5 payments, 1 hour, for the local merchant only.
2. The agent buys a forecast ($0.02), tides ($0.03) and air quality ($0.05). The session covers them: no prompt.
3. It asks for a premium report ($0.40), above the session's per-payment cap. Leeway **parks** it, the tool raises `ApprovalRequired`, and the run ends with `DeferredToolRequests`. Approving the deferred call does not approve the spend.
4. You approve it as the owner in Leeway (`leeway-mcp approve <id>`: asked by the demo, `python agent.py --approve`, or `python owner.py approve <id> --state <folder>` from another terminal). The run resumes, the tool asks Leeway again, and the payment goes through.
5. You check the session and run `leeway-mcp ledger verify` on the hash-chained ledger.

## Files

| File | What it is |
|---|---|
| `agent.py` | the agent: `leeway_pydantic_ai_tools` and `leeway_approvals` from `leeway_guard.pydantic_ai`, the scripted model, the owner's steps |
| `leeway_setup.py` | starts Leeway for this project: the testnet check, the Leeway processes' environment, the state folder, the owner's CLI |
| `settings.py` | `CHAIN` (default `base-sepolia`) and `ALLOW_MAINNET` (default `False`) |
| `leeway.config.env` | the limits, in the format `leeway-mcp init` writes: $5 a day, $1 per payment, $2 hard cap, $0.01 without approval |
| `merchant.py` | the local x402 merchant stub: 127.0.0.1 only, Base Sepolia USDC terms, settles nothing |
| `owner.py` | the owner's commands against a run's state folder |
| `offline.mjs` | `--offline`: loaded into the Leeway server; answers the Base Sepolia USDC reads and the reputation lookup locally, refuses everything else |
| `run.mjs` | `npm start` / `npm test`: runs Python |
| `test/test_template.py` | `npm test` |

## Safety rules of this project

- **Testnet only.** Leeway may sign on `CHAIN` only. A chain that is not a testnet is refused before anything starts unless `ALLOW_MAINNET` in `settings.py` is `True`. No environment variable, config file or tool call can change either: the Leeway processes get only the settings `leeway_setup.py` builds (every `LEEWAY_*` variable of your shell is dropped for them), `leeway.config.env` can only tighten limits, and the agent's tools are `x402_pay`, `my_budget` and `list_sessions`.
- **A throwaway wallet.** Each run makes a new key with `leeway-mcp init-wallet` in a new temp folder (the state folder: ledger, approvals, session, key file). It holds nothing, it is never printed and it never enters the agent's process. Your own `~/.leeway-mcp` is never read or written. The state folder stays after the run so you can look at the ledger: delete it when you are done. `LEEWAY_DEMO_STATE=<folder>` picks it: a new or empty one, or one an earlier run made; your home folder and `~/.leeway-mcp` are refused.
- **Its own Leeway, always.** The agent talks to this project's `leeway-mcp` over stdio. `LEEWAY_MCP_URL` and `LEEWAY_MCP_COMMAND` in your shell are ignored.
- **The stub settles nothing.** It answers only on 127.0.0.1, only to its own host and port, and checks the signed terms without sending them anywhere.
- **No owner key on a testnet.** There the demo's Leeway (the server and the owner's CLI) runs with `LEEWAY_UNKEYED_OWNER=agent-can-approve`, Leeway's explicit opt-out from the owner-key rule: the owner's steps need no passphrase, and Leeway warns at start and on each one. With it, an agent with a shell could approve too, so a mainnet `CHAIN` never gets it: it needs `OWNER_PUBKEY` in `settings.py` (`npx leeway-mcp owner-key init`), or nothing starts. See "Before mainnet" in the tutorial.
