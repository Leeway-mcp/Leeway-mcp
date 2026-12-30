# Leeway Verified

> **Not a certification.** Nobody but you vouches for what a statement or an attestation says, the checks are open
> ([spec v1](specs/leeway-verified-v1.md), [test vectors](specs/vectors/verified-v1.json)), and the verifier's verdict
> is never stronger than *valid*. Statements of the 0.9 preview (v0) keep verifying until they expire.

Leeway Verified gives you two signed, checkable documents, and a key document that governs the keys behind them:

- A **statement** you, the owner, sign with your owner key: how your agent's spending is limited. The agent can show
  it to a merchant, a partner or an auditor, and they can check it themselves:

  ```
  Agent research is guarded: $50/day, per-tx $25, human approval above $1, refused above $500, max 20 tx/hour,
  ledger #41 e3afc8774f07…, on-chain limit 50 USDC/day via Coinbase Spend Permissions on base.
  ```

- An **attestation** the server signs with an issuer key: which policy guarded one recorded payment, and which
  decision path let it through:

  ```
  Ledger entry #42 of agent research ($12, 2026-12-05T09:12:03Z) was approved by team quorum (2 of 2 required: alice,
  bob); policy file 9f3c1a2b4d5e…, statement lv_e0f5149a112f1c8d in force, simulation OK; ledger head #57 at issue.
  ```

- A **key document** you sign with your owner key and publish on your site: every owner and issuer key, from when to
  when it is valid, and which keys are revoked.

## What they prove, and what they do not

| A valid statement proves | A valid attestation proves | Neither proves |
|---|---|---|
| You (the holder of the owner key) signed these limits, approval rules, policy-file hash and figures, for this agent, for this period, and nobody changed them since | The server holding an issuer key you list stated that its ledger holds this entry, with this hash, and that this decision path applied: a policy rule, a grant, a session, a mandate, your approval via a named channel, or a team quorum with the voters' key fingerprints | That the agent has no **other wallet or key** outside Leeway, or that the payment was wise |
| Your ledger had this head (entry number and hash) when you signed. With a ledger export, a verifier sees that the history up to that point is intact | With a ledger export: the entry is really there with exactly that evidence, in an intact chain. With the statement it names: the limits you signed are the ones that guarded it | **Future behaviour**: you can change the configuration later, and a compromised machine can stop enforcing off-chain limits or write a false ledger (and false attestations with it) |
| With the on-chain limit disclosed: Coinbase's SpendPermissionManager lets the agent pull at most that much per period from your wallet, whatever the agent's software does | | **Who you are** (a key is a pseudonym until you publish its fingerprint), or that anyone audited anything |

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
A 1.0 statement is format v1: it names the issuer's role (`owner`) and, once you have a key document, where it is
published (`issuer.keys`).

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
is the entry right after the head the statement attests, so a ledger export shows when it was issued, a ledger that
is emptied or rewound while a statement is stored is detected like any other rewind, and attestations can name the
statement that was in force when a payment was recorded.

**Policy locks (1.15).** A statement issued while a [policy lock](POLICY_LOCK.md) is in force carries it in
`limits.locks` (`[{id, until, rules}]`): a promise you signed that those settings are not loosened before that date,
not even by you. Address lists in a lock (routers, token caps, exits) are shown as their SHA-256 unless you issue with
`--disclose lists`. The summary line says `locked until <date>: ...`. Older verifiers ignore the field.

`leeway-mcp verified show` prints the current statement and checks it locally (signature, your pinned owner key and
key document, expiry, whether this ledger still holds its `verified_issued` record, how many ledger entries were added
since). `--json` prints the statement itself.

## Set up the issuer key (owner, once)

Attestations are signed on request, by the server, without a passphrase: that takes a key the server holds. The
**issuer key** is an Ed25519 key in a 0600 file (`<LEEWAY_VERIFIED_DIR>/issuer-key.json`, or
`LEEWAY_VERIFIED_ISSUER_KEY_FILE`, environment only). Your owner key never signs unattended; instead it signs the
**key document** that says which issuer keys count:

```bash
leeway-mcp verified issuer init --publish https://you.example/.well-known/leeway-verified.json
leeway-mcp verified keys --json > leeway-verified.json     # publish this file at the URL above
leeway-mcp verified issuer show                            # the issuer key, the key document and a local check
```

