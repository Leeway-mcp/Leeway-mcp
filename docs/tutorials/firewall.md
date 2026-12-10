# Leeway Firewall in front of a wallet in 5 minutes

**Goal:** put Leeway's policy, simulation, approvals and ledger in front of a wallet Leeway does not control, by changing one RPC URL. You send two spends from a Base Sepolia wallet, see one refused and one parked, approve it as the owner and find both in the ledger.

The firewall (`leeway-mcp proxy`) is a local JSON-RPC proxy. Reads pass through to the real node; every send or signature is checked first, then forwarded unchanged or refused. It never holds a key. Reference: [FIREWALL.md](../FIREWALL.md).

## Prerequisites

- Node.js 18.17 or newer (the script below uses the built-in `fetch`).
- Testnet only: Base Sepolia (`https://base-sepolia-rpc.publicnode.com`). The wallet is `0x…dEaD`, which holds test ETH and whose key nobody has, so nothing in this tutorial can move.
- Two terminals. Windows PowerShell: write `npx.cmd` instead of `npx`, and set variables with `$env:NAME = "value"`.

## Steps

**1. Start the firewall** (terminal 1) with tight demo limits: $0.50 per transaction, $50 hard cap. This tutorial has no owner key, so to approve from the CLI in step 5 it sets `LEEWAY_UNKEYED_OWNER=agent-can-approve`: acceptable here only because the wallet is a testnet address nobody holds the key for. **For real use, never set it:** run `npx -y leeway-mcp owner-key init` yourself first (or run the agent in the [Docker-isolated mode](../ISOLATION.md)).

```bash tutorial-run background
export LEEWAY_PER_TX_LIMIT_USD=0.5
export LEEWAY_HARD_CAP_USD=50
export LEEWAY_UNKEYED_OWNER=agent-can-approve
npx -y leeway-mcp proxy --upstream https://base-sepolia-rpc.publicnode.com
```

PowerShell: `$env:LEEWAY_PER_TX_LIMIT_USD = "0.5"`, `$env:LEEWAY_HARD_CAP_USD = "50"`, `$env:LEEWAY_UNKEYED_OWNER = "agent-can-approve"`, then `npx.cmd -y leeway-mcp proxy --upstream https://base-sepolia-rpc.publicnode.com`.

```text tutorial-expect
[leeway-firewall] listening on http://127.0.0.1:8545 · upstream https://base-sepolia-rpc.publicnode.com · chain base-sepolia (84532) · auth none (loopback only) · …
[leeway-firewall] WARNING: no owner key: anything running as your OS user, including the agent, can approve and grant. LEEWAY_UNKEYED_OWNER=agent-can-approve is set, so the CLI, the admin endpoint, decision links and the approvals file are trusted without any signature. …
```

Leave it running. The warning is the point: without an owner key, nothing tells your `approve` apart from one an agent with a shell runs.

**2. Point a wallet at it.** Any wallet or framework that takes an RPC URL works the same way (viem, ethers, AgentKit, MetaMask: see [FIREWALL.md, Integration](../FIREWALL.md#integration)). Here, plain JSON-RPC. Save this as `send.mjs` (terminal 2):

```js tutorial-file path=send.mjs
// send.mjs: two spends from a Base Sepolia wallet, sent to the Leeway Firewall like any wallet sends them
const RPC = process.env.LEEWAY_FIREWALL_URL ?? 'http://127.0.0.1:8545';
const FROM = '0x000000000000000000000000000000000000dEaD'; // holds test ETH; nobody holds its key
const TO = '0x1111111111111111111111111111111111111111';

async function rpc(method, params) {
  const res = await fetch(RPC, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  return res.json();
}

console.log('eth_chainId:', (await rpc('eth_chainId', [])).result); // a read: passed straight through
for (const [eth, wei] of [['1', 10n ** 18n], ['0.002', 2n * 10n ** 15n]]) {
  const { result, error } = await rpc('eth_sendTransaction', [{ from: FROM, to: TO, value: '0x' + wei.toString(16) }]);
  console.log(result ? `${eth} ETH: forwarded, tx ${result}` : `${eth} ETH: ${error.code} ${error.message}`);
}
```

**3. Send.**

```bash tutorial-run
node send.mjs
```

```text tutorial-expect
eth_chainId: 0x14a34
1 ETH: -32041 Leeway Firewall: refused (DO_NOT_SIGN: policy denied: exceeds hard cap of $50)
0.002 ETH: -32040 Leeway Firewall: needs owner approval (above per-transaction limit of $0.5). approval_id 9B259AE631BC1D89
```

`-32041` is a refusal: nothing was forwarded, and an approval cannot override it. `-32040` is parked: nothing was forwarded yet, and the owner decides. Both were simulated on Base Sepolia state first.

**4. Look at it as the owner.** This is what Telegram (or Slack, Discord, email, when configured) would show you:

```bash tutorial-run
npx -y leeway-mcp approvals
```

```text tutorial-expect
9B259AE631BC1D89  pending   $…        Firewall: native transfer → 0x1111111111111111111111111111111111111111 from 0x000000000000000000000000000000000000dEaD on base-sepolia, sends $…
    Value: $…  ·  to 0x1111111111111111111111111111111111111111
    Out: 0.002 ETH ($…)
    Risk: NEEDS_APPROVAL
    Why: above per-transaction limit of $0.5
    Expires: … UTC
```

**5. Approve, then send the same request again.** Use the id from step 3. An approved request is matched on its exact parameters (chain, `from`, `to`, `value`, `data`) and works once:

```bash tutorial-run
export LEEWAY_UNKEYED_OWNER=agent-can-approve
npx -y leeway-mcp approve <approval_id>
node send.mjs
```

(The `export` is the same testnet-only opt-out as in step 1, for this terminal; `approve` prints the same warning. With an owner key, `approve` asks for your passphrase instead.)

```text tutorial-expect
9B259AE631BC1D89 approved: Firewall: native transfer → 0x1111111111111111111111111111111111111111 from 0x000000000000000000000000000000000000dEaD on base-sepolia, sends $… (use by … UTC)
eth_chainId: 0x14a34
1 ETH: -32041 Leeway Firewall: refused (DO_NOT_SIGN: policy denied: exceeds hard cap of $50)
0.002 ETH: -32602 unknown account
```

The 1 ETH send is still refused. The approved one went through the firewall to the node, which answers `unknown account` because it holds no key for `0x…dEaD`: with a wallet whose key the node (or your own signer) holds, this is where the transaction would be sent.

**6. Check the ledger.**

```bash tutorial-run
npx -y leeway-mcp ledger verify
```

```text tutorial-expect
ledger OK: … entries, hash chain intact, head … (entry …), head marker matches
```

Stop the firewall with Ctrl+C in terminal 1.

## What just happened

The wallet did not change: only its RPC URL did. Every send was simulated on Base Sepolia state, checked against the limits, and either refused, parked for you, or forwarded unchanged after your approval; each decision is in the hash-chained ledger. The firewall only sees traffic that goes through it: an agent that holds its own key can send elsewhere, so isolate it or keep the key behind the proxy ([FIREWALL.md, threat model](../FIREWALL.md#threat-model-and-limits)).

## Next

- Raw signed transactions, batches, permits and typed data, tokens and per-client names: [FIREWALL.md](../FIREWALL.md).
- The same firewall from an agent framework, with approvals in the framework's own flow: [Coinbase AgentKit](agentkit.md), [Vercel AI SDK](vercel-ai.md).
- Add named rules on top of the limits: [a policy file in 5 minutes](policy-file.md).
- All tutorials: [index](README.md).
