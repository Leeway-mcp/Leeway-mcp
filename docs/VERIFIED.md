# Leeway Verified (preview)

> **Preview.** The format is a draft ([spec v0](spec/leeway-verified-v0.md)) and may change before 1.0. It is not a
> certification: nobody but you vouches for what a statement says, and the checks are open.

Leeway Verified lets you, the owner, sign a short statement of how your agent's spending is limited, so the agent can
show it to a merchant, a partner or an auditor, and they can check it themselves:

```
Agent research is guarded: $50/day, per-tx $25, human approval above $1, refused above $500, max 20 tx/hour,
ledger #41 e3afc8774f07…, on-chain limit 50 USDC/day via Coinbase Spend Permissions on base.
```

## What it proves, and what it does not

| A valid statement proves | It does not prove |
|---|---|
| You (the holder of the owner key) signed these limits, approval rules, policy-file hash and figures, for this agent, for this period, and nobody changed them since | That the agent has no **other wallet or key** outside Leeway |
| Your ledger had this head (entry number and hash) when you signed. With a ledger export, a verifier sees that the history up to that point is intact | **Future behaviour**: you can change the configuration later, and a compromised machine can stop enforcing off-chain limits |
| With the on-chain limit disclosed: Coinbase's SpendPermissionManager lets the agent pull at most that much per period from your wallet, whatever the agent's software does | That the off-chain limits were enforced in the past, or **who you are** (the key is a pseudonym until you publish its fingerprint) |

## Issue a statement (owner)

You need an owner key (`leeway-mcp owner-key init`). Issuing works like `approve`: the passphrase is read from your
terminal, never from a pipe, an argument or the environment, so an agent with a shell cannot issue one.

```bash
leeway-mcp verified issue                                  # 7 days, discloses no address
leeway-mcp verified issue --expires 30d --disclose onchain,policy
leeway-mcp verified issue --agent research                 # multi-agent mode: one statement per agent
```

The command shows what it is about to sign, then asks for the passphrase. It writes
`~/.leeway-mcp/verified/<agent>.json` (override the folder with `LEEWAY_VERIFIED_DIR`, environment only) and prints
the owner key fingerprint. **Publish that fingerprint** somewhere people trust (your site, your repository, your
profile): verifiers compare it with the statement's key, otherwise anyone could sign a statement with a key of their own.

- `--expires`: from `1h` to `90d`, default `7d`. Short is better: until it expires, an old statement still verifies
  even if you loosen the policy. Issue a new one when you change limits.
- `--disclose` (comma list, or `all` / `none`):
  - `onchain`: the full Coinbase SpendPermission (your wallet and the agent address), so verifiers can check it on chain.
    Without it the statement only carries the allowance, the period and the permission hash, which nobody can check.
  - `policy`: one line per rule of your policy file (otherwise only its sha256 and the rule count).
  - `lists`: the allowlist, denylist and counterparty budgets (otherwise only their counts).
  - `wallet`: the agent's addresses in plain text (otherwise only salted commitments).

What goes in comes only from sources the agent cannot write: the MCP client config env, the env-only policy file and
agent registry, the hash-chained ledger and the on-chain permission store. **Only environment limits are attested.** An
untrusted `~/.leeway-mcp/config.env` can make the live policy stricter, but the agent can delete those lines at any
time, so the statement attests the limits **without** them and says so. A trusted (root-owned) config file that sets an
attested setting (a limit, the approval rule, the lists or the Telegram channel) blocks issuing: its values would hold
without being attested, so move them into the client config env first. Issuing refuses on a ledger whose hash chain
does not verify or that went backwards.

Every statement is recorded in the ledger before it is stored: a `verified_issued` entry with the statement id, the
SHA-256 of the signed bytes (signing context + canonical payload), the expiry, the issuer fingerprint and the agent. It
is the entry right after the head the statement attests, so a ledger export shows when it was issued, and a ledger that
is emptied or rewound while a statement is stored is detected like any other rewind (no approval is used and no grant,
session or mandate covers anything until the owner restores it or runs `leeway-mcp ledger acknowledge-rewind`).

