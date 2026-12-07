# Leeway Guard 0.4.1: store update kit (owner steps)

Prepared on 2026-12-06. **Nothing has been uploaded.** Each upload needs the owner's store account. The stores serve 0.1.3; 0.3.2 is in review at both. **0.4.0 is never uploaded:** 0.4.1 (built on branch `feat/guard-041`) replaces it as the next store version, so its release notes cover everything since 0.3.2. Submit it once 0.3.2 is approved (Chrome refuses a new upload while one is pending review; AMO queues versions).

## 0.4.2 (branch `feat/guard-042`, built 2026-12-07, not uploaded)

0.4.2 supersedes 0.4.1 as the next store version if both are merged before the upload: the steps below are the same with `0.4.2` in the package names (`extension/dist/leeway-guard-0.4.2-{chrome,edge,firefox}.zip`). No new permission. One Firefox change: `data_collection_permissions.required` is now `["financialAndPaymentInfo", "websiteContent"]` (see "Firefox data collection" below); on Chrome, check "Website content" in the data-use form as already recommended for 0.4.1. Release notes, store-safe (they add to the 0.4.1 notes below):

```
Leeway Guard 0.4.2

• Uniswap swaps, step by step. A Uniswap Universal Router transaction is shown as the list of steps it would run: each swap with its tokens and minimum output, each Permit2 permit with the spender, the token and until when, and each payment out of the router with its recipient. Every recipient and spender that is not you or the router is named and checked (sanctions list, look-alike addresses, plain wallets, unknown spenders, unlimited allowances), and the most serious step sets the verdict. A step Guard cannot read makes the result "Review carefully", never "Looks safe".
• Permit2 signatures in plain words. Every kind of Permit2 signature now reads as one sentence per token: who may spend it, how much ("unlimited" for the maximum), until when, and how long the signature itself can be used. A signature that claims to be for Permit2 but points at another contract is flagged.
• Account delegations (EIP-7702). A request that would let another contract run code as your account is named, with the delegate, and marked "Do not sign" unless the delegate is a known implementation with code on the chain ("Review carefully"). Delegation signatures and permission requests (ERC-7715) are held for a verdict too.
```

## Order

1. **Merge `feat/guard-041`, then this branch, and deploy the site.** `site/privacy.html` now describes the badge check's request to leeway.icu and carries the Limited Use statement. The old page said "Nothing is sent to Leeway servers"; a reviewer comparing it with the new `https://leeway.icu/*` permission would find a mismatch. Check https://leeway.icu/privacy.html shows "Last updated 6 December 2026" before step 3.
2. **Rebuild the packages from `main`:** `node extension/scripts/pack.mjs` → `extension/dist/leeway-guard-0.4.1-{chrome,edge,firefox}.zip` (manifest 0.4.1). Upload only zips built after the merge.
3. **Wait for 0.3.2 to be approved**, then upload per store (table below).

| Store | Package | Upload | Review notes |
|---|---|---|---|
| Chrome Web Store | `extension/dist/leeway-guard-0.4.1-chrome.zip` | Developer Dashboard → Leeway Guard → Package → Upload new package. Privacy practices tab: paste the single purpose and the `leeway.icu` justification below, re-check the data-use boxes (below), keep "No, I am not using remote code". Store listing: description from `store/listing.md` (Chrome has no release-notes field; leave the "What's new" text out of the description) | the description stays store-safe (no network, wallet or provider lists: 0.1.3 was rejected once for "excessive keywords") |
| Firefox Add-ons (AMO) | `extension/dist/leeway-guard-0.4.1-firefox.zip` | Developer Hub → Leeway Guard → Upload New Version. Source code: not needed (no build step, no minification: the package is the source). Release notes: "What's new" below. The new host permission appears in the version's permission list automatically | the `data_collection_permissions` block is unchanged in 0.4.1 (`required: ["financialAndPaymentInfo"]`); see the policy notes below |
| Microsoft Edge Add-ons | `extension/dist/leeway-guard-0.4.1-edge.zip` | Not submitted before; optional: Partner Center → new extension; the Chrome listing text, single purpose and justifications apply | same justification table |

After the upload: `extension/README.md`, `store/listing.md` and `docs/ROADMAP.md` say "0.4.1 package built, not uploaded" (or still 0.4.0 where `feat/guard-041` did not touch them); change them to "in review", and to the store version once approved.

## What's new in 0.4.1 (release notes, store-safe)

For AMO's release notes and Edge's "What's new"; also the changelog text if you keep one elsewhere. Covers 0.4.0 too, since that version never reached the stores.

