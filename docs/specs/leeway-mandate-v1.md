# Leeway Mandate v1: portable owner-signed spending mandates and ledger head anchors

Status: **preview** (1.6.0, on npm from 1.9.0, behind `LEEWAY_MANDATES=preview`). Implemented in `leeway-mcp` (`mandate` and
`ledger anchor` commands, MCP tool `list_mandates`, the browser verifier). Licence: MIT. Anyone may implement it.

> **Alignment, not conformance.** A Leeway mandate is aligned with the *shape* of AP2 mandates and of Verifiable
> Intent: a human principal states, with a signature, which agent may pay whom, how much, over which rails and until
> when, and every payment made under it can be traced back to that statement. It is **not an implementation of, nor
> certified against, those drafts**. Field names, encodings and signatures are Leeway's own, and nothing here claims
> interoperability with any network, wallet or card scheme.
>
> In one line: aligned with the shape of AP2 mandates / Verifiable Intent; not an implementation of, nor certified
> against, those drafts.

A mandate answers three questions a merchant, a facilitator, an auditor or a regulator asks about an agent payment:

1. **Who authorised it?** The owner key that signed the mandate (Ed25519, the same owner key as Leeway Verified).
2. **Within what limits?** The budget (amount, asset, period, per-payment cap), the payees, the rails, the chains, the
   validity window and the digest of the policy that was in force when the owner signed.
3. **Can you prove it?** Every payment made under a mandate is written to the hash-chained ledger with the mandate's
   digest; the mandate itself is embedded in the ledger when it is registered; and the ledger head can be anchored in a
   blockchain transaction. A ledger export is then checkable offline, by anyone, with the open verifier.

- Reference implementation: `server/src/mandate-core.js` (format, verifier, ledger analysis, anchor calldata;
  isomorphic), `server/src/mandates.js` (issuing, registry, coverage), `server/src/anchor.js` (anchors),
  `site/verify.html` with `site/js/verify-ledger.js` (browser verifier).
- Test vectors: [`vectors/mandate-v1.json`](vectors/mandate-v1.json), generated and re-verified by
  `server/scripts/mandate-vectors.mjs`; `server/test/mandates-core.js` runs them.
- Related: [Leeway Verified v1](leeway-verified-v1.md) (statements, attestations, key documents). A mandate reuses its
  envelope, canonical form and owner key; it adds one signing context.

The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.

---

## 1. Roles

| Role | Holds | Can |
|---|---|---|
| **Owner** | The owner key (passphrase-encrypted, unlocked only from a terminal) | Issue and revoke mandates |
| **Server** | The hash-chained ledger, the mandate registry | Match a payment that needs the owner's approval against the active mandates; record the mandate digest with the payment |
| **Agent** | Nothing | Read its active mandates (`list_mandates`). It can never create, change or widen one |
| **Verifier** | Ideally the owner key fingerprint, obtained out of band | Check a mandate, and a ledger export with the mandates and anchors it holds |

## 2. Document

The envelope is the Leeway Verified envelope without `disclosures`: `{"payload": {...}, "signature": {...}}`. Any other
envelope member makes the document malformed.

```json
{
  "payload": {
    "type": "leeway.mandate",
    "version": 1,
    "id": "lm_00112233445566aa",
    "issued_at": "2026-12-11T12:00:00.000Z",
    "expires_at": "2026-12-18T12:00:00.000Z",
    "issuer": { "alg": "Ed25519", "public_key": "<base64 SPKI>", "fingerprint": "AB:CD:…", "role": "owner" },
    "agent": { "agent_id": "research", "mode": "single-agent" },
    "budget": { "amount": 20, "asset": "USD", "period": "day", "max_per_payment": 5 },
    "payees": ["0x1212121212121212121212121212121212121212", "api.example.com"],
    "rails": ["mpp", "onchain", "x402"],
    "chains": ["base-sepolia"],
    "policy": { "env_digest": "<sha256 hex>", "file_sha256": null },
    "nonce": "0123456789abcdef0123456789abcdef",
    "purpose": "API credits for the research agent"
  },
  "signature": { "alg": "Ed25519", "public_key": "<base64 SPKI>", "value": "<base64>" }
}
```

