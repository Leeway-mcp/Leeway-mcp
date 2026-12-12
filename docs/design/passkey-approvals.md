# Passkey (WebAuthn) approvals (preview)

Status: preview in 1.3.0 (merged into `next/1.3.0`, npm publish pending), after internal red team AH. A chat-client link (elicitation preview) never offers or takes a passkey. Off by default: `LEEWAY_PASSKEY=preview`, environment only. Written 2026-12-08.

**Red team AH (2026-12-08, internal) found no P0 or P1**; its findings AH-1 to AH-6 and N-2 are fixed on this branch. The AH re-check (2026-12-12) confirmed those fixes and named N-1 (revocation anchored only in the ledger) and NEW-3 (a stored proof re-verified without its counter or nonce). 1.5.0 (unreleased) adds the owner-signed revocation (section 7.1) and the stored-proof checks (section 4, "When the approval is used"); both still need a red team look. Before this leaves preview it also needs a test with real authenticators. Nothing in this document is a claim that the design is secure; it states what the code is meant to do and what it cannot do.

Roadmap rule this design is held to (section "Approval cards where users already are"): the owner approves from the device they already hold, through no channel the agent can reach, and the approval stays bound to the exact request.

## 1. Problem

Today the owner approves a parked spend in one of three ways:

| Way | What proves it is the owner |
|---|---|
| Telegram buttons in the owner chat | The server's attestation that the configured chat pressed the button (an HMAC keyed by the bot token) |
| A decision link (Slack, Discord, email) | Without an owner key: a 4-character code shown on the page. With an owner key: the owner passphrase typed on the page, which unlocks the owner key, which signs |
| `leeway-mcp approve <id>` | A terminal (TTY), and the owner passphrase when an owner key is set |

The passphrase is the strong option, and it has friction: the owner has to be at a terminal or type a long passphrase on a phone. It is also phishable: a page that looks like the decision page can collect it. Telegram is easy but rests on the bot token, which a same-user agent can read (threat model L2, L6).

A passkey is a key pair held by the owner's device (Face ID, Touch ID, Windows Hello, Android, a security key, or a phone used from a laptop through the browser's QR / hybrid flow). The private key never leaves the authenticator, every use needs the owner's PIN or biometric, and the browser only lets a site use a passkey made for that site. That fits the rule above.

## 2. What it does

With `LEEWAY_PASSKEY=preview` and at least one enrolled passkey, the confirmation page of an **approve** decision link shows a second button, **Approve once with a passkey**, above the usual passphrase or code form. The page script asks the browser for a WebAuthn assertion over a challenge the server chose, and posts it with the page's form. The server verifies it and records the approval. Denying is unchanged. The passphrase, code, Telegram and CLI paths are unchanged and stay available.

Pieces:

- `server/src/webauthn.js`: a minimal verifier (section 10).
- `server/src/passkeys.js`: the passkey store, enrollment, challenges, assertion checks, revocation.
- `server/src/decisions.js`: the page button, the POST branch, `/passkey/enroll`.
- `server/src/approvals.js`: `decide()` accepts a passkey signer; `consume()` re-verifies a passkey proof.
- `server/src/policy.js`: ledger entries `passkey_enrolled`, `passkey_revoked`, and the `passkey` field of `approval_decided`.
- `leeway-mcp passkey add | list | revoke` (owner CLI, terminal only).

## 3. Threat model

Attackers and what stops them. "Refused" means the POST decides nothing and the request stays pending; each case has a test in `server/test/passkeys.js`.