`leeway-mcp verified show` prints the current statement and checks it locally (signature, your pinned owner key,
expiry, whether this ledger still holds its `verified_issued` record, how many ledger entries were added since).
`--json` prints the statement itself.

## Present it (agent)

The read-only MCP tool `verified_statement` (in every profile) returns the stored statement, a local check and
`how_to_verify`. The agent hands `statement` over as is: it cannot change it (the signature would break) and cannot
issue a new one.

Binding to the paying wallet: the statement carries salted commitments to the agent's addresses. The tool also returns
`wallet_proof` (the salts). The agent shows a salt only to a counterparty it pays from that address, who knows the
address anyway; attached as `"disclosures": {"wallets": [...]}` (or passed with `--salt`), it lets the verifier check
that this statement belongs to the wallet that is paying, and not to some other agent.

## Verify it (anyone)

```bash
npx leeway-mcp verified verify statement.json --key <owner fingerprint>
npx leeway-mcp verified verify https://example.com/agent-statement.json --key <fingerprint> --ledger ledger.jsonl
npx leeway-mcp verified verify statement.json --wallet 0xPayer --salt <hex> --offline --json
node server/src/verified-verify.js statement.json            # the same verifier, standalone
```

Or paste it into **https://leeway.icu/verify.html** (a static page: the statement never leaves your browser; Ed25519
and SHA-256 run in WebCrypto, from the same code as the CLI).

The verifier needs no Leeway configuration, wallet or key. It checks, in order:

| Check | Fails when |
|---|---|
| format | the document is not a v0 statement, or has fields v0 does not define |
| signature | any signed field was changed, or another key signed it |
| issuer | the key differs from `--key` (without `--key`: a warning, never a clean pass) |
| time | expired, issued in the future, or valid for more than 90 days |
| consistency | the approval threshold, hard cap and on-chain allowance contradict each other, or the disclosed permission does not match its summary or hash |
| onchain | (disclosed permissions only, read-only RPC: a public node, or `--rpc`) another chain, no manager contract, a different permission hash, revoked, or ended. Signed but not registered yet is a warning |
| ledger | (`--ledger`) the export's hash chain breaks, or its entry at the stated number has another hash |
| wallet | (`--wallet`) the address is neither disclosed nor opens a commitment |

Exit code 0 when valid (warnings allowed), 1 when invalid, 2 on a usage error.

Sharing a ledger export: `~/.leeway-mcp/ledger.jsonl` holds every counterparty and amount. Give it to an auditor
privately; do not publish it.

## Privacy

By default a statement contains no address and no counterparty: limits, approval rules, counts, hashes, the ledger
entry number and head, and (if configured) the on-chain allowance and period. The entry number shows roughly how
active the agent is. Everything else is opt-in with `--disclose`.

## Limits of the preview

- No revocation: keep `--expires` short.
- **Multi-agent mode: one shared wallet.** Every agent of a server pays through its one signer, so every agent's
  statement commits to the same addresses. The statement says `subject.shared_wallet: true` and the verifier prints it:
  a wallet binding then shows that a payment came from this server, not from this particular agent.
- **Team mode.** Approvals are approver votes up to a quorum, not owner signatures: the statement says
  `owner_signature_required: false` and states the quorum rules, the number of active approvers, the deny veto, whether
  Telegram votes count and which rules count only key-signed votes (`approval.team`). The verifier prints them.
- The verifier treats a statement as untrusted input: integers are bounded (decimals at most 36), a statement whose
  signature does not verify gets no summary (its values are shown as claimed, not verified), a ledger export must carry
  the statement's own `verified_issued` record right after the attested head, and a URL is read over https only,
  without redirects, at most 4 MB.
- One on-chain mechanism (Coinbase Spend Permissions on Base and Base Sepolia).
- Statements are not anchored on chain yet, and there is no HTTP header for x402 payments yet (both planned, see the
  spec, section 11).
- The site page is not linked from the navigation yet.

See also: [spec](spec/leeway-verified-v0.md) · [threat model](THREAT_MODEL.md) (S21) · [on-chain limits](ONCHAIN_LIMITS.md) ·
[policy as code](POLICY.md) · [multi-agent mode](MULTI_AGENT.md)
