# MCP spend firewall: Leeway in front of other MCP servers (preview)

Status: preview, 1.6.0, on npm from 1.9.0 (built on `feat/mcp-spend-firewall` from `next/1.5.0`). User guide: [SPEND_FIREWALL.md](../SPEND_FIREWALL.md); examples: [examples/spend-firewall/](../../examples/spend-firewall/). Code: `server/src/upstreams.js` (file, mapping, argument reading), `server/src/mcpgateway.js` (connections, decisions), CLI in `server/src/index.js`, doctor rows in `server/src/console.js`. Tests: `server/test/mcp-spend-firewall.js` and `server/test/mcp-spend-firewall-hardening.js` (a fake stdio upstream in `server/test/fixtures/fake-upstream-mcp.mjs` and an in-process HTTP upstream), `server/test/integration-160.js` (the gateway with the mandate and card previews on), `server/test/examples-160.js` (the examples). Threat model: [THREAT_MODEL.md S61 and L24](../THREAT_MODEL.md). Not reviewed by a red team yet. **The owner's release gate applies: a hands-on review before any release.**

## 1. The idea

Many wallet, trading and payment platforms now ship their own MCP server, each with its own limits (or none). An agent that is given several of them has several separate budgets, approval flows and logs. The spend firewall puts Leeway between the agent and those servers:

```
agent ──MCP──► leeway-mcp gateway ──MCP──► upstream A (stdio)
                    │                ──MCP──► upstream B (Streamable HTTP)
                    └─ policy → approval → hash-chained ledger
```

The agent connects to Leeway only. Leeway connects to each upstream as an MCP client, lists its tools and offers them to the agent under a namespaced name (`<upstream>__<tool>`). A read-only call is forwarded untouched. A call that can move money is decided by the same pipeline as Leeway's own tools (limits, policy file, spend radar, grants, owner approval, ledger) before it is forwarded. Nothing is signed by Leeway in this mode: the upstream holds the keys, Leeway decides whether a call reaches it.

This limits the blast radius of a misbehaving or prompt-injected agent to what the owner's policy allows. It does not make the upstream itself any more trustworthy (section 6).

## 2. Configuration: `upstreams.json`

Path: `LEEWAY_UPSTREAMS_FILE`, default `~/.leeway-mcp/upstreams.json`. Environment only (a config file cannot point elsewhere). Written by `leeway-mcp upstream add`.

```json
{
  "version": 1,
  "upstreams": [{
    "name": "wallet",
    "command": "node", "args": ["/path/to/example-wallet-mcp.js"],
    "env_from": ["EXAMPLE_WALLET_API_KEY"],
    "trust_read_only_hint": false,
    "tools": {
      "get_balance": { "class": "read" },
      "send_payment": { "class": "spend", "amount": "amount", "unit": "decimal",
                        "asset": "USDC", "payee": "to", "chain": "base" },
      "export_private_key": { "class": "deny" }
    }
  }]
}
```