| Threat | What the design does | Residual risk |
|---|---|---|
| **The agent, with a shell as the server's OS user (L2)** | The agent cannot produce an assertion: the private key is in the owner's authenticator, and every assertion needs user verification. It cannot add its own passkey: with an owner key, a passkey counts only if the owner key signed it at enrollment **and** the ledger has its `passkey_enrolled` entry; a hand-written `passkeys.json` entry is ignored (tested). It cannot reuse an assertion: the challenge is single use and bound to one request (below). With an owner key the stored proof is verified again when the approval is used, so editing `approvals.json` does nothing (tested). | Everything L2 already says still holds: such an agent can change the server's environment and code, replace the pinned owner public key before a restart, or rewrite the ledger (L3). Passkeys do not fix L2; isolation does. Without an owner key, `approvals.json` is trusted as before, and a passkey only replaces the typed code. |
| **A phished link** (a look-alike page asks the owner to "approve") | A passkey made for `leeway.example.com` cannot be used on any other site: the browser refuses, and the server checks the exact origin and RP ID anyway. Unlike the passphrase, there is nothing the owner can type into the wrong page. | The page that shows the request is served by the owner's server. The authenticator dialog shows the site name, not the amount or the recipient. If the owner's own server is compromised, it can show one thing and get the passkey to sign another (same as the passphrase today). |
| **A replayed assertion** | The challenge includes a random nonce that the server remembers until it is used once, success or failure, and that only the page session which showed it (its CSRF cookie nonce) can post; a POST refused before the passkey check (bad CSRF pair, bad link) uses it up too (AH-3, tested). A new page gives a new nonce, so an old assertion no longer matches its challenge (tested). The approval itself is single use: one `approval_decided` and one `approval_used` ledger entry. | The nonce table lives in the memory of the process that served the page: a restart forgets the challenges it issued (they then simply fail). |
| **A cloned authenticator** | When the authenticator keeps a signature counter, a counter that does not move forward is refused (tested) and counts as a wrong attempt. The floor is the highest of the counter at registration (AH-4), the store and the ledger, so resetting `passkeys.json` does not reset it. Backup eligibility (BE) must stay what it was at enrollment; a change of backup state (BS) is allowed but shown by `passkey list` and `doctor` (N-2). | Synced passkeys (iCloud Keychain, Google Password Manager, most password managers) report a counter of 0 and are copied to every device of that cloud account **by design**. Whoever controls that account can approve. `passkey list` and `doctor` say which passkeys are sync-capable or synced (the BE / BS flags). A device-bound security key is the stronger choice. |
| **A lost or stolen device** | It still needs the PIN or biometric. `leeway-mcp passkey revoke <id>` (terminal; with an owner key, the owner passphrase, which signs the revocation: section 7.1; without the passphrase at hand, `--unsigned`) writes `passkey_revoked` to the ledger: the passkey approves nothing from then on, and with an owner key an approved request it signed and nobody used yet becomes unusable (tested). Putting the entry back into `passkeys.json` does not bring it back (tested). | Between losing the device and revoking it, a thief who also has the PIN (or can pass the biometric) and a live decision link can approve. Links last 15 minutes at most. |
| **A forged or dropped revocation** (a same-user process writes `passkey_revoked` itself, moves the owner's signature onto another passkey, replays it, or rewrites the ledger without it: red team N-1) | With an owner key a revocation is signed by it, over the credential id hash, label, reason, time and the ledger entry it follows; a copy stays in `passkeys.json`. An entry whose signature does not verify (another key, moved onto another passkey, garbage) revokes nothing and is shown by `doctor` (tested). A replayed signed entry still names only its own passkey and is shown as not anchored where it sits (tested). An unsigned entry still revokes (section 7.1) and is shown. A ledger that loses a signed revocation while `passkeys.json` keeps its copy: still revoked, and shown (tested). No entry ever un-revokes. | An unsigned entry still revokes, so a same-user process can switch a passkey off (it can also delete `passkeys.json`). A process that rewrites both the ledger and `passkeys.json` (L2/L3) and restarts the server can still drop an owner-signed revocation: section 12. |
| **A leaked decision link or decision-link secret** | Holding a link is not enough: the assertion must come from an enrolled passkey. A leaked secret still lets someone mint links (L20), not approve with them. | None new. |
| **Approving in a team without the quorum** | In team mode a link only denies (unchanged). The passkey button is not shown and a passkey POST is refused (tested). | Section 7. |

## 4. What the passkey signs

The server derives the challenge; neither the page nor the agent chooses it:

```
challenge = SHA-256("leeway-passkey-approval-v1\0" + canonical({ v: 1, payload, c, exp, n }))

payload = { t: "leeway-approval", v: 1, id, paramsHash, decision: "approve", useBy }
          the same payload an owner signature covers (approvals.js decisionPayload)
c       = the digest of what the page shows: summary, value, reasons, counterparty, agent, expiry, details
          (decisions.js contentDigest, the one decision links already bind to)
exp     = when the challenge stops working: at most 5 minutes, never after the link or the request expires
n       = 18 random bytes, remembered by the process until used once
```

- **Approval id and parameters.** `paramsHash` is the hash of the exact action parameters. When the approval is used, `consume()` verifies the stored assertion against a payload built from the parameters being executed, so a passkey approval of a $5 payment cannot be used for a $500 one (tested: other parameters refused).
- **What the owner saw.** `c` changes if the summary, value, reasons, counterparty, agent or details change after the page was opened (tested).
- **Use-by time.** An owner signature covers `useBy`, the end of the use window. A passkey has to sign before the decision happens, so `useBy` is fixed when the page is opened (now + `LEEWAY_APPROVAL_USE_MIN`), and `decide()` refuses a `useBy` outside the window or different from the signed one (tested). The owner gets at most the normal window, minus the time spent on the page.
- **Expiry.** The challenge expires after 5 minutes or with the link or request, whichever comes first (tested). An expired request cannot be approved even with a valid assertion for it (tested).

The server also checks the WebAuthn fields: `type` is `webauthn.get`, `challenge` matches, `origin` is exactly the base URL's origin, no `crossOrigin` / `topOrigin` (embedded ceremonies refused), the authenticator data's RP ID hash matches, the user-present **and** user-verified flags are set, and the signature verifies with the enrolled public key.

### When the approval is used

With an owner key the stored assertion is verified again when the agent uses the approval (`consume()`) and when its status is shown. Since 1.5.0 (red team NEW-3) that check also compares it with the ledger's record of the decision, the first `approval_decided` of that approval id: it must be an approval by this passkey, with the signature counter that entry recorded; the counter must be above the floor as it stood before that entry (the registration counter and the counters of earlier approvals in the ledger); and when the entry records the challenge nonce the server issued (`passkey.n`, written since 1.5.0), the assertion must be over that nonce. So an assertion swapped into `approvals.json` (a cloned authenticator's, or one over a challenge the server never issued for this request) is refused (tested). Entries written before 1.5.0 carry no nonce; for them that one comparison is skipped, as before, but only until the ledger holds a passkey approval that records a nonce: from then on an entry without one is refused at use (a 1.5.0 server always records it).

