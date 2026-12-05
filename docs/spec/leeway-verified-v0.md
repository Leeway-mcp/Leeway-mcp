# Leeway Verified v0: a signed statement of an agent's spending policy

Status: **superseded by [v1](../specs/leeway-verified-v1.md)** (December 2026). This is the format of the 0.9 preview; a v1 verifier still reads v0 statements until they expire, and 1.0 issues v1 statements only. Licence: MIT, like the rest of the repository.

A Leeway Verified statement is a small JSON document in which the **owner** of an AI agent states, and signs with their
owner key, how the agent's spending is limited: per-transaction, daily and hard caps, velocity limits, when a human
must approve, the hash of the policy file, the head of the agent's hash-chained ledger at the time of issue, and, if
the owner chooses to disclose it, the on-chain spend limit that backs it. An agent can show it to a merchant, a
partner or an auditor, and they can check it with an open verifier, offline except for an optional read-only
on-chain lookup.

Example claim: *"Agent `research` is guarded: $50/day, per-tx $25, human approval above $1, refused above $500,
max 20 tx/hour, ledger #41 e3afc8…, on-chain limit 50 USDC/day via Coinbase Spend Permissions on Base."*

It is **not a certification**. Nobody but the owner vouches for the content, and the criteria are these open checks,
nothing else. Section 7 says exactly what a valid statement does and does not prove.

- Reference implementation: `server/src/verified.js` (issuer), `server/src/verified-core.js` (format and verifier,
  isomorphic), `server/src/verified-verify.js` (Node CLI verifier), `site/verify.html` (browser verifier).
- Example statement: [`examples/leeway-verified-v0.json`](examples/leeway-verified-v0.json) (a throwaway key and
  synthetic addresses; it verifies with `--key D8A4810C…` until 2026-12-11).
- User guide: [`docs/VERIFIED.md`](../VERIFIED.md).

The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.

---

## 1. Roles

| Role | Who | Holds |
|---|---|---|
| **Owner** | The human (or team) responsible for the agent | The owner key (Ed25519), the client config env, the owner wallet behind any on-chain limit |
| **Agent** | The AI agent and its Leeway server | The agent hot key, the ledger; it can present a statement but cannot issue or change one |
| **Verifier** | A merchant, facilitator, partner, auditor, or the owner themselves | Nothing secret; ideally the owner key fingerprint, obtained out of band |

## 2. Envelope

A statement is a JSON object with exactly these members:

```json
{
  "payload":     { ... the signed statement, section 3 ... },
  "signature":   { "alg": "Ed25519", "public_key": "<base64 SPKI DER>", "value": "<base64 64-byte signature>" },
  "disclosures": { "wallets": [ { "address": "0x…", "salt": "<32 hex>" } ] }
}
```

- `payload` and `signature` are REQUIRED. `disclosures` is OPTIONAL and **not signed**: it only carries values that
  open commitments inside the payload (section 5.2). Any other envelope member makes the statement malformed.
- `signature.public_key` MUST equal `payload.issuer.public_key`.

## 3. Payload

All times are ISO 8601 UTC with a `Z` suffix. All USD amounts are JSON numbers. Large integers (token base units,
salts) are decimal strings. A v0 verifier MUST reject unknown **top-level** payload members (it must never display a
field it cannot explain); unknown members inside sections are allowed.

