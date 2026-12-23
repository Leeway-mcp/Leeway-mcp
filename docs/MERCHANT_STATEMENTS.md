# Merchant statements: a guide for sellers (preview, since 1.9.0)

**A preview, on npm from 1.9.0** (built as 1.6.0; 1.6.0 to 1.8.0 were not published on their own). `leeway-mcp merchant`, the x402 index's statement facts and the policy facts below need leeway-mcp 1.9.0 or later. Format: [specs/merchant-statement-v1.md](specs/merchant-statement-v1.md). Test vectors: [specs/vectors/merchant-statement-v1.json](specs/vectors/merchant-statement-v1.json).

A **merchant statement** is a small JSON document you, an x402 seller, sign with your own Ed25519 key. It lists, per endpoint of your domain, the pay-to address of each payment option (network, asset, x402 scheme) and the most a 402 for it asks (`max_amount`). You serve it at `https://<your domain>/.well-known/leeway-merchant.json`. A buyer compares a live 402 with it: is the pay-to one you signed for this endpoint, and is the price at or below what you signed?

**What it is, and what it is not.** A statement proves what the holder of your merchant key signed, and that your https server served it. It does not prove who you are, that you deliver, that your prices are fair, or that the pay-to belongs to you. Facts, not ratings, and not a certification: nobody but you vouches for its content, and Leeway never calls a merchant verified, certified or trusted because of one.

## Why a seller would publish one

If someone changes the pay-to of your endpoint (a compromised server, a bad deploy, a proxy in the middle of a buyer's request), a buyer that checks your statement sees a pay-to you never signed and can hold the payment for a human instead of paying it. A price above your signed maximum is caught the same way.

## Steps

`leeway-mcp merchant` runs before Leeway reads any configuration: it needs no Leeway setup, no state folder and no owner key, and it never reads or writes Leeway's own files.

### 1. A merchant key

```bash
npx leeway-mcp merchant init --key ~/merchant/merchant-key.json --domain api.example.com --draft ~/merchant/draft.json \
    --passphrase-env MERCHANT_KEY_PASSPHRASE
```

- Writes a new Ed25519 key (PKCS#8 PEM, file mode 600) to the path you give. With `--passphrase-env <VAR>` it is encrypted with the passphrase in that environment variable, and `sign` and `keys` need the same option; without it the key file is not encrypted, so keep it on a machine and in a folder only you can read. It never overwrites a file and refuses a path inside Leeway's own key and state folders.
- Prints the key's fingerprint. This key is your statement's identity: keep it private and backed up, and publish the fingerprint where buyers can compare it.
- `--draft` writes a statement draft to edit.

### 2. The draft

```json
{
  "domain": "api.example.com",
  "name": "Example API",
  "endpoints": [
    { "method": "GET", "path": "/v1/example",
      "accepts": [ { "scheme": "exact", "network": "eip155:8453",
                     "asset": "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913",
                     "pay_to": "0x…your pay-to…", "max_amount": "10000" } ] }
  ]
}
```

- `domain`: the host you serve the document on (lower case, punycode, `:port` only when it is not 443).
- `name`: a label, shown to people, never compared or used in a decision.
- `endpoints`: 1 to 256 entries of `method` (`GET`, `POST`, …, or `*`), `path` and `accepts`. A path is literal segments, `*` (exactly one segment) or a final `**` (zero or more segments). Entries are tried in order and the earliest match decides, so list specific paths before patterns (`sign` warns about an entry an earlier one shadows).
- `accepts`: 1 to 10 options per endpoint. `network` is a CAIP-2 id (`eip155:8453`, not `base`); `max_amount` is in the asset's atomic units as a decimal string (`"10000"` is $0.01 in USDC). For an `upto` option, `max_amount` is the most its authorized maximum may be.

### 3. Sign it

```bash
npx leeway-mcp merchant sign ~/merchant/draft.json --key ~/merchant/merchant-key.json --expires 30d --out leeway-merchant.json \
    --passphrase-env MERCHANT_KEY_PASSPHRASE
```

A statement is valid for at most 90 days (`--expires`, default 30 days). Re-sign before it expires; re-signing a served document renews it.

### 4. Serve it

Serve `leeway-merchant.json` at `https://<domain>/.well-known/leeway-merchant.json`: https, HTTP 200, `content-type: application/json`, **no redirect**, at most 64 KB. A 404 or 410 means "no statement"; any other error means "unavailable".

### 5. Check it as a buyer does

```bash
npx leeway-mcp merchant verify https://api.example.com/.well-known/leeway-merchant.json
npx leeway-mcp merchant verify leeway-merchant.json --domain api.example.com
```

It checks the format, the signature, the key (and the key document if there is one), the validity window, the domain and the consistency of the entries, and exits 1 on any failure. An https URL must be the well-known path, and the domain checked is the host it was served from (`--domain` may only repeat it); for a local file, `--domain` names the domain to check. A file over 64 KB is reported as `INVALID (too_large)`.

## Keys: rotation and revocation

Small sellers sign with the merchant key directly. To keep the merchant key offline, or to be able to replace a signing key, publish a key document next to the statement (`leeway-mcp merchant keys`, the Leeway Verified key document format): it lists the merchant key and the signing keys with their validity windows, and the revoked ones. Give it to `merchant sign --keys`.

- **Rotate** a signing key out (`--rotate-out <fingerprint>`): statements it signs later are invalid.
- **Revoke** a key that may have leaked (`--revoke <fingerprint>`): everything it signed is invalid, whatever date it carries. Then re-sign with a current key.
- A new merchant key is a new identity. The x402 index records the merchant key per domain (`key_changed_at`) and flags a change for a person to review. A Leeway server treats every merchant fact of that domain as unknown for 7 days after the index saw the change (a change dated with a time that does not parse counts as recent), so restricting rules hold its payments for the owner meanwhile: plan a key change ahead, and keep the old key's statement served until then.

## What buyers see

- **The x402 index** (method 2.2.0) reads each origin's statement once per run, through the probe's address guard (https only, no redirect, 64 KB), and records per endpoint `statement`: `valid`, `mismatch`, `none`, `invalid` or `unavailable`, with the facts behind it. The index page shows a Statement column (preview).
- **A Leeway server** with `LEEWAY_X402_INDEX` set verifies the statement the index carries again, at its own clock and against the paid URL's host, and compares the live option it is about to pay. Its policy file can test three facts under `x402_index`: `merchant_statement_valid`, `pay_to_in_merchant_statement`, `price_within_statement` ([POLICY.md](POLICY.md#x402-endpoint-facts-x402_index)). A fact that cannot be known (no statement, an index that cannot answer, a merchant key the index saw change in the last 7 days) makes a restricting rule apply. A policy file can only restrict: a valid statement never lets through a payment the buyer's limits would stop. Example: [examples/policies/signed-merchants.json](../examples/policies/signed-merchants.json).

## Limits

- A statement does not stop someone who controls your domain: they can serve a new statement under a new key. For 7 days after the index sees the new key, the facts are unknown at a Leeway server; after that, or if the index never saw the old key, the new statement counts. Watch for key changes, as the index does.
- It covers the pay-to and the price you signed, nothing about the service.
- Buyers see a changed pay-to only if they check: a buyer without a policy rule on these facts pays as before.
- Not yet tried with a real merchant.
