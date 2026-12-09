# OpenTelemetry export (1.2.0, opt-in)

Leeway can send its decisions to **your own** OpenTelemetry collector as OTLP/HTTP JSON spans and a few counters, so a
team that already traces its agents sees each `allow`, `needs_approval`, `deny` and payment next to the agent's own
spans.

- **Off by default.** The server sends no telemetry to anyone. Nothing is exported unless the owner sets
  `LEEWAY_OTEL_ENDPOINT` in the server's environment.
- **No default endpoint, no Leeway collector.** Leeway runs no collector and receives nothing. The spans go only to the
  URL you set.
- **Environment only.** Every `LEEWAY_OTEL_*` setting is read from the server's environment (the MCP client config
  `env`, the systemd unit, `docker run -e`). A `config.env` file, trusted or not, cannot turn the export on, point it at
  another collector, add memo text or change the collector credentials: those keys are ignored and `doctor` lists them
  under "config file keys". The standard `OTEL_*` variables are ignored too, so a machine-wide
  `OTEL_EXPORTER_OTLP_ENDPOINT` does not start exporting spend data.
- **Only server processes export:** stdio, `http`, `proxy` (Firewall) and `decisions`. CLI commands and `doctor` never do.
- **No new dependency.** A small OTLP/HTTP JSON encoder in [`server/src/otel.js`](../server/src/otel.js) (spans and
  cumulative sums over `node:http` / `node:https`). The OpenTelemetry SDK is not pulled in.

## Turn it on

```jsonc
// MCP client config (Claude Desktop, Cursor, ...): the "env" of the leeway server
"env": {
  "LEEWAY_OTEL_ENDPOINT": "http://127.0.0.1:4318"
}
```

Restart the server. The start-up line ends with `otel → http://127.0.0.1:4318`, and `doctor` shows an `otel export` row.
The endpoint is always shown as scheme and host only, with `(path set)` when it has a path: some hosted collectors put
a token in the path, so the path is never printed, written to `otel-status.json` or shown by `doctor`.

| Setting | Default | What it does |
|---|---|---|
| `LEEWAY_OTEL_ENDPOINT` | (unset: off) | The collector's OTLP/HTTP base URL. Leeway posts to `<base>/v1/traces` and `<base>/v1/metrics` (a URL that already ends in `/v1/traces` is taken as the same base). `http` or `https`; no credentials, query string or fragment in the URL. A token-like path segment (16+ characters mixing letters and digits) is refused over plain `http` to a host other than this machine |
| `LEEWAY_OTEL_HEADERS` | (empty) | Headers for the collector, like `OTEL_EXPORTER_OTLP_HEADERS`: `key=value` pairs, comma separated, values percent-decoded (`Authorization=Basic%20abc...`; a comma inside a value is written `%2C`). At most 16. A bad entry is reported by its position, never by its text. Refused over plain `http` to a host other than this machine, so a collector token never crosses the network in clear text. `doctor` shows the header names, never the values |
| `LEEWAY_OTEL_INCLUDE_MEMO` | off | `1` adds the ledger memo text (scrubbed, at most 200 characters) to spend spans. Off by default because the memo is free text |
| `LEEWAY_OTEL_SERVICE_NAME` | `leeway-mcp` | `service.name` of the resource, for example one per agent host |
| `LEEWAY_OTEL_TIMEOUT_MS` | `3000` | Timeout of one export request, 100 to 30000 |

A setting Leeway cannot use (a bad URL, a header it refuses) keeps the export off, logs one line at start-up and shows
as `✗ otel export` in `doctor`. The server still starts: telemetry never stops the guard.

Plain `http` to another host is allowed without headers (a collector on a private network, `http://otel-collector:4318`
in a compose file), with a `doctor` warning: the attributes below then cross that network unencrypted.

## What is exported

### Spans

**One span per MCP tool call**, named `tools/call <tool>`, kind `SERVER`. When the MCP request carries a W3C trace
context in `params._meta` (`traceparent`, `tracestate`, the propagation the OpenTelemetry MCP semantic conventions
describe) the span is a child of the agent's span in the agent's trace. Over Streamable HTTP the request's `traceparent`
header is used when `_meta` has none. Without either, the span starts a new trace (`leeway.trace.parent` = `root`).
The `tracestate` the agent sends is kept only when it follows the W3C grammar and the scrubber below would not change it
(no URL, token or long run in it); otherwise the span is exported without one.
Every span is exported: Leeway has no sampler and ignores the sampled flag, so let the collector sample if you need to.