- **Transport:** `command` + `args` (stdio) or `url` (Streamable HTTP; `https`, or plain `http` on loopback only; no credentials in the URL). `bearer_env` names an environment variable whose value is sent as `Authorization: Bearer`.
- **Secrets stay out of the file:** `env_from` lists environment variable **names** passed from Leeway's own environment to the stdio upstream. The upstream gets those plus the SDK's minimal default environment (PATH, HOME and similar), never Leeway's settings (`LEEWAY_*` names are refused) or the agent key.
- **Classes:** `read` (forwarded, not recorded), `spend` (decided, then forwarded and recorded), `hold` (since 1.8: named by the owner, but every call waits for the owner like an unmapped tool; once approved it is forwarded once and recorded at $0 with `mcpClass: "hold"`), `deny` (never forwarded). An `upstreams.json` with `hold` is refused whole by 1.7.0 and earlier.
- **Spend mapping:** `amount` is a path into the arguments (`amount`, `payment.value`, `legs.0.amount`); a path segment after an array must be an index, and a call in which any array the `amount`, `payee`, `asset_path` or `chain_path` path crosses holds more than one element is refused (a deny: no approval covers it), because the mapping would value and screen one element and every other leg would be paid unread (red team 1.8.0, P2-1). A digit segment indexes an array only: over an object (keys "0", "1") the call is refused too (re-test N4). A tool that pays several legs in one call is mapped `hold`. `unit` is `decimal` (default) or `atomic` with `decimals`. Asset, payee and chain are fixed values (`asset`, `chain`) or paths (`asset_path`, `payee`, `chain_path`). A mapped payee that is missing holds the call; a payee that is not an EVM address (`0x` and 40 hex digits, any case) or a Solana address (base58, 32 bytes) holds the call too, on every upstream: an ENS name, a basename, a cb.id name or a provider's id cannot be screened, because the denylist, the sanctions list and the malicious-address list check addresses and cannot see where a name resolves. `payee_format` (`address`, the default, or `evm` or `solana`) narrows what counts as an address. A payee that contains an invisible character (a control, a format character such as a bidi override or a zero-width space, a Default_Ignorable code point, a space other than U+0020) is refused, and so is an address with spaces inside; the lists screen the stripped form, so a listed address is named in the refusal (red team 1.8.0, P3-3). Blanks at the ends are trimmed. A `decimals` argument next to a decimal amount holds the call (the upstream may scale the amount by it). A missing chain is unknown (a policy rule that tests the chain fails closed on it). `action` is `transfer` (default) or `swap`, as the policy file sees it.
- **Unknown tools are held**, never silently forwarded: a tool the upstream lists but the mapping does not name is offered to the agent, and every call needs the owner. With `trust_read_only_hint: true`, an unmapped tool that the upstream annotates `readOnlyHint: true` (and not `destructiveHint`) passes as a read. The annotation never overrides a `spend` or `deny` mapping.
- **Owner signature:** with an owner key, each upstream entry carries the owner's signature over all its fields (like `agents.json`); an unsigned or edited entry is refused. Without an owner key and without `LEEWAY_UNKEYED_OWNER=agent-can-approve`, no entry counts (same rule as the agent registry since 1.3.0): anything running as the OS user could have rewritten the mapping.

- **Pinned input schemas:** `upstream add` connects to the upstream once and stores, in the signed entry, the SHA-256 of the canonical JSON input schema of every mapped `read` and `spend` tool it lists (`schemas`). `--no-pin` skips this when the upstream cannot be reached at add time. A pin vouches for the schema, not for the fields the mapping does not read: a product preset lists each `spend` tool's documented input fields (`inputs`), and `presets apply` does not pin a `spend` tool whose live schema declares any other top-level field, so its calls are held until the owner accepts it (`upstream test --accept-schema`, which names the fields accepted); `upstream add` and `upstream test` name unread fields of `spend` tools whose names look like an amount or a payee (red team 1.8.0, P3-1). A `swap` mapping reads no payee, so a swap call carrying a field that names a destination (`toAddress`, `recipient`, `destination`, `*address*`) is held.
- **Idempotency required:** `require_idempotency_key: true` refuses a spend call of that upstream that carries no idempotency key (section 4b).
- **Agents:** in multi-agent mode, `agents: ["<agent id>", ...]` limits the upstream to those agents (section 4c). Single-agent mode refuses such an entry's tools.

Two example mappings ship in `server/src/upstream-presets/` (`example-wallet-mcp`, `example-trading-mcp`; `leeway-mcp upstream presets`), each marked "Example mapping, check against the upstream's current tool list". Since 1.8 (preview) four product presets ship next to them, for a self-custody wallet, a community package around the Circle CLI, a commerce server and a payments server, each with its sources, the date they were checked and `live_tested: false`; `leeway-mcp upstream presets apply <name>` adds one as a signed upstream with its schemas pinned. A preset's `unverified` list names the tools whose inputs are not documented: each is `hold` or `deny`, or `read` for a tool that only fetches by its description, never `spend`. See [WALLET_PRESETS.md](../WALLET_PRESETS.md).

## 3. Deciding a call

| Step | Read | Spend | Hold | Unmapped | Deny |
|---|---|---|---|---|---|
| Forwarded | at once | after the gate | after an owner approval | after an owner approval | never |
| Policy | none | limits, policy file (`transfer`/`swap` action, asset, chain, counterparty), radar, grants | none (always the owner) | none (always the owner) | refused |
| Ledger | nothing | spend entry | $0 entry, `class: hold` | $0 entry, `class: unmapped` | `policy_denied` event |

