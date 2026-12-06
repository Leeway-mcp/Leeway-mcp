# Leeway Guard 0.4: screening with the shared list, the badge check

Status: implemented in `extension/` (manifest 0.4.0, packages built, not uploaded; [distribution/GUARD-STORES.md](../distribution/GUARD-STORES.md)). The plan was: reuse what 1.0.0 built on the server (recipient screening, Leeway Verified) in the extension, through the same copy mechanism that already shares the simulation core, with no new permission beyond one host the badge check needs.

## 1. Shared core

`extension/scripts/sync-core.mjs` already copied `server/src/onchain.js` into `extension/lib/onchain.js` and `npm test` fails on drift. 0.4 extends it to three artifacts:

| Server | Extension | Why |
|---|---|---|
| `src/onchain.js` | `lib/onchain.js` | the simulation and risk core (unchanged) |
| `src/verified-core.js` | `lib/verified-core.js` | the Leeway Verified verifier: no imports, no Node APIs, runs in the service worker with WebCrypto (`webCryptoAdapters`) |
| `src/sanctions-core.js` | `lib/sanctions-core.js` | the screening logic, factored out of `sanctions.js` for this release: calldata scanned at every byte offset (`namedIn`), the revoke shapes (`revokeShape`, `isRevoke`), `screenCallsDetail` with its deferrable revokes and `revokesConfirmed`, typed data and messages (`screenPayloadDetail`: strings with or without `0x` at any offset, the low 160 bits of numbers, 48 levels deep). No imports, no Node APIs; `sanctions.js` binds it to the loaded list, the curated ERC-20 set and the executor's revoke confirmations |
| `src/sanctions-ofac-sdn.json` | `lib/sanctions-list.js` | the bundled OFAC SDN list as an ES module (`export const SANCTIONS`), because a JSON import needs import attributes that Firefox 128 does not support; the script recomputes `count` and `addresses_sha256` while generating, so a list that disagrees with its own pin never ships; plus `KNOWN_ERC20`, the server's curated ERC-20 set (`TOKENS` and the x402 USDC contracts), so `approve(x, 0)` is a revoke on the same contracts on both sides |

One list, one pin, one verifier, one screening implementation: the extension and the server cannot disagree about who is listed, what a call names or whether a statement verifies. `test/parity.test.mjs` runs one hostile corpus through `server/src/sanctions.js` and through `lib/screen.js` and asserts identical hit sets (direct transfer, transferFrom, approve, setApprovalForAll; smart-account `execute` and `executeBatch`, `multicall(bytes[])`, Safe `execTransaction`, MultiSend's packed encoding with the address at an odd byte offset, Uniswap packed paths; the revoke exemptions and their limits; typed data 48 and 49 levels deep, bytes32-padded words, decimal uints with and without high bits, strings without `0x`, addresses inside sentences and at odd nibble offsets; `personal_sign` text and raw hex). The red team's bypasses of the first 0.4.0 build (wrapped and packed calldata, deep or unpadded typed-data fields, a blanket `approve(x, 0)` exemption) are in that corpus.

## 2. Screening (`lib/screen.js`, a thin wrapper)

`screen.js` builds the core's inputs (the list as a `Map`, the known ERC-20 predicate) and exposes `screenCalls(calls)`, `screenPayload(payload)`, `screenAddresses(addresses)` and `policyEvaluate`. What is screened is therefore exactly what the server screens before signing or forwarding: the target of every call and every listed address its calldata names at any byte offset (nested calls, batches, Safe and smart-account wrappers and packed paths are seen without decoding them); for typed data the permit spenders and recipients `lib/analyze.js` extracts plus the whole payload (`domain` and `message`) the Firewall's way; for `personal_sign` the raw message and the decoded text. The revoke rule is the server's: `setApprovalForAll(x, false)` is never screened; `approve(x, 0)` is exempt only on a known ERC-20, and on any other contract (an ERC-721 grants token id 0) the listed spender is a hit that only the simulation can clear (`revokesConfirmed` over `allowances_revoked`), which the background applies.

The simulation core also screens: `ctx.evaluate` in `lib/chains.js` is `policyEvaluate`, which denies when the recipient or any party of a traced transfer (`screen`) is listed, as the server's policy does, so an intermediary paying a listed address in the same transaction is a deny even when the calldata never names it; the background merges those hits into the warning lines.

A hit folds into the result as the look-alike check does (`withScreening`): `DO_NOT_SIGN`, a high warning first naming the list and its date, a summary, a `sanctioned` field; in a batch the call is marked `names a sanctioned address`. It holds when the simulation cannot run (the RPC down is "Could not check" for a clean recipient and "Do not sign" for a listed one), and a sanctioned counterparty is never remembered. The stale rule is the server's `STALE_DAYS = 30`: an information line on every verdict (the verdict itself does not change) and the age in the popup, so the user knows the extension needs an update to keep screening against a current list. "Scan with Leeway" adds the list to GoPlus's reputation.

Not in scope: a custom list (`LEEWAY_SANCTIONS_FILE` is a server setting).

## 3. The badge (`lib/badge.js`)

Contract: [docs/specs/agent-profile-v1.md](../specs/agent-profile-v1.md). A page that shows "Guarded by Leeway" links the agent's profile page `https://leeway.icu/agent/<slug>` (slug: 3 to 32 characters, `a-z`, `0-9` and single hyphens, the name Leeway reviewed; not the statement's agent id), and the Crew service publishes the profile document at `https://leeway.icu/agent/<slug>.json`: the reviewed name, the approved owner key fingerprint and the signed statement. Until a profile is published the toast says "not checked (leeway.icu publishes no profile under this name)".