**One span per ledger entry written outside a tool call**, named `leeway.ledger <kind>`, kind `INTERNAL`: spends and
refusals of the Leeway Firewall, an owner's decision (`approval_decided`), and so on (kinds `spend`, `policy_denied`,
`approval_requested`, `approval_decided`, `mandate_used`). Entries written during a tool call are events
(`leeway.ledger.append`) on that call's span instead.

### Attributes

| Attribute | Type | On | Value |
|---|---|---|---|
| `mcp.method.name` | string | tool spans | `tools/call` |
| `gen_ai.operation.name` | string | tool spans | `execute_tool` |
| `gen_ai.tool.name`, `leeway.tool` | string | tool spans, events | The MCP tool (`x402_pay`, `send_transaction`, `policy_check`, ...). On ledger spans and events: the ledger's tool (`tx`, `swap`, `x402`, `mpp`) |
| `leeway.outcome` | string | tool spans | `allowed`, `parked`, `denied`, `paid` (also an `authorized` paid MCP payment, `x402_mcp_pay`), `proposed`, `failed`, `error` or `ok` (a tool without a decision) |
| `leeway.decision` | string | tool spans | The policy decision: `allow`, `needs_approval` or `deny` (a call refused after the policy allowed it, by the simulation for example, is `outcome` `denied` with `decision` `allow` and a `reason_code`) |
| `leeway.dry_run` | bool | tool spans | `true` for `policy_check`, `policy_explain`, `simulate_tx`, `equity_policy_check` and `swap_quote`: nothing was signed |
| `leeway.action` | string | spans, events | The policy action type (`transfer`, `contract_call`, `swap`, `x402`, ...) |
| `leeway.chain` | string | spans, events | The chain name (`base`, `base-sepolia`, ...) |
| `leeway.amount_usd` | double | spans, events | The amount in USD the policy weighed (for a spend, the amount recorded in the ledger) |
| `leeway.counterparty` | string | spans, events | **The counterparty: a 0x address (lower case) or a host** (an x402 merchant's host, never its URL path or query). See below |
| `leeway.rules` | string[] | spans, events | Names of the policy-file rules that matched |
| `leeway.reasons` | string[] | spans, events | The decision's reasons, scrubbed (see below), at most 8 of at most 200 characters |
| `leeway.reason_code` | string | tool spans | A code the reason starts with, when it has one (`DO_NOT_SIGN`, `SIMULATION_UNAVAILABLE`, `WILL_REVERT`, ...) |
| `leeway.approval.id` | string | spans, events | The approval request id (parked calls, spends made with an approval, `approval_status`) |
| `leeway.approval.status` | string | `approval_status` | `pending`, `approved`, `denied`, `expired`, ... |
| `leeway.approval.decision` | string | ledger spans | `approve` or `deny` (an owner decision; who decided is not exported) |
| `leeway.agent.id` | string | spans, events | The agent id (multi-agent mode, or the `LEEWAY_AGENT_ID` label) |
| `leeway.duration_ms` | double | tool spans | Wall time of the tool call |
| `leeway.policy.duration_ms`, `leeway.policy.evaluations` | double, int | tool spans | Time spent in, and number of, policy evaluations during the call |
| `leeway.ledger.seq` | int | spans, events | Sequence number of the (last) ledger entry the call wrote; check it with `leeway-mcp ledger verify` |
| `leeway.ledger.kind` | string | ledger spans, events | `spend`, `policy_denied`, `approval_requested`, `approval_decided`, `mandate_used`, ... |
| `leeway.ledger.memo` | string | spend spans, events | **Only with `LEEWAY_OTEL_INCLUDE_MEMO=1`**: the ledger memo, scrubbed |
| `leeway.idempotency.replayed` | bool | tool spans | `true` when the answer is the recorded outcome of an earlier call with the same idempotency key |
| `leeway.trace.parent` | string | tool spans | `mcp_meta`, `http_header` or `root`: where the parent context came from |

A tool call that fails has span status `ERROR` with the scrubbed error message. The resource carries `service.name`,
`service.version` and `telemetry.sdk.*` (`leeway-mcp`).

### Counters (cumulative sums, every 30 s and at exit)

| Metric | Attributes | What it counts |
|---|---|---|
| `leeway.tool.calls` | `tool`, `outcome` | MCP tool calls |
| `leeway.decisions` | `tool`, `decision` | Policy decisions |
| `leeway.spend.usd` | `tool` (ledger tool), `chain` | USD recorded in the ledger by this process |
| `leeway.otel.spans.dropped` | | Spans dropped because the export queue was full |
| `leeway.otel.export.errors` | | Failed export requests |

### What is never exported

Private keys, signatures, raw calldata, signed transactions or payment authorizations, Telegram, Slack or other channel
tokens, decision-link secrets or links, the owner or approver identity behind a decision, full URLs (paths and query
strings: a host only), tool arguments or results as such, and memo text unless `LEEWAY_OTEL_INCLUDE_MEMO=1`.

The attributes are built from a whitelist (nothing is copied from a tool's arguments or result wholesale), and every
string passes a scrubber on top: control characters are removed; URLs, with or without a scheme, become their host;
every query value is redacted; hex runs of 16 bytes or more (keys, also typo'd or split, signatures, calldata, hashes;
a `0x` address is kept) are cut out, and so are runs of 40+ token characters that mix upper case, lower case and digits
(base64 or base58 secrets, payment headers), JSON web tokens and `payload.mac` tokens; bot tokens, `Authorization` and
`Bearer` values and `token`, `secret`, `password`, `api-key`, `sig`, `signature`, `code`, `auth` values are redacted.
Secrets are replaced before anything is cut, and the scrubber reads at most 16 KB of one string. A counterparty that is
neither a `0x` address nor a host is exported as `[other]`. Free words cannot be told from a seed phrase, so the
whitelist, not the scrubber, is what keeps one out: no exported field carries free text from a key or wallet file. `test/otel.js` greps every exported byte for the test's
key, Telegram token, decision-link secret, URL path and query, collector token and memo.

**Counterparty addresses and hosts are exported**, with amounts, chains and reasons. That is the point of the feature
(which merchant, which recipient, how much), and it is business data: whoever runs or can read your collector and its
backends sees whom your agents pay. Choose the collector, its retention and its access like you would for your ledger
exports.

## Never slows down or breaks a decision

- The tool call returns first. The span is finished in a later turn of the event loop and put in a queue; a timer sends
  the queue every second in batches of up to 256 spans, one request at a time, back to back while a backlog remains (up
  to 8 batches, 2048 spans, per second).
- The queue holds 2048 spans in two classes. **Payments, approvals, refusals and failures come first:** a span with
  ledger events, an outcome `paid`, `parked`, `denied`, `proposed`, `failed` or `error`, and every ledger span. Dry
  runs and plain reads are low priority. When the queue is full, a high-priority span evicts the oldest low-priority
  one, so an agent flooding cheap calls cannot push its own payments out of your traces; a high-priority span is dropped
  only when the whole queue is high priority. High-priority spans are sent first. Drops are counted per class
  (`leeway.otel.spans.dropped`, attribute `class`: `high` or `low`) and shown in `doctor`.
- Each request has a timeout (`LEEWAY_OTEL_TIMEOUT_MS`, 3 s by default) that covers name resolution. The collector's
  name is resolved through c-ares (`dns.promises`, not the thread pool the ledger uses) and cached for a minute. No
  redirect is followed, no keep-alive socket is kept, and the request is settled on the answer's status line: the
  response is closed at once, so a collector that streams a body costs nothing.
- No retries: a batch that fails (timeout, refused connection, a non-2xx answer) is dropped and counted, and the
  exporter waits 1 s before the next request, doubling up to 60 s while the collector keeps failing.
- Every exporter error is swallowed. A decision never waits for, or fails because of, the collector. `test/otel.js`
  measures decision latency with a collector that never answers and with one that is down.

`doctor` shows the export:

```
  ✓ otel export          → http://127.0.0.1:4318 (OTLP/HTTP JSON) · memo text excluded · timeout 3000 ms · server pid 4242 at 2026-12-07T10:00:05.000Z: 120 span(s) sent, 0 queued, 0 dropped (queue full), 0 lost in 0 export error(s)
  ! otel export          → http://127.0.0.1:4318 ... · 0 span(s) sent, 2048 queued, 710 dropped (queue full: 0 payment, approval or refusal span(s), 710 read or dry-run span(s)), 0 lost in 0 export error(s)
  ! otel export          → http://127.0.0.1:4318 ... · 0 span(s) sent, 151 queued, 0 dropped (queue full), 256 lost in 1 export error(s) · last error timeout after 3000 ms at ...
```

The counters come from the status file the server writes next to the ledger (`otel-status.json`, mode 600, at most
every 5 s and after an error): `doctor` runs in a process of its own. With several servers sharing one state folder the
file shows the last one that wrote it.

## Join the agent's trace

An MCP client that follows the MCP semantic conventions puts the trace context in `params._meta`:

```json
{ "method": "tools/call", "params": { "name": "x402_pay", "arguments": { "url": "https://api.example.com/report" },
  "_meta": { "traceparent": "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" } } }
```

With Leeway's framework adapters, give the guard a `traceContext` function. It is read once per call, and only the
`traceparent` and `tracestate` values are sent:

```js
import { propagation, context } from '@opentelemetry/api';
import { connectLeeway, createLeewayGuard } from 'leeway-mcp/adapters';

const guard = createLeewayGuard({
  client: await connectLeeway(),
  traceContext: () => { const carrier = {}; propagation.inject(context.active(), carrier); return carrier; },
});
```

The adapter does not import `@opentelemetry/api`; your process does.

## Example collector

`otelcol-config.yaml` for the OpenTelemetry Collector (contrib distribution, for the `prometheus` exporter):

```yaml
receivers:
  otlp:
    protocols:
      http:
        endpoint: 127.0.0.1:4318   # LEEWAY_OTEL_ENDPOINT=http://127.0.0.1:4318

processors:
  batch: {}

exporters:
  otlp/jaeger:                     # traces to Jaeger (or Grafana Tempo) over OTLP gRPC
    endpoint: jaeger:4317
    tls:
      insecure: true
  prometheus:                      # counters for Prometheus to scrape (Grafana dashboards)
    endpoint: 0.0.0.0:8889

service:
  pipelines:
    traces:
      receivers: [otlp]
      processors: [batch]
      exporters: [otlp/jaeger]
    metrics:
      receivers: [otlp]
      processors: [batch]
      exporters: [prometheus]
```

**Jaeger.** Jaeger accepts OTLP itself (port 4318), so for a quick look you can set `LEEWAY_OTEL_ENDPOINT` to Jaeger
directly and open its UI (port 16686, service `leeway-mcp`). Jaeger takes traces only: the counters' `/v1/metrics`
requests then fail, are counted as export errors and show in `doctor`. Route metrics through a collector to avoid that.

**Grafana.** Send traces to Tempo and counters to Prometheus or Mimir through a collector or Grafana Alloy, as above.
For a hosted OTLP endpoint that needs a token, put it in `LEEWAY_OTEL_HEADERS` (for example
`Authorization=Basic%20<base64 of instance:token>`) and use its `https` URL. In Tempo, TraceQL finds refusals with
`{ span.leeway.outcome = "denied" }` and payments to one merchant with `{ span.leeway.counterparty = "api.example.com" }`.

## Limits

- Spans still in the queue when the process is killed (or exits through `process.exit`) are lost: up to one second of
  spans, or more while the collector is failing. A normal exit sends what is queued, within the timeout.
- Spans are dropped, not retried, when the collector fails; the counters are cumulative, so the next successful metrics
  request carries the totals.
- Priority protects payment, approval and refusal spans from a flood of cheap calls, not from a flood of high-priority
  ones: an agent that makes more than about 2000 refused or parked calls a second while the collector is slow can still
  crowd out other high-priority spans. Every such call is in the ledger regardless, the drops are counted per class,
  and `leeway.spend.usd` and `leeway.decisions` still count every spend and decision.
- **Owner decisions made through the CLI produce no span**: `leeway-mcp approve` / `deny` (and the other owner
  commands) run as CLI processes, which never export. The decision is in the ledger (`approval_decided`), and a later
  retry of the parked call by the agent is a span with the approval id. Decisions made in Telegram or through a decision
  link inside a running server are `leeway.ledger approval_decided` spans.
- A tool span's decision attributes come from the tool's answer and the policy evaluations made during the call. A
  ledger entry written later by a background task (a journal flush, a Telegram decision) is a span of its own, not part
  of the call's span.
- The trace context is read from `params._meta` and, over HTTP, the `traceparent` header. The Python `leeway-guard`
  package does not send one yet.
- Over HTTP with credentials, only `https` (or a collector on this machine) is accepted.
- OTLP/HTTP JSON only: no gRPC, no protobuf.
