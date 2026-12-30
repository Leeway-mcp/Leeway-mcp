# AgentKit-style bot behind the Leeway Firewall (offline, viem only)

This demo is an AgentKit-style wallet provider whose RPC URL is the Leeway Firewall. It runs offline, with no API key, no wallet and no network. The guide is [docs/GUARD_COINBASE_AGENTKIT.md](../../docs/GUARD_COINBASE_AGENTKIT.md).

```bash
cd server && npm ci                 # once, in a clone of this repository (viem comes from server/node_modules)
node ../examples/agentkit-style-guard/run.mjs          # or --json
```

| File | What it is |
|---|---|
| `wallet-provider.mjs` | `RpcWalletProvider`, built with viem only. It uses the send path of AgentKit's `ViemWalletProvider`: a WalletClient for the send, plus a separate public client (`rpcUrl`) for fees, gas, reads and receipts. It refuses to start without `rpcUrl`. It is not AgentKit and has none of AgentKit's actions |
| `mock-chain.mjs` | A fake Base Sepolia node, the firewall's upstream. It answers the reads, records every `eth_sendRawTransaction` it receives and returns receipts. Its base fee rises with every block read, as on a live chain. It holds no key and broadcasts nothing |
| `run.mjs` | Starts the node and the real firewall (`leeway-mcp proxy` from `../../server`), then runs the bot |

The firewall runs in multi-agent mode, so the bot needs its agent token. The WalletClient's transport is `firewallTransport()` (from `leeway-mcp/adapters/firewall`), which sends it as a Bearer header and re-sends approved bytes. The `rpcUrl` carries it as HTTP Basic credentials (`http://agent:<token>@127.0.0.1:port`), which viem sends as a header and keeps out of its error text. The provider refuses a viem `fallback()` transport: on a refusal or hold, a fallback would send the transaction through the next RPC. The firewall's simulation, prices and reputation reads come from the repository's offline chain stub (`server/test/fixtures/chain-stub.mjs`, the one the firewall tests use). State lives in a throwaway folder under the OS temp directory and is removed at the end.

Expected output (addresses, hashes and ids differ on each run):

```text
Leeway Firewall: listening on http://127.0.0.1:… · upstream http://127.0.0.1:… · chain base-sepolia (84532) · auth agent tokens required (multi-agent mode: …) · …
bot wallet 0x… on Base Sepolia, RPC = the firewall (agent "trader"); limits $5 per tx, $50 a day

1. nativeTransfer $2 of ETH (under the $5 per-tx limit)
  -> sent 0x…
     reached the chain: yes
1b. nativeTransfer $3 of ETH from a sign-only hosted signer (toAccount)
  -> sent 0x…
     reached the chain: yes
2. nativeTransfer $9 of ETH (over the $5 per-tx limit)
  -> held (-32040), approval AB473660B194A8D7
     above per-transaction limit of $5
     reached the chain: no
   the owner's pending list (the same request text the Telegram card shows):
     AB473660B194A8D7  pending   $9        [AgentKit-style bot] Firewall (client trader): native transfer → 0x1234…7890 from 0x… on base-sepolia, sends $9
         Value: $9  ·  to 0x1234567890123456789012345678901234567890
         Chain: base-sepolia (testnet)
         Out: 0.003 ETH ($9.00)
         Risk: NEEDS_APPROVAL
         Why: above per-transaction limit of $5
   owner: leeway-mcp approve AB473660B194A8D7 -> approved
2b. the bot retries the same $9 transfer after the owner approved it (firewallTransport)
  -> sent 0x…
     reached the chain: yes
2c. plain http(): nativeTransfer $8 of ETH (over the limit)
  -> held (-32040), approval 85D6539FDE747297
     above per-transaction limit of $5
     reached the chain: no
   owner: leeway-mcp approve 85D6539FDE747297 -> approved
2d. plain http(): the bot retries the $8 transfer after the approval (re-signed, new fees)
  -> held (-32040), approval 27D7ABFCA4F27E83
     above per-transaction limit of $5
     reached the chain: no
3. approve(0x4444444444444444444444444444444444444444, 1000 USDC) (spender not on the list)
  -> refused (-32041)
     DO_NOT_SIGN: policy denied: policy rule "approve-known-spenders-only": deny (approve() is refused unless the token and the spender are both listed)
     reached the chain: no
3b. approve(0x6131b5fae19ea4f9d964eac0408e4408b66337b5, 1000 USDC) (the listed router)
  -> held (-32040), approval 903D81FF1641FC2A
     grants a token allowance or operator right: the spender could move funds later; contract call to a non-allowlisted contract (…): calldata needs a human decision whatever its USD value; …
     reached the chain: no

$ leeway-mcp stop --reason "demo: bot misbehaving"  -> exit 0
4. nativeTransfer $1 of ETH after the stop
  -> refused (-32041)
     DO_NOT_SIGN: policy denied: spending is stopped (cli at …: demo: bot misbehaving): nothing is signed until the owner resumes it (`leeway-mcp resume` in the owner's terminal)
     reached the chain: no

The chain received 3 transaction(s); …
```

Things to know:

- **Steps 2b and 2d are the approval-retry difference.** An approval of a raw transaction is bound to its exact signed bytes. AgentKit's provider re-signs a retry with fresh fees, and the fees have moved, so the bytes differ. `firewallTransport()` recognises the same transfer and sends the approved bytes (2b). Plain `http()` sends the new bytes, which are a new transaction, held again (2d). The kept bytes carry the fees of the moment they were signed.
- **Step 3 uses a policy file rule** (written by `run.mjs`). Without it, an `approve()` is held for the owner (step 3b), never sent on its own.
- **No owner key here:** this throwaway demo sets `LEEWAY_UNKEYED_OWNER=agent-can-approve`, so the unsigned agent registry works and `approve` asks for no passphrase. Never use that with real funds. The real setup is in the guide.
- **Run as a test:** `node server/test/agentkit-style-guard.js`.