`content.js` looks for the first such link once the DOM is ready (and once more three seconds later, for links scripts render), never on leeway.icu itself and only while protection is on for the site, and asks the background. The background fetches the profile document (https, `redirect: 'error'`, `credentials: 'omit'`, no referrer, `cache: 'no-store'`, 8 s, 256 KB), checks that it is a `leeway.agent.profile` v1 for the linked slug, and runs `verifyStatement` on its statement with the WebCrypto adapters, the key **pinned to the profile's `issuer_fingerprint`** and no ledger, keys or RPC: the shape, the Ed25519 signature over the canonical payload, the issuer fingerprint against the key and the pinned key, the validity window and the internal consistency. The shared vectors (`docs/specs/vectors/agent-profile-v1.json`) are run by `test/badge.test.mjs` and by the Crew service's tests. The verdict is reduced to three words for the toast:

| Toast | Meaning |
|---|---|
| VALID | every check passed; the toast shows the reviewed name, the statement's agent id, the one-line summary, the expiry and the owner key fingerprint Leeway reviewed |
| EXPIRED | everything verifies but the statement's time has passed (an expiry edited after signing is INVALID, since the signature fails) |
| INVALID | not a profile for the linked slug, or a shape, signature, pinned issuer, time (issued in the future, over 90 days) or consistency failure |
| not checked | no profile under that name (404), no answer, too large, a redirect |

Results are cached per slug for ten minutes (one fetch per profile, not per page). The toast says "Checked locally with the Leeway Verified verifier. Not a certification."

## 4. Permissions

One addition: `host_permissions` gains `https://leeway.icu/*`, used for the statement file only. Screening needs nothing (the list is bundled). `pack.mjs` still refuses `<all_urls>` host permissions, remote code and raw HTML writes; it now checks imports in the `.js` files of `lib/` only (the generated list module is a `.js` file as well), and packs every text file with LF line endings (with matching `.gitattributes` rules for the package), so a rebuild is byte-identical on Windows and elsewhere.

What the badge check tells leeway.icu: that some visitor's browser checked `<slug>` at that moment (an IP address, the slug, a timestamp), with no cookies and nothing about the page. The README's privacy section says so.

## 5. Tests

`test/screening.test.mjs`, `test/parity.test.mjs` and `test/badge.test.mjs`, offline, in `npm test` (`server/scripts/run-tests.mjs`) and in CI. The badge suite signs statements with fresh Ed25519 keys in the shape `leeway-mcp verified issue` writes (spec v1), so a change to the verifier that breaks the extension fails the server's test run; the parity suite imports `server/src/sanctions.js` next to the extension's wrapper, so a change to the core on one side without the other fails it too (and `sync-core.mjs --check` fails first).
