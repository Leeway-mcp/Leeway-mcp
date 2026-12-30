# Leeway Verified v1: signed statements and per-payment attestations of an agent's spending policy

Status: **1.0** (December 2026). Implemented in `leeway-mcp` (`verified` command, MCP tools `verified_statement` and
`verified_attest`, verifier CLI and browser page). Licence: MIT, like the rest of the repository. Anyone may implement
it. The 0.9 preview format ([v0](../spec/leeway-verified-v0.md)) remains readable: a v1 verifier accepts v0 statements
(section 10).

Leeway Verified is three small JSON documents, each signed with Ed25519 over canonical JSON:

| Document | Who signs | Says |
|---|---|---|
| **Statement** (`leeway.verified.statement`) | The owner, with the owner key | How the agent's spending is limited: caps, velocity, when a human must approve, the policy-file hash, the ledger head at issue, the on-chain limit if disclosed |
| **Attestation** (`leeway.verified.attestation`) | The agent's server, with an issuer key the owner lists | That one ledger entry (a spend) was guarded by a specific policy, and which decision path let it through |
| **Key document** (`leeway.verified.keys`) | The owner, with the owner key | Which owner and issuer keys are valid, from when to when, and which are revoked |

Anyone can verify them with an open verifier, offline (the only optional network calls are a read-only on-chain
lookup for a statement and one https fetch of the key document). **It is not a certification.** Nobody but the owner
vouches for the content, the criteria are these open checks, and a verifier MUST never label anything "certified".
Section 8 says exactly what a valid document does and does not prove.

- Reference implementation: `server/src/verified.js` (issuer), `server/src/verified-core.js` (formats and verifier,
  isomorphic), `server/src/verified-verify.js` (Node CLI verifier), `site/verify.html` (browser verifier).
- Test vectors: [`vectors/verified-v1.json`](vectors/verified-v1.json), generated and re-verified by
  `server/scripts/verified-vectors.mjs`; `npm test` runs them.
- User guide: [`docs/VERIFIED.md`](../VERIFIED.md).

The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.

---

## 1. Roles

| Role | Who | Holds |
|---|---|---|
| **Owner** | The human (or team) responsible for the agent | The owner key (Ed25519, passphrase-encrypted, unlocked only from a terminal), the client config env, the owner wallet behind any on-chain limit, the site where the key document is published |
| **Server** | The Leeway server the agent talks to | The issuer key (Ed25519, held unattended so it can sign attestations on request), the hash-chained ledger |
| **Agent** | The AI agent | Nothing: it can fetch a statement or an attestation through read-only tools and hand them over; it cannot issue, change or widen either |
| **Verifier** | A merchant, facilitator, partner, auditor, or the owner | Nothing secret; ideally the owner key fingerprint, obtained out of band, and the owner's key document |

## 2. Envelope

Every document is a JSON object:

```json
{
  "payload":     { "type": "...", "version": 1, ... },
  "signature":   { "alg": "Ed25519", "public_key": "<base64 SPKI DER>", "value": "<base64 64-byte signature>" },
  "disclosures": { ... }
}
```

- `payload` and `signature` are REQUIRED. `disclosures` is OPTIONAL, **not signed**, and allowed on statements only
  (section 4.5). Any other envelope member makes the document malformed.
- `signature.public_key` MUST equal the key the payload names (`payload.issuer.public_key`, or `payload.owner.public_key`
  for a key document).

## 3. Canonical form and signatures

- Canonical JSON is RFC 8785 (JCS) for the values these documents hold: object members sorted by name in UTF-16 code
  units, no insignificant whitespace, arrays element by element, strings and numbers serialised as ECMAScript
  `JSON.stringify` does. Non-finite numbers are not allowed; integers stay within 2^53 - 1.