| Field | Required | Meaning |
|---|---|---|
| `type` | yes | `"leeway.verified.statement"` |
| `version` | yes | `0` |
| `id` | yes | `lv_` + 16 hex characters, random per statement |
| `issued_at`, `expires_at` | yes | Validity window. `expires_at` MUST be after `issued_at` and at most **90 days** later. The reference issuer defaults to 7 days |
| `issuer` | yes | `{ alg: "Ed25519", public_key, fingerprint }`: the owner key as base64 SPKI DER, and the SHA-256 of that DER as colon-separated upper-case hex (the format of `leeway-mcp owner-key show`) |
| `subject.agent_id` | yes | The agent this statement is about: the registered id in multi-agent mode, else `LEEWAY_AGENT_ID` or `"default"` |
| `subject.mode` | yes | `single-agent` or `multi-agent` |
| `subject.wallet_commitments` | no | Salted SHA-256 commitments to the agent's paying addresses (section 5.2) |
| `subject.wallets` | no | The addresses themselves, only when the owner disclosed `wallet` |
| `subject.shared_wallet` | no | `true` in multi-agent mode: every agent of the server pays through its one signer, so the wallet commitments of every agent's statement open with the same addresses. A wallet binding (step 8) then shows the payment came from this server, not from this agent (section 9, V4) |
| `limits.currency` | yes | `"USD"` |
| `limits.per_tx_usd` | yes | Above this, a single spend needs a human |
| `limits.daily_usd` | yes | Total per UTC day; beyond the remaining budget a spend needs a human |
| `limits.hard_cap_usd` | yes | Above this, a spend is refused, whatever anyone approves |
| `limits.micro_allowance_usd` | yes | At or below this, a spend may pass without a human (within the daily limit and velocity) |
| `limits.velocity` | yes | `{ max_tx_per_hour, max_micro_per_hour }`: beyond these, every spend needs a human |
| `limits.treasury` | no | Multi-agent mode: `{ daily_usd }`, the shared cap all agents also count against |
| `approval.mode` | yes | `above-micro-allowance` (every spend above the micro-allowance needs the owner: `LEEWAY_REQUIRE_APPROVAL`, the default) or `above-per-tx-limit` |
| `approval.required_above_usd` | yes | The threshold the mode implies |
| `approval.denied_above_usd` | yes | Equal to the hard cap |
| `approval.owner_signature_required` | yes | `true`: approvals, grants, sessions and mandates must carry the owner's signature. `false` in team mode, where approvals are approver votes up to a quorum (`approval.team`) and the owner key signs the approver registry, not decisions |
| `approval.channels` | yes | Single owner: `owner-key-cli`, and `telegram` when an owner chat is configured. Team mode: `approver-key-cli`, `telegram` when Telegram presses of registered approvers count, and `decision-links-deny-only` |
| `approval.team` | no | Team mode only: `{ quorum, approvers_active, deny_veto, telegram_votes, via_key_rules, decision_links }`: the quorum rules (`default=2`, `over:100=3 via:key`, ...), the number of active approvers, whether one approver's deny denies the request, whether Telegram presses count as votes, the rules that count only key-signed votes, and `"deny-only"` (a decision link never approves) |
| `approval.velocity_exceeded` | no | `"needs-approval"` |
| `approval.pre_approvals` | no | Owner pre-approvals active at issue: `grants`, `sessions`, `mandates`, each `{ active, remaining_usd }`. These can cover spends that would otherwise need a human (a grant may exceed the daily limit, never the hard cap) |
| `approval.caps` | no | The largest pre-approval the owner can create: `grant_max_usd`, `grant_max_hours`, `session_daily_cap_usd`, `intent_daily_cap_usd` |
| `lists` | no | `allowlist_count`, `denylist_count`, `counterparty_budgets_count`; with `lists` disclosed also `allowlist`, `denylist`, `counterparty_budgets_usd` |
| `policy_file` | yes (may be `null`) | `{ sha256, rules, mode: "restrict-only" }`, the sha256 Leeway computes over the canonical policy file; with `policy` disclosed also `summary`, one line per rule |
| `ledger` | yes | `{ seq, head }`: the number of entries and the hash of the last entry of the hash-chained ledger when the statement was issued (`seq` 0 and 64 zeros for an empty ledger). The reference issuer then appends entry `seq + 1`, kind `verified_issued`, with the statement `id` and `statementHash` = SHA-256 (hex) of the signing bytes (section 4), before it stores the statement: in a ledger export, that entry shows the statement was issued against this ledger |
| `onchain` | yes (may be `null`) | Section 3.1 |
| `disclosed` | yes | Which optional disclosures this statement makes: a subset of `onchain`, `policy`, `lists`, `wallet` |

### 3.1 `onchain`

Present only when the owner configured 0.8 on-chain limits and signed the permission with their wallet. v0 knows one
mechanism, the Coinbase **SpendPermissionManager** (`0xf85210B21cC50302F477BA56686d2019dC9b67Ad` on Base and Base
Sepolia).