```
Leeway Guard 0.4.1

New in 0.4.1
• Inner calls of Multicall3 and Safe transactions are listed and checked. When a request wraps other calls (a Multicall3 batch, a Safe transaction, or a Safe multiSend), each inner call is shown on its own line and goes through the same checks as a call of its own: approvals and NFT approvals, unlimited amounts, look-alike addresses and the sanctions list. The worst inner call sets the verdict. Anything that cannot be fully decoded is "Review carefully", never "Looks safe".
• Clear revokes. A revoke the simulation confirms reads "Revoke: sets allowance to 0", with the token and the spender, instead of a warning about the spender.
• Badge: "no profile found". When a page links a Leeway agent profile that leeway.icu does not have, the badge check says "no profile found" instead of "not checked".

Also new since 0.3.2
• Sanctions screening. The recipient of a transfer, the spender of an approval or permit, the operator of an NFT approval, every address a batched request or a signature names, and any address spelled out in a message you are asked to sign are checked against the public U.S. sanctions list of digital currency addresses. The list ships inside the extension, so the check runs locally; a hit is always "Do not sign", even when the simulation cannot run. The popup shows the list's date, and when the bundled list is older than 30 days every verdict asks you to update the extension.
• "Guarded by Leeway" badge check. When a page links a Leeway agent profile (leeway.icu/agent/…), the extension downloads that profile's public file with the signed statement and verifies it locally: VALID (with the policy summary and the owner key fingerprint), EXPIRED, INVALID or no profile found. Not a certification: VALID means signed by the reviewed key and current.
• Right-click "Scan with Leeway" also flags an address on the sanctions list.
• One new permission: access to leeway.icu, used only to read that public profile file. Nothing else changed in what the extension can see or send.
```

Wording checked against `feat/guard-041` (CHANGELOG "0.4.1", `extension/README.md`, `lib/badge.js`, `content.js`). The overlay strings are exactly *Revoke: sets allowance to 0* and *Guarded by Leeway · no profile found*.

## Store policy points (checked 2026-12-06)

### Single purpose (Chrome: Privacy practices → Single purpose; Edge: same text)

Chrome requires "a single purpose that is narrow and easy to understand". Unchanged in substance from 0.3.2, with the badge check named as part of the same purpose:

> Leeway Guard checks wallet transaction and signature requests on websites before they reach the user's wallet and shows what they would do (assets moved, approvals granted, known drainer patterns, sanctioned addresses), so the user can reject dangerous ones. As part of the same check, it verifies whether a "Guarded by Leeway" badge on the page is backed by a valid signed statement.

AMO has no single-purpose field; its "no surprises" rule asks that the listing make the functionality clear. The listing description in `store/listing.md` already names the badge check and the sanctions check.

### Permission justification (paste for reviewers)

Chrome asks for a justification per permission; host permissions are justified in the same tab. Policy: "Request access to the narrowest permissions necessary". The new host permission is one domain, one path pattern used, no wildcard subdomain.

| Permission | Why it is needed |
|---|---|
| Host access: `https://leeway.icu/*` (new since 0.3.2) | When a page the user visits links a Leeway agent profile (`https://leeway.icu/agent/<name>`), the extension fetches that profile's one public JSON file (`https://leeway.icu/agent/<name>.json`) and verifies its digital signature locally, so the user can see whether the "Guarded by Leeway" badge on the page is backed by a valid, current statement (VALID, EXPIRED, INVALID, or "no profile found" when leeway.icu has none under that name). The request carries no cookies, referrer or identifiers (`credentials: omit`, `referrerPolicy: no-referrer`, `cache: no-store`), follows no redirects, is capped at 256 KB and 8 seconds, happens at most once per page load, only on sites where protection is on, never on leeway.icu itself, and the answer is cached per profile for ten minutes. Nothing is sent to leeway.icu other than the profile name in the file's address, and nothing else is read from it. No code is loaded: the file is data, verified with the extension's bundled verifier. |

The other permissions are unchanged from 0.3.2 (`store/listing.md`): content scripts on all sites (wallet requests come from any dApp), `storage`, `contextMenus`, `activeTab`, host access to `*.publicnode.com`, `api.gopluslabs.io`, `coins.llama.fi`, `api.coingecko.com`. 0.4.1 adds no permission over 0.4.0.

### Data use (Chrome: Privacy practices → Data usage)

Chrome's form has two groups: the data types the extension collects, and the certifications (not sold, not used for unrelated purposes, not used for creditworthiness, compliance with Limited Use). "Handle" includes transmitting data, even to third parties only.

