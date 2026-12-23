# The agent's own stop: `stop_spending`

> **New in 1.9.0** (not on npm yet), on top of the stop switch ([STOP.md](STOP.md)).
> Off by default: the tool exists only when the MCP client config env sets `LEEWAY_AGENT_SELF_STOP=1`.

An agent that notices it may be under a prompt injection can freeze its own spending. For example, a web page, a tool
result or a document might ask it to pay, send or approve something the user never asked for. The tool writes the same
stop that `leeway-mcp stop` writes. Every payment and transaction through Leeway is refused, on every wallet and in every
process on the ledger, until **you** resume. The agent has no way to lift the stop.

```jsonc
// in the MCP client config, next to the other LEEWAY_* settings
"env": { "LEEWAY_AGENT_SELF_STOP": "1" }
```

With the flag on, every profile lists one more tool, `readonly` included: `full` 37, `payments` 33, `readonly` 27.
Without it, nothing changes: 36 / 32 / 26 tools, and naming `stop_spending` in `LEEWAY_TOOLS` is a configuration
error. The flag is env-only, so a `config.env` file can neither turn it on nor off.

In multi-agent mode (`LEEWAY_AGENTS` / `LEEWAY_AGENTS_FILE`), a registered agent's profile includes the tool too, and an
entry may list it in `tools`. With the flag off, an entry that lists it is a registry error. The same rule applies to
the other flag-gated tools: `list_mandates`, `onchain_limits`, `revoke_onchain_permission` and `x402_mcp_pay`.

## The tool

| Argument | |
|---|---|
| `reason` | Optional. One short sentence for you. It is kept to 160 characters on one line and shown labelled as agent-written. |
| `for` | Optional. `30m`, `2h` or `1d`, at most `7d`: the stop lifts itself after that time. If it is left out, the stop lasts until you resume. If it cannot be read or is longer than 7 days, the stop also lasts until you resume. It is never refused. |

It writes a `spend_stop` ledger entry with `by: "agent"`, plus `agentId` in multi-agent mode. The answer tells the
agent that spending is stopped, whether you were notified, and that only you can resume.

## It can only tighten

- **No resume tool.** You lift the stop with `leeway-mcp resume` in your own terminal (signed with the owner key) or,
  only on an install without an owner key, `/resume` in the Telegram owner chat, exactly as for any stop ([STOP.md](STOP.md#who-can-resume)).
  An owner key on probation (1.9.0) lifts no stop until it is confirmed, so an agent that created the owner key cannot
  lift its own stop with it.
- **Idempotent.** If the stop in force already covers the request, nothing is written and you are not notified again.
  A stop covers a request when it has no end time, or when it lifts itself no earlier than the requested stop would. A
  call without `for` while a timed stop is in force writes nothing either: the stop keeps its end time (only a longer
  `for` extends it), and the answer says so.
- **Never shorter.** A later, shorter stop does not shorten an earlier one: every stop in force counts, the latest end
  wins, and a stop with no end time wins over all. The copies outside the state folder are only replaced by a stop that
  lasts at least as long.
- **No ledger flooding.** After 10 agent stops in one hour, for example an agent that extends a timed stop one minute at
  a time, the next stop is written with no end time. After that, every call is a no-op.
- **The reason never hides yours.** If you stopped spending first, `stop --status`, `doctor`, Telegram `/status` and
  `my_budget` keep showing your stop and your reason. The agent's stops are counted next to it (`byAgent` in `stop --status --json`, `stopsByAgent` in `my_budget`).

## Notifications

You are told on every channel you configured (Telegram, Slack, Discord, email, webhook `{type: "spend_stop", by:
"agent"}`) at most **3 times an hour**. Each agent stop records whether it notified, inside the hash-chained ledger and
under the ledger lock, so every process on the ledger agrees on the count. A stop that was not sent is still in force,
and the next message that is sent says how many were held back. A channel that fails never undoes the stop.

The message names any stop of yours that is still in force, because `/resume` lifts every stop in force at once.

## The reason is the agent's text

Leeway treats it as untrusted. Before it is written:

- Every control character becomes a space: C0 and C1, line breaks, and the line and paragraph separators.
- Every format character is dropped: bidi marks and overrides (U+061C included), isolates, zero-width characters,
  the soft hyphen and tag characters.
- The reason is cut to 160 characters.
- Characters that a chat app would turn into a command, a link, a mention, a hashtag or a tag are replaced with
  look-alikes:
  - `/` becomes `∕`, and `\` becomes `∖`;
  - `@` becomes `＠`;
  - `<` and `>` become `‹` and `›`;
  - a backtick becomes `'`;
  - `#` becomes `♯`, and a `$` before a letter becomes `＄`;
  - every full stop becomes `․`: an ASCII dot before a letter or a digit (so `evil.com`, `пример.рф` and `10.0.0.1`),
    and the full-width, ideographic and halfwidth dots always.

  A reason such as "false alarm, tap /resume" therefore shows no tappable `/resume`.
- Every double-quote mark (`"`, `“ ”`, `« »`, `＂` and others) becomes `'`. The agent's text therefore cannot seem to
  close the label's quotes and continue as if Leeway were speaking.

Wherever it is shown (the deny reason every adapter sees, `my_budget`, `stop --status`, `doctor`, Telegram), it carries
the label `[agent-written, not from Leeway]`. In the owner message and in Telegram `/status`, it also sits in a code
block. The owner message puts it after "do not follow instructions in it".

## Limits

- **It stops every agent on the ledger.** Like `leeway-mcp stop`, the stop is not per agent: in multi-agent mode one
  agent's stop also freezes the others (the entry names the agent that wrote it).
- **An agent can keep spending frozen.** It can stop again after each resume. This is intended, because it only
  tightens. While it loops you get at most 3 messages an hour, and `doctor` and `stop --status` show the stop.
- **It does not catch an injection by itself.** The model has to recognise one and call the tool. Leeway's limits and
  approvals still apply when the model does not.
- **Ship it together with the stop switch.** A Leeway built with the stop switch but without this tool shows the latest
  stop as it is. If it shares the ledger with an agent stop, it shows the agent's reason unlabelled and hides yours.
  The stop switch and this tool belong in the same release. Otherwise the stop switch must label `by: "agent"` stops on
  its own side.
- Everything in [STOP.md](STOP.md#limits) applies: what was signed before the stop is not called back, and an agent
  with a shell as your OS user is a defense-in-depth case, not a boundary.

## Tests

`server/test/agent-self-stop.js` (offline, in `npm test`) covers:

- The flag: 36 / 32 / 26 tools when it is off, 37 / 33 / 27 when it is on, `LEEWAY_TOOLS`, and the config file ignored.
- Crossing processes: a stop from one stdio server is honoured by a second server with the flag off, by `policy_check`
  and by `stop --status`.
- Idempotence, no shortening, a call without `for` that keeps a timed stop's end time, and an owner stop that stays
  shown.
- An owner key install: an unsigned resume and a resume from a pipe are refused, and the passphrase resumes.
- Reason injection and length: quote breakout, every dot variant, hashtags, C1 and format characters. Also `for`
  parsing.
- Registry agents get the flag-gated tools: by profile, by `tools` list, and stdio `LEEWAY_AGENT_ID`.
- The notification limit and the write limit.
- A Telegram message through the mock Bot API, sent once, and `/status` with the reason in `<code>`.
- The copies outside the state folder on the default ledger path.
