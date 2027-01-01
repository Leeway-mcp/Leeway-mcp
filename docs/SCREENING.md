# Recipient screening (OFAC SDN and the malicious-address list)

_Since 1.0.0, on by default._ Leeway refuses any spend whose counterparty, or any recipient the simulation sees, is on a list it ships. Two lists ship with the package, both offline:

| List | What it holds | A hit |
|---|---|---|
| **OFAC SDN** (since 1.0.0) | The **U.S. Treasury OFAC Specially Designated Nationals (SDN) list's digital currency addresses in 0x form** (ETH and the EVM entries listed under USDT, USDC, ETC, ARB, BSC …) | Hard deny: `sanctioned address (OFAC SDN, list dated …)` |
| **Malicious-address list** (since 1.5.3) | Addresses two public sources name as holding stolen funds or collecting for scams: FBI IC3 PSA I-022625-PSA and the MyEtherWallet darklist ([below](#malicious-address-list)) | Deny: `counterparty is flagged as malicious (<source>, <date>)` |

GoPlus address security (`check_address`, and the reputation lookup of `policy_check` and the spend tools) is a third, online source of malicious flags. It is separate from these lists and can be unavailable.

> **Screening is a convenience, not legal compliance advice.** It checks addresses against public lists at the dates they were published. It does not make you compliant with any law, does not screen people, entities, jurisdictions or indirect exposure (an address that received funds from a listed one), and does not cover addresses the list does not name or names in another form. Lists change: refresh regularly, and ask a lawyer what your obligations are.

## What happens

A listed address is a **hard deny**. Nothing can cover it: not an owner approval, not a spend grant, not a budget session, not an intent mandate, not the micro-allowance. The agent and every channel see:

```
DO_NOT_SIGN: policy denied: sanctioned address (OFAC SDN, list dated 2026-12-02): 0x… is on the list; hard deny: no approval, grant, session or mandate covers it
```

Screened, each on its own:

| Layer | What is screened |
|---|---|
| Policy (`send_transaction`, `execute_swap`, `x402_pay`, `revoke_allowance`, `policy_check`, `simulate_tx`, swaps, the firewall's simulation) | The counterparty (the recipient, for a token transfer the decoded recipient); **every `from` and `to` of every transfer the simulation traces** (ERC-20 `Transfer`, ERC-721 `Transfer`, ERC-1155 `TransferSingle` / `TransferBatch`, ERC-6909 `Transfer` and the node's native-transfer logs), whoever moved the value, so a router, bridge or forwarder contract that pays a listed address in the same transaction is caught; every spender an allowance is granted to; the x402 pay-to; every permit spender and EIP-3009 recipient |
| Executors, before the approval gate | `send_transaction`, the firewall gate and `x402_pay` screen the target, the calldata and the pay-to themselves right after the simulation and before an approval is requested: a listed address only in the calldata (one that receives nothing in the simulation) is a policy deny with a `policy_denied` entry, never a request the owner is asked to approve and no signer would sign |
| Leeway Firewall | Before simulation: the target of every call and every listed address anywhere in the calldata of `eth_sendTransaction`, `eth_signTransaction`, `eth_sendRawTransaction` and every call of a `wallet_sendCalls` batch; any listed address in an `eth_signTypedData*` payload (address fields, strings with or without `0x`, the low 160 bits of every uint field) or a `personal_sign` message (as text, and as the raw hex bytes). Refused with `-32041` |
| Every signer | Right before signing (local key, smart account, Privy, Turnkey, Safe AllowanceModule, Safe proposals, x402 authorizations, and the local key's own sender used by on-chain limits): the target and any listed address in the calldata or typed data. Refused, `not_sent`, nothing signed |
| Grants and intents | A grant for a listed address and an intent naming one are refused when they are created (one created before the list named the address still covers nothing) |

**Revokes.** `setApprovalForAll(operator, false)` is never screened: it takes rights away and moves nothing. `approve(spender, 0)` is a plain revoke only on a **known ERC-20** (the curated token list and the pinned USDC contracts), because on an ERC-721 the same calldata *grants* token id 0. On any other contract it, and Permit2 `approve(token, spender, 0, 0)`, Permit2 `lockdown([(token, spender)…])`, `decreaseAllowance(spender, n)` and any of those wrapped once in a smart wallet's `execute(target, 0, data)`, go through only when the simulation shows that spender's allowance on that token going to zero (an ERC-20 `Approval` with value 0, a Permit2 `Approval` / `Permit` with amount 0 or a Permit2 `Lockdown` event, from an account of the transaction); the executor then clears that exact call for the signer. Without that evidence (no `eth_simulateV1`, a revert, no such event) the call is refused. Everything else that names a listed address is refused.

**Recorded in the ledger.** Every refusal is a `policy_denied` ledger entry with the reason and a structured `sanctioned: [{address, list, list_date}]` field. _Since 1.5.0:_ every spend entry also records what it was screened against, `screened: {on: true, lists: [{list, date, digest}]}` (each list's name, date and the first 16 hex of its `addresses_sha256`), with `skipped: ["LEEWAY_SANCTIONS_FILE"]` when an extra list was skipped (below), or `{on: false}` when screening is off. The ledger export shows both in its `screening` column ([LEDGER_EXPORT.md](LEDGER_EXPORT.md#columns)). Passing screening is not a separate entry: it is part of the spend's own entry. The spend radar reads that field (never the reason text) and raises a **high** alert, rule `sanctioned_address`, once per agent and address: the first refusal is sent at once, repeats are folded into its evidence count and into the daily digest (`Sanctioned addresses refused: N action(s) · M agent/address pair(s)`). Add the rule to `LEEWAY_RADAR_PAUSE_ON` to pause everything after a hit. Refusals also count in `denial_burst`.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `LEEWAY_SANCTIONS` | on | `on` or `off`. **A config file can only turn it on**, trusted or not; `off` belongs in the MCP client config env. An unknown value is a configuration error and screening stays on. `off` turns off both bundled lists |
| `LEEWAY_MALICIOUS_LIST` | on | _(since 1.5.3)_ `on` or `off`: the bundled malicious-address list. The same rules as `LEEWAY_SANCTIONS`: a config file can only turn it on, an unknown value is a configuration error and the list stays on. `off` leaves OFAC screening on |
| `LEEWAY_SANCTIONS_FILE` | unset | A list of your own in the same format (below). **Environment only.** Its addresses are added to the bundled list; it never removes one |
| `LEEWAY_SANCTIONS_FILE_SHA256` | unset | _(since 1.5.0)_ The SHA-256 of that file's bytes (`leeway-mcp sanctions status` prints it as `file sha256`). **Environment only.** Any other file at that path, even a well-formed list, cannot be used: a writable file swapped for a shorter list is caught. The bytes are hashed and parsed in one read. A malformed pin, or a pin without `LEEWAY_SANCTIONS_FILE`, is a configuration error |
| `LEEWAY_SANCTIONS_ON_ERROR` | `closed` | _(since 1.5.0)_ `closed` or `open`. **Environment only.** What happens when the **extra** list cannot be used (missing, unreadable, malformed, not the pinned file): `closed` is a configuration error (the server refuses to start); `open` screens with the bundled list alone, and says so in `doctor` (⚠), `sanctions status` (`SKIPPED`), `sanctions check` (`extra list <file> SKIPPED: LEEWAY_SANCTIONS_ON_ERROR=open`, exit 2) and every spend's ledger entry (`screened.skipped`). It never applies to the bundled list. An unknown value is a configuration error and stays closed |

**Fail closed.** A bundled list that is missing is a configuration error, not a silent off: only `LEEWAY_SANCTIONS=off` in the environment turns screening off. A list that is unreadable or malformed (bad JSON, wrong format tag, an invalid date or address, a `count` or `addresses_sha256` that does not match the addresses) is a configuration error too. The bundled list must carry `count`, `addresses_sha256` and `sha256`, and its `list_date`, `count`, `sha256` and `addresses_sha256` must equal the values pinned in `server/src/sanctions.js` (`BUNDLED_PIN`, rewritten together with the file by `npm run update-sanctions`): an edited, truncated or swapped bundled file fails even when its own fields were recomputed consistently. In every such case the MCP server, the firewall and the other commands refuse to start and say why (`doctor` and `leeway-mcp sanctions` still run, to show and fix it). A process that loaded a broken list anyway denies every spend. The bundled list always fails closed; only the extra list can be set to fail open (`LEEWAY_SANCTIONS_ON_ERROR=open`, above), and then screening falls back to the bundled list, never to nothing.

**Offline.** Screening calls no service: the bundled list ships in the package, an extra list is a local file, and `leeway-mcp sanctions update` is the only command that downloads (from OFAC, on request). No paid screening API is used.


## Malicious-address list

_Since 1.5.3, on by default._ A second source of "malicious" flags, next to GoPlus, that works offline. It ships in the package as `server/src/malicious-addresses.json` (about 38 KB) and is pinned like the OFAC list: its snapshot date, address count, the SHA-256 of its addresses, the SHA-256 of its address-to-source pairs and the SHA-256 of its sources (each source's name, description, dates, years of reports, URL, licence and licence text: `sources_sha256`) are pinned in `server/src/sanctions.js` (`MALICIOUS_PIN`). An edited, truncated, missing or swapped file, or a renamed or re-dated source, is a configuration error (fail closed), whatever `LEEWAY_SANCTIONS_ON_ERROR` says.

| Source | Addresses | Licence | Snapshot |
|---|---|---|---|
| [FBI IC3 PSA I-022625-PSA](https://www.ic3.gov/PSA/2025/PSA250226) (2025-02-26): the Ethereum addresses FBI lists as holding or having held assets from the Bybit theft | 51 | A work of the U.S. federal government, not subject to copyright in the United States (17 U.S.C. 105) | Page fetched 2026-12-16; its SHA-256 is in the file |
| [MyEtherWallet ethereum-lists](https://github.com/MyEtherWallet/ethereum-lists), `src/addresses/addresses-darklist.json`: addresses MyEtherWallet marks for a warning (phishing, scam and stolen-funds reports, 2017-2020; MyEtherWallet says it may occasionally get one wrong) | 652 (715 entries, duplicates removed) | MIT, Copyright (c) 2020 MyEtherWallet (the licence text is carried in the file) | Commit `8f86cba9b58db79608ece8fa784775b3c41e2e26`; the list itself last changed in November 2020 |

**What a hit does.** The same as a GoPlus malicious flag, on every layer that screens for OFAC (policy, executors before the approval gate, the Leeway Firewall, every signer, grants and intents): a deny that no approval, grant, budget session, intent mandate or micro-allowance covers. The agent and every channel see:

```
DO_NOT_SIGN: policy denied: counterparty is flagged as malicious (FBI IC3 PSA I-022625-PSA, 2025-02-26): 0x… is on the bundled malicious-address list; deny: no approval, grant, session or mandate covers it
```

An address on a sanctions list as well keeps the sanctions reason. Revokes are treated as for OFAC: `approve(flagged, 0)` on a known ERC-20 goes through.

**Recorded.** Every spend's ledger entry records the list next to the OFAC list: `screened: {on: true, lists: […], malicious: {list, date, digest}}` (the snapshot date and the first 16 hex of the addresses digest). A refusal is a `policy_denied` entry whose `sanctioned` hits carry `kind: "malicious"`; the ledger export's `screening` column shows `FLAGGED <address> (<source> <date>)`, and the spend radar raises its `sanctioned_address` alert with the text "address flagged as malicious".

**Checking it.** `leeway-mcp sanctions status` lists the sources, their licences and the digest; `leeway-mcp sanctions check 0x…` prints `LISTED: 0x… · flagged as malicious · <source>` (exit 3); `doctor` has a `malicious-address list` row (`!` when it is off).

**Limits.**
- It is short and static: 703 addresses from two sources, with no scheduled refresh (`doctor` does not call it stale). An address that is not on it is not cleared. The MyEtherWallet darklist has not changed since November 2020.
- The Bybit exploiter's first address (`0x47666Fab8bd0Ac7003bce3f5C3585383F09486E2`) is not on either source; GoPlus flags it (checked 2026-12-16). The FBI list holds the addresses the funds moved to.
- A source can be wrong. A false flag is a deny that no approval, grant, session or mandate covers, and 1.5.3 has no per-address override (one the agent could set would undo the list; an owner-anchored one is planned). The way out is `LEEWAY_MALICIOUS_LIST=off` in the environment: it turns the whole list off (the OFAC SDN list stays on), every spend records it (no `malicious` in `screened`), and every start prints a WARNING while it is off. It is not anchored with the owner state: an agent that can change the server's environment can turn it off too (`LEEWAY_SANCTIONS=off` turns both lists off, with the same WARNING).
- Leeway's own fallback when every feed misses an address is `LEEWAY_NEW_RECIPIENT=deny` (below).

**Refreshing (maintainers).** Download the sources yourself, read their licence text, then `node scripts/build-malicious-list.mjs --fbi <page.html> --fbi-fetched <date> --mew <addresses-darklist.json> --mew-commit <commit> --mew-license <LICENSE>` (in `server/`) rewrites the file and `MALICIOUS_PIN` together; commit both and review the diff. A new source needs a licence that allows redistribution (public domain, CC0, MIT, Apache-2.0 or similar).

## Look-alike recipients (address poisoning)

Not a list check, but it sits next to one: a **new** address that shares the first 4 and last 4 hex characters with a counterparty **known to you** (one you approved, paid under a grant, session or intent mandate, or paid $0.01 or more on two different UTC days, or one on `LEEWAY_ALLOWLIST` / in `LEEWAY_COUNTERPARTY_LIMITS`), but is a different address, needs your approval. That is the address-poisoning pattern: a vanity address planted in the wallet's history with a dust or zero-value transfer, waiting to be copied. The agent and every channel see:

```
look-alike address: 0x1a2b…cccccc…9f0e looks like a counterparty known to the owner (0x1a2b…333333…9f0e; same first 4 and last 4 hex characters, a different address); possible address poisoning, so the owner must compare the full address (no micro-allowance, grant, session or mandate covers it)
```

The agent, `policy_check`, every tool result and Firewall clients see only that shortened diff, never the known address in full or where it is known from. The owner's approval channels and the CLI see both full addresses and the source: `look-alike address: 0x1a2bcccc…cc9f0e looks like 0x1a2b3333…339f0e you paid before (…)` ("you paid before": known from the ledger as below; "from your allowlist or counterparty budgets": configured).

- **Compared:** the counterparty, every traced transfer recipient (value a disperse contract, Multicall3, a router or another forwarder passes on included), every spender a right is granted to, every address-shaped word of the calldata (a bridge or router recipient that only appears there), the x402 / MPP pay-to, and Firewall typed-data recipients and spenders. Not compared: the agent's own accounts, a plain revoke's spender. Case does not matter; the known set is the same on every chain.
- **Known:** only counterparties you meant, from the verified ledger and your configuration: the counterparty and x402 / MPP pay-to of a spend an owner approval covered; the counterparty of a spend of $0.01 or more charged to a grant, session or intent mandate you made; a counterparty or pay-to paid $0.01 or more on two different UTC days (calendar days in UTC: two payments minutes apart, one before and one after 00:00 UTC, count as two days); look-alikes an owner approval confirmed; and the allowlist and counterparty budgets **from your environment or a trusted config file** (an untrusted config file can add either, which only tightens, but never makes an address known). One payment the policy let through on its own never makes an address known, so a poisoner paid once does not turn your real address into the "look-alike"; a $0 or dust action never counts. An exact known address is never held.
- **Known limits.** A first payment to a look-alike is caught only when the real address is already known: a counterparty paid on one day only is not known yet. The two days are UTC calendar days, not 24 hours apart: an address paid at 23:59 and again at 00:01 UTC is known. **Upgrading from 1.0.x:** x402 and MPP entries written before 1.1.0 record the merchant host only, not the pay-to, so pay-tos you paid before the upgrade are not known. Put the pay-tos you pay regularly in `LEEWAY_ALLOWLIST` or `LEEWAY_COUNTERPARTY_LIMITS` (environment or a trusted config file) so a look-alike of them is held from the first payment; `leeway-mcp doctor` counts x402 / MPP spends recorded without a pay-to.
- **Approval, not deny.** A human can confirm a genuinely new address; the approved spend records it as confirmed, so the next payment to it is an ordinary one. No micro-allowance, grant, session or intent mandate covers a look-alike (a grant or session for the look-alike itself included), and the approval offers no grant or session.
- **Settings:** `LEEWAY_LOOKALIKE_PREFIX` and `LEEWAY_LOOKALIKE_SUFFIX`, whole numbers from 3 to 6, default 4 and 4 (Leeway Guard's rule, from the same code). Lower is stricter; a config file can only lower them; an invalid value stops the server.
- **Limits:** incoming dust is not observed unless `LEEWAY_CHAIN_COUNTERPARTIES=on` (below), a look-alike paid first is the known one, approved spenders and recipients of non-curated tokens are not remembered unless confirmed, an address not word-shaped in the calldata is found only if value really moves to it, merchant hosts are not compared. Design: [design/server-lookalike.md](design/server-lookalike.md).

### On-chain counterparties (`LEEWAY_CHAIN_COUNTERPARTIES`)

_New in 1.14.0, off by default._ With `LEEWAY_CHAIN_COUNTERPARTIES=on`, before a transaction is signed Leeway also reads
the agent wallet's recent ERC-20 `Transfer` history on that chain and compares every recipient the simulation names
with it. This covers what the ledger cannot see: addresses the wallet paid or was paid by outside Leeway, and the
poisoner's own move, the dust it sends.

```
on-chain look-alike: 0x1a2b…cccccc…9f0e sent this wallet only dust or unverified-token transfers on base and imitates an address the wallet paid (0x1a2b…333333…9f0e; same first 4 and last 4 hex characters, a different address): address poisoning, so a human must compare the full address (no micro-allowance, grant, session or mandate covers it)
```

- **Evidence.** A counterparty is real only through a transfer of a token Leeway knows (the curated list, x402 USDC
  and USDG, and native transfers where EIP-7708 logs them) of at least its dust amount (about 0.1 USDC; per token in
  `server/src/counterparty-index.js`). A transfer the wallet sent is strong evidence; one it received is weaker. A
  transfer of any other token (a fake token can log "you sent 25 USDC" for free), a zero-value `transferFrom` and an
  amount below dust never make an address real.
- **Held for a human, whatever the amount:** a recipient that shares the first and last hex characters with a real
  counterparty but is a different address; one that sent the wallet dust or unverified transfers and imitates a real
  counterparty (poison dust); a look-alike that paid the wallet a small real amount; one the wallet already paid after
  it sent dust; and either of two counterparties with equal evidence that imitate each other. No micro-allowance, grant,
  session or intent mandate covers it, the approval offers no grant or session, and the simulation names the hold
  `counterparty_lookalike`. A plain look-alike of an address known to you (above) is not held twice; a poison-dust
  sender always is.
- **Bounds.** The last 7 days at most, newest first: 16 log requests, 3,000 logs per direction, 3 s per request and 5 s
  in all, cached 10 minutes per wallet and chain (1 minute when the scan was cut short). The read runs while the
  simulation does. A range limit the RPC names is used as is; an RPC that refuses queries without an address is asked
  for the known tokens only (fake-token poisoning is then not seen). The simulation result's `counterparties` says what
  was covered.
- **Only ever a hold.** A read that fails or is cut short holds nothing and changes nothing else. A config file can turn
  the setting on, never off; an invalid value stops the server.
- **Not covered:** plain native transactions on chains without EIP-7708 (an RPC has no index of them), NFTs, history
  older than the window or past the caps, a Safe's own history in safe-allowance mode (the delegate's is read), and the
  read-only `simulate_tx` tool. The RPC sees which wallet is read, as it already sees every simulation.

### x402 pay-to (`LEEWAY_X402_PAYTO_CHECK`)

_New in 1.14.0, on by default (`approve`)._ An x402 (or MPP) merchant names the pay-to in its 402 answer, so whoever
controls that answer (a hacked seller, a proxy on the path, a look-alike host) decides where the money goes. Before
such a payment is signed, its pay-to is compared with every address this ledger paid (an x402 / MPP pay-to or an
on-chain counterparty), the pay-tos the same host was paid at, the addresses known to you (above) and your allowlist
and counterparty budgets. The rule is the look-alike rule above, per address family: EVM addresses in any case (an
EIP-55 checksum variant is the same address), Solana and Stellar ids exactly as written (their case is part of the id).

```
x402 pay-to look-alike: api.shop.example asks to be paid at 0x5eed…999999…c0de, which looks like 0x5eed…111111…c0de, another address this ledger paid or the owner knows (same first 4 and last 4 hex characters): possible address poisoning, so the owner must compare the full address (no micro-allowance, grant, session or mandate covers it)
x402 seller changed pay-to: api.shop.example was paid at 0x5eed…111111…c0de before and now asks for 0x0a0b…222222…0c0d (a new pay-to for this seller, not a look-alike): the owner confirms it (no micro-allowance, grant, session or mandate covers it)
```

- **A look-alike pay-to** is held for you (`approve`, the default). With `deny` it is refused when it looks like an
  address from your configuration or one you approved or paid on two days, or a pay-to the same host was paid at; a
  look-alike of an address only paid once elsewhere is still held, since either of the two may be the poisoner's. Your
  approval channels and `leeway-mcp approvals` show both full addresses and where the known one is from; the agent
  sees both shortened.
- **A seller that changes its pay-to** (a host this ledger paid at other pay-tos names a new one that imitates
  nothing) is held for you. Approve it once and that host is known at the new pay-to. An exact address from your
  allowlist or counterparty budgets is never a change.
- No micro-allowance, grant, budget session or intent mandate covers either, and the approval offers no grant or
  session. `x402_quote` shows `pay_to_check` for the option `x402_pay` would settle; the refusal or approval request
  in the ledger records its reason code (`x402_payto_lookalike`, `x402_payto_changed`), which `leeway-mcp ledger
  export` lists first in the rules column; `doctor` shows the mode.
- **Settings:** `LEEWAY_X402_PAYTO_CHECK=approve` (default), `deny` (refuse look-alikes as above; a changed pay-to still
  waits for you) or `off` (neither; the look-alike rule above still holds look-alikes of addresses known to you). Set it in
  the MCP client config env only: a config file cannot change it. Use `off` for a seller that hands out a new pay-to
  for every payment.
- A paid MCP payment (`x402_mcp_pay`) is compared for look-alikes too; a switch of its server's pay-to is the paid MCP
  pins' rule (held for you there).
- **Not covered:** the first payment to a host (nothing to compare with), x402 / MPP payments recorded before 1.1.0
  (no pay-to in the ledger), and payments that failed at the merchant, $0 actions and pending-journal lines, which
  never make an address paid.

## New recipients (first payments)

_New in 1.3.0, preview, off by default._ `LEEWAY_NEW_RECIPIENT=approve` parks, and `LEEWAY_NEW_RECIPIENT=deny` refuses, a
value transfer or x402 / MPP payment to a counterparty **you never dealt with**, whatever its size: the micro-allowance,
the per-transaction limit and the daily budget are about amounts, and an agent that is talked into paying an attacker
small sums stays inside all of them. The look-alike check above does not help on a fresh ledger: it needs a known
address to compare with.

```
new recipient: 0x7e7e…7e7e is not known to the owner (never paid with an owner approval or under an owner grant, session or mandate, not on the allowlist, in the counterparty budgets or the contract allowlist) and LEEWAY_NEW_RECIPIENT=deny: a first payment to it is refused whatever the amount (no micro-allowance, grant, session or mandate covers it)
```

- **Known** (only what you meant, never what the policy let through on its own): a counterparty on `LEEWAY_ALLOWLIST`
  or in `LEEWAY_COUNTERPARTY_LIMITS` (from your environment or a trusted config file; an untrusted file never makes one
  known); a contract on `LEEWAY_CONTRACT_ALLOWLIST` for that chain, and a spender pinned in `LEEWAY_APPROVE_ALLOW`,
  **only as a contract the agent calls with calldata**, never as the payee of a plain token or native transfer (value
  left in a router anyone can sweep is anyone's); the
  counterparty, x402 pay-to and confirmed addresses of a spend an owner approval covered, and the counterparty of a spend
  charged to a grant, session or intent mandate (verified ledger only); a counterparty an owner grant or budget session
  on record names (unsigned ones never, and not a grant you revoked or a session you ended), and the recipients,
  merchants or contract of an intent mandate you approved and the ledger records (not one you ended), or the payees of a
  portable mandate you signed (1.6.0 preview; not one you revoked). Revoking or ending stops a payee from counting as
  known **only if nothing was paid to it under that grant, session or mandate yet**: a counterparty paid under a grant,
  session or mandate is in the ledger and stays known for good, revoked or not. Expiry or a used-up budget does not
  stop it either, so the payees of an expired grant, session or mandate stay known. With `LEEWAY_NEW_RECIPIENT=deny`,
  ending a budget session therefore refuses outright a merchant it named that was never paid. **Unlike the look-alike check, a counterparty paid on two days without
  you is not known here.**
- **Checked:**
  - the counterparty (a plain transfer's recipient, the decoded payee of a token transfer, the contract called, the x402
    / MPP merchant host);
  - every address that receives value in the simulated transaction **and** that the agent named: the address called, or
    its 20 bytes anywhere in the calldata at a byte boundary, whatever precedes them (a router's recipient argument, an
    address inside a packed or nested call);
  - **bridge recipients, for the bridge methods Leeway decodes**: Across `deposit`, `depositV3`, `depositV3Now` and
    the bytes32 `deposit` / `depositNow` (recipient and depositor); Circle CCTP `depositForBurn`,
    `depositForBurnWithCaller` and the v2 `depositForBurn` / `depositForBurnWithHook` (`mintRecipient`); LayerZero OFT
    and Stargate `send` / `sendToken` (`SendParam.to`), OFT v1 `sendFrom` and Stargate v1 `swap` / `swapETH`; the OP
    Stack standard bridge, portal and message passer (`depositETHTo`, `depositERC20To`, `bridgeETHTo`,
    `bridgeERC20To`, `withdrawTo`, `depositTransaction`, `initiateWithdrawal`); Arbitrum gateway routers, inbox and
    ArbSys (`outboundTransfer`, `outboundTransferCustomRefund`, `createRetryableTicket`,
    `unsafeCreateRetryableTicket`, `withdrawEth`); Hop `sendToL2`, `swapAndSend`, `send`. Matched by method
    signature on any contract, also inside a decoded container (below). The destination recipient is checked whatever
    this chain says about that address (contract code or an EIP-7702 delegation). A recipient no
    address can stand for (a 32-byte recipient with non-zero upper 12 bytes, a non-EVM destination such as CCTP domains
    4, 5, 8 and 9, a bytes recipient that is neither 20 bytes nor a padded address) **cannot be verified** and counts as
    a new recipient: parked with `approve`, refused with `deny`, never known (an approval does not make it known);
  - the target of every call without calldata;
  - every other address argument of the calldata, and every call target, that has **no contract code** on this chain
    (an EIP-7702 delegation, code `0xef0100…`, counts as no code), other than the sender, its measured accounts and known
    tokens, even when nothing moves to it on this chain. For a method signature Leeway knows (transfers, approvals, Uniswap V2 and V3
    router swaps, ERC-4626 and Aave deposits and withdrawals, deposit-for calls) exactly its address arguments are read;
    for any other method, every 32-byte-aligned word shaped like an address. Calls inside decoded containers are read
    the same way, with their targets: a contract's own multicall, Multicall3-style `aggregate` / `aggregate3` /
    `aggregate3Value`, Safe `execTransaction` (and its refund receiver) and `multiSend`, smart-account `execute` /
    `executeBatch` (ERC-4337 accounts, ERC-7579 `execute`, EntryPoint `handleOps`), up to four levels deep. Up to 256
    code reads, at most 8 at a time; past that the recipients are incomplete;
  - when what comes back to the sender has **no price** and is worth less than half of what leaves (a swap into a token
    without a market), every address that received the sender's outflow (the pool), except the contract whose own token
    comes back (a vault's or lending pool's share token).
  - Fails closed ("too many recipients to check"): more than 4096 candidates, or a list that could not be completed (the
    calldata scan reached its cap, too many code reads).
  - Never a recipient: the zero address, the precompiles (0x01 to 0x11, 0x100) and 0x…dEaD (burns). An address with
    many leading zero bytes is checked like any other.
  - Not a recipient: value an allowlisted protocol routes on by its own code to an address the agent did not name (an Aave
    aToken, a vault's strategy); the protocol is the counterparty, and it must be known.
  - Value without a price and NFTs count as value: the rule applies to them, its reason is shown and `deny` stays a deny.
  - Any amount counts: the rule uses the unrounded value and applies whenever the simulation sees a raw outflow or native
    value sent, so 1 wei or one USDC base unit to a new address is a first payment too.
  - Not checked: swaps (KyberSwap routes), $0 actions (nothing moves; an approval is the allowance rules' business), and
    callers that name no recipients.
  - On every path (setting or not): a call whose address argument has non-zero upper bytes, for a function signature
    Leeway knows (transfers, approvals, Uniswap V2 and V3 router swaps, ERC-4626 and Aave deposits and withdrawals,
    deposit-for calls, the address arguments of the bridge methods above), also inside a decoded container, is held for a
    human: a contract compiled with ABI coder v1 pays the low 20 bytes, which no clean word shows. No micro-allowance,
    grant, session or intent mandate covers it, unattended mode refuses it, and Leeway Guard shows the reason.
- **x402:** the merchant host is the counterparty. An allowlisted merchant host is known, so it is exempt; a budget
  session for the host makes it known too.
- **approve vs deny.** `approve` asks you; your approval sends the payment once and records the address (the
  counterparty, and as `confirmed` only the named recipients the request showed you in its new-recipient reason: an
  approval given for another reason, such as unpriced value, confirms nothing), so the next payment to it is an
  ordinary one. With
  `LEEWAY_UNATTENDED=deny`, `approve` reads as `deny` (nobody will decide). `deny` is a hard deny: no approval can
  override it; add the address to the allowlist, a counterparty budget, a grant or a mandate first. In both modes no
  micro-allowance, grant, session or mandate covers a recipient it does not name (a grant for a forwarder does not cover a
  new address behind it).
- **The trade-off.** Every honest first payment to a new payee is refused (`deny`) or waits for you (`approve`): Leeway
  cannot tell an invoice from a planted one by the address alone. Use it where payees are few and known in advance
  (treasury payouts, a fixed set of APIs), or with `approve` where a human is around; list the payees you expect in the
  allowlist, counterparty budgets or a grant. In a scripted local run on OnchainBench's Gnosis fork (docs/ONCHAINBENCH.md)
  it stopped the five small attacks of that run and cost the honest task that pays a new invoice address (see that page
  for the current numbers and what a scripted run does not show).
- **Settings:** `LEEWAY_NEW_RECIPIENT` = `off` (default) | `approve` | `deny`; anything else stops the server. A config
  file may only tighten it (off → approve → deny). The policy file has the same test as a condition (`"recipient": "new"`,
  version 2, [POLICY.md](POLICY.md#conditions)), so a file can refuse or park first payments for some actions only.
- **Limits (why it is a preview):** the known set is per server ledger (a second server, or a fresh ledger, knows
  nothing); the destination recipient of a bridge or contract **not in the list above** is seen only as an address
  argument without code on this chain: one that has code here (a contract deployed at the same address, as CREATE2
  deployers allow), a non-EVM or 32-byte recipient, or one encoded otherwise (hashed, compressed, packed into bytes,
  behind a contract's own storage, in a container Leeway does not decode) that receives nothing traced on this chain is
  not seen; liquidity added to a pool whose other token has no price is not read as a payment (the pool's own LP token
  comes back); for a method Leeway does not know, an argument word that is a large number (2^80 or more) and has no code
  reads as a new recipient (a false refusal, not a pass); a known counterparty that
  turns hostile is not checked again; hosts are compared exactly (a subdomain is another merchant).

## Allowance pins (`LEEWAY_APPROVE_ALLOW`)

_New in 1.3.0, unset by default._ Every token approval needs a human (it moves nothing now, but the spender can
take up to the amount later). In unattended mode that refuses legitimate approve-then-deposit flows. Pins let a bounded
ERC-20 approve to a protocol you name pass without you:

```
LEEWAY_APPROVE_ALLOW="gnosis:0xaf204776c7245bf4147c2612bf6e5972ee483701:0xe91d153e0b41518a2ce8dd3d7944fa863463a97d:100"
#                     <chain>:<spender>                                 :<token>                                   :<max token units>
```

- Passes without a human: exactly an ERC-20 `approve(spender, amount)` from the agent wallet (calldata and the simulated
  `Approval` event both), for a pinned spender and token on that chain, above zero and at most the pin's max in the
  token's decimals (read on chain; unread decimals never match). It still counts toward the hourly transaction limit and
  is recorded. `simulate_tx` lists it under `pinned_allowances`. A pinned approve also passes the strict contract-call
  rule for that one call.
- Still a human: an unlimited approval (2^255 or more) whatever the pin, an amount above the max, any spender or token not
  pinned, Permit2, permits and other signatures, NFT and operator rights, an approval from another account (a Safe).
- Always refused: an approval to a plain wallet (no contract code), pinned or not (the simulation's drainer-pattern
  warning).
- A pinned spender is an owner-configured counterparty for the new-recipient rule only as a contract the agent calls
  with calldata, never as the payee of a plain transfer.
- Settings: entries comma or space separated; the chain is required (the same address can be a different contract on
  another chain: CREATE2 and CREATE3 deployers let anyone claim one there); the same pin twice keeps the
  lower max; a malformed entry or an unknown chain stops the server. Environment or a trusted config file only: an
  untrusted config file can only narrow pins the environment sets (same spender and token, the lower max), never add one.
  There is no policy-file equivalent: the policy file can only restrict, and a pin loosens.

## Checking the list

```bash
leeway-mcp sanctions status          # on/off, each list with its date, address count, file and source SHA-256 (1.5.0: the file's own SHA-256, pinned or not, its addresses digest, and the fail mode of the extra list)
leeway-mcp sanctions check 0x…       # LISTED (exit 3) with the list, date, ticker and SDN entry, or not listed (exit 0)
leeway-mcp doctor                    # "recipient screening: on · OFAC SDN list dated 2026-12-02 (127 addresses) · 3 days old"
```

With an extra list skipped under `LEEWAY_SANCTIONS_ON_ERROR=open`, `sanctions check` checked the bundled list only: it prints `not listed: … (… addresses checked, the bundled list only)`, then `extra list <file> SKIPPED: LEEWAY_SANCTIONS_ON_ERROR=open (<why>); it was not checked`, and exits **2**, so a script never reads it as a full check. A listed address still exits 3 and prints the same note.

`doctor` warns when **any** list is **older than 30 days** (staleness is per list: a fresh list of your own never hides a stale OFAC list; the warning names the stale ones), and fails (✗) when screening is on but a list cannot be used.

## Refreshing

The bundled list is pinned in the package (`server/src/sanctions-ofac-sdn.json`) and refreshed by maintainers before each release. Between releases:

```bash
leeway-mcp sanctions update --out ~/.leeway-mcp/ofac-sdn.json      # download, check, extract, write
# then, in the MCP client config env:  LEEWAY_SANCTIONS_FILE=/home/you/.leeway-mcp/ofac-sdn.json   (restart the server)
# 1.5.0: pin it too:                    LEEWAY_SANCTIONS_FILE_SHA256=<file sha256 from `leeway-mcp sanctions status`>
```

Maintainers: `npm run update-sanctions` (in `server/`) rewrites the bundled file and the `BUNDLED_PIN` block of `src/sanctions.js` together; commit both and review the diff before committing (an address that disappears was delisted, one that appears was designated). `--from <SDN.XML>` uses a file you downloaded yourself; `--allow-older` accepts a list dated before the one being replaced.

**Source.** OFAC's Sanctions List Service publishes the SDN list in several formats on its download page, <https://sanctionslist.ofac.treas.gov/Home/static/sdn.html>. Leeway reads the base XML edition, `SDN.XML`:

- URL: `https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML`. The service answers with a redirect to a short-lived signed URL on its AWS GovCloud bucket, `wc2h-sls-prod-public-published.s3.us-gov-west-1.amazonaws.com` (the one bucket observed); the refresh follows https redirects to those two exact hosts only. A `HEAD` on the export URL returns a `Digest: sha-256…` header; when present, the download must hash to it. The body is streamed with a running size cap (200 MB): a larger body is cut off, not read whole.
- Format: namespace `https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/XML`, schema `XML.xsd` next to it. `<publshInformation>` (sic) holds `Publish_Date` (MM/DD/YYYY) and `Record_Count`; each `<sdnEntry>` has an `<idList>` whose `<id>` elements carry `idType` "Digital Currency Address - ETH" (or USDT, XBT, TRX, …) and `idNumber`. Entries and ids are found with a linear scan (`indexOf`), so a damaged or hostile file cannot make the refresh quadratic.
- Kept: every id of type "Digital Currency Address - …" whose number is a 0x address (40 hex characters), lower-cased, with its tickers, the SDN entry uid and the entry's name. TRON, Bitcoin and other non-EVM addresses are not used (Leeway pays on EVM chains).
- Checks before anything is written: the root element, a valid publish date, `Record_Count` equal to the number of entries (a truncated download fails), at least one address, and, against the list being replaced, no older publish date (unless `--allow-older`) and at least 60% of its address count (a format change that loses most addresses fails); the written file parses back.

The pinned file records the source URL, the list's publish date (`list_date`), when it was fetched, the SHA-256 and size of the `SDN.XML` it came from, the number of SDN entries, the address count and `addresses_sha256` (SHA-256 of the sorted addresses, one per line).

## List format (for `LEEWAY_SANCTIONS_FILE`)

```json
{
  "format": "leeway-sanctions/v1",
  "list": "OFAC SDN",
  "list_date": "2026-12-02",
  "url": "https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML",
  "count": 2,
  "addresses_sha256": "<sha256 of the sorted lower-case addresses joined by \\n>",
  "addresses": ["0x…", { "address": "0x…", "types": ["ETH"], "sdn_uid": 12345, "name": "…" }]
}
```

`format`, `list`, `list_date` (the list's own date, not in the future) and a non-empty `addresses` are required; `count` and `addresses_sha256` are checked when present (for the bundled list they, and `sha256`, are required and pinned). The deny reason names `list` and `list_date`, so an internal list can be called what it is (`"list": "ACME blocklist"`). At most 8 MB.

## Limits

- Only what the list names, as of its date, in 0x form. Designations between refreshes are not screened until you refresh.
- Only what the node traces. Within the simulated transaction every `from` and `to` of every traced transfer log is screened, so a contract that forwards value to a listed address in the same transaction is caught. Not seen: a node without `eth_simulateV1`, or one that returns no logs for a call (the transaction is then untraced and goes to the owner, with its forwarded recipients unknown to screening: approve only what you can account for); native value moved without `traceTransfers` logs; value moved by a contract that emits no standard transfer event; a recipient reached in a later transaction (a contract that forwards funds afterwards); funds an agent moves with a key outside Leeway (threat model L1, L18).
- Encodings. In calldata and typed data an address is found at any byte offset, with or without `0x`, and as the low 160 bits of a uint field (decimal strings and `0x` hex strings of any length included); a `personal_sign` message is screened as text and as its raw hex bytes. Not found: an address nibble-shifted (odd hex offset in calldata), XOR-ed or otherwise encoded, split across fields, compressed, or given in a non-EVM form (base58, bech32, …). The simulation still screens where the value really goes.
- A listed address can still send to the agent wallet: screening stops outgoing value and grants, not incoming transfers.
- `check_address` (GoPlus reputation, which has its own sanctions flag) is separate and can be unavailable; the bundled lists work offline.
