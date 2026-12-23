# Leeway merchant statements v1: a seller's signed pay-to addresses and maximum prices

Status: **draft, preview** (December 2026). Implemented in `leeway-mcp` 1.6.0, on npm from 1.8.0
(`leeway-mcp merchant`, the x402 Endpoint Facts probe, the policy facts `merchant_statement_valid`,
`pay_to_in_merchant_statement` and `price_within_statement`); not in a published release yet. Licence: MIT. Anyone may
implement it.

A **merchant statement** is one small JSON document a seller (an x402 merchant) signs with its own Ed25519 key. It says,
for the endpoints of one domain: which pay-to address each payment option uses, on which network and asset, under which
x402 scheme, and the most it will ask (`max_amount`). The seller serves it at
`https://<domain>/.well-known/leeway-merchant.json`. A buyer compares a live HTTP 402 answer with it: is the pay-to the
live answer names one the merchant signed for this endpoint, and is the price at or below the signed maximum?

**A statement proves what the merchant signed, not that it is honest. It is not a certification.** Nobody but the
merchant vouches for its content. A valid statement says exactly this: whoever holds this key, and served this file on
this domain over https, signed these pay-to addresses and maximum prices for these paths, for this time window. It
says nothing about the quality of the service, the merchant's identity in the world, or whether the merchant will
deliver. Verifiers and the pages that show results MUST NOT call a merchant "verified", "certified" or "trusted"
because of a statement; they report facts: statement valid, pay-to in statement, price within statement.

- Reference implementation: `server/src/merchant-core.js` (format, verifier and matching, isomorphic: Node, the
  community probe and browsers), `server/src/merchant.js` (`leeway-mcp merchant init|sign|keys|verify`).
- Test vectors: [`vectors/merchant-statement-v1.json`](vectors/merchant-statement-v1.json), generated and re-verified by
  `server/scripts/merchant-vectors.mjs`; `server/test/merchant-statements.js` runs them.
