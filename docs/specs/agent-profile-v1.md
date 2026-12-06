# Leeway agent profile v1: the public contract behind "Guarded by Leeway"

Status: **1.0** (December 2026). One contract for everything that publishes or reads a "Guarded by Leeway" agent
profile on leeway.icu:

| Role | Implementation |
|---|---|
| Producer | The Crew service (`community/crew/lib/profiles.mjs`, Crew Pass M5) writes `<slug>.json` and `badge/<slug>.svg` when the Leeway owner approves a profile; served by the `agent-files` container behind Caddy (`deploy/leeway-web/Caddyfile`, `docs/OPS-DEPLOY.md` C6b) |
| Consumer: profile page | `site/agent/index.html` + `site/agent/agent.js`, at `https://leeway.icu/agent/<slug>` |
| Consumer: browser extension | Leeway Guard 0.4 (`extension/lib/badge.js`): a page that links a profile gets a VALID / EXPIRED / INVALID toast |

The statement inside a profile is a Leeway Verified statement ([leeway-verified-v1.md](leeway-verified-v1.md), v0 and
v1 accepted) and is verified with the reference verifier `verified-core.js` (server, site and extension copies are
generated from `server/src/verified-core.js`). **A profile is not a certification.** It says that a statement signed by
the key Leeway reviewed for this name verifies now; nothing more (section 6).

- Test vectors: [`vectors/agent-profile-v1.json`](vectors/agent-profile-v1.json), generated and re-checked by
  `server/scripts/agent-profile-vectors.mjs`. Every producer and consumer runs the same file in its tests
  (`community/crew/test/profile-contract.test.mjs`, `extension/test/badge.test.mjs`).

The key words MUST, MUST NOT, SHOULD and MAY are used as in RFC 2119.

---

## 1. Names (slugs)

A profile is named by a **slug**: 3 to 32 characters, `a-z`, `0-9` and single hyphens, not at either end.

```
^(?!.*--)[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$
```

Slugs are lower case only; the site serves no other spelling, so a consumer MUST NOT fold case. The slug is chosen by
the crew member and reviewed by Leeway (format, denylist of brands, impersonation and reserved words). It is **not**
the statement's `subject.agent_id`: the agent id is the owner's own value inside the signed statement and is shown as
such. The binding between the name and the statement is Leeway's review plus the pinned key (section 4).

## 2. URLs

