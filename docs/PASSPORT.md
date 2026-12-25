# Agent Passport

An Agent Passport is a short-lived card that you, the owner, sign with your owner key. It says: *this agent runs under
Leeway, with these limits, owned by this owner key, valid until this date.* Anyone you give it to can check it in a
browser or with the CLI, offline, without trusting a Leeway server.

> **What it is not.** A passport attests what you **configured and signed**. It does not prove that the limits are
> enforced against an agent that runs as the same OS user as Leeway (that agent can read Leeway's key and rewrite its
> files: [AGENT_PROOF.md](AGENT_PROOF.md)). The isolation line on the card is what Leeway reported when you signed. It
> is not a certification: a check returns valid, stale, expired, not yet valid or invalid, nothing stronger.

## Commands

```bash
leeway-mcp passport issue [--days 7] [--label "Research bot"] [--agent <id>] [--out card.json]   # owner only: passphrase from a terminal
leeway-mcp passport show [--agent <id>] [--json] [--link]                                           # the stored passport, checked against this machine
npx leeway-mcp passport verify <card.json | link | lp1_token> [--key <owner fingerprint>] [--local] [--json]
```

- **issue** shows the card and what it does not prove, then asks for the owner passphrase (a terminal only; piped
  input is refused) and signs. Before the file is stored it records a `passport_issued` entry in the hash-chained
  ledger: the passport id, the SHA-256 of the signed bytes, the policy hash, the expiry and the owner key fingerprint.
  The passport is stored at `~/.leeway-mcp/passport/<agent>.json` (`LEEWAY_PASSPORT_DIR`, environment only, mode 600)
  and printed as a link. Valid for 7 days by default, at most 30.
- **show** verifies the stored passport against the owner key Leeway trusts and against the limits this command's
  settings give now, and checks the ledger record. Exit code 0 only when it is valid.
- **verify** needs nothing local: no owner key, no configuration (a broken local config does not stop it). `--key`
  makes a passport signed by any other key invalid. `--local` also compares it with this machine's settings. Exit code
  0 only when it is valid.

Issuing is refused without an owner key, on a ledger whose hash chain does not verify or that went backwards, and while
a trusted config file sets a limit (a passport attests environment limits only, the ones in the MCP client config env;
an untrusted `config.env` can only make the live policy stricter than the card, and the card says so in a note).

## What is on the card

| Field | Content |
|---|---|
| `owner.public_key` | The owner key (Ed25519, base64 SPKI). Its fingerprint is SHA-256 of those bytes, as `leeway-mcp owner-key show` prints it |
| `agent` | Agent id, your label (at most 40 printable characters; control, bidi and zero-width characters are dropped), single- or multi-agent |
| `machine` | The Owner Console machine id and signing key, when this machine is paired (`null` otherwise) |
| `leeway.version` | The leeway-mcp version that issued it |
| `setup` | Tool profile, whether the agent can pay, execution on/off, the isolation `doctor` reports (container, separate user, `leeway-mcp isolate`, or none) with its detail, owner trust state, probation, team mode |
| `limits` | Per payment, per day, refused above, micro-allowance, per-hour counts, approval rules (above which amount, every payment or not, new recipients), pre-approval caps, budget rules of the policy file (per payment, day, week, month; calendar or rolling; per agent or counterparty; then ask or refuse), allowed chains with the pinned x402 asset, allowlist and denylist **counts** (not the entries), counterparty budget count, policy file rule count and sha256 |
| `policy_hash` | SHA-256 of `leeway-passport/v1/policy\n` + canonical JSON of `limits` |
| `wallets` | The agent's wallet addresses (at most 4) |
| `issued_at`, `expires_at`, `id`, `nonce` | To the second, UTC; a random id and nonce |

## Format

- The signed bytes are `leeway-passport/v1\n` followed by the canonical JSON of the passport (keys sorted, no
  whitespace, numbers and strings as `JSON.stringify` writes them). The signature is Ed25519 by the owner key, base64.
- A passport file is `{"passport": {...}, "signature": "..."}`.
- The token for a QR code, a link or the header is `lp1_` + base64url (no padding) of the canonical JSON of that
  envelope, compressed with raw DEFLATE (RFC 1951) against a fixed preset dictionary (`DICT_TEXT` in
  `server/src/passport-core.js`; any inflater with preset-dictionary support reads it, zlib included). The encoder is
  deterministic, and a token is accepted only if it is exactly the encoding of its own canonical content, so one
  passport has one token. Tokens are at most 2000 characters (a typical one is 500 to 800).
- The link is `https://leeway.icu/app/#/passport/verify?p=<token>`: the Mini App's verify view, which also works in a
  plain browser outside Telegram.
- Verdict order: invalid (format, signature, expected key, policy hash, a window longer than 30 days) > not yet valid
  (issued more than 5 minutes in the future) > expired > stale > valid.
- Any input gets a verdict, never an error: a field that must be a string and is not (an array, an object), or an
  input nested more than 12 levels deep (a passport is 5), is invalid on format before anything else is read.
- Test vectors: [specs/vectors/passport-v1.json](specs/vectors/passport-v1.json) (`server/scripts/passport-vectors.mjs`,
  throwaway keys, 272 vectors including 120 random passports). The verifier is one file with no imports,
  `server/src/passport-core.js`, also served as `site/js/passport-core.js` and copied into the Mini App.

## Stale: the owner has changed the policy since

The passport carries the policy hash. A check that has a live report from the machine compares the two: when they
differ the verdict is **stale**, "the owner has changed the policy since this passport was issued". `passport show`
and `passport verify --local` compare with the limits the command's own settings give. The Mini App compares with the
policy hash the Owner Console state carries, when the phone is paired with that machine. The console state does not
carry it yet (`consolePassportState()` in `server/src/passport.js` is the value to add): until it does, the Mini App
says the policy is not compared. Without a live report the
check says so: the policy may have changed since it was signed.

## What a check proves, and what it does not

Shown with every verdict, word for word (`PROVEN` and `NOT_PROVEN` in `passport-core.js`):

- **Proves:** the owner key with this fingerprint signed this card; these are the limits and the setup the owner
  configured and signed, at the time it says; when it was issued and until when it is valid.
- **Does not prove:** that the limits are enforced (an agent running as the same OS user can go around Leeway); who the
  owner is (compare the fingerprint with one you got from the owner directly, or pin it: the Mini App remembers pinned
  fingerprints on the device and then says "same owner as before"); that the policy is still the same now, unless a live
  report says so; anything about the agent's behaviour, its funds, or the merchants it pays.

## The X-Leeway-Passport header (opt-in, off by default)

With `LEEWAY_PASSPORT_HEADER=on` in the MCP client config env (environment only: a config file cannot turn it on),
a paid x402 request carries `X-Leeway-Passport: <token>`: the stored passport of the paying agent, so the merchant can
check who set the limits. It is sent only when that passport verifies at that moment: signed by the owner key Leeway
trusts, not expired, and naming the policy in force (a stale one is never sent). The unpaid first request (the probe
that gets the 402) never carries it, and MPP payments do not either. Any other value than `on` or `off` stops the server
at start.

**The privacy cost:** every merchant you pay sees your agent's wallet addresses, your limits and approval rules, the
chains, the counts of your allow and deny lists, your label and your owner key fingerprint, and can link your payments
across merchants by it. Leave it off unless a merchant asks for it. `leeway-mcp doctor` shows a row when a passport is
stored or the header is on.

## Threat model

Rows S72 to S74 in [THREAT_MODEL.md](THREAT_MODEL.md).