- Key documents (rotation, revocation): the Leeway Verified key document,
  [leeway-verified-v1.md section 6](leeway-verified-v1.md#6-key-document-and-key-hygiene), unchanged.

The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.

---

## 1. Roles

| Role | Who | Holds |
|---|---|---|
| **Merchant** | The seller of an x402 endpoint | The merchant key (Ed25519; kept wherever the merchant chooses, never in a buyer's key folders), optionally issuer keys it lists, the domain and its https server |
| **Probe** | The x402 Endpoint Facts pipeline (`community/x402-index`) or any other reader | Nothing secret; fetches the document, verifies it, compares it with the 402 answers it observed, publishes the facts |
| **Buyer** | A Leeway server paying an x402 endpoint (or any wallet) | Nothing secret; re-verifies the document (carried in the index) and compares the live option it is about to pay |

## 2. The served document

`GET https://<domain>/.well-known/leeway-merchant.json` returns, with HTTP 200:

```json
{
  "statement": { "payload": { ... }, "signature": { "alg": "Ed25519", "public_key": "<base64 SPKI>", "value": "<base64>" } },
  "keys": { "payload": { "type": "leeway.verified.keys", ... }, "signature": { ... } }
}
```

- `statement` is REQUIRED; `keys` (a key document, section 6) is OPTIONAL, and REQUIRED when the statement is signed
  by an issuer key. No other member is allowed.
- The document is at most **65,536 bytes** (UTF-8). A reader MUST stop reading past that and treat the document as
  invalid (`too_large`). A document carried inside another file (an index) is bounded the same way on its canonical form.
- It MUST be strict JSON: one value, no duplicate member names at any depth, nesting at most 16. A reader MUST refuse
  anything else (`not_json`): two parsers must never read two different statements from one file.
- It MUST be served over https on the domain the statement names, without a redirect. A reader MUST NOT follow
  redirects for it and MUST treat HTTP 404 and 410 as "no statement" (`none`), any other non-200 status as unavailable.

## 3. Canonical form and signature

The same rules as Leeway Verified v1 (section 3): RFC 8785 canonical JSON of `payload`, Ed25519 (pure), SHA-256
fingerprints of the SPKI DER as colon-separated upper-case hex. The signed bytes are the UTF-8 encoding of the
**context line** followed by the canonical payload:

| Document | Context |
|---|---|
| merchant statement v1 | `leeway-merchant/v1/statement\n` |

No other Leeway document uses this context, so a statement signature is never valid as any other Leeway signature, and
no other Leeway signature is valid as a statement.

## 4. Payload

| Field | Required | Meaning |
|---|---|---|
| `type` | yes | `"leeway.merchant.statement"` |
| `version` | yes | `1` |
| `id` | yes | `lm_` + 16 lower-case hex characters, random |
| `issued_at`, `expires_at` | yes | ISO 8601 UTC (`Z`), at most millisecond precision. `expires_at` after `issued_at`, at most **90 days** later |
| `domain` | yes | The host the document is served on, as a WHATWG URL serialises it for https: lower case, punycode, no trailing dot, `:port` only when not 443 |
| `merchant` | yes | `{key: {alg: "Ed25519", public_key, fingerprint}, name?}`. `key` is the merchant key: the identity of the statement. `name` is display text (at most 64 characters, no control or invisible characters), never compared or used in a decision |
| `issuer` | yes | `{alg, public_key, fingerprint, role}`: the key that signed. `role: "owner"` when it is the merchant key itself; `role: "issuer"` when it is another key listed in the key document |
| `endpoints` | yes | 1 to 256 entries `{method, path, accepts}` |

An endpoint entry:

| Field | Meaning |
|---|---|
| `method` | `GET`, `POST`, `PUT`, `PATCH`, `DELETE`, `HEAD`, or `*` (any) |
| `path` | A path pattern (section 4.1) |
| `accepts` | 1 to 10 options `{scheme, network, asset, pay_to, max_amount}` |

An option: `scheme` is the x402 scheme name in lower case (`exact`, `upto`, ...); `network` a CAIP-2 id
(`eip155:8453`; legacy names such as `base` are not allowed here, a reader maps the live answer's name to CAIP-2);
`asset` the token address or id; `pay_to` the address payments go to (an EVM address, a base58 address, or another
chain's plain id of 20 to 64 characters); `max_amount` the most a 402 for this option asks, in the asset's atomic units,
as a decimal string (`"10000"` is $0.01 in USDC). EVM hex values compare case-insensitively; other ids exactly.

Unknown members are errors everywhere in the payload: a verifier must not accept what it cannot explain. Within one
statement, a `method` + `path` pair appears once, and an option (scheme, network, asset, pay-to) once per endpoint.

### 4.1 Path patterns and matching

A pattern starts with `/` and is at most 512 characters. Segments are separated by `/`; each is a run of RFC 3986 path
characters (percent-encoding allowed), `*` (exactly one non-empty segment) or `**` (zero or more segments; last segment
of the pattern). `.` and `..` segments, empty segments in the middle, `?` and `#` are not allowed. A trailing `/` is part
of the path.

A request is matched on its method and its **path** (the URL's pathname as WHATWG URL serialises it, percent-encoded;
the query is ignored). Literal segments compare exactly (case-sensitive). The statement's entries are tried **in their
order**, and the earliest entry that matches decides; a later entry never widens an earlier one. Signers SHOULD list
specific paths before patterns (`leeway-mcp merchant sign` warns about an entry an earlier one shadows).

### 4.2 Comparing a live option

Given a valid statement and a live 402 option (URL, method, scheme, network, asset, pay-to, amount):

1. The URL MUST be https on the statement's `domain`; otherwise nothing matches.
2. **Endpoint**: the matching entry (4.1). None: the endpoint is not in the statement: pay-to and price are both
   `false` ("endpoint not in merchant statement").
3. **Pay-to**: `pay_to_in_statement` is true when an option of that entry has the live network (in CAIP-2 form), asset
   and pay-to; else `false` ("pay_to not in merchant statement"). A live network, asset or pay-to that is not valid
   makes it unknown (`null`).
4. **Price**: `price_within_statement` is true when an option with the live network, asset, pay-to **and scheme** has
   `max_amount` at or above the live amount; `false` when the pay-to is not in the statement, the scheme is not, or the
   amount is above every such maximum ("price above the merchant statement maximum"); unknown when the live scheme or
   amount is missing or not a decimal integer. For `upto`, the live amount is the authorised maximum.

## 5. Verification

A verifier runs these checks and reports each; the verdict is **valid** when none fails, else **invalid**. There is no
"valid with warnings": a policy must never read a warning as a pass. Every failure has a fixed category (in
parentheses), and nothing from the document or a parser's message is used as a category.

1. **format** (`too_large`, `not_json`, `format`): size, strict JSON, the shape of sections 2 and 4.
2. **signature** (`signature`): `signature.public_key` equals `issuer.public_key`, and the Ed25519 signature over the
   context line and the canonical payload verifies with it.
3. **key** (`key`): `issuer.fingerprint` and `merchant.key.fingerprint` match their keys; an issuer with role `owner`
   is the merchant key.
4. **keys** (`keys`, `revoked`, `rotated_out`): without a key document, an issuer with role `issuer` fails. With one, it
   MUST verify as a Leeway Verified key document (leeway-verified-v1.md 6.1) **pinned to `merchant.key`**: signed by the
   merchant key, which it lists as an owner key, not revoked. The statement's signing key MUST have status `valid` in it
   at `issued_at` (role `owner` for the merchant key, `owner` or `issuer` for an issuer key). Revoked: invalid, whatever
   the date. Rotated out before `issued_at`: invalid. Rotated out after it: valid for 7 days after `valid_until`, then
   **invalid** (stricter than Leeway Verified, which warns: here a warning would let a payment through).
5. **time** (`time`, `expired`): `issued_at` at most 5 minutes in the future, `expires_at` after it and at most 90 days
   later, and the verifier's clock before `expires_at`.
6. **domain** (`domain`): `domain` equals the host the document was served on. A reader that does not know where the
   document was served (a file someone handed over) reports the check as skipped, and MUST NOT use such a result in a
   payment decision.
7. **consistency** (`consistency`): no duplicate `method` + `path`, no duplicate option in an entry.

Readers add their own categories for fetching: `not_https`, `http`, `fetch`, `redirect`, `error`; and `none` (HTTP 404
or 410) is not an error but the fact that the domain serves no statement.

## 6. Keys, rotation and revocation

The merchant key is the identity. Small merchants sign with it directly (`issuer.role: "owner"`, no key document).

A merchant that wants to keep the merchant key offline, or to be able to replace a signing key, publishes a **key
document** next to the statement (the `keys` member): exactly the Leeway Verified key document (`leeway.verified.keys`
v1, context `leeway-verified/v1/keys\n`), with `owner` = the merchant key, listing the merchant key with role `owner` and
the signing keys with role `issuer`, each with its validity window, and the revoked fingerprints. The rules of
leeway-verified-v1.md section 6 apply unchanged: **rotation** ends a key's window (statements it dates later are
invalid), **revocation** disowns everything the key signed, whatever date it carries. A signing key that may have
leaked must be revoked, and the statement re-signed with a current key.

Replacing the merchant key itself is a new identity: sign a new statement with the new key. Readers SHOULD record the
merchant key fingerprint per domain and show when it changes (the x402 Endpoint Facts index does: `key_changed_at`,
and its review step flags any change).

## 7. What a valid statement proves, and what it does not

It proves that the holder of the merchant key signed this content, and (with the domain check) that whoever controlled
the https server of `domain` at fetch time served it. Therefore:

- A live 402 whose pay-to is **not** in the statement differs from what the merchant signed: a compromised or
  misconfigured endpoint, a man in the middle of the buyer's 402 (not of the statement fetch), a pay-to changed without
  re-signing. A buyer SHOULD hold such a payment for a human.
- A price above `max_amount` is more than the merchant signed it would ask.

It does **not** prove: that the merchant is who it says (no identity check, `name` is a label), that it delivers, that
its prices are fair, that the pay-to is its own, or that the domain was not taken over (whoever controls the domain can
serve a new statement with a new key: watch key changes). It is not a rating, not an endorsement, not a certification.

## 8. Use in Leeway (reference implementation)

- The x402 Endpoint Facts probe fetches the document once per origin and run (same address guard, https on 443/8443, no
  redirects, robots.txt honoured, 64 KB cap), verifies it with the domain it was served on, and records per endpoint
  `statement.status` (`valid`, `mismatch`, `none`, `invalid`, `unavailable`) and the facts `statement_valid`,
  `pay_to_in_statement`, `price_within_statement` for the options the endpoint advertised. A valid document is
  published in the index (`merchants[<origin>].document`) so buyers can re-verify it.
- A Leeway server with `LEEWAY_X402_INDEX` set re-verifies that document itself (signature, keys, validity window at its
  own clock, domain = the paid URL's host) and compares the **live** option it is about to pay (4.2). The policy file
  can test `merchant_statement_valid`, `pay_to_in_merchant_statement` and `price_within_statement` under
  `when.x402_index`. Any error, an unlisted origin or an index that cannot answer makes them unknown, and a restricting
  rule that tests an unknown fact applies (fail closed). So does a merchant key the index saw change in the last 7 days
  (`merchants[<origin>].key_changed_at`; a change dated in the future counts as recent): a new key under a domain someone
  took over would otherwise pass at once. The policy file can only restrict: a valid statement never lets a payment
  through that the limits would stop.
- `leeway-mcp merchant verify <https URL>` reads only `https://<host>/.well-known/leeway-merchant.json` and checks the
  domain it was served from (`--domain` may only repeat it); for a local file `--domain` names the domain to check.
- Example policy: [`examples/policies/signed-merchants.json`](../../examples/policies/signed-merchants.json).

## 9. Threat model

| Threat | Effect | Mitigation |
|---|---|---|
| Forged statement (no merchant key) | None: the signature fails | Ed25519 over the canonical payload |
| Statement copied to another domain | Fails the domain check | `domain` is signed and compared with where it was served / the paid URL |
| Old statement replayed | Fails once expired | At most 90 days; buyers check `expires_at` at their own clock |
| Leaked signing key | Statements under it | Revoke it in the key document; everything it signed becomes invalid |
| Domain takeover | New key, new statement, all valid | Out of scope of a signature; the index records the merchant key per domain and flags changes for review |
| Parser differential (duplicate keys) | Two readers see two statements | Strict JSON is required; duplicates are refused |
| Oversized or deeply nested document | Resource use | 64 KB cap before parsing, depth 16, list bounds (256 endpoints, 10 options) |
| Index serving a doctored statement | A buyer's facts | The buyer re-verifies the merchant's signature and domain; the index can withhold a statement (facts unknown, rules fail closed) but cannot forge one |

## 10. Versioning

A change to the payload or the matching rules is a new `version` with its own context line. Readers MUST refuse a
version they do not implement (`format`).