`issuer init` asks for the owner passphrase, creates the issuer key, and writes `keys.json` next to it: a document that
lists your owner key and the new issuer key, each with its validity window, plus an (empty) revocation list, signed by
your owner key. Publish it at `/.well-known/leeway-verified.json` on your site (any https URL works; the path is a
convention verifiers know). Statements and attestations name that URL in `issuer.keys`, and verifiers that fetch it
(over https, without redirects, only when asked) check every signing key against it.

### Key hygiene

| When | Run | Effect on what was signed before |
|---|---|---|
| Routine | `leeway-mcp verified issuer rotate` | The old issuer key's window ends now. Rotation retires a key only for documents it dates after the rotation: a document dated inside the window still verifies for 7 days after the rotation and is a warning afterwards (a key document cannot prove when it was really signed), so re-issue what still matters with the new key |
| The host was rebuilt, may have been compromised, the key may have leaked | `leeway-mcp verified issuer rotate`, then `leeway-mcp verified issuer revoke <old fingerprint> --reason "…"` | Nothing the old key ever signed counts any more, whatever date it carries. A key that may have leaked must be revoked, not only rotated. Revoking the current issuer key removes its file; run `issuer init` for a new one |
| You installed a new owner key | `leeway-mcp verified keys sign` | The document is re-signed by the new owner key; the previous owner key is listed as rotated out. Publish the new owner fingerprint the same way you published the old one: verifiers pin it |

Publish the new `keys.json` after every change (`leeway-mcp verified keys --json`). The owner key cannot revoke itself.

What the issuer key proves is exactly "this server's ledger says": the same trust as the ledger. A compromised host
can write a false ledger and sign false attestations about it with a real issuer key, which is why revocation exists
and why the on-chain part of a statement is the strongest thing in Leeway Verified.

## Attest a payment (agent or owner)

```bash
leeway-mcp verified attest 42                 # the attestation for ledger entry #42, with a local check
leeway-mcp verified attest 42 --json          # the attestation itself, to hand over
leeway-mcp verified attest 42 --disclose counterparty --expires 60d
```

The read-only MCP tool `verified_attest` (in every profile) does the same for `seq`. Both build the attestation **from
the ledger alone**: the spend entry, the `approval_decided`, `approval_vote` and `approval_quorum` entries of the
approval it used, and the last unexpired `verified_issued` record before it. Nothing from the request goes in, nothing
is written, and the same entry can be attested again any time (default validity 30 days, at most 90). In multi-agent
mode an agent can attest only its own entries; the owner's CLI can attest any entry (`--agent` filters).

Since 1.0 every spend entry records, under the ledger's hash chain, what an attestation needs: the approval it used
(`approval`), the SHA-256 of the execution-time simulation summary (what an approval message shows) and its verdict (`sim`), the digest of the limits
that guarded it (`envDigest`) and the full policy-file hash (`rules.sha256`). An entry written by 0.9 has none of
these and is attested as `format: 0` with the decision path `unrecorded` (unless a grant, session or mandate covered it):
an attestation never claims more than the ledger holds.

What an attestation contains: the entry (number, hash, time, USD value, tool and chain), the policy (file hash and
matched rules, the limits digest, the statement in force), the decision path (`policy`, `grant`, `session`, `mandate`,
`approval` with the channel and, in team mode, the quorum and one line per vote with the approver's key fingerprint),
the simulation hash and verdict, and the ledger head at issue. By default it names **no counterparty**; `--disclose
counterparty` adds it. The approval channel is a category (`owner-cli`, `approver-key-cli`, `telegram`, `decision-link`,
`admin-http`), never a username or chat id.

## Present it (agent)

The read-only MCP tool `verified_statement` (in every profile) returns the stored statement, a local check and
`how_to_verify`; `verified_attest` returns an attestation the same way. The agent hands `statement` or `attestation`
over as is: it cannot change either (the signature would break), cannot issue a statement and cannot make an
attestation say anything the ledger does not.

Binding to the paying wallet: the statement carries salted commitments to the agent's addresses. The tool also returns
`wallet_proof` (the salts). The agent shows a salt only to a counterparty it pays from that address, who knows the
address anyway; attached as `"disclosures": {"wallets": [...]}` (or passed with `--salt`), it lets the verifier check
that this statement belongs to the wallet that is paying, and not to some other agent.

## Verify it (anyone)

```bash
npx leeway-mcp verified verify statement.json --key <owner fingerprint>
npx leeway-mcp verified verify statement.json --key <owner fingerprint> --keys https://you.example/.well-known/leeway-verified.json --ledger ledger.jsonl
npx leeway-mcp verified verify attestation.json --key <owner fingerprint> --fetch-keys --ledger ledger.jsonl --statement statement.json
npx leeway-mcp verified verify attestation.json --key <issuer fingerprint> --offline      # no key document: pin the issuer key itself
npx leeway-mcp verified verify leeway-verified.json --key <owner fingerprint>              # the key document on its own
node server/src/verified-verify.js statement.json            # the same verifier, standalone
```

Or paste any of them into **https://leeway.icu/verify.html** (a static page: the document never leaves your browser;
Ed25519 and SHA-256 run in WebCrypto, from the same code as the CLI; the only network requests are the optional
on-chain check and, if you press Fetch, one https read of the key document without redirects).