| Field | Rule |
|---|---|
| `id` | `lm_` + 16 lower-case hex characters, random |
| `issued_at`, `expires_at` | ISO 8601 UTC; `expires_at` after `issued_at`, at most 90 days later |
| `issuer` | The owner key: `alg` Ed25519, base64 SPKI `public_key`, its SHA-256 `fingerprint`, `role` "owner" |
| `agent` | `agent_id` (1 to 32 of letters, digits, `_ . -`) and `mode`: `single-agent` or `multi-agent` |
| `budget.amount` | USD, > 0, at most 10^9, at most 6 decimals: what may be paid per `period` |
| `budget.asset` | `USD` (any priced payment counts at its USD value) or `USDC` (only payments that settle in USDC) |
| `budget.period` | `day` (UTC day), `week` (from Monday 00:00 UTC), `month` (from the 1st, UTC) or `total` (the whole validity window); a period never starts before `issued_at` |
| `budget.max_per_payment` | USD, > 0, at most `budget.amount` |
| `payees` | 1 to 32, **sorted, unique**: lower-case 0x addresses (on-chain recipients) or merchant hosts (`host` or `host:port`, lower case, no scheme, path or wildcard) |
| `rails` | sorted, unique subset of `mpp`, `onchain`, `paid-mcp`, `x402` |
| `chains` | 1 to 16 chain names (`base`, `base-sepolia`, …), sorted, unique |
| `policy.env_digest` | The Leeway Verified policy digest (Verified spec section 4.3) of the limits in force for this agent when the owner signed |
| `policy.file_sha256` | SHA-256 of the policy file in force, or `null` |
| `nonce` | 16 random bytes, hex: two mandates with the same terms have different digests |
| `purpose` | OPTIONAL, 1 to 200 characters, no control characters |

The shape is **strict**: an unknown member anywhere in the payload (top level or inside `issuer`, `agent`, `budget`,
`policy`) makes the document malformed. A verifier MUST NOT accept a limit it cannot interpret.

## 3. Canonical form, signature, digest

- Canonical JSON and signatures are exactly as in Leeway Verified v1 section 3 (RFC 8785 for the values a mandate
  holds; Ed25519).
- The signed bytes are the context line `leeway-mandate/v1\n` followed by the canonical JSON of `payload`. The context
  is distinct from every other Leeway document, so no other signature is ever a valid mandate signature.
- `signature.public_key` MUST equal `payload.issuer.public_key`.
- The **mandate digest** is the SHA-256 (lower-case hex) of the signed bytes. It is what the ledger records.

## 4. What a mandate covers (reference implementation)

A mandate is a standing owner approval within its terms. The server consults it **only for a payment that would
otherwise wait for the owner's approval** (the approval rule, the per-transaction limit or the remaining daily budget
asked for a human). A payment the policy allows by itself is recorded as today, and a payment outside every active
mandate behaves exactly as without mandates: the normal policy and approval path.

A payment is covered when all of the following hold, checked under the ledger lock right before signing:

1. The mandate is **registered** (its `mandate_issued` entry is in the ledger with this digest), **signed by the owner
   key the server pins**, not revoked, inside its validity window.
2. The **policy is unchanged**: the server's current limits digest and policy-file hash equal `policy.env_digest` and
   `policy.file_sha256`. After any policy change the owner issues a new mandate.
3. The payment's **rail, chain, payee and agent** are named by the mandate (multi-agent mode: the mandate's agent only;
   single-agent mode: the one agent). Rails map to executors: `x402` (an x402 payment over HTTP), `mpp` (an MPP charge),
   `paid-mcp` (an x402 payment for a paid MCP tool call), `onchain` (a plain native or ERC-20 transfer to a named
   address; no contract call, swap or allowance is ever covered).
4. With `budget.asset` `USDC`, the payment settles in USDC.
5. Its USD value is at most `max_per_payment`, and the spent USD in the current period (recorded payments plus
   reservations in flight) plus this payment is at most `budget.amount`.