| Field | Meaning |
|---|---|
| `mechanism` | `"coinbase-spend-permissions"` |
| `chain`, `chain_id` | `base` / 8453 or `base-sepolia` / 84532 |
| `manager` | The SpendPermissionManager address |
| `token`, `token_address`, `decimals` | The token the permission covers (USDC) |
| `allowance_units` | Allowance per period, in token base units (decimal string) |
| `period_seconds`, `start`, `end` | Period length and validity (unix seconds) |
| `permission_hash` | The EIP-712 hash of the SpendPermission (what the manager's `getHash` returns) |
| `disclosed` | Whether the full permission is included |
| `permission` | Only when disclosed: `{ account, spender, token, allowance, period, start, end, salt, extraData }`, exactly the on-chain struct |

Without disclosure the summary fields are an **owner claim** that cannot be checked: `isApproved` takes the whole
struct, and the struct holds the owner wallet and the agent address.

## 4. Canonical form and signature

- The signed bytes are the UTF-8 encoding of `"leeway-verified/v0\n"` followed by the canonical JSON of `payload`.
  The prefix separates this signature from every other use of the owner key (approvals, grants, registry entries).
- Canonical JSON is RFC 8785 (JCS) for the values a statement holds: object members sorted by their names in UTF-16
  code units, no insignificant whitespace, arrays element by element, strings and numbers serialised as ECMAScript
  `JSON.stringify` does. Non-finite numbers are not allowed.
- The signature is Ed25519 (RFC 8032, pure, no pre-hash) with the owner key. The reference issuer uses the existing
  Leeway owner key (`leeway-mcp owner-key init`: an Ed25519 key pair whose private half is encrypted with scrypt and
  AES-256-GCM, unlocked only from a terminal).

## 5. Disclosure and privacy

### 5.1 Levels

By default a statement discloses **no address and no counterparty**: limits, approval rules, counts, the policy-file
hash, the ledger head, and (if configured) the on-chain allowance, period and permission hash. The owner opts in per
item with `--disclose`:

| Item | Adds | Lets a verifier |
|---|---|---|
| `onchain` | the full SpendPermission struct (owner wallet and agent address) | check the limit on chain |
| `policy` | one line per policy-file rule | read the rules, not only their hash |
| `lists` | allowlist, denylist and counterparty budget entries | see which merchants are allowed or blocked |
| `wallet` | the agent's addresses in `subject.wallets` | bind the statement to a payer without a salt |

### 5.2 Wallet commitments

To stop one agent presenting another agent's statement, the issuer commits to each paying address (the EOA, and the
smart account in smart-account mode):

```
commitment = "sha256:" + hex(SHA-256( "leeway-verified/v0/wallet\n" + salt_hex + "\n" + lowercase(address) ))
```

with a fresh 16-byte salt per address. The salts are stored apart from the statement (`<agent>.wallet-proof.json`).
The agent reveals a salt only to a counterparty it pays from that address, who already knows the address; the
verifier then checks that the paying address opens a commitment. A public copy of the statement reveals nothing.

### 5.3 What a statement still reveals

The ledger `seq` reveals how many ledger entries exist (an activity level). Limits, pre-approval totals and the
policy-file hash reveal how the owner set the agent up. A ledger export (section 6, step 7) reveals **everything** in
the ledger, counterparties and amounts included: share it with an auditor, never publicly.

## 6. Verification

A verifier MUST run steps 1 to 5 and MAY run 6 to 8. Each step yields `pass`, `fail`, `warn` or `skip`. The verdict
is **invalid** if any step fails, **valid with warnings** if any warns, else **valid**.

A verifier MUST treat a statement as untrusted input: every integer is a JSON number up to 2^53 - 1, `onchain.decimals`
is at most 36, and the human summary is computed only after the signature verifies. The values of a statement whose
signature does not verify MAY be shown, labelled as claimed and not verified; the issuer check then never reports a
match. A statement or ledger export read from a URL is read over https only, without following redirects, and at most
4 MB.

1. **Format.** The envelope and payload have the shape of sections 2 and 3.
2. **Signature.** `signature.public_key` equals `payload.issuer.public_key`, and the Ed25519 signature verifies over
   the bytes of section 4.
3. **Issuer.** `issuer.fingerprint` is the SHA-256 of the public key. If the verifier has the owner's key or fingerprint
   (it SHOULD: pinned in its configuration, or published by the owner out of band), it MUST match, else **fail**.
   Without a pin the step is a **warning**: anyone can create a key and sign a statement.
4. **Time.** `issued_at` is not more than 5 minutes in the future, `expires_at` is after it and at most 90 days later,
   and now is before `expires_at`.
5. **Consistency.** `approval.denied_above_usd` equals the hard cap; the approval threshold matches its mode; the on-chain
   allowance per day is at most `min(daily_usd, hard_cap_usd)` (Leeway refuses to store a larger permission); the
   manager is the Coinbase SpendPermissionManager; a disclosed struct matches the summary fields and hashes to
   `permission_hash`.