What this cross-check covers: it holds while the `approval_decided` entry is the server's own record. The ledger is hash-chained, not signed, so a process that can write the ledger (threat model L2) can append an entry of its choosing. The check is therefore defence in depth against a swapped `approvals.json`, not a boundary against such a process, which can reach the decision page anyway. To keep the entry the checks read the server's own, `decide()` refuses to approve a request when the ledger already holds an `approval_decided` for its id (checked under the ledger lock); a deny is still recorded.

### Single use

Three layers: the challenge nonce is deleted on first use (even when the check fails), the request leaves `pending` under the approvals lock (a second decision is refused, also after `approvals.json` is rolled back, because the ledger already holds `approval_decided`), and the approval is used once (`approval_used` in the ledger).

## 5. Origin and RP ID: the owner's own server, not a leeway.icu relay

The RP ID is the host of `LEEWAY_DECISION_BASE_URL`, and the only accepted origin is that URL's origin. Passkeys are created on, and only work on, the owner's own decision endpoint.

Why not a relay on leeway.icu:

- **The project would sit inside every approval.** A relay page would show the request and run the script that asks for the assertion. The assertion itself could still be verified on the owner's server, but whoever controls leeway.icu (or compromises it) would control what the owner reads before touching the sensor. That is the step a passkey cannot protect.
- **Privacy.** Every approval request (amounts, recipients, agent names) would pass through a third party. Leeway does not send telemetry today.
- **Availability and phishing surface.** One shared domain for every user is one outage and one big phishing target.
- **Self-hosting.** Leeway is self-hosted first; the owner's server already serves `/decide`.

Costs of this choice, stated plainly:

- The base URL must be `https://<a domain>` (a TLS reverse proxy), or `http://localhost:<port>` for a browser on the same machine. Browsers refuse WebAuthn on an IP address and on plain http other than localhost, so `http://127.0.0.1:3334` (the old default suggestion) does not work; `doctor` says so.
- From a laptop on `http://localhost`, the owner can still use a phone's passkey through the browser's QR / hybrid flow.
- Passkeys are tied to the base URL's host: changing the domain means enrolling again. `doctor` flags passkeys enrolled for another origin.

A relay could come later as an opt-in for owners who cannot run TLS, only after a separate design and red team.