6. Everything an intent mandate never waives still holds (docs/INTENTS.md): a deny, the hard cap, velocity limits,
   counterparty budgets, unknown reputation, unpriced value, simulation warnings, look-alike and new recipients, the
   policy file (it can still tighten the decision), the radar pause, and `LEEWAY_INTENT_DAILY_CAP_USD` for everything
   mandates cover in one UTC day.

Intent mandates (agent-proposed, owner-approved, docs/INTENTS.md) are tried first; a payment is charged to exactly one
permission.

The server also refuses to issue a mandate whose budget is above `min(LEEWAY_INTENT_MAX_USD, LEEWAY_HARD_CAP_USD)` or
whose per-payment cap is above the hard cap, and a mandate already issued stops covering anything when those limits are
lowered below it.

**Passkeys.** v1 mandates are signed by the owner key only. Passkey approvals (preview) sign a server-derived WebAuthn
challenge on a decision page; they are not a portable signature over a document, so they do not co-sign mandates.

## 5. Ledger records

| Entry kind | Fields (besides `seq`, `at`, `day`, `prev`, `hash`) | Meaning |
|---|---|---|
| `mandate_issued` | `mandate` (id), `mandateDigest`, `validUntil`, `issuer` (fingerprint), `envelope` (the signed mandate), `agentId` (when known) | The owner registered the mandate. Written before the mandate is stored, so it can never cover anything the ledger does not show. The first record of an id stands |
| `mandate_used` | the spend fields, plus `mandate` (id), `mandateDigest`, `rail`, `payee` | A payment covered by the mandate |
| `mandate_revoked` | `mandate`, `by` | The mandate covers nothing from this entry on, whatever the registry file says |
| `ledger_anchor` | `anchor: {seq, head}`, `chain`, `chainId`, `mode` (`recorded`, `sent` or `external`), `data` (the calldata), `txHash`, `explorer`, `from`, `to` (when sent) | A ledger head anchor (section 7) |

The `mandate_used` kind and the `mandate` field are shared with intent mandates (ids `M` + 16 hex); portable mandate
ids start with `lm_`.

## 6. Verification

### 6.1 A mandate document

A verifier MUST run every check and report each as pass, warn, fail or skip:

| Check | Fails when |
|---|---|
| `format` | The shape of section 2 does not hold |
| `signature` | The Ed25519 signature over the signed bytes does not verify, or `signature.public_key` differs from the issuer key |
| `issuer` | The fingerprint does not match the key, or a pinned owner key (fingerprint or base64 SPKI) was given and another key signed. Without a pin: **warn**, never pass |
| `time` | Issued in the future (more than 300 s), `expires_at` not after `issued_at`, valid for more than 90 days, or expired |
| `consistency` | (warn) A rail is named but no payee of its kind (an address for `onchain`, a host for the others) |
| `ledger` | With a ledger export: the chain does not verify; the ledger registered the id with another digest; the mandate was revoked; a payment recorded under it breaks its terms. **warn** when the ledger never registered it; skip without a ledger |

The verdict is `invalid` when any check fails, `valid-with-warnings` when any warns, `valid` otherwise. The one-line
summary is computed only when the signature verifies: the values of a document whose signature does not verify are
claims nobody signed.

A verifier reads the document as strict JSON: a duplicate member name at any depth, nesting deeper than 16 or data
after the value fails `format` (two parsers that keep different duplicates would show and verify different documents).
A `purpose` with an unpaired UTF-16 surrogate is malformed: it has no UTF-8 form, so the canonical bytes would differ
between implementations. The reference CLI (`leeway-mcp mandate verify`) exits 1 for any verdict when no owner key was
pinned (`--key`), unless the caller passes `--allow-unpinned`.

### 6.2 A ledger export

Given a ledger export (the `ledger.jsonl` lines), a verifier:

1. Recomputes the hash chain (Leeway Verified v1 section 5.3 step 1). Entries after the first break are not analysed.
2. For each `mandate_issued` entry: checks the embedded mandate's shape, owner signature and digest (it MUST equal
   `mandateDigest`), and, with a pinned key, the signer.