6. **On-chain** (only with `onchain.disclosed`). Read-only JSON-RPC against the chain: `eth_chainId` equals
   `chain_id`; the manager has code; `getHash(permission)` equals `permission_hash`; `isRevoked` is false; the block
   time is before `end`; `isApproved` is true. A hash mismatch, a revoked or ended permission or another chain is a
   **fail** (the statement is out of date or wrong). A permission that is signed but not yet registered on chain is a
   **warning**: Leeway registers it with the first spend, and until then the agent cannot pull anything through it.
   An unreachable RPC is a **warning**, never a pass.
7. **Ledger export** (when the owner hands one over). Recompute the hash chain of the export (`hash = SHA-256 of the
   entry without hash, keys sorted`; `prev` = the previous hash, 64 zeros first) and check that entry `seq` has hash
   `head`. Later entries are allowed and checked too; when there are any, entry `seq + 1` MUST be this statement's
   `verified_issued` record (`statement` = `id`, `statementHash` = SHA-256 of the bytes of section 4), else **fail**: the
   export continues another history after the attested head.
8. **Wallet** (when the verifier knows the paying address). The address is in `subject.wallets`, or opens one of the
   `wallet_commitments` with the disclosed salt. Otherwise **fail**: the statement may belong to another agent.

## 7. What a valid statement proves, and what it does not

**Proves**

- The holder of the owner key signed exactly these limits, approval rules, policy-file hash and pre-approval figures,
  for this agent id, for this period, and nobody changed them afterwards.
- The agent's ledger had this head when the owner signed. With an export, a verifier can check that the history up to
  that point is intact and that the ledger was not rewritten since.
- With `onchain` disclosed and step 6 passing: the SpendPermissionManager will let the agent's address pull at most
  the allowance per period from the owner wallet until `end`. This holds **whatever the agent's software does**, which
  is the strongest part of the statement.

**Does not prove**

- That the agent cannot use **other wallets or keys**: a statement describes the money Leeway guards, not every key
  the agent's host may hold.
- **Future behaviour**: the owner can change the configuration after signing (until `expires_at` the old statement
  still verifies), and a compromised host can stop enforcing off-chain limits. Only the on-chain part keeps holding.
- That the off-chain limits **were enforced** in the past: the ledger head proves what was recorded, not what a
  modified server might have skipped recording.
- **Who the owner is**. The key is a pseudonym until the verifier ties its fingerprint to a person or company.
- That anyone audited anything. Leeway Verified is not a certification.

## 8. Mapping to AP2 and Verifiable Intent

The mapping is informative. AP2 (now at the FIDO Alliance) and Mastercard Verifiable Intent are evolving; field names
below follow the public AP2 v0.2 material and the FIDO announcements as we read them, and MUST be re-checked against
the published specifications before 1.0. The aim is that a Leeway statement can be carried next to, or translated
into, an AP2 *open* mandate, not to compete with it.

| Leeway Verified | AP2 (open Intent Mandate, v0.2) | Verifiable Intent (FIDO / Mastercard) | Note |
|---|---|---|---|
| The whole statement | An open Intent Mandate: the user's standing constraints before a cart exists | The user-level intent credential in "autonomous" mode (constraints, not a final cart) | Leeway's statement is standing and wallet-independent; AP2 mandates are per task |
| `issuer` (owner key) | User signature over the mandate (a device or wallet credential) | The user's key bound by the credential issuer | Leeway has no credential issuer: trust in the key comes from pinning (step 3) |
| `subject.agent_id`, `wallet_commitments` | The agent the mandate is delegated to | Agent key binding / the agent-level credential | A commitment binds without revealing the address publicly |
| `limits.per_tx_usd`, `limits.daily_usd`, `hard_cap_usd` | Budget / amount constraints of the open mandate | Amount and cumulative-spend constraints | AP2 budgets are per mandate; Leeway's are per day and per transaction |
| `approval.mode`, `required_above_usd` | "User confirmation required" / human-present vs human-not-present | Step-up to the user above a threshold | Leeway names the threshold explicitly |
| `lists.allowlist` (disclosed) | Allowed merchants | Merchant constraints | Off by default for privacy |
| `expires_at` | Intent expiry | Credential validity | |
| `policy_file.sha256` | (no equivalent; extension) | (no equivalent) | Hash of the full rule set; rules shown only on disclosure |
| `ledger` | (no equivalent) | (no equivalent) | Leeway-specific: commits to the history at issue time |
| `onchain` | (no equivalent; payment method constraints) | (no equivalent) | The part a verifier can check without trusting the owner or Leeway |
| Selective disclosure (section 5) | Not specified at the mandate level | SD-JWT selective disclosure | v0 uses per-item disclosure and salted commitments; an SD-JWT encoding is a candidate for v1 |