- The signed bytes are the UTF-8 encoding of a **context line** followed by the canonical JSON of `payload`. One context
  per document type and version, so a signature over one kind of document is never valid over another, and never
  valid as an approval, grant or registry signature of the owner key:

  | Document | Context |
  |---|---|
  | statement v1 | `leeway-verified/v1\n` |
  | statement v0 | `leeway-verified/v0\n` |
  | attestation v1 | `leeway-verified/v1/attestation\n` |
  | key document v1 | `leeway-verified/v1/keys\n` |

- The signature is Ed25519 (RFC 8032, pure, no pre-hash).
- A **fingerprint** is the SHA-256 of the SPKI DER of a public key, written as colon-separated upper-case hex (the
  format of `leeway-mcp owner-key show`). Verifiers compare fingerprints after stripping separators and case.
- The test vectors give `signing_bytes_sha256` for every document: the SHA-256 of the exact bytes signed.

## 4. Statement

A statement is as in [v0, section 3](../spec/leeway-verified-v0.md#3-payload), with these changes:

| Field | v1 |
|---|---|
| `version` | `1` |
| `issuer.role` | REQUIRED, `"owner"`: a statement is signed by an owner key |
| `issuer.keys` | OPTIONAL: the https URL where the owner publishes the key document (section 6) |

Everything else is unchanged: `id` (`lv_` + 16 hex), `issued_at` / `expires_at` (at most **90 days**, default 7),
`subject`, `limits`, `approval` (with `team` in team mode), `lists`, `policy_file`, `ledger`, `onchain`, `disclosed`.
A v1 verifier MUST reject unknown top-level payload members; unknown members inside sections are allowed and shown.

### 4.1 Disclosure and wallet commitments

Unchanged from v0 (section 5): by default no address and no counterparty; `--disclose onchain,policy,lists,wallet`
opts in per item. Wallet commitments are
`"sha256:" + hex(SHA-256("leeway-verified/v0/wallet\n" + salt_hex + "\n" + lowercase(address)))` with a fresh 16-byte
salt per address; the tag did not change because the scheme did not.

### 4.1a Policy locks (`limits.locks`, OPTIONAL, 1.15)

`limits.locks` lists the owner's policy locks in force when the statement was issued: `[{id, until, rules}]`, `id`
`pl_` + 16 hex, `until` an ISO 8601 UTC time, `rules` an object from setting names to values (a number is a ceiling,
`true` keeps the approval rule on, a list of chains bounds execution, a duration text is the shortest loosen delay).
A lock is an owner-signed ledger entry that the issuer checked against the owner keys of its owner-state history
(docs/POLICY_LOCK.md). Lists that name addresses (`LEEWAY_TRADE_ROUTERS`, `LEEWAY_TRADE_TOKEN_CAPS`,
`LEEWAY_REDUCE_EXITS`) are `"sha256:" + hex(SHA-256(list text))` unless `lists` is disclosed: a verifier who holds the
list can check it, but the hash is not salted, so a short list of well-known contracts can be guessed. Verifiers that do
not know the member show it as an unknown member of `limits`.

### 4.2 The `verified_issued` ledger record

Unchanged: the issuer appends entry `seq + 1`, kind `verified_issued`, with the statement `id`, `statementHash`
(SHA-256 hex of the signing bytes), `expiresAt`, the issuer fingerprint, `attestedSeq` and `agentId`, before storing the
statement. Attestations use it to name the statement that was in force (section 5.2).

### 4.3 The policy digest

The limits a statement states can be reduced to one hash that the server also writes to every spend entry (section
5.1), so an attestation can be matched against a statement:

```
policy_digest = hex(SHA-256(canonical({
  "currency": "USD",
  "daily_usd": limits.daily_usd, "per_tx_usd": limits.per_tx_usd, "hard_cap_usd": limits.hard_cap_usd,
  "micro_allowance_usd": limits.micro_allowance_usd,
  "max_tx_per_hour": limits.velocity.max_tx_per_hour, "max_micro_per_hour": limits.velocity.max_micro_per_hour,
  "require_approval": approval.mode == "above-micro-allowance"
})))
```

The vectors file carries one input object and its digest (`fixtures.policy_digest_input`, `fixtures.policy_digest`).

### 4.4 Verification of a statement

Steps 1 to 8 of v0 section 6 apply (format, signature, issuer, time, consistency, on-chain, ledger export, wallet),
with the issuer step extended by the key document (section 7). The check ids a verifier reports are `format`,
`signature`, `keys`, `issuer`, `time`, `consistency`, `onchain`, `ledger`, `wallet`.

### 4.5 Disclosures

The unsigned `disclosures.wallets` list (`{address, salt}`) opens wallet commitments, as in v0.

## 5. Attestation

An attestation says: *entry N of this agent's ledger, with this hash, was guarded by this policy and let through by this
decision path.* It is built **from the ledger only**: the reference implementation reads the spend entry, the
`approval_decided`, `approval_vote` and `approval_quorum` entries of the approval it used, and the last unexpired
`verified_issued` record before it, and copies nothing from the request that asked for it. Nothing is written when an
attestation is issued; the same entry can be attested again at any time.

### 5.1 What the ledger records (reference implementation, 1.0)

Since 1.0 every spend entry of the hash-chained ledger carries, under the chain hash:

| Field | Meaning |
|---|---|
| `approval` | The id of the owner or team approval the spend used (absent for a spend no human approved) |
| `grant`, `session`, `mandate` | The owner pre-approval that covered it (as before 1.0) |
| `rules` | `{sha256, matched}`: the full SHA-256 of the policy file in force and the rules that matched (before 1.0: the first 16 hex of the hash) |
| `sim` | `{sha256, verdict}`: SHA-256 of the canonical JSON of `{details, verdict}`, where `details` is the summary of the simulation run at execution time (assets out and in, allowances granted, warnings, risk: what an approval message shows) and `verdict` its verdict. An entry recorded without a simulation (a $0 revoke, housekeeping) has none |
| `envDigest` | The policy digest (section 4.3) of the limits that guarded the spend: the live policy of the server, for the agent's own limits in multi-agent mode |

An entry without `envDigest` was written before 1.0 and is attested as `entry.format: 0`.

### 5.2 Payload

All times ISO 8601 UTC. A verifier MUST reject unknown top-level members.

| Field | Required | Meaning |
|---|---|---|
| `type` | yes | `"leeway.verified.attestation"` |
| `version` | yes | `1` |
| `id` | yes | `la_` + 16 hex characters, random per attestation |
| `issued_at`, `expires_at` | yes | Validity window: at most **90 days**, default 30. An attestation that ran out is simply issued again from the ledger |
| `issuer` | yes | `{alg: "Ed25519", public_key, fingerprint, role, keys?}`: the signing key; `role` is `"issuer"` (the server's key) or `"owner"`; `keys` the optional https URL of the key document |
| `subject` | yes | `{agent_id, mode}` as in a statement: the agent whose entry this is |
| `entry.seq` | yes | The ledger entry number (1 or more) |
| `entry.hash` | yes | The entry's chain hash (64 hex) |
| `entry.at` | yes | The entry's timestamp |
| `entry.kind` | yes | `spend` or `mandate_used` |
| `entry.value_usd` | yes | The recorded USD value |
| `entry.format` | yes | `1` for an entry with the 1.0 evidence fields, `0` for an older entry |
| `entry.tool`, `entry.chain` | no | As recorded (`tx`, `swap`, `x402`; the chain name) |
| `entry.counterparty` | no | Only with `counterparty` disclosed (section 5.4) |
| `policy.file` | yes (may be `null`) | `{sha256, matched}` from the entry (16 or 64 hex) |
| `policy.env_digest` | yes (may be `null`) | The entry's `envDigest`; `null` for a format-0 entry |
| `policy.statement` | yes (may be `null`) | `{id, hash, seq}`: the statement in force when the entry was recorded (the last `verified_issued` record for this agent before the entry whose `expiresAt` is after `entry.at`), with its `statementHash` and the record's entry number |
| `decision.path` | yes | `policy` (allowed within every limit, no human), `grant`, `session`, `mandate` (covered by that owner pre-approval), `approval` (a human or a team approved this exact action), or `unrecorded` (format-0 entry without a pre-approval: the ledger does not say) |
| `decision.grant` / `session` / `mandate` | with that path | The pre-approval's id |
| `decision.approval` | with path `approval` | `{id, channel, decided_at?, team?}`. `channel` names how the decision reached the server, from the ledger's `approval_decided.by`: `owner-cli`, `approver-key-cli`, `telegram`, `decision-link`, `admin-http`, `other`, or `unrecorded` when the ledger holds no decision record. Never a username or chat id |
| `decision.approval.team` | team mode | `{quorum, required, approved, votes}`: the quorum rules recorded for the request (`default=2`, `over:100=3 via:key`, ...), the largest N required, the approving votes counted, and one `{approver, fingerprint, via, decision}` per vote (`fingerprint`: the SHA-256 fingerprint of the approver's Ed25519 key as the registry holds it when the attestation is issued, which after an approver key rotation is not the key that signed the vote; `null` when the approver is no longer in the registry; `via`: `key` or `telegram`) |
| `simulation` | yes (may be `null`) | `{sha256, verdict}` from the entry |
| `ledger` | yes | `{seq, head}`: the ledger head when the attestation was issued |
| `disclosed` | yes | A subset of `counterparty` |

### 5.3 Verification of an attestation

A verifier MUST run steps 1 to 5 and MAY run 6 and 7. Each step yields `pass`, `fail`, `warn` or `skip`; the verdict is
**invalid** if any step fails, **valid with warnings** if any warns, else **valid**. The human summary is computed only
after the signature verifies; the values of an attestation whose signature does not verify MAY be shown, labelled
*claimed, NOT verified*.

1. **Format** (`format`): the shape of sections 2 and 5.2, with every integer bounded and every string short.
2. **Signature** (`signature`): `signature.public_key` equals `issuer.public_key` and the Ed25519 signature verifies over
   the bytes of section 3 with the attestation context.
3. **Keys and issuer** (`keys`, `issuer`): `issuer.fingerprint` is the SHA-256 of the key. Then, with the owner's key
   document (section 7): the document verifies against the pinned owner key, the signing key is listed with role
   `issuer` or `owner`, `issued_at` is inside its validity window, and it is not revoked; otherwise **fail**. Without a
   key document, the signing key MUST equal the pinned key (`--key`), else **fail**; with neither, **warn**: anyone can
   make a key and sign an attestation.
4. **Time** (`time`): `issued_at` not more than 5 minutes in the future, `expires_at` after it and at most 90 days
   later, now before `expires_at`.
5. **Consistency** (`consistency`): `entry.at` is not after `issued_at`; `entry.seq <= ledger.seq`;
   `policy.statement.seq < entry.seq`; the path's evidence is present and nothing else's is (a `grant` field with path
   `approval` is a fail); with `team`, `approved` equals the approving votes listed and is at least `required`; a
   format-0 entry carries no approval link, simulation hash or digest, and a format-1 entry is never `unrecorded`;
   `entry.counterparty` is present exactly when `counterparty` is disclosed.
6. **Ledger export** (`ledger`): recompute the chain (as v0 step 7), check that entry `ledger.seq` has hash
   `ledger.head`, and that entry `entry.seq` has hash `entry.hash`, is a spend, and carries exactly what the
   attestation states: `at`, `valueUsd`, `kind` (`spend` when the entry has none), `tool` and `chain` (absent on both
   sides or equal), `format` (`1` if and only if the entry has `envDigest`), `grant`/`session`/`mandate`/`approval`,
   `sim.sha256` and `sim.verdict`, `rules.sha256` and `rules.matched`, `envDigest`, `agentId` (multi-agent mode) and
   the counterparty (when disclosed). Then the evidence behind the decision, from the entries **before** `entry.seq`:
   - `policy.statement` MUST be the last `verified_issued` record for this agent whose `expiresAt` is after
     `entry.at` (`id`, `statementHash`, `seq`), or `null` when there is none;
   - with `decision.approval`: the last `approval_decided` for that approval id MUST exist, and its `by` MUST map to
     `channel` (section 5.2) and its `at` to `decided_at` (a missing record is allowed only for channel `unrecorded`
     without `decided_at`); with `team`, the `approval_quorum` record MUST exist and its `need` MUST give `quorum` and
     `required`, and the `approval_vote` entries (subject `approval`, that target) MUST match `votes` one to one, in
     ledger order, on approver, `via` and `decision`, with `approved` the number of approving votes; without `team`,
     the export MUST hold no quorum record and no votes for that approval.

   Any difference is a **fail**: an attestation can describe only what the ledger holds. Approver fingerprints are not
   in the ledger and are not checked here (section 5.2).
7. **Statement** (`statement`): given the statement the attestation names, verify it **as of `entry.at`** (it had to be
   in force then) with the same pinned key: every statement step that fails (format, signature, issuer, time at
   `entry.at`, consistency) fails this step, and the report lists the statement checks that ran. With a key document,
   the statement's signing key MUST have status `valid` with role `owner` at the statement's `issued_at`. Then
   `policy.statement.id` and `hash` MUST match it and it MUST be about the same `agent_id` and `mode` (**fail**
   otherwise). Finally compare the policy digest of its limits (section 4.3) with `policy.env_digest`: equal is a
   **pass** (a **warn** when the statement itself verified with warnings); different is a **warn** (a config file
   tightened the live limits, or the agent's own limits applied), never a pass.

### 5.4 Disclosure and privacy

By default an attestation names no counterparty: the entry number, hash, time and value, the policy hashes, the
decision path and, in team mode, the approver ids and key fingerprints. Only the owner (CLI) MAY add `counterparty`
with `--disclose counterparty`; the MCP tool takes no disclosure option. The entry number reveals the agent's activity level; the ledger export
that a verifier may ask for reveals everything (counterparties and amounts): give it to an auditor, never publish it.

## 6. Key document and key hygiene

The owner publishes one key document at `https://<their site>/.well-known/leeway-verified.json` (any https URL works;
statements and attestations MAY name it in `issuer.keys`). It is signed with the owner key.

| Field | Required | Meaning |
|---|---|---|
| `type` | yes | `"leeway.verified.keys"` |
| `version` | yes | `1` |
| `id` | no | `lk_` + 16 hex |
| `issued_at` | yes | When this version was signed |
| `owner` | yes | `{alg: "Ed25519", public_key, fingerprint}`: the key that signs the document. It MUST also appear in `keys` with role `owner` and MUST NOT be revoked |
| `keys` | yes | 1 to 32 entries `{alg, public_key, fingerprint, role, valid_from, valid_until, label?}`. `role` is `owner` or `issuer`; `valid_until` is `null` for a current key, else when it was rotated out |
| `revoked` | yes | 0 to 64 entries `{fingerprint, revoked_at, reason?}` |
| `publish` | no | The https URL the document is published at |

**Key status** for a document signed at time `t` by key `k`: `unknown` if `k` is not listed; `revoked` if its
fingerprint is in `revoked` (whatever `t`); `wrong-role` if the role does not fit the document (a statement needs
`owner`, an attestation `issuer` or `owner`, a key document `owner`); `not-yet-valid` if `t < valid_from`;
`rotated-out` if `valid_until` is set and `t > valid_until`; else `valid`. Only `valid` passes, and for a key with a
`valid_until` only while the verifier's clock is at most **7 days** past `valid_until`; after that a document dated
inside the window is a **warn** ("dated before the rotation; a key document cannot prove when it was really signed"),
never a pass, until the owner re-issues it with a current key.

So: **rotation** retires a key only for documents it dates after the rotation: `t` is the date the signer wrote, and a
verifier cannot know when a document was really signed. A key that may have **leaked must be revoked**: revocation
disowns everything the key ever signed, whatever date it carries. After a host rebuild, rotate and then revoke the old
key.

### 6.1 Verifying a key document

`format`; `signature` (by `owner.public_key`); `issuer` (fingerprint matches; the signing key is listed as a current or
rotated-out owner key and is not revoked; it equals the pinned owner key, else **fail**; without a pin, **warn**);
`time` (`issued_at` not in the future); `consistency` (every fingerprint matches its key, no window ends before it
starts, at least one current owner key).

### 6.2 Owner steps (reference implementation)

```bash
leeway-mcp verified issuer init [--publish https://you.example/.well-known/leeway-verified.json]
    # creates the issuer key (0600 file, LEEWAY_VERIFIED_ISSUER_KEY_FILE or <LEEWAY_VERIFIED_DIR>/issuer-key.json),
    # signs keys.json listing the owner key and the issuer key; owner passphrase from a terminal
leeway-mcp verified keys --json > leeway-verified.json       # publish this file at /.well-known/leeway-verified.json
leeway-mcp verified issuer rotate                             # new issuer key; the old one's window ends now
leeway-mcp verified issuer revoke <fingerprint> --reason "…" # nothing it signed counts any more; the current issuer key file is removed
leeway-mcp verified keys sign                                 # re-sign after installing a new owner key (the old one is listed as rotated out)
```

Publish the new document after every change. Verifiers pin the **owner** fingerprint, which the owner publishes out of
band (site, repository, profile): a key document signed by another key is someone else's. Owner key rotation therefore
also means publishing the new fingerprint the same way.

The issuer key is held by the server process without a passphrase, so it can sign on request: it proves "this server's
ledger holds this entry and this evidence", the same trust level as the ledger. A compromised host can write a false
ledger and sign false attestations about it; the owner key, which never signs unattended, cannot be used for that.
After a host rebuild, rotate the issuer key and then revoke the old one (the old file may have been copied); revoke it
at once when the host may have been compromised.

## 7. What a verifier MUST check, and MUST NOT say

- MUST treat every document as untrusted input: integers at most 2^53 - 1 (`decimals` at most 36); `agent_id` at most
  32 characters (`[a-z0-9][a-z0-9_.-]*`, case-insensitive); `public_key` at most 60 characters (an Ed25519 SPKI DER,
  44 bytes, in base64), `fingerprint` at most 95, `signature.value` at most 88; `channels` at most 16 × 64; `quorum`, `via_key_rules` and `matched` at most 32 ×
  120; `allowlist`, `denylist`, `counterparty_budgets_usd`, `wallets` and `wallet_commitments` at most 256 entries of at
  most 200 characters; `policy_file.summary` at most 1024 lines of at most 200 characters; `votes` at most 32; every
  other string at most 200 characters and free of control characters. A document outside these bounds is malformed.
  The summary is computed only after the signature verifies; a URL is read over https only, without redirects, at
  most 4 MB, cut before the body is decoded.
- MUST report every check with its status, and a verdict of valid, valid with warnings or invalid.
- MUST NOT turn a warning into a pass: without a pinned key or key document the issuer step is a warning.
- MUST NOT fetch anything the user did not ask for. The reference CLI opens no network without `--keys <url>`,
  `--fetch-keys` or (statements) the on-chain check; `--offline` stops the latter.
- MUST NOT use the words "certified", "certification" or "audited" for any verdict. Leeway Verified is a set of open
  checks of signatures and consistency.

## 8. What a valid document proves, and what it does not

**A statement proves** what v0 section 7 says: the owner key holder signed these limits for this agent and period; the
ledger had this head; with `onchain` disclosed and checked, the SpendPermissionManager enforces that allowance.

**An attestation proves**

- The holder of a key the owner lists as valid at that time stated that this server's ledger held entry N with this
  hash, that these policy hashes and this decision path applied to it, and nobody changed the attestation afterwards.
- With a ledger export: that the entry is really there with exactly that evidence, in an intact chain.
- With the statement it names: that the limits the owner signed are the ones that guarded the entry (or, as a warning,
  that they were tightened).

**Neither proves**

- That the agent cannot use **other wallets or keys** outside Leeway, or that the payment was a good decision.
- **Future behaviour**, or that a **compromised host** enforces its limits or keeps an honest ledger: a false ledger
  yields false attestations signed by a real issuer key. Revoke the issuer key when the host is suspect.
- That the off-chain limits **were enforced** beyond what the ledger recorded.
- **Who the owner is**: the key is a pseudonym until the verifier ties its fingerprint to a person or company.
- That anyone audited anything. Not a certification.

## 9. Threat model (additions to v0 section 9)

| # | Threat | Handling |
|---|---|---|
| V15 | The agent **describes a payment itself** and asks for an attestation of its story | Attestations are built from the ledger by entry number; the request carries nothing else |
| V16 | One agent attests **another agent's entry** | The tool refuses an entry whose `agentId` is not the calling agent's (multi-agent mode); `subject.agent_id` is signed and checked against the export |
| V17 | An attestation **hides that no human approved**, or **invents one**: path `policy` for a spend that needed a human, a pre-1.0 entry re-attested as format 1, an owner approval dressed up as a team quorum, a changed channel | Since 1.0 the ledger records the approval used, the simulation hash and the policy digest under the chain hash; step 6 compares the attestation with the entry field by field, `format` against the presence of `envDigest`, and the approval evidence against the `approval_decided`, `approval_quorum` and `approval_vote` records. Entries from before 1.0 are attested as format 0 with path `unrecorded`, never `policy` |
| V18 | A **stolen issuer key** signs attestations | Revocation disowns everything it signed, whatever date it carries. Rotation alone does not retire a leaked key (V19). Verifiers fetch the key document over https without redirects and pin the owner fingerprint |
| V19 | An **old issuer key** is used after rotation, dating the document inside its window | A verifier cannot know when a document was really signed: a document dated inside the window passes only within 7 days of the rotation and is a warning afterwards; one dated after the rotation fails. A key that may have leaked must be revoked |
| V20 | A **forged key document** lists the attacker's keys | It is signed by another owner key: a pinned verifier refuses it; an unpinned one warns and never passes cleanly |
| V21 | The **owner key signs unattended** | It never does: statements and the key document need the passphrase in a terminal; attestations use the issuer key |
| V22 | A false ledger on a **compromised host** | Out of scope for the format: attestations say what that server's ledger says. The owner revokes the issuer key; on-chain limits (statement) keep holding |

## 10. Versioning and migration from v0

- `version` changes on any incompatible change. A v1 verifier accepts statements with `version` 0 (context
  `leeway-verified/v0`, no `issuer.role`) and 1. Statements issued by 0.9 keep verifying until they expire (at most 90
  days after issue); 1.0 issues v1 statements only.
- Attestations and key documents exist from v1; a v0 verifier does not read them.
- Ledger entries written before 1.0 lack the evidence fields of section 5.1 and are attested as `entry.format: 0`.
- Planned, not in v1: anchoring statement and attestation hashes on chain; ERC-7715 permissions as a second
  `onchain.mechanism`; an SD-JWT encoding; an HTTP header next to x402 payments (`Leeway-Verified: <url>`).