3. For each payment naming a portable mandate: it MUST carry the registered digest, follow the registration, precede
   any revocation, be dated inside the validity window, stay within `max_per_payment`, name a listed payee, chain and
   rail, and keep the period's spend within `budget.amount` (recomputed with the period rules of section 2).
4. For each `ledger_anchor` entry: the anchored entry MUST be an earlier entry of the export whose hash is the anchored
   head, and `data` MUST be the anchor calldata of that head (section 7).

`analyzeLedger` in `mandate-core.js` is the reference; the browser verifier shows its result. Neither makes any
network call: an anchor's explorer link is shown as text.

## 7. Ledger head anchors

An anchor publishes the ledger head (the hash of entry `seq`, which commits to every entry before it) in a blockchain
transaction, so that a later rewrite of the ledger before that entry is detectable against a public record.

- **Calldata** (56 bytes): the ASCII tag `leeway-anchor/v1` (16 bytes), `seq` as a big-endian uint64 (8 bytes), the
  32-byte head. The same head always gives the same calldata.
- **Transaction**: value 0, the calldata above, from the agent wallet, on a testnet by default (`base-sepolia`). It is
  sent to a fixed sink address (`0x000000000000000000000000000000000000dEaD` unless the owner names another with `--to`),
  not to the agent wallet itself: Leeway refuses calls with calldata to the agent's own account (account management is
  never signed by the agent), and this specification does not weaken that rule.
- `leeway-mcp ledger anchor` is a **dry run** by default: it prints the head, the calldata and the transaction it would
  send, and writes nothing. `--record` writes a `ledger_anchor` entry without sending (mode `recorded`). `--send` sends
  through the normal policy and approval path (the same gate as `send_transaction`, with the owner state in force as a
  server applies it; nothing is sent when the owner state cannot be verified); a mainnet chain needs `--mainnet`
  as well. `--tx <hash>` records a transaction the owner sent themselves with the printed calldata (mode `external`).
  Neither `--record` nor `--tx` proves anything by itself: a `recorded` anchor is a note inside the ledger it anchors,
  so it protects nothing against a rewrite of that ledger, and an `external` hash is stored as given, without looking it
  up (any well-formed hash is accepted). Only a transaction a verifier finds on the chain, carrying this head, is a
  public record.
- Export manifests (Leeway Verified export manifest v2) carry the ledger's latest anchors (`anchors`), and
  `ledger verify-export --ledger` checks them against the ledger copy.

An anchor proves that someone holding the sending key published this head on that chain at that block time. A verifier
that wants that assurance looks the transaction up on the chain itself; the reference verifier does not.

## 8. What a valid mandate proves, and what it does not

It proves that the holder of the owner key signed these terms for this agent, that nobody changed them since, and,
with a ledger export, that the server registered them, which payments it recorded under them and that those payments
stayed within the terms.

It does not prove who the owner is (compare the fingerprint with one the owner published), that the agent has no other
wallet or key outside Leeway, that a compromised server enforced the terms, or that any payment was a good idea. It is
not a certification: the verdict is `valid`, `valid-with-warnings` or `invalid`, nothing stronger.

## 9. Threat model notes

- **The agent widens a mandate** (edits the registry file, re-signs with its own key): the server checks the owner
  signature against the pinned owner key and the digest against the ledger's `mandate_issued` record on every use; a
  changed or re-signed mandate covers nothing.
- **A stale mandate after a policy loosening**: bound to the policy digest; it stops covering anything after any change.
- **Replay into another agent**: the agent binding is signed; in multi-agent mode only that agent's payments match.
- **Ledger rewritten to hide a payment**: the chain breaks, or the anchored head no longer matches.
- **Revocation hidden by restoring an old registry file**: revocation is a ledger entry; the registry file cannot undo it.

## 10. Versioning

`version` is 1. A verifier MUST refuse versions it does not know. Fields are added only with a new version and a new
signing context (`leeway-mandate/v2`).
