# Leeway Guard 0.4.0: store update kit (owner steps)

Prepared on 2026-12-06. **Nothing has been uploaded.** The packages are built; each upload needs the owner's store account. The stores serve 0.1.3; 0.3.2 is in review at both. Submit 0.4.0 as the next version once 0.3.2 is approved (Chrome refuses a new upload while one is pending review; AMO queues versions).

| Store | Package | Upload | Review notes |
|---|---|---|---|
| Chrome Web Store | `extension/dist/leeway-guard-0.4.0-chrome.zip` | Developer Dashboard → Leeway Guard → Package → Upload new package; paste the "What's new" below into the listing description if you keep a changelog there; **justify the new host permission** (below) in Privacy practices → Permission justification; **re-certify the data use** (one new network call: a public file from leeway.icu) | the description stays store-safe (no network, wallet or provider lists: 0.1.3 was rejected once for "excessive keywords") |
| Firefox Add-ons (AMO) | `extension/dist/leeway-guard-0.4.0-firefox.zip` | Developer Hub → Leeway Guard → Upload New Version → source code not needed (no build step: the package is the source); release notes: "What's new" below; the new host permission appears in the version's permission list automatically | the `data_collection_permissions` block (`financialAndPaymentInfo`, required) is unchanged |
| Microsoft Edge Add-ons | `extension/dist/leeway-guard-0.4.0-edge.zip` | not submitted before; optional: Partner Center → new extension, the Chrome listing text applies | same justification table |

Also: `extension/README.md`, `store/listing.md` and `docs/ROADMAP.md` say "0.4.0 package built, not uploaded"; after the upload, change them to "in review", and to the store version once approved.

## What's new in 0.4.0 (release notes, store-safe)

```
Leeway Guard 0.4.0

• Sanctions screening. The recipient of a transfer, the spender of an approval or permit, the operator of an NFT approval, every address a batched request or a signature names, and any address spelled out in a message you are asked to sign are checked against the public U.S. sanctions list of digital currency addresses. The list ships inside the extension (the same pinned list the Leeway MCP server uses), so the check runs locally; a hit is always "Do not sign", even when the simulation cannot run. The popup shows the list's date, and when the bundled list is older than 30 days every verdict carries a line asking you to update the extension.
• "Guarded by Leeway" badge check. When a page links a Leeway agent profile (leeway.icu/agent/…), the extension downloads that profile's public document with the signed statement and verifies the signature, the owner key (pinned to the one Leeway reviewed for the profile) and the validity window locally with the open Leeway Verified verifier, then shows VALID (with the one-line policy summary and the owner key fingerprint), EXPIRED or INVALID. Not a certification: VALID means signed by the reviewed key and current.
• Right-click "Scan with Leeway" also flags an address on the sanctions list.
• One new permission: host access to leeway.icu, used only to read that public profile file. Nothing else changed in what the extension can see or send.
```

## Permission justification (paste for reviewers)

| Permission | Why it is needed |
|---|---|
| Host access: `leeway.icu` (new) | When a page the user visits links a Leeway agent profile (`https://leeway.icu/agent/<name>`), the extension fetches one public JSON file for it (`/agent/<name>.json`) and verifies its digital signature locally, so the user can see whether a "Guarded by Leeway" badge on the page is backed by a valid, current statement. The request carries no cookies, referrer or identifiers (`credentials: omit`, `cache: no-store`), follows no redirects, is capped at 256 KB, happens at most once per page load and is cached per profile for ten minutes. Nothing is sent to leeway.icu other than the profile name in the URL, and nothing else is read from it. |

The other permissions are unchanged from 0.3.2 (`store/listing.md`): content scripts on all sites (wallet requests come from any dApp), `storage`, `contextMenus`, `activeTab`, host access to `*.publicnode.com`, `api.gopluslabs.io`, `coins.llama.fi`, `api.coingecko.com`.

Data use: the sanctions screening sends nothing anywhere (the list is bundled). The one new network call is the public profile file above.

## Checks before uploading

- [ ] `cd server && npm test` passed (it runs `extension/scripts/sync-core.mjs --check` and the extension's offline suites, `test/screening.test.mjs` and `test/badge.test.mjs` included).
- [ ] `node extension/scripts/pack.mjs` rebuilt `dist/` from the current tree (manifest 0.4.0, no remote code, no raw HTML writes).
- [ ] Load `extension/` unpacked in Chrome and `manifest.json` as a temporary add-on in Firefox; on a test page that links `https://leeway.icu/agent/<slug>`, the toast says "Guarded by Leeway · not checked (leeway.icu publishes no profile under this name)" until the Crew service publishes that profile (`/agent/<slug>.json`, docs/specs/agent-profile-v1.md); with a published profile it says VALID, EXPIRED or INVALID.
- [ ] The bundled sanctions list date in `extension/lib/sanctions-list.js` matches `server/src/sanctions.js` (`BUNDLED_PIN.list_date`); when the server refreshes its list (`npm run update-sanctions`), run `node extension/scripts/sync-core.mjs` and ship a Guard update, or the popup starts showing the list as stale after 30 days.