| What | URL | Served by |
|---|---|---|
| Profile page (the link a "Guarded by Leeway" badge points to) | `https://leeway.icu/agent/<slug>` (a trailing `/` is accepted) | the static site (`site/agent/index.html`) |
| **Profile document** (the machine-readable contract) | `https://leeway.icu/agent/<slug>.json` | `agent-files` (read-only, only the crew service's public directory) |
| Badge image | `https://leeway.icu/agent/badge/<slug>.svg` | `agent-files` |

There is no other path: in particular there is no `/agent/<slug>/statement.json`. The statement is inside the profile
document. A badge link in a README or a web page is the profile page URL; the image is the badge SVG:

```
[![Guarded by Leeway · verified](https://leeway.icu/agent/badge/<slug>.svg)](https://leeway.icu/agent/<slug>)
```

A consumer that looks for badge links on a page (Leeway Guard) MUST treat as a profile link only
`https://leeway.icu/agent/<slug>` with an optional trailing `/`, query or fragment, `<slug>` matching section 1
exactly (no case folding, no `.json`, no other sub-path, https only, host `leeway.icu` only). The `links` array in the
vectors lists the cases.

## 3. HTTP

- `GET /agent/<slug>.json` answers `200` with the document below, or `404` when no profile is published under that
  name (never published, deleted by its member, taken down, or not yet approved).
- `Content-Type: application/json` (the file server's type for `.json`), `X-Content-Type-Options: nosniff`,
  `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; sandbox` (a direct open renders nothing
  active), no `Server` header.
- `Cache-Control: public, max-age=300`. The crew service re-checks every published statement hourly and rewrites the
  badge (verified to expired) and, when anything changed, the document; with the 5-minute cache a badge turns expired
  within minutes of that pass. Consumers MAY cache their own verdict for a short time (Leeway Guard: 10 minutes per
  slug, in memory); they verify the expiry themselves, so a cached document never makes an expired statement look
  current.
- No redirects. A consumer MUST NOT follow one (Guard and the page use `redirect: 'error'`).
- No cookies are set or needed. Consumers SHOULD send none (`credentials: 'omit'`) and no referrer.
- Size: the producer refuses statements over 64 KB; consumers MUST cap the body (both use 256 KB).
- CORS: none is sent. The page is same-origin; the extension reads the file with its `leeway.icu` host permission.

## 4. The profile document

```json
{
  "type": "leeway.agent.profile",
  "version": 1,
  "slug": "research-agent",
  "name": "Research Agent",
  "issuer_fingerprint": "AB:CD:…",
  "published_at": "2026-12-03T12:00:00.000Z",
  "updated_at": "2026-12-05T12:00:00.000Z",
  "reviewed_at": "2026-12-03T12:00:00.000Z",
  "statement": { "payload": { … }, "signature": { … } }
}
```

| Field | Meaning |
|---|---|
| `type`, `version` | Exactly `leeway.agent.profile` and `1`. Anything else is not this format. |
| `slug` | The name of the profile; MUST equal the slug of the URL it was fetched from. |
| `name` | The display name Leeway reviewed: 2 to 40 printable ASCII characters (consumers accept up to 80 and show it as text only). Not signed by the owner. |
| `issuer_fingerprint` | The SHA-256 fingerprint (colon-separated upper-case hex) of the owner key this profile was approved with. Consumers pin the statement to it. A renewal signed by another key is refused by the producer; a new key means a new profile and a new review. |
| `published_at`, `updated_at`, `reviewed_at` | ISO 8601 UTC times kept by Leeway (first publication, last statement change, last review). Not signed. |
| `statement` | The Leeway Verified statement envelope `{ payload, signature }` exactly as the owner signed it, **without** the envelope's optional `disclosures` (wallet salts): the producer drops them before storing or publishing. |

The producer writes the file as `JSON.stringify(doc, null, 2) + "\n"` with the keys in the order above
(`profile_text` in the vectors is a byte-exact sample). Consumers MUST NOT depend on the key order or on whitespace,
and ignore fields they do not know (section 8).

## 5. Verification (what a badge verifies)

Given the slug from the link and the fetched body, a consumer:

1. **Profile check** (no cryptography): the body is a JSON object; `type` and `version` are as in section 4; `slug`
   equals the requested slug; `name` is a non-empty string of at most 80 characters; `issuer_fingerprint` is a
   non-empty string; `statement` is an object (not a string, not an array). Any failure: **invalid**, and no statement
   value is shown as a fact.
2. **Statement check**: `verifyStatement(doc.statement, { pinnedKey: doc.issuer_fingerprint, now })` with
   verified-core: format, the Ed25519 signature over the canonical payload, the issuer fingerprint against the
   signing key **and against the pinned key**, the validity window (not issued in the future, at most 90 days, not
   expired) and internal consistency.
3. **Verdict**, the same three states as the badge SVG:
   - **verified**: no check failed;
   - **expired**: the only failure is the time check saying `expired at …` (the signature, the pinned key and
     everything else verify). An expired statement MUST NOT be shown as verified;
   - **invalid**: anything else (a statement issued in the future is invalid, not expired). The payload's values are
     then claims nobody signed and MUST NOT be presented as facts; no summary is shown.

Leeway Guard shows `VALID`, `EXPIRED`, `INVALID` for these, "no profile found" (a warn tone, since 0.4.1) when
leeway.icu answers `404`, or "not checked" when the file cannot be read for any other reason (no answer, a timeout,
another status, too large, a redirect). The page shows `VERIFIED`, `EXPIRED`, `INVALID`. Both show the statement's
`subject.agent_id` as the agent and the reviewed `name` as the profile's name; neither compares the agent id with the
slug (section 1).

**Decision (Leeway Guard 0.4.1, 2026-12-06; 1.0.1 review P3-5).** A `404` from leeway.icu means no profile is
published under that name (section 3), so a page that links one makes a claim nobody backs: Guard shows a warn-toned
toast "Guarded by Leeway · no profile found" with the single line "No Leeway profile found for this agent." and claims
nothing more. Every other failure to read the file (no answer, a timeout, another status, a redirect, too large) stays
the neutral grey "not checked". Until the `/agent/` route is live, leeway.icu answers `404` for every profile, so every
link shows "no profile found". The document format is unchanged; no new `version` is needed.

Network checks of Leeway Verified (the on-chain lookup, a key document, a ledger export) are not part of a badge
verdict; the profile page tells the visitor how to run them (`leeway-mcp verified verify <file> --key
<issuer_fingerprint>`).

## 6. What a verified badge means, and what it does not

It means: Leeway reviewed this name and the key `issuer_fingerprint`; a statement signed by that key is published
under the name; it is well-formed, consistent and current at the time of the check. Renewals with the same key and
unchanged free text go live without a new review; any change of free text goes back to review while the old
statement stays up.

It does not mean: that the owner's server really enforces the limits (the statement is the owner's signed claim),
that the agent behaves well, that Leeway vouches for the owner or the agent, or anything a certification would. It
says nothing about any site other than the profile.

## 7. Privacy

- The document holds only the reviewed name, the slug, the approved key fingerprint, three Leeway timestamps and the
  signed statement. No Telegram id, member id or wallet salt is ever written to it. What the statement itself
  discloses is the owner's choice when issuing it (`disclosed`).
- A consumer's request reveals to leeway.icu the reader's IP address, the time and the slug, nothing else (no cookies,
  no referrer, no page URL). Leeway Guard fetches only when a page links a profile, once per page load, cached per
  slug for 10 minutes, and never on leeway.icu itself; this is stated in its README and store listing.
- leeway.icu keeps no access log at the edge for the site; the site container's access log (also for these files)
  truncates IP addresses (IPv4 /24, IPv6 /48), drops cookies and auth headers, and is deleted after 30 days.
- The badge SVG contains fixed text only (label and state), never member text.

## 8. Versioning

A change that a v1 consumer would misread (a field's meaning, the URL, the verdict rules) is a new `version`, served
at the same URL only after every consumer accepts it. Adding an optional field that does not change the verdict is
allowed in v1; consumers ignore fields they do not know. The vectors file is regenerated with
`node server/scripts/agent-profile-vectors.mjs` and checked with `--check`; it MUST be byte-identical in every branch
that ships a producer or a consumer.