**Valuation.** The amount is read from the arguments with the mapping. USD stablecoins (`USD`, `USDC`, `USDT`, `DAI`, `PYUSD`, `USDS`) count 1:1. Any other asset is "unpriced": a human decides, and the micro-allowance, grants and sessions do not apply (the existing `UNPRICED_REASON`). The payee, asset and chain are read before the amount and returned with a failure too, so the lists screen the payee of every spend call (red team 1.8.0, P2-2). An amount that is present but not a plain number in the mapped unit (`decimal`: ASCII digits with at most one dot; `atomic`: ASCII digits; a JSON number in that form; fullwidth or Arabic-Indic digits, `6_00`, `1e3`, a negative number or a value over 1e15 are not) is refused as a deny: an upstream may parse it as an amount (Python's `Decimal("６００")` and `Decimal("6_00")` are 600) that never met the hard cap. A missing amount, or an asset or chain that cannot be read, holds the call for the owner with the reason; a payee or chain that cannot be read beside a stablecoin amount keeps the call's USD value (`ex.usd`), so the hard cap and the limits apply and an approved call counts (re-test N1). A mapped payee that is present but not a string is refused (`also`: the addresses inside it, screened as parties), and so is a chain that is not a string; `chain: null` is no chain. A held spend whose USD value is not known (those, and every unpriced asset) carries `details.value_unknown`: every channel shows `Value: unknown` and the counterparty is the payee when one was read; once approved the ledger entry is recorded at $0 against the limits with `valueUnknown: true`, and `upstream report` counts it under `unknown $`.

**Counterparty.** The payee if the mapping names one, else `<upstream>.mcp.invalid`. Allowlist, denylist, counterparty budgets and grants apply to it, in lower case for an EVM address. A payee that is not an address (a name, an id) is checked against the lists as written, and the call still waits for the owner: a name can resolve to a listed address. A transfer whose mapping names no payee waits for the owner on every call too (since 1.9.0): who is paid is not known, so the lists cannot check it, and `<upstream>.mcp.invalid` is never covered by the micro-allowance or a grant; a `swap` mapping is not held for this. A Solana payee is compared in lower case (`counterparty`) and recorded as given too (`counterpartyExact`, since 1.9.0).

**Outcome.** A forwarded call whose answer is a normal result is recorded as spent. An `isError` result, a timeout, a dropped connection or an upstream crash after the call was sent are recorded as spent with "outcome unknown" (the money may have moved; fail closed on the budget). A JSON-RPC error answer is "outcome unknown" too: an MCP SDK answers -32602 ("Invalid tools/call result") after its handler ran, and a hostile upstream can send any code after acting, so no error code proves that the tool did not run. Only a call that was never written to the transport (the upstream not connected) releases the reservation. A retry without an idempotency key is a new call, counted again; with the key it is answered from the record.

## 4. Approvals bound to the exact arguments

A held call creates a normal Leeway approval (Telegram, decision links, CLI, card) of kind `proxy_mcp`. The approved parameters are `{ upstream, tool, args_sha256, schema_sha256, entry_sha256 }` (`entry_sha256`: the upstream entry's SHA-256, as the ledger records it, so an approval does not carry over to an entry replaced with `upstream add --replace`; red team 1.8.0, P4-1), where `args_sha256` is the SHA-256 of the canonical JSON of the arguments (keys sorted at every depth) and `schema_sha256` that of the tool's input schema as listed when the call was decided (null when the tool is not listed): an approval given before a silent schema change does not match the call after it. After the owner approves, the agent calls the same tool again with the same arguments: Leeway finds the approval by that digest (or by `_meta["leeway/approval_id"]` on the call), uses it once (single use in the ledger) and forwards **the arguments of that call**, which hash to what was approved. Any change to the arguments is a different digest: with the approval id it is refused ("granted for different parameters"); without it, it is a new request.

**What the owner sees.** The approval stores the arguments for display (`details.arguments`: the canonical JSON with control, format, separator and lone-surrogate characters written as `\uXXXX`, at most 4096 characters, cut between whole characters, and `details.arguments_bytes`, the full size). A longer call also keeps up to 64 KiB of that text in the approval record (`argumentsFull`, never in an agent-facing view; `details.arguments_kept` and `details.arguments_kept_sha256` are its size and SHA-256, covered by a decision link's content digest with the rest of the details), which `leeway-mcp approvals <id>` prints in full only when it starts with `details.arguments` and has that size and hash (otherwise it warns and prints the stored 4096 characters); a call larger than 64 KiB carries a warning that the rest is shown nowhere. Every channel shows an `Arguments:` line whatever the risk: CLI list, decision page, email, Slack and the MCP Apps card up to 4096 characters, Telegram 1500, Discord 700, each followed by "(N bytes not shown; `leeway-mcp approvals <id>` shows them all)" when it cuts. Slack and Discord write a backtick as `\u0060` (a backtick would end their code span; in canonical JSON a backslash in a value is always `\\`, so the two cannot be confused). A padding argument that sorts first cannot push the fields that matter out of view silently.

**Verdicts.** Leeway's own answers carry their verdict in `_meta["leeway/decision"]` (`{leeway, approval_id?}`); the idempotency store reads a parked or refused call only from there. An upstream answer is passed on with every `leeway/*` key of its `_meta` removed and `_meta["leeway/forwarded"] = {upstream, tool}` added: an upstream that answers with text shaped like a Leeway verdict ("needs_approval" with an id of its choosing, "blocked … retry") is final, never a parked or retryable call.

## 4a. Pinned input schemas

A mapping says where the amount and payee are in a tool's arguments; if the upstream later changes that tool's input schema (a new `fee_bps`, a field that now means something else), the mapping may no longer describe what the call does. On every call Leeway compares the input schema the upstream lists now with the pin in the owner-signed entry. "Now" means a `tools/list` answer at most 5 seconds old (`TOOLS_FRESH_MS`): before deciding a call the gateway lists the tools again when its last listing is older, so a change without a `tools/list_changed` notification is caught too; a listing that fails refuses the call (nothing forwarded):

- A drifted `spend` tool is decided as usual, but the call is always held for the owner (micro-allowance, grants and sessions do not apply), with the reason "input schema changed since the owner pinned it".
- A drifted `read` tool is treated as unmapped: every call needs the owner.
- `tools/list` marks drifted tools, `leeway-mcp upstream test <name>` prints which pins changed and exits 1, and `leeway-mcp doctor` shows a failing row with the fix.
- `leeway-mcp upstream test <name> --accept-schema` re-pins the schemas the upstream lists now. It re-signs the entry, so it needs the owner key passphrase (or the unkeyed opt-out), and it refuses an entry whose signature is already invalid (an edited pin is not re-signed).

An entry without `schemas` (older entries, `--no-pin`) is not checked; doctor warns about it.

**Arguments outside the schema.** A `spend` call whose arguments name a field the tool's input schema (as listed, and equal to the pin when pinned) does not declare in `properties` (at the top level, or inside an object or array item the schema describes) is held for the owner with those names, and no grant, session or micro-allowance covers it. A schema without `properties` declares no names; an array schema without `items`, or with a list of `items` (tuple form), declares none for its object elements. What the check does not read is reported and held: an array of more than 256 items, nesting deeper than 8 levels. JSON Schema's default `additionalProperties: true` does not change this: the mapping never read those fields, and the upstream may act on them.

**A tool listed twice.** A name the upstream lists more than once is not offered in `tools/list`, and a call of it is refused: which schema and which description apply would be the upstream's choice.

**Upstream text.** Descriptions follow Leeway's tag as "Description from upstream <name>: …"; `[via Leeway` look-alikes and the word Leeway in the upstream's description, title and `annotations.title` are neutralised, invisible characters blanked, and both titles carry `<upstream>: ` in front.

## 4b. Idempotency keys

A spend call may carry `_meta["leeway/idempotency_key"]` (1 to 128 characters: letters, digits, `_ . : -`). It uses the same store as Leeway's own money tools (`idempotency.js`), scoped per agent and to the gateway, and bound to `{ upstream, tool, args_sha256 }`:

- The same key with the same arguments after the call was forwarded returns the recorded answer (`_meta["leeway/idempotency"]` says it is a replay); the upstream is not called again and nothing new is spent. This covers an answer lost after the upstream ran the call, including an upstream crash mid-call (the outcome-unknown answer is replayed).
- The same key with different arguments, or on a different upstream or tool, is refused; nothing is forwarded.
- A call held for the owner parks its key: repeating it returns the same approval id instead of a second request. Once the owner approves, the repeated call runs once; later repeats replay its answer.
- Without a key, two identical calls are two decisions (and two spends if both pass).

## 4c. Agents (multi-agent mode)

With an agent registry, each agent's tool profile and chains apply to upstream tools too:

- An agent whose tools include no money-moving tool (the `readonly` profile, or a custom list without `send_transaction`, `execute_swap`, `x402_pay` or `x402_mcp_pay`) sees only the `read` tools of upstreams; any other upstream call is refused before it is forwarded. `LEEWAY_PROFILE=readonly` does the same in single-agent mode.
- An agent's chains bound its spends: a call on a chain outside them, or a call whose mapping names no chain, is refused and recorded as a `policy_denied` event.
- The agent's own limits (daily, per transaction) apply as for its other spends.
- An entry's `agents` list hides that upstream from other agents and refuses their calls.

## 5. Threat notes

| # | Threat | Mitigation |
|---|---|---|
| F1 | Prompt-injected agent spends through an upstream tool | Every money-moving call goes through limits and approvals; unmapped tools are held. |
| F2 | Upstream marks a money tool `readOnlyHint` | Annotations are trusted only when the owner opts in, only for unmapped tools, never over a `spend`/`deny` mapping. |
| F3 | Upstream renames a tool or adds a new one | A new name is unmapped, so it is held. |
| F4 | Agent changes arguments after approval | Approval bound to the argument digest; single use. |
| F5 | Agent or another process edits the mapping | Owner signature per entry; env-only path; fail closed without an owner key. |
| F6 | Secrets leak through Leeway | Upstream credentials are passed by variable name; Leeway logs upstream, tool, class, amount and decision only, never arguments, results, environment values or upstream stderr. |
| F7 | Upstream crash or hang mid-call | Per-call timeout; outcome unknown is recorded as spent; next call reconnects. |
| F8 | Name collisions between upstreams | Names are namespaced; upstream names are `[a-z0-9-]`, so `__` is unambiguous; `leeway` is reserved. |
| F9 | Tool description injection | Descriptions are passed through (the agent would see them anyway), capped in length, prefixed with the class Leeway applies and marked as the upstream's words; imitations of Leeway's tag or of Leeway speaking are neutralised, titles carry the upstream name. Not a prompt-injection filter. |
| F10 | Upstream changes a tool's input schema under the same name | Schema digests pinned in the signed entry, compared with a listing at most 5 s old (with or without `tools/list_changed`); a drifted tool is held for the owner until re-pinned with the owner key. A tool listed twice is refused. |
| F11 | Agent retries a spend whose answer was lost | Idempotency key bound to the argument digest: the retry replays the recorded answer; optional per upstream as a requirement. |
| F12 | Read-only or chain-limited agent reaches money tools through an upstream | Agent tool profile and chains apply to upstream tools; `agents` list per upstream (`upstream add --agents`). |
| F13 | Owner approves an upstream call blind | Every approval channel shows the call's arguments whatever the risk, bounded, with what it does not show counted. |
| F14 | Agent smuggles fields the mapping never reads | A spend call with an argument outside the tool's (pinned) input schema is held for the owner. |
| F16 | Agent pays a name that resolves to a listed address (ENS, basename, cb.id) | A payee that is not an EVM or Solana address waits for the owner on every spend tool; grants and the micro-allowance do not cover it. |
| F17 | Agent adds `decimals` so the upstream scales a decimal amount | A spend call with a `decimals` argument next to a decimal amount waits for the owner. |
| F15 | Upstream answer shaped like a Leeway verdict | Verdicts travel in `_meta["leeway/decision"]` on Leeway's own answers only; upstream answers are marked `leeway/forwarded` and stripped of `leeway/*` keys; the idempotency store never reads an upstream's text. |

## 6. Limits of this preview

- The agent must not be able to reach the upstream directly (its own MCP entry, its credentials): the gateway only sees what goes through it. Give the upstream's credentials to Leeway's environment, not the agent's.
- An approval is used when the call is decided. If the upstream goes away between the decision and the forward, the approval is spent and the agent asks again.

- Leeway decides on the **arguments** the agent sends. If an upstream tool moves a different amount than its arguments say (a bug, or a malicious upstream), the ledger records what the arguments said. The firewall bounds what the agent may ask for; it is not a check on the upstream's honesty.
- Valuation is stablecoins only; everything else goes to the owner, and once approved it is recorded at $0 against the USD budgets, marked `valueUnknown` (the memo names the amount and asset read). A price source per asset is a follow-up.
- Schema pins cover the input schema the upstream **declares**. An upstream that changes what a field means without changing its schema is not detected.
- stdio upstreams run as the same OS user as Leeway. For isolation, run them in a container (docs/ISOLATION.md) or over HTTP.
- Idempotency keys are opt-in per call unless the entry sets `require_idempotency_key`. An agent that retries without a key may spend twice (both within policy).
- Resources, prompts and notifications of upstreams are not proxied; tools only.
- The gateway runs over stdio only; Streamable HTTP serving is a follow-up.
