# Leeway Guard 0.4: screening with the shared list, the badge check

Status: implemented in `extension/` (manifest 0.4.0, packages built, not uploaded; [distribution/GUARD-STORES.md](../distribution/GUARD-STORES.md)). The plan was: reuse what 1.0.0 built on the server (recipient screening, Leeway Verified) in the extension, through the same copy mechanism that already shares the simulation core, with no new permission beyond one host the badge check needs.

## 1. Shared core

`extension/scripts/sync-core.mjs` already copied `server/src/onchain.js` into `extension/lib/onchain.js` and `npm test` fails on drift. 0.4 extends it to three artifacts:

| Server | Extension | Why |
|---|---|---|
| `src/onchain.js` | `lib/onchain.js` | the simulation and risk core (unchanged) |
| `src/verified-core.js` | `lib/verified-core.js` | the Leeway Verified verifier: no imports, no Node APIs, runs in the service worker with WebCrypto (`webCryptoAdapters`) |
| `src/sanctions-ofac-sdn.json` | `lib/sanctions-list.js` | the bundled OFAC SDN list as an ES module (`export const SANCTIONS`), because a JSON import needs import attributes that Firefox 128 does not support; the script recomputes `count` and `addresses_sha256` while generating, so a list that disagrees with its own pin never ships |

One list, one pin, one verifier: the extension and the server cannot disagree about who is listed or whether a statement verifies.

## 2. Screening (`lib/screen.js`, pure)

What is screened mirrors the server's layers (`sanctions.js`, `firewall.js`): the target of every call and every address-shaped word of its calldata (12 zero bytes then 20 bytes, so recipients, spenders and operators inside any method are seen, as the Firewall reads the low 160 bits of uint fields); for typed data, the permit spenders and recipients `lib/analyze.js` already extracts plus every `0x` address in the message up to three levels deep and the verifying contract; for `personal_sign`, every address spelled out in the text. Revokes are the server's exception too: `approve(x, 0)` and `setApprovalForAll(x, false)` take rights away and move nothing, so only the contract is screened.

A hit folds into the result as the look-alike check does (`withScreening`): `DO_NOT_SIGN`, a high warning first naming the list and its date, a summary, a `sanctioned` field; in a batch the call is marked `names a sanctioned address`. It holds when the simulation cannot run (the RPC down is "Could not check" for a clean recipient and "Do not sign" for a listed one), and a sanctioned counterparty is never remembered. The stale rule is the server's `STALE_DAYS = 30`: an information line on every verdict (the verdict itself does not change) and the age in the popup, so the user knows the extension needs an update to keep screening against a current list. "Scan with Leeway" adds the list to GoPlus's reputation.

Not in scope: the server's confirmation of revokes from the simulated logs (the extension shows the simulation; the user decides), and a custom list (`LEEWAY_SANCTIONS_FILE` is a server setting).

## 3. The badge (`lib/badge.js`)

Convention: a page that shows "Guarded by Leeway" links the agent's profile `https://leeway.icu/agent/<slug>` (slug = the agent id of the statement: letters, digits, `_ . -`, at most 32 characters), and the profile publishes the current signed statement at `https://leeway.icu/agent/<slug>/statement.json`. The site route is the Crew Pass follow-up; the extension's side is complete and shows "not checked (this profile publishes no statement)" until then.

`content.js` looks for the first such link once the DOM is ready (and once more three seconds later, for links scripts render), never on leeway.icu itself and only while protection is on for the site, and asks the background. The background fetches the statement (https, `redirect: 'error'`, `credentials: 'omit'`, `cache: 'no-store'`, 8 s, 256 KB) and runs `verifyStatement` with the WebCrypto adapters, with no pinned key and no ledger, keys or RPC: the shape, the Ed25519 signature over the canonical payload, the issuer fingerprint against the key, the validity window and the internal consistency. The verdict is reduced to three words for the toast:

| Toast | Meaning |
|---|---|
| VALID | every check passed (the "no key pinned" warning of the verifier is expected); the toast shows the one-line summary, the expiry and the issuer fingerprint to compare with the one the owner publishes out of band |
| EXPIRED | everything verifies but the statement's time has passed (an expiry edited after signing is INVALID, since the signature fails) |
| INVALID | a shape, signature, issuer or consistency failure, or a statement whose agent is not the profile's slug |
| not checked | no statement at the profile, no answer, too large, a redirect |

Results are cached per slug for ten minutes (one fetch per profile, not per page). The toast says "Checked locally with the Leeway Verified verifier. Not a certification."

## 4. Permissions

One addition: `host_permissions` gains `https://leeway.icu/*`, used for the statement file only. Screening needs nothing (the list is bundled). `pack.mjs` still refuses `<all_urls>` host permissions, remote code and raw HTML writes; it now checks imports in the `.js` files of `lib/` only (the generated list module is a `.js` file as well).

## 5. Tests

`test/screening.test.mjs` and `test/badge.test.mjs`, offline, in `npm test` (`server/scripts/run-tests.mjs`). The badge suite signs statements with fresh Ed25519 keys in the shape `leeway-mcp verified issue` writes (spec v1), so a change to the verifier that breaks the extension fails the server's test run.
