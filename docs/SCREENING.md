# Recipient screening (OFAC SDN)

_Unreleased (next version)._ Leeway refuses any spend whose counterparty, or any recipient the simulation sees, is on a sanctions list. The list it ships is the **U.S. Treasury OFAC Specially Designated Nationals (SDN) list's digital currency addresses in 0x form** (ETH and the EVM entries listed under USDT, USDC, ETC, ARB, BSC …).

> **Screening is a convenience, not legal compliance advice.** It checks addresses against one public list at the date the list was published. It does not make you compliant with any law, does not screen people, entities, jurisdictions or indirect exposure (an address that received funds from a listed one), and does not cover addresses the list does not name or names in another form. Lists change: refresh regularly, and ask a lawyer what your obligations are.

## What happens

A listed address is a **hard deny**. Nothing can cover it: not an owner approval, not a spend grant, not a budget session, not an intent mandate, not the micro-allowance. The agent and every channel see:

```
DO_NOT_SIGN: policy denied: sanctioned address (OFAC SDN, list dated 2026-12-02): 0x… is on the list; hard deny: no approval, grant, session or mandate covers it
```

Screened, each on its own:

| Layer | What is screened |
|---|---|
| Policy (`send_transaction`, `execute_swap`, `x402_pay`, `revoke_allowance`, `policy_check`, `simulate_tx`, swaps, the firewall's simulation) | The counterparty (the recipient, for a token transfer the decoded recipient), every recipient of a token, NFT or native transfer the simulation traces from the agent's accounts, every spender an allowance is granted to, the x402 pay-to, every permit spender and EIP-3009 recipient |
| Leeway Firewall | Before simulation: the target of every call and every listed address anywhere in the calldata of `eth_sendTransaction`, `eth_signTransaction`, `eth_sendRawTransaction` and every call of a `wallet_sendCalls` batch, and any listed address in an `eth_signTypedData*` payload or a `personal_sign` message. Refused with `-32041` |
| Every signer | Right before signing (local key, smart account, Privy, Turnkey, Safe AllowanceModule, Safe proposals, x402 authorizations, and the local key's own sender used by on-chain limits): the target and any listed address in the calldata or typed data. Refused, `not_sent`, nothing signed |
| Grants and intents | A grant for a listed address and an intent naming one are refused when they are created (one created before the list named the address still covers nothing) |

A plain revoke, `approve(spender, 0)` or `setApprovalForAll(operator, false)`, is not screened: it takes rights away from the listed address and moves nothing.

Every refusal is a `policy_denied` ledger entry with the reason, and the spend radar raises a **high** alert, rule `sanctioned_address`, for each one (never rate-limited; add it to `LEEWAY_RADAR_PAUSE_ON` to pause everything after a hit). It is also in `denial_burst`.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `LEEWAY_SANCTIONS` | on while a list data file is present (the package ships one) | `on` or `off`. **A config file can only turn it on**, trusted or not; `off` belongs in the MCP client config env. An unknown value is a configuration error and screening stays on |
| `LEEWAY_SANCTIONS_FILE` | unset | A list of your own in the same format (below). **Environment only.** Its addresses are added to the bundled list; it never removes one |

**Fail closed.** With screening on, a list that is missing, unreadable or malformed (bad JSON, wrong format tag, an invalid date or address, a `count` or `addresses_sha256` that does not match the addresses) is a configuration error: the MCP server, the firewall and the other commands refuse to start and say why (`doctor` and `leeway-mcp sanctions` still run, to show and fix it). A process that loaded a broken list anyway denies every spend.

## Checking the list

```bash
leeway-mcp sanctions status          # on/off, each list with its date, address count, file and source SHA-256
leeway-mcp sanctions check 0x…       # LISTED (exit 3) with the list, date, ticker and SDN entry, or not listed
leeway-mcp doctor                    # "recipient screening: on · OFAC SDN list dated 2026-12-02 (127 addresses) · 3 days old"
```

`doctor` warns when the newest list is **older than 30 days**, and fails (✗) when screening is on but the list cannot be used.

## Refreshing

The bundled list is pinned in the package (`server/src/sanctions-ofac-sdn.json`) and refreshed by maintainers before each release. Between releases:

```bash
leeway-mcp sanctions update --out ~/.leeway-mcp/ofac-sdn.json      # download, check, extract, write
# then, in the MCP client config env:  LEEWAY_SANCTIONS_FILE=/home/you/.leeway-mcp/ofac-sdn.json   (restart the server)
```

Maintainers: `npm run update-sanctions` (in `server/`) rewrites the bundled file; review the diff before committing (an address that disappears was delisted, one that appears was designated). `--from <SDN.XML>` uses a file you downloaded yourself.

**Source.** OFAC's Sanctions List Service publishes the SDN list in several formats on its download page, <https://sanctionslist.ofac.treas.gov/Home/static/sdn.html>. Leeway reads the base XML edition, `SDN.XML`:

- URL: `https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/SDN.XML`. The service answers with a redirect to a short-lived signed URL on its AWS GovCloud bucket (`*.s3.us-gov-west-1.amazonaws.com`); the refresh follows https redirects to those two hosts only. A `HEAD` on the export URL returns a `Digest: sha-256…` header; when present, the download must hash to it.
- Format: namespace `https://sanctionslistservice.ofac.treas.gov/api/PublicationPreview/exports/XML`, schema `XML.xsd` next to it. `<publshInformation>` (sic) holds `Publish_Date` (MM/DD/YYYY) and `Record_Count`; each `<sdnEntry>` has an `<idList>` whose `<id>` elements carry `idType` "Digital Currency Address - ETH" (or USDT, XBT, TRX, …) and `idNumber`.
- Kept: every id of type "Digital Currency Address - …" whose number is a 0x address (40 hex characters), lower-cased, with its tickers, the SDN entry uid and the entry's name. TRON, Bitcoin and other non-EVM addresses are not used (Leeway pays on EVM chains).
- Checks before anything is written: the root element, a valid publish date, `Record_Count` equal to the number of entries (a truncated download fails), at least 10 addresses, and the written file parses back.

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

`format`, `list`, `list_date` (the list's own date, not in the future) and a non-empty `addresses` are required; `count` and `addresses_sha256` are checked when present. The deny reason names `list` and `list_date`, so an internal list can be called what it is (`"list": "ACME blocklist"`). At most 8 MB.

## Limits

- Only what the list names, as of its date, in 0x form. Designations between refreshes are not screened until you refresh.
- Only what the simulation traces and the calldata names. A recipient reached later (a contract that forwards funds in another transaction), or funds an agent moves with a key outside Leeway (threat model L1, L18), are not screened.
- A listed address can still send to the agent wallet: screening stops outgoing value and grants, not incoming transfers.
- `check_address` (GoPlus reputation, which has its own sanctions flag) is separate and can be unavailable; the bundled list works offline.