- **Financial and payment information:** keep checked (the transaction or signature being checked goes to the RPC and API services).
- **Website content:** **check it for 0.4.1 (recommended).** The User Data Policy lists "Website content and resources" as user data, and the badge check sends a link target found on the page (the profile name) to leeway.icu. This is a dashboard-only change; no code change.
- **Web history:** leave unchecked. The extension sends no page URL or domain (the badge request has no referrer); the content script reads link addresses on the page locally and only a matching profile name leaves the browser.
- **Certifications:** tick all of them. The privacy page now carries the Limited Use statement that the FAQ asks for "on your project's homepage or on a page one click away" (https://leeway.icu/privacy.html, linked from the homepage footer).
- **Prominent disclosure** (consent screen inside the extension) is not needed: it applies to user data collected beyond what the described feature requires, and nothing here goes to Leeway beyond the profile name the feature needs.

### Firefox data collection (AMO policy section 6, built-in consent)

- AMO: "Add-ons must only request those permissions that are necessary for them to function" and must "limit data transmission to what is necessary for functionality". Transmission is "any data collected, used, transferred, shared, or handled outside the add-on". For Firefox 140 and later with built-in consent, the manifest "must accurately state the data collection practices".
- **Done in 0.4.2 (`feat/guard-042`):** `websiteContent` is in `browser_specific_settings.gecko.data_collection_permissions.required` next to `financialAndPaymentInfo`. Mozilla's taxonomy (Extension Workshop, "Firefox built-in consent for data collection and transmission", https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/, page updated 2026-10-18, read 2026-12-07) defines `websiteContent` as "anything visible on a website — such as text, images, videos, and links", and the badge check reads a page link (`a[href]` matching `leeway.icu/agent/<slug>`, `content.js`) and sends the slug to leeway.icu. The accepted values are listed on MDN (`browser_specific_settings`, https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/browser_specific_settings, modified 2026-10-30). Firefox shows only the newly added required type when users update. The "Firefox data-collection label" paragraphs in `site/privacy.html` and `PRIVACY.md` name both types (last updated 7 December 2026). AMO: in the version's data-collection answers, add "Website content".
- **`strict_min_version` stays `128.0` in 0.4.2 (decision, 2026-12-07).** The rule for this release: raise it only if an API the extension uses needs it. MDN browser-compat-data (github.com/mdn/browser-compat-data, main @ 41a3b19, 2026-12-07): content scripts with `world: "MAIN"` (`inject.js`) need Firefox 128, which is the current minimum; Ed25519 in WebCrypto (the badge verifier, `lib/verified-core.js`) needs 129, but on 128 the verifier fails closed with "this browser has no Ed25519 in WebCrypto" and the badge is never shown as VALID, so it does not block install; `data_collection_permissions` is honoured from Firefox 140 (Android 142) and ignored before. 0.4.2 adds no API with a higher floor (the router and Permit2 decoding are plain JavaScript). **Known gap, unchanged since 0.1.3:** on Firefox 128 to 139 an add-on that transmits data "must display a custom data collection experience" (same Extension Workshop page). The options Mozilla gives: raise `strict_min_version` to 140, turn the transmission off on older versions, or show a custom consent. That is a policy decision for the owner, not an API need; raising the minimum to 140 (current ESR) remains the cheapest fix if a reviewer asks.
- Remote code: none (AMO: "Add-ons must be self-contained and not load remote code for execution"). The profile file is JSON data, parsed and verified, never executed.

## Checks before uploading

- [ ] https://leeway.icu/privacy.html is the updated page (Last updated 6 December 2026, the leeway.icu row, the Limited Use paragraph).
- [ ] `cd server && npm test` passed on `main` (it runs `extension/scripts/sync-core.mjs --check` and the extension's offline suites, `test/badge.test.mjs` included; CI also runs `test/wrapped.test.mjs`).
- [ ] `node extension/scripts/pack.mjs` rebuilt `dist/` from the current tree (manifest 0.4.1, no remote code, no raw HTML writes).
- [ ] Load `extension/` unpacked in Chrome and `manifest.json` as a temporary add-on in Firefox. On a test page that links `https://leeway.icu/agent/<slug>`, the toast says "Guarded by Leeway · no profile found" while leeway.icu answers 404 for that profile (it does for every profile until the Crew service publishes them, `docs/specs/agent-profile-v1.md`), and VALID, EXPIRED or INVALID once a profile is published. A Multicall3 or Safe `execTransaction` request on the test dApp lists its inner calls; an `approve(x, 0)` shows "Revoke: sets allowance to 0".
- [ ] The bundled sanctions list date in `extension/lib/sanctions-list.js` matches `server/src/sanctions.js` (`BUNDLED_PIN.list_date`); when the server refreshes its list (`npm run update-sanctions`), run `node extension/scripts/sync-core.mjs` and ship a Guard update, or the popup starts showing the list as stale after 30 days.

## Sources (fetched 2026-12-06)

- Chrome: https://developer.chrome.com/docs/webstore/program-policies/permissions, https://developer.chrome.com/docs/webstore/program-policies/quality-guidelines (single purpose), https://developer.chrome.com/docs/webstore/cws-dashboard-privacy, https://developer.chrome.com/docs/webstore/program-policies/limited-use, https://developer.chrome.com/docs/webstore/program-policies/user-data-faq (data types, Limited Use disclosure, prominent disclosure)
- Firefox: https://extensionworkshop.com/documentation/publish/add-on-policies/ (last update Dec 01, 2026), https://extensionworkshop.com/documentation/develop/firefox-builtin-data-consent/ (last updated Oct 18, 2026)