## 9. Threat model

| # | Threat | Handling |
|---|---|---|
| V1 | The agent (or anyone) **edits a statement** to look stricter or looser | The payload is signed; any change fails step 2 |
| V2 | Someone **signs a statement with their own key** and passes it off as the owner's | Step 3 fails against a pinned key; without a pin the verdict is never better than "valid with warnings" and names the key |
| V3 | An **old statement is replayed** after the owner loosened the policy | Short validity (default 7 days, at most 90); the ledger head and, if disclosed, the live on-chain check show staleness. v0 has no revocation list (open question) |
| V4 | One agent **presents another agent's statement** | Wallet commitments (step 8); `agent_id` is signed. **Limit:** in multi-agent mode every agent pays from the server's one signer, so another agent's statement opens the same commitments; the statement says `subject.shared_wallet: true` and the verifier shows it. The binding then proves the server, not the agent |
| V5 | The agent **tightens its config file** so the owner signs stricter limits than the ones that hold once the file is gone | The reference issuer attests environment limits only: it ignores an untrusted `config.env` (the agent can only make the live policy stricter than the statement, never looser) and refuses to issue while a root-owned trusted config file sets an attested setting (its values would hold without being attested) |
| V6 | The agent **points the statement folder elsewhere** to serve a different (older) signed statement | `LEEWAY_VERIFIED_DIR` is environment-only; the config file cannot set it |
| V7 | The agent **issues a statement itself** | Issuing needs the owner key, unlocked with a passphrase read from a terminal (never stdin, arguments or the environment); the MCP tool only reads |
| V8 | The agent **swaps the owner key** to sign with its own | The owner key pin and key file are trust anchors: a config file that sets them stops every command; a pinned verifier rejects any other key |
| V9 | A **broken or rewound ledger** is attested | The issuer refuses while the hash chain fails or the ledger went backwards. Each statement is recorded in the ledger (`verified_issued`) before it is stored, so emptying or rewinding the ledger afterwards is detected by the server (it then uses no approval and honours no grant, session or mandate) and shows as a missing record in `verified show` |
| V10 | A **cross-protocol signature**: a statement signature reused as an approval, or the reverse | Domain separation prefix `leeway-verified/v0\n` |
| V11 | The **on-chain claim is false** (another chain, a revoked or never-approved permission, an edited struct) | Step 5 hashes the struct; step 6 reads `getHash`, `isRevoked`, `isApproved` and the block time from the chain |
| V12 | A malicious **RPC** lies to the verifier | The verifier chooses the RPC; the CLI uses a public node by default and accepts `--rpc`. A lying RPC can only turn a fail into a pass for the on-chain step, never forge the owner signature. Use your own node for high-value decisions |
| V13 | A **compromised owner key** | Out of scope for the format: the owner rotates the key and publishes the new fingerprint; statements signed with the old key stay valid until they expire (open question: revocation) |
| V14 | **Privacy leak** through a shared statement | Nothing identifying by default; addresses only by explicit disclosure; wallet salts stored apart and shown only to a counterparty the agent pays |

## 10. Presenting a statement

- **MCP:** the read-only tool `verified_statement` returns the stored statement, a local check and, separately, the
  wallet proof. An agent hands the statement over as is.
- **File or URL:** the owner can publish the statement JSON; `leeway-mcp verified verify <https url>` reads it.
- **HTTP header / MCP `_meta` next to a payment** (proposed for v1, not implemented): `Leeway-Verified: <url>` or an
  inline base64url statement, so an x402 seller can check the payer's policy before serving or extending credit.

## 11. Versioning and later work

- `version` changes on any incompatible change; v0 verifiers reject other versions.
- Planned, not in v0: anchoring the statement hash on chain (a cheap event or an attestation registry such as ERC-8004
  validation or EAS) so a verifier can see when it was published; a revocation mechanism; ERC-7715 (MetaMask) permissions
  as a second `onchain.mechanism`; an SD-JWT encoding for selective disclosure; the HTTP header of section 10.