## 6. Enrollment (owner only)

```
leeway-mcp passkey add --label phone      # a terminal; with an owner key, the owner passphrase
```

1. Refused without a TTY, without `LEEWAY_PASSKEY=preview`, or when the base URL cannot use passkeys. With an owner key, the owner passphrase is asked first (it signs the new passkey at the end).
2. The CLI writes a one-time pending enrollment (`passkeys.enroll.json`, mode 600: the token's hash, a random challenge and user id, label, RP ID, origin, 10-minute expiry) and prints a link to `/passkey/enroll?t=<token>` on the decision endpoint.
3. The owner opens it on the device that will hold the passkey. GET only renders the page; the page asks the browser to create a passkey (EdDSA or ES256, user verification required, attestation `none`, existing passkeys excluded).
4. The POST (same-origin only, carrying the link token) is verified: challenge, origin, RP ID, user presence and verification, algorithm (ES256, or EdDSA with a key that is not a small-order point). The link is used up before the check, so it works once (tested); a refused registration stops the waiting terminal at once. The page then shows a 50-bit code (`XXXXX-XXXXX`):

   ```
   code = HMAC-SHA256(key = the enrollment token,
                      "leeway-passkey-code-v2" || credId || publicKey || alg || challenge || signCount || BE || BS)
   ```

   The token is only in the link (the server gets it with the POST) and in the waiting CLI's memory; the pending file holds only its SHA-256. Everything the CLI then signs is under the HMAC.
5. The owner types that code into the waiting terminal, which recomputes it from the token it holds and the registration in the pending file. A wrong code enrolls nothing. If someone else opened the link first, the owner's own page fails (the link is used) and the code in the terminal will not match. A process that can read and write the pending file but not the token (the same-user agent of L2) cannot make a substituted credential, counter or flag produce the code the owner sees (tested). Red team AH-1 found that the first version derived the code from the credential id and public key alone (40 bits, no secret): an offline table let such a process swap in its own passkey. Fixed as above.
6. Then, in this order: `passkey_enrolled` in the ledger (credential id hash, key hash, algorithm, label, sync flags, registration counter), then the entry in `passkeys.json`, signed with the owner key when one is configured.

Without an owner key, enrollment needs the terminal only. That matches what an owner key-less setup already trusts (L2): such an agent can approve by editing `approvals.json` anyway.

## 7. Several passkeys, revocation, team quorum

- **Several passkeys** are normal (phone, laptop, a security key as a backup). The page lists every usable one in `allowCredentials`; any one approves.
- **Revocation**: `leeway-mcp passkey revoke <id prefix | label>` (terminal; with an owner key, the owner passphrase, since 1.5.0; `--unsigned` in an emergency, signed later with `--resign`: section 7.1). It records `passkey_revoked` in the ledger first, then removes the entry. A passkey known only to the ledger (the store was lost) can be revoked by its full id. A revoked passkey cannot be enrolled again (any `passkey_revoked` entry for it blocks that, valid or not).
- **Team quorum**: unchanged in this prototype. In team mode a decision link only denies, because it carries no approver identity; a passkey on a link would be the same bypass. Proposal for later (not built): a passkey enrolled **per approver**, its enrollment signed with that approver's own key and anchored in the roster, so an assertion becomes that approver's vote (`via: "passkey"`), recorded like a key vote. Open question: should a `via:key` rule count passkey votes? Our proposal is yes (a hardware-held key, verifiable offline from the ledger), but synced passkeys argue for a separate `via:passkey-device` level.

### 7.1 Owner-signed revocation (1.5.0, red team N-1)

With an owner key, `passkey revoke` asks for the owner passphrase, the same way enrollment does, and the owner key signs:

```
revokePayload = { t: "leeway-passkey-revoke", v: 1, cred, label, reason, at, anchor: { seq, hash } }
   cred    the credential id hash (the ledger never holds the credential id)
   label   the passkey's label ("" when only the ledger knows it), reason (or null)
   at      the time of the ledger entry
   anchor  the ledger head the revocation follows: seq and hash of the entry before it, read under the ledger lock
```

The `passkey_revoked` entry carries `label`, `anchor` and `proof: { via: "owner", sig }`; a copy of the signed revocation is kept in `passkeys.json` (`revocations`). Which records count, at load (`passkey list`, `doctor`, the page) and at use (`consume()`):

| Record | Counts? | Shown |
|---|---|---|
| Ledger entry, owner signature verifies over its own fields | Yes | Only if its `anchor` is not the entry before it (the ledger was rewritten around it, or it was copied from another ledger) |
| Copy in `passkeys.json`, owner signature verifies | Yes | Only if the ledger has no entry with that signature (the ledger may have been rewritten) |
| Ledger entry without a signature | Yes: preview builds before 1.5.0 wrote these, also with an owner key, and so does any build without an owner key; revoking more is safe | With an owner key loaded: a warning that something other than `passkey revoke` may have written it |
| Ledger entry or copy whose signature does not verify (another key, moved onto another passkey, garbage) | No | A warning |
| Any record, no owner key loaded | Yes (nothing to check it with) | No |

**Emergency revoke without the passphrase.** `passkey revoke <id> --unsigned` (terminal) writes an unsigned entry even with an owner key. It counts at once, like any unsigned revocation, and `doctor` warns that it is unsigned and names the command that signs it: `passkey revoke --resign <id>` (owner passphrase) adds the owner-signed record (ledger entry and `passkeys.json` copy) for a passkey that is already revoked, found by a 6+ character prefix of its id even once it left `passkeys.json`. After that the warning is gone (tested). The default with an owner key stays the signed revocation.

A passkey is revoked if any record counts; a credential this process has seen revoked stays revoked while it runs, whatever the files say later. No record ever un-revokes. An unsigned or invalid entry does not stop the owner from recording a signed revocation for that passkey (tested); a second signed one is refused.

Why unsigned entries still count: a revocation written by a 1.3.0 or 1.4.0 preview build, or by an older `leeway-mcp` run against this state, is unsigned. Ignoring those would bring passkeys back that their owner revoked. The cost is that a same-user process can switch a passkey off with an unsigned entry; `doctor` shows it, and such a process can delete `passkeys.json` anyway.

## 8. What the ledger records

| Entry | Fields | Why |
|---|---|---|
| `passkey_enrolled` | `cred` (128-bit SHA-256 of the credential id), `keyHash` (of the public key), `alg`, `label`, `be`, `bs`, `signCount` (at registration) | Anchors which passkeys exist; a hand-added store entry without it is ignored |
| `passkey_revoked` | `cred`, optional `reason`; since 1.5.0 `label`, and with an owner key `anchor: { seq, hash }` and `proof: { via: "owner", sig }` (section 7.1) | A revocation stands whatever `passkeys.json` says later; signed, it is the owner's statement tied to its place in the chain |
| `approval_decided` (existing) | new `passkey: { cred, signCount, be, bs }` on a passkey approval; since 1.5.0 also `n`, the challenge nonce the server issued, and the assertion itself: `ad` (authenticator data), `sig` (signature), `cdjHash` (SHA-256 of the client data) | Who approved with which passkey; the counter for clone detection, provable with the passkey's key; the nonce and the exact assertion the stored proof must match when the approval is used |
| `link_auth_failed` (existing) | `by: "passkey"` | A refused assertion counts like a wrong passphrase; spend radar alerts on bursts (`link_guessing`) |

The 1.5.0 fields are optional and only on new entries: older entries hash and verify exactly as before, and older verifiers accept the new ones (the hash covers whatever fields an entry has).

The credential id and the public key are never written to the ledger (tested), so a ledger export does not hand out passkey identifiers. The full assertion is stored with the approval in `approvals.json` (as its proof), like an owner signature.

If the ledger fails verification or went backwards, passkeys approve nothing (fail closed).

## 9. Doctor rows

No row at all while `LEEWAY_PASSKEY` is unset or `off`. With the preview on:

- `✓ passkeys (preview)`: how many passkeys can approve, the origin and RP ID, "user verification required", what the challenge binds to, how many are synced or sync-capable, and "preview: one internal red team, re-check pending".
- `✗ passkeys (preview)`: the base URL cannot use passkeys (an IP address, plain http on a non-local host, unset); or passkey state cannot be read (the decision page then offers no passkey; the passphrase or code path is unchanged).
- `! passkeys (preview)`: on, but no passkey can approve yet; team mode (links only deny); no owner key (a passkey replaces the code, but `approvals.json` is still trusted).
- `! passkey`: a passkey whose backup state changed since enrollment (for example a device-bound passkey that is now synced to a cloud account).
- `! passkey`: one row per stored passkey that cannot approve, with the reason (revoked, not signed with the owner key, not recorded in the ledger, enrolled for another origin, malformed, or a duplicate entry of a passkey `passkeys.json` lists more than once: only one counts).
- `! passkey revocation` (1.5.0): a revocation whose owner signature does not verify (ignored); an unsigned revocation while an owner key is loaded and no signed one exists for that passkey (honoured; the fix names `passkey revoke --resign <id>`); a signed revocation that does not follow the entry it was signed after; a signed copy in `passkeys.json` the ledger does not hold. The `✓` row counts the passkeys revoked with an owner signature. `passkey list` lists every revocation record with the same status.
- `! passkeys`: `LEEWAY_PASSKEY` has a value other than `preview` or `off` (passkeys stay off).

## 10. Dependency

`@simplewebauthn/server` is the library most Node projects use, MIT-licensed and actively maintained (14.1.0, last published 2026-11-06). We did not take it:

- **Node version.** 14.x requires Node 22 (13.x requires Node 20); `leeway-mcp` supports Node 18.17 and up (`engines`), and the CI runs Node 18.
- **Size.** It installs 25 packages, about 5.6 MB (`@peculiar/*` ASN.1 and X.509 parsers, a CBOR library, `reflect-metadata`), for attestation formats and algorithms this feature refuses anyway. `leeway-mcp` has three runtime dependencies today, and each new one is supply-chain surface (threat model section 6).

Instead, `server/src/webauthn.js` is a minimal verifier built on `node:crypto` (about 220 lines): ES256 (P-256) and EdDSA (Ed25519) only, small-order and non-canonical Ed25519 keys refused (AH-2), attestation not trusted (attestation `none`; whatever statement comes back is ignored), a CBOR subset with definite lengths in their shortest form, valid UTF-8 text, bounded nesting and size (AH-5), strict base64url. Hand-rolled verification code is exactly what a red team should read first.

Cross-check done for this prototype: the same software-authenticator vectors (valid, wrong origin, wrong RP ID, no user verification, wrong challenge, another key, counter going back; ES256 and EdDSA; registration and assertion) were verified by both `webauthn.js` and `@simplewebauthn/server` 14.1.0 in a scratch directory outside the repository: 24 of 24 verdicts agree. The library is not added to the repository, not even as a dev dependency. The cross-check uses only our own software authenticator: it says nothing about real authenticators. A test with real devices (Apple, Android, Windows Hello, a YubiKey) is still to do.

## 11. Comparison

| | Passkey (preview) | Owner passphrase on the link page | Telegram owner chat |
|---|---|---|---|
| Where the owner approves | Any browser that opens the link; the passkey on that device, or a phone via QR | Any browser that opens the link | The Telegram app |
| What proves the owner | A signature by a key that never leaves the authenticator, after PIN or biometric | Knowledge of the passphrase (unlocks the owner key on the server) | The server's attestation that the owner chat pressed the button |
| Bound to the exact request | Yes: id, parameters hash, use-by time, page text, expiry, nonce | Yes: the owner key signs id, parameters hash, use-by time; the link binds the page text | Yes: callback tag bound to the stored request; attestation over id, parameters hash, use-by time |
| Phishing | Resistant: the browser will not use the passkey on another site | A look-alike page can collect the passphrase | A fake bot or chat can mislead; it cannot press the real button |
| Same-user agent (L2) | Cannot sign; with an owner key it cannot add a passkey | Cannot sign without the passphrase; can read anything typed into its own processes | Can read the bot token and forge an attestation (L2) |
| Replay | Single-use challenge, single-use approval, counter where kept | Single-use link decision, single-use approval | Single-use approval |
| Needs | `https://` base URL (or `http://localhost`), an enrolled passkey | `https://` base URL (or loopback on this machine), the owner key file on the server | A bot token and chat id |
| Works with only the public key on the server (Docker layout) | Yes (tested) | No: the key file must be on the server | Yes |
| Team quorum | Not yet (links only deny) | Not on links (links only deny) | Yes, per approver |
| Lost device | Revoke in a terminal; other passkeys keep working | Not applicable (knowledge) | Telegram account recovery |
| Maturity | Preview, one internal red team (AH) | Shipped (0.9) | Shipped |

## 12. Honest limits

- **One internal red team (AH) and its re-check so far.** The 1.5.0 changes (N-1, NEW-3) have not had a red team yet.
- **No test with real authenticators.** All tests use a software authenticator generated in the test. Browser quirks (Safari, Android Chrome, Firefox, Windows Hello) are untested.
- **The page is the display.** The authenticator shows the site, never the amount or recipient. A compromised server can show one request and get the passkey to sign another. The binding stops everything outside the server, not the server itself.
- **Synced passkeys are as strong as the cloud account** that syncs them, and their counter is always 0, so clone detection does not apply to them.
- **A signed revocation can still be deleted (red team N-1, narrowed in 1.5.0).** Since 1.5.0 a revocation is the owner's signed statement, anchored to the ledger entry before it, kept in the ledger and in `passkeys.json`, and remembered by a running process. Forging, moving or replaying one no longer works, and a ledger that loses one while `passkeys.json` keeps it is reported. A signature cannot make a statement undeletable, though: a process that rewrites both the ledger and `passkeys.json` (L2/L3) and restarts the server can still drop a revocation, and a revoked passkey that the owner key signed at enrollment would then approve again. What detects that is a copy kept off the machine (a ledger export with its signed manifest, or the ledger itself) checked with `ledger verify-export --ledger` / `verify_ledger`; what prevents it is isolation (docs/ISOLATION.md). An owner who suspects it can install a new owner key: every passkey signed with the old one stops approving and has to be enrolled again.
- **Unsigned revocations still count.** See section 7.1: a same-user process can switch a passkey off; `doctor` shows it.
- **L2 still applies.** A same-user agent can change `LEEWAY_PASSKEY`, `LEEWAY_DECISION_BASE_URL` or the server code and restart it. Passkeys narrow what it can do with files only; isolation is still the fix.
- **Challenges are per process.** The page and the POST must reach the same process; a restart in between fails the approval (safe, but annoying behind a load balancer). The table keeps at most 8 open challenges per request (reloading one request's link only pushes out that request's oldest challenges) and 5,000 in all (then no new one is minted, nothing else is evicted). HEAD requests mint none. An unknown, expired or other-session challenge is refused without counting as a wrong attempt, so it cannot be used to trigger the attempt locks (AH-6).
- **No attestation.** Leeway does not know or check which authenticator model holds the key. An owner who wants "security keys only" cannot enforce it yet.
- **Counter state** is kept per credential from the ledger and the store; two approvals in flight with the same counter-keeping authenticator can, rarely, refuse the one that arrives second.
- **Which ledger counters count (1.5.0).** A counter in an `approval_decided` entry raises the floor only when the entry records the assertion and its signature verifies with the enrolled key over authenticator data holding that counter (a replayed real assertion only repeats a counter already reached). Entries written before 1.5.0 carry no assertion: they still count, but only for a passkey enrolled before 1.5.0 and only those before the first entry that records one, so the counter history of earlier approvals is kept. A `passkey_enrolled` entry written since 1.5.0 carries `v: 2` (an additive field); for a passkey enrolled that way, or after the first entry that records an assertion, an entry without one never counts. For a passkey enrolled before 1.5.0, until the first passkey approval under 1.5.0, an appended entry can still raise its floor as before; after it, it cannot. A passkey whose floor was raised that way before the upgrade has to be enrolled again. Since an ES256 public key can be computed from a signature and its signed data, the ledger now holds enough to derive a passkey's public key (not its credential id); public keys are not secret.
- **Team mode** is not supported (links only deny).

## 13. Open questions for the owner

1. Ship passkeys in 1.3.0 as a preview (off by default), after a red team, or wait for a real-device test first?
2. Should synced passkeys be allowed by default, or only device-bound ones (refuse BE=1) unless the owner opts in?
3. Should an owner with passkeys be able to turn the passphrase path off on links (passkey-only), to remove the phishing surface?
4. Team mode: build per-approver passkeys as votes, and should a `via:key` rule count them?
5. Is `https://` (or `http://localhost`) acceptable as a requirement, or is an opt-in relay on leeway.icu worth a separate design?
6. Should a counter regression revoke the passkey automatically, or only refuse and alert (today: refuse and alert)?