The verifier needs no Leeway configuration, wallet or key. It never goes online unless asked: `--keys <url>` or
`--fetch-keys` (the URL the document names) read the key document over https without redirects; a statement's
on-chain check uses a public RPC unless `--offline`; with `--offline` every URL is refused. It checks:

| Check | Fails when |
|---|---|
| format | the document is not a v0 or v1 statement, a v1 attestation or a v1 key document, or has fields the format does not define |
| signature | any signed field was changed, or another key signed it |
| keys | (with a key document) the document does not verify, or is signed by a key other than `--key` |
| issuer | with a key document: the signing key is not listed, has the wrong role, was revoked, or the document was signed outside the key's validity window. Without one: the key differs from `--key` (without `--key`: a warning, never a clean pass) |
| time | expired, issued in the future, or valid for more than 90 days |
| consistency | a statement's thresholds contradict each other; an attestation's entry is after its issue, its path lacks its evidence, a team quorum is not met, or a pre-1.0 entry carries 1.0 evidence |
| onchain | (statements, disclosed permissions only, read-only RPC) another chain, no manager contract, a different permission hash, revoked, or ended |
| ledger | (`--ledger`) the export's hash chain breaks, its entry at the stated number has another hash, or (attestations) the entry's recorded evidence differs from what the attestation says |
| statement | (attestations, `--statement`) the statement is not the one named or is about another agent; a warning when the limits that guarded the entry differ from the ones it states |
| wallet | (statements, `--wallet`) the address is neither disclosed nor opens a commitment |

Exit code 0 when valid (warnings allowed), 1 when invalid, 2 on a usage error. A document whose signature does not
verify gets no summary: its values are shown as *claimed, NOT verified*. The verifier's verdict is never stronger than
valid.

Sharing a ledger export: `~/.leeway-mcp/ledger.jsonl` holds every counterparty and amount. Give it to an auditor
privately; do not publish it.

## Privacy

By default a statement contains no address and no counterparty: limits, approval rules, counts, hashes, the ledger
entry number and head, and (if configured) the on-chain allowance and period. An attestation contains the entry
number, hash, time and USD value, hashes, the decision path and, in team mode, approver ids and key fingerprints; no
counterparty unless disclosed. The entry number shows roughly how active the agent is. Everything else is opt-in.

## Limits

- **Multi-agent mode: one shared wallet.** Every agent of a server pays through its one signer, so every agent's
  statement commits to the same addresses. The statement says `subject.shared_wallet: true` and the verifier prints it:
  a wallet binding then shows that a payment came from this server, not from this particular agent. Attestations are
  per agent (`subject.agent_id` and the entry's `agentId` are checked against the export).
- **Team mode.** Approvals are approver votes up to a quorum, not owner signatures: the statement says
  `owner_signature_required: false` and states the quorum rules (`approval.team`); an attestation lists the votes. An
  approver who left the registry is listed by id with `fingerprint: null`.
- **The issuer key is held by the server.** It proves what that server's ledger says, nothing more. Rotate it when the
  host is rebuilt, revoke it when the host is suspect.
- One on-chain mechanism (Coinbase Spend Permissions on Base and Base Sepolia).
- Not anchored on chain, and no HTTP header for x402 payments yet (both planned, see the spec, section 10).

See also: [spec v1](specs/leeway-verified-v1.md) · [spec v0 (preview format)](spec/leeway-verified-v0.md) ·
[threat model](THREAT_MODEL.md) (S21, S21a, S21b) · [on-chain limits](ONCHAIN_LIMITS.md) · [policy as code](POLICY.md) ·
[multi-agent mode](MULTI_AGENT.md) · [team approvals](TEAM_APPROVALS.md)
