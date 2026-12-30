# Ledger export (CSV, JSON, NDJSON, PDF)

_Since 1.0.0. The additions marked **(1.5)** are new in 1.5.0: NDJSON, `--from` / `--to`, four more columns (decision, approval method, screening, chain status), USD values as plain decimals with exact totals, `--allow-broken` and the signed manifest checked by `leeway-mcp ledger verify-export`._ Every spend, approval, denial and bookkeeping event Leeway records goes into a hash-chained, append-only ledger (`~/.leeway-mcp/ledger.jsonl`). `leeway-mcp ledger export` turns it into a file an accountant or auditor can read, and the read-only MCP tool `ledger_export` gives an agent the same rows for a range.

An export is made **from a verified ledger only**. The file is read and its hash chain recomputed (the parsed, verified ledger is kept in memory while the file's size, modification time and head are unchanged, so repeated exports do not re-read it); if any entry was edited, removed, reordered or inserted, the export is refused (nothing partial is written) and the first broken entry is named:

```
LEDGER FAILS VERIFICATION at entry 6 (hash does not match the entry): refusing to export. Every export comes from a
verified hash chain only. Restore the ledger from a backup (never edit it by hand), then run `leeway-mcp ledger verify`
```

Every line must be exactly the JSON the ledger wrote (`JSON.stringify(entry) === line`): a line with a duplicate key or reformatted fails verification even when its hash still matches, so no parser can read a different amount from it than the one that was hashed. A file converted to CRLF line endings, or with blank lines, still verifies.

## When the ledger fails verification or went backwards

While the hash chain is broken (an edited, removed, reordered or inserted line, a negative or non-finite amount) or the ledger went backwards (shorter than the head marker, different at it, or an entry this server saw is gone), **spending stops**: every action that moves value is refused with the reason (no approval is requested, because none could be used until the ledger is checked), `$0` actions and read tools keep working, and the spend radar alerts. To recover:

1. Run `leeway-mcp ledger verify` (or the MCP tool `verify_ledger`). It names the first bad entry and why, or the rewind.
2. **A rewind:** restore `ledger.jsonl` and `ledger.head.json` from the newest backup, or, if the change was yours, accept the ledger as it is with `leeway-mcp ledger acknowledge-rewind` in a terminal (with the owner passphrase when an owner key is set).
3. **A broken chain:** restore `ledger.jsonl` from a backup. Without one, keep a copy of the file, cut it back to the entries before the first bad one (the lines up to entry N-1 when verify names entry N), then run `leeway-mcp ledger acknowledge-rewind`: the ledger is now shorter than its head marker, and the command records that the owner accepted it. The spends, grant and session usage and single-use approval records in the removed lines are gone for good.
4. Restart the server (a running server remembers a rewind it saw).


**A truncated ledger is refused too.** The chain cannot see that entries were cut off its end, but the head marker (`~/.leeway-mcp/ledger.head.json`, written on every append and never moved back) can: when the ledger is shorter than, or different at, the entry the marker recorded, the ledger *went backwards* and the export is refused, because a shorter ledger exported with only a note would read like a complete one:

```
LEDGER WENT BACKWARDS (the ledger has 5 entries, but entry 8 (59fbf389c1b2…) was written to it earlier (ledger.head.json)):
refusing to export. … to export the ledger as it is now, marked with a warning, add --allow-rewound
```

`--allow-rewound` exports the ledger as it is, with a `# warning:` line in the CSV header and `header.ledger.warning` in JSON saying that entries are missing. The MCP tool never exports a rewound ledger (`ok: false`). `leeway-mcp ledger verify` and the MCP tool `verify_ledger` run the same check and report a rewind as a failure (exit 1, `ok: false`, `chain_ok: true`, `rewind.rewound: true`).

**What the head marker cannot see.** A process that can write the state directory can truncate the ledger *and* rewrite `ledger.head.json` to match; nothing on the machine then shows the truncation. The only defence is a copy of the head kept elsewhere: the `# ledger:` line of every export (entry count and head hash), the `head` in every `ledger_export` answer, and `leeway-mcp ledger verify` all name it. Send that line to the owner channel or write it to a file off the machine after each export or at a fixed time (a cron job running `leeway-mcp ledger verify`), and compare: the entry count may only grow, and the hash at a given entry never changes.

## Commands

```bash
leeway-mcp ledger verify                                     # recompute the chain and check the head marker (same as the MCP tool verify_ledger); exit 1 if either fails
leeway-mcp ledger export --format csv > november.csv         # CSV to stdout
leeway-mcp ledger export --format pdf --since 2026-11-01 --until 2026-11-30 --out ~/exports/november.pdf
leeway-mcp ledger export --format json --since 7d --agent trader --spends
leeway-mcp ledger export --format ndjson --from 2026-11-01 --to 2026-11-30 --out ~/exports/november.ndjson   # (1.5) also writes november.ndjson.manifest.json
leeway-mcp ledger verify-export ~/exports/november.ndjson --key <owner key fingerprint> --keys keys.json --ledger ledger.jsonl   # (1.5) the auditor's check
```

| Option | Meaning |
|---|---|
| `--format csv\|json\|ndjson\|pdf` | CSV (default), JSON, NDJSON **(1.5)**, or a PDF report. A PDF needs `--out` (or a pipe) |
| `--since` (or `--from`, 1.5) | Start of the range: `7d` / `24h` before now, `YYYY-MM-DD` (the start of that UTC day) or an ISO timestamp. Default: the start of the ledger |
| `--until` (or `--to`, 1.5) | End of the range: `YYYY-MM-DD` (the whole UTC day is included) or an ISO timestamp. Default: now |
| `--agent <id>` | Only that agent's entries (multi-agent mode, or the `LEEWAY_AGENT_ID` label) |
| `--spends` | Spend entries only (plain spends and spends under an intent mandate); without it every entry kind is listed |
| `--out <file>` | Write the file; otherwise CSV and JSON go to stdout. Refused for any path inside Leeway's state directory (`~/.leeway-mcp`, or wherever the ledger and the other state files live) or onto a state file, **(1.5)** onto the owner key file (`LEEWAY_OWNER_KEY_FILE`), the Leeway Verified issuer key file, the policy file (`LEEWAY_POLICY_FILE`), `config.env` (or the file `LEEWAY_CONFIG` names), the custom sanctions list (`LEEWAY_SANCTIONS_FILE`), a local x402 index file (`LEEWAY_X402_INDEX`) or the x402 index rollback record (`x402-index-seen.json`, next to `LEEWAY_LEDGER`), wherever they are, even with `--force` (compared after resolving links, and by file identity), and for an existing file unless `--force`; a symbolic link at the target is never followed. The file is written next to the target under a temporary name and renamed into place |
| `--force` | Replace an existing `--out` file (and its manifest) |
| `--manifest <file>` | **(1.5)** Where the manifest goes. Default with `--out f`: `f.manifest.json`. Without `--out` and without `--manifest`, no manifest is written. Same rules as `--out` (never in the state directory, never over a key, the policy, `config.env`, the sanctions list, the x402 index file or its rollback record, never over a file without `--force`); both paths are checked before either file is written |
| `--sign auto\|owner\|issuer\|none` | **(1.5)** Who signs the manifest. `auto` (default): the [Leeway Verified](VERIFIED.md) issuer key when there is one, else the owner key when a terminal can ask for its passphrase, else the manifest is written **unsigned** and the command says so. `owner`: the owner key (passphrase prompt); `issuer`: the issuer key; `none`: unsigned |
| `--allow-rewound` | Export a ledger that went backwards, marked with a warning (above) |
| `--allow-broken` | **(1.5)** Export a ledger that **fails verification**, as a forensic copy: every line becomes a row with its `chain_status` (below), the header, the totals and the manifest say the chain is broken and where. The CLI only: the MCP tool never exports a broken ledger, and spending stays stopped |

All times are UTC. An ISO timestamp without an offset (`2026-11-12T10:00`) is read as UTC, never as local time; `2026-11-12T10:00+02:00` is converted.

## Columns

| Column | What it holds |
|---|---|
| `time_utc` | When the entry was written (ISO 8601, UTC) |
| `seq` | The entry's position in the ledger (1, 2, …) |
| `kind` | `spend`, `mandate_used` (a spend an intent mandate covered), or the event: `policy_denied`, `x402_unsupported` (an x402 option Leeway does not pay, refused before signing; since 1.0.3), `outbound_refused` (a merchant or paid MCP target the outbound guard refused: host and class only, approved_by `refused (outbound guard: <class>)`; in the agent's `ledger_export` a refused host name shows no class; since 1.5.0), `approval_requested`, `approval_decided`, `approval_used`, `approval_voided` (an `x402_mcp_pay` approval settled unused: after it was refused for other pins than it was asked against, reason `stale pins`, since 1.14.0; or when a payment moved the pins it was asked against, reason `pins moved`, since 1.14.0; decision `voided`, approved_by `voided <id>`, the reason in policy_rules), `approval_vote`, `grant_created`, `session_started`, `session_ended`, `mandate_created`, `safe_proposed`, … |
| `agent` | The agent that acted (multi-agent mode or `LEEWAY_AGENT_ID`); empty in single-agent mode |
| `chain` | The chain, from the entry, its action context, or (older entries) its memo |
| `action` | The action type (`transfer`, `swap`, `x402`, `contract_call`, `revoke`, `permit`, …) or the tool (`tx`, `swap`, `x402`) |
| `counterparty` | The merchant host or the 0x address the policy evaluated (for a token transfer, its recipient) |
| `asset` | The asset that left (symbol) |
| `amount` | The amount of that asset, in token units (entries written since this version; empty before) |
| `usd_value` | The USD value the policy charged (for a denial or a request, the value it would have had; see the kinds below). **Do not sum this column:** filter to `kind = spend` first, or use the totals (CSV header, JSON `totals`, PDF cover), which count spends only |
| `tx_hash` | The transaction hash (or user operation hash, or the Safe transaction an executed proposal became) |
| `approved_by` | For a spend: `policy` (within limits), `grant:<id>`, `session:<id>`, `mandate:<id>`, `approval:<id>` with `(approved by <channel>)` for the owner or `(team: alice, bob)` for team votes, or `safe owners (proposal …)`. Entries written before this version did not record it: the export derives it and marks it `(inferred)`: an owner approval the same agent used within 15 minutes before the spend is credited only when that approval's request (`approval_requested`) names the same counterparty and amount (within 1%), and not when a denial or a failed attempt of that agent came in between; otherwise `policy (inferred)`. For other entries: `denied`, `approved <id> by …`, `used <id>`, the vote, and so on |
| `policy_rules` | The [policy file](POLICY.md) rules that matched (space-separated); for a denial, its reasons; for a parked request (`approval_requested`), why it was parked (its first three reasons, recorded since 1.5.0: older entries leave it empty) |
| `entry_hash` | The entry's hash in the chain: SHA-256 of the entry's canonical JSON without `hash`. Each entry's `prev` is the hash before it |
| `decision` | **(1.5)** `allowed` (a spend), `denied` (a policy denial, an owner denial), `refused` (an x402 option or paid MCP answer Leeway does not pay), `needs approval` (a request), `approved` (an owner approval), `vote: approve` / `vote: deny`; empty for bookkeeping entries |
| `approval_method` | **(1.5)** How a spend was allowed: `policy` (within limits), `grant`, `session`, `mandate`, `team` (approver votes), `safe owners`, or for an owner approval what its `approval_decided` entry carries: `passphrase` (signed with the owner key, unlocked with the owner passphrase on the CLI or a decision page), `passkey`, `telegram` (the owner chat's attestation), or the channel with `(no proof recorded)` for approvals written before the proof was recorded. `(inferred)` as in `approved_by`. On `approval_decided` and `approval_vote` rows: the same for that decision |
| `screening` | **(1.5)** What [recipient screening](SCREENING.md) checked: for a spend written since 1.5, the lists it was screened against (`OFAC SDN 2026-12-02`, plus any extra list; since 1.5.3 also the malicious-address list: `OFAC SDN 2026-12-10 + Leeway malicious-address list 2026-12-16`), `(skipped: LEEWAY_SANCTIONS_FILE)` when an extra list was skipped under `LEEWAY_SANCTIONS_ON_ERROR=open`, or `off`; for a refusal, `LISTED 0x… (OFAC SDN 2026-12-02)` for a sanctions list and, since 1.5.3, `FLAGGED 0x… (<source> <date>)` for the malicious-address list (both groups, separated by `; `, when a refusal has both kinds; 1.5.2 exports the same entry as `LISTED`). Empty for older entries (they did not record it) |
| `chain_status` | **(1.5)** `verified` on every row of a normal export. With `--allow-broken`: `verified` up to the first bad entry, `BROKEN: <why>` on each line that fails the check, `unanchored (after the break at entry N)` on the lines after the first break that pass it on their own (nothing ties them to the start of the ledger any more) |
| `http_method` | **(1.14.0)** On an x402 entry (a spend, a denial, a parked request, a reservation, a refusal): `GET`, or `POST` for an [x402 POST](X402_POST.md) (preview). Every x402 entry written before 1.14.0, and every MPP charge, is a GET. Empty for every other entry |
| `body_sha256` | **(1.14.0)** For an x402 POST: the SHA-256 of the exact body bytes sent, as the owner's approval bound it and the card showed it. Never the body itself. Empty otherwise. A digest of a short body can be confirmed by anyone who guesses the body: share the export like the bank statement it is |

The first 14 columns are those of format `leeway-ledger-export/v1`, in the same order; v2 (1.5) appends the next four,
and v3 (1.14.0) appends `http_method` and `body_sha256` after them. The first 18 columns keep their names and order, so a
spreadsheet or script that reads columns by name keeps working; one that expects exactly 18 columns, or checks the
format name, needs a look. `verify-export` reads both: it rebuilds a v2 export with v2's 18 columns and a v3 export with
all 20, from the format its manifest names (an export format it does not know is a failure that says so).

**CSV.** RFC 4180 quoting. Lines that start with `#` are the header (format, the verified ledger head entry and hash, range, filter, totals, **(1.6)** a note not to sum `usd_value`, the privacy note) and the footer (how to re-verify). **(1.5)** Each `#` line stays one cell in a spreadsheet: it holds no comma, semicolon, double quote or control character (in a value they become ` / `, `'` and a space; parts are separated with ` | `), and a value in it that would start a formula gets the same leading `'` as a cell. In an `--allow-broken` export the hash the last line claims is printed only when it is 64 hex characters, otherwise `invalid`, and a line whose `seq` is not an integer is described, never quoted. A text cell that starts with `=`, `+`, `-` or `@` (or a tab or carriage return) gets a leading `'`, so a spreadsheet never runs it as a formula; **(1.5)** the first character is taken after any leading whitespace (including the no-break space U+00A0, the ideographic space U+3000 and a byte-order mark), and the fullwidth `＝ ＋ － ＠` (U+FF1D, U+FF0B, U+FF0D, U+FF20) count too; only real numbers (`seq`, `usd_value`) are left as they are. Times are ISO 8601 in UTC. **(1.5)** `usd_value` is written as a plain decimal: the shortest digits that read back as the value the ledger holds, never in exponent form (`0.0000001`, not `1e-7`), and the header total is the exact decimal sum of those cells (no floating-point steps). `amount` is the token amount as the ledger recorded it (a decimal string).

**JSON.** `{ header, columns, rows, totals, footer }`. `totals` has the spends in the export: count, USD, and per day, per counterparty and per agent. `usd` is rounded to cents; **(1.5)** `usd_exact` is the exact decimal sum, and `usd` is that sum rounded half-up to cents (no floating-point step). `usd_value` in the rows stays a JSON number.

**NDJSON (1.5).** One JSON object per line: `{"type":"header", …, "columns": […]}`, then one `{"type":"row", …}` per row with the columns in order, then `{"type":"totals", …}` and `{"type":"footer", …}`.

**PDF.** A small dependency-free writer (PDF 1.4, the standard Helvetica and Courier fonts, nothing embedded, nothing fetched). The cover names the ledger head, the range and the filter, then the totals per day, per counterparty and per agent; **(1.5)** every amount is printed from the exact decimal (`usd_exact`, `usd_value`) rounded half-up to cents, never through a float, and an `--allow-broken` PDF shows the spends on rows that are not verified (BROKEN or unanchored) as their own subtotal next to the verified rest; the entry table follows, two lines per entry (the counterparty and the long hashes on the second). Every page footer carries the ledger head hash. The last lines say how to re-verify.

## Re-verifying an export

The header and footer name the ledger head: the entry count and the hash of the last entry when the export was made. On the machine that holds the ledger:

```bash
leeway-mcp ledger verify
# ledger OK: 214 entries, hash chain intact, head 6c1f… (entry 214)
```

The head must be the one in the export, or a later head: the ledger only grows, so a later chain still holds every `entry_hash` the export lists. A head that is different at the same entry count, or entries whose hashes are no longer in the chain, mean the ledger was rewritten. A [Leeway Verified](VERIFIED.md) statement names the head at issue time too, and `verified verify --ledger` checks a raw `ledger.jsonl` against it.

What the export does **not** prove: that the ledger is complete. The chain shows that nothing was changed after it was written, not that every spend reached it (a key used outside Leeway, threat model L1 and L18), and the head marker shows a truncation only while it was not rewritten with the ledger. Keep a copy of `ledger.jsonl` and `ledger.head.json`, or at least the head line of each export, outside the machine.

## The manifest (1.5)

With `--out` (or `--manifest`) the export gets a manifest next to it, `november.csv.manifest.json`:

```json
{ "payload": { "type": "leeway.ledger.export-manifest", "version": 2, "id": "lx_…", "created_at": "2026-12-01T09:00:00.000Z",
    "export": { "format": "csv", "export_format": "leeway-ledger-export/v2", "file": "november.csv", "bytes": 48213, "sha256": "…" },
    "ledger": { "verified": true, "entries": 214, "head_seq": 214, "head_hash": "6c1f…" },
    "range": { … }, "filter": { … }, "rows": 96, "rows_sha256": "…", "totals": { "spends": 61, "usd": "1834.5" },
    "signer": { "alg": "Ed25519", "role": "issuer", "public_key": "…", "fingerprint": "AB:CD:…" } },
  "signature": { "alg": "Ed25519", "public_key": "…", "value": "…" } }
```

`rows_sha256` (manifest v2) is the SHA-256 of the JSON array of `[seq, entry_hash]` pairs of the export's rows, in order: it names exactly which ledger entries the export holds, whatever the file format. A v1 manifest (made before it) is still read, with a `version` warning.

The signature is Ed25519 over the line `leeway-ledger-export/v2/manifest` (v1: `…/v1/manifest`) and the canonical JSON of the payload (the scheme of [Leeway Verified](VERIFIED.md) documents, with its own context line, so a manifest signature is never valid for a statement or a key document). The signer is in the payload, so it is signed too.

An auditor checks it, on any machine, without Leeway's configuration:

```bash
leeway-mcp ledger verify-export november.csv \
  --key <the owner key fingerprint, from the owner, out of band> \
  --keys keys.json \
  --ledger ledger.jsonl
```

| Check | Passes when |
|---|---|
| `file` | The file's SHA-256 and size are the manifest's |
| `signature` | The Ed25519 signature verifies with the key the payload names. An unsigned manifest **fails** (with `--allow-unpinned`: a warning labelled `UNPINNED`) |
| `key` | The signing key is the pinned one (`--key`: the owner key, or the issuer key itself), or an issuer key in force (not revoked, not rotated out at `created_at`) in the owner's [key document](VERIFIED.md) (`--keys`, the document the owner publishes at `/.well-known/leeway-verified.json`) signed by the pinned owner key. A key nothing anchors (no `--key`, or `--keys` without `--key`) **fails**; with `--allow-unpinned` it is a warning labelled `UNPINNED` |
| `ledger-state` | The export was made from a verified ledger. An export made with `--allow-broken` **fails** here (the file matches, but it is not evidence that its entries are genuine); one made with `--allow-rewound` is a warning |
| `ledger` | With `--ledger <copy of ledger.jsonl>`: the copy's hash chain verifies and holds the manifest's head entry with that hash (later entries are fine: the ledger only grows). Skipped without a copy |
| `rows-digest` | With `--ledger`, manifest v2: `rows_sha256` is the digest of the entries the copy's first `head_seq` entries give for the manifest's range and filter |
| `totals` | With `--ledger`: the manifest's row count, spend count and USD total are those of that rebuilt export |
| `rows` | With `--ledger`: the export is rebuilt from the copy (its first `head_seq` entries, the manifest's range and filter, the same code that made the export) and rendered in the manifest's format; the file must be that export **byte for byte**: every row and column (seq, entry hash, counterparty, asset, amount, USD value, …), the totals, the header and the footer. On a difference it names the first row and the columns that differ (CRLF or LF line endings alike). When the parsed content is the same and only the bytes differ (line endings, a byte-order mark, quoting, JSON indentation or key order: the file was re-saved or written again by another program), it says `same content; only line endings or formatting differ (the file was re-saved): ask for the original bytes`; the check still fails, because the manifest binds the bytes. A PDF is rendered again too (its creation date is the export's `generated_at`). Skipped without a copy, saying so |
| `version` | A v1 manifest: a warning (no `rows_sha256`); with `--ledger` its file is still rebuilt and compared |
| `anchors` | With `--ledger`, when the manifest carries `anchors`: each is that ledger entry (kind `ledger_anchor`, same hash), the head it anchors is the hash of the entry it names, and the list is the ledger copy's latest anchors. A ledger head anchor (`leeway-mcp ledger anchor`, [specs/leeway-mandate-v1.md](specs/leeway-mandate-v1.md) section 7) publishes a head in a transaction; this check does not look the transaction up |

Exit 0 when nothing fails, 1 otherwise; `--json` prints the checks and `anchored` (true when the signing key was anchored by `--key`, directly or through a `--keys` document signed by that owner key). **The signing key must be anchored**: a manifest that is unsigned, or signed by a key you did not pin, exits 1, because anyone can make a key and sign a manifest with it. `--allow-unpinned` keeps the warnings-only behaviour for a quick look: the verdict reads `VALID-WITH-WARNINGS (UNPINNED)` and a closing line says the signer was not checked; such a result does not show who made the export.

**What it shows and what it does not.**

- **Without `--ledger`**, a pass shows that the file is the one the manifest describes (same SHA-256 and size) and that the manifest was signed by the key you anchored. It does **not** show that the rows, amounts or totals are the ledger's: whoever holds the signing key can sign a manifest for any file, including one with edited numbers. The file's content is exactly as trustworthy as that key's holder.
- **With `--ledger <copy>`**, a pass also shows that the copy's hash chain holds the manifest's head, and that the file is exactly the export Leeway's own code makes from the copy's first `head_seq` entries for the manifest's range and filter: no row added, left out or changed, and the same totals. That is a statement about the copy you were given: it is evidence about the owner's ledger only if the copy is (compare its head with one you kept, see above).
- **An issuer-key signature** shows only that the manifest was signed where the Leeway Verified issuer key is: that key sits in the state directory unencrypted (as for Verified attestations), so any process that can read that directory, the agent included, can sign with it. It does not show that the owner made or approved the export. `--sign owner` (the owner key, passphrase-protected, typed in a terminal) shows that someone with the owner passphrase signed it. Neither signature makes the numbers true: only the comparison with a ledger copy (`--ledger`) checks them.
- Neither shows that the ledger is complete (see above).

## Since 1.9.0: mandates, anchors and reservations

On npm from 1.9.0 (built as 1.6.0; 1.6.0 to 1.8.0 were not published on their own). Exports gain rows for the entries the 1.6.0 work writes; nothing changes for a ledger without them.

| Entry kind | Row |
|---|---|
| `mandate_issued` | A portable owner-signed mandate registered (preview, `LEEWAY_MANDATES=preview`; [spec](specs/leeway-mandate-v1.md)). The entry carries the signed document. |
| `mandate_revoked` | The owner revoked a portable mandate; it covers nothing from that entry on. |
| `mandate_used` | As before (a spend an intent mandate covered), and now also a spend a portable mandate covered: `approved_by` is `mandate:<id>`, and the entry keeps `mandateDigest`, `rail` and `payee`. |
| `ledger_anchor` | A ledger head anchor (`leeway-mcp ledger anchor --record`, `--tx` or `--send`; a `recorded` one publishes nothing and an `external` hash is not looked up: check sent ones on the chain): the entry number and head it anchors, its mode, and for a sent one its chain and transaction hash. |
| `reservation_opened` | An authorized maximum held for an x402 `upto` payment or an MPP charge ([design](design/authorized-max-budget.md)): `usd_value` is the maximum, `decision` is `reserved`. |
| `reservation_released` | What came back of a reservation: `usd_value` is the amount released, `decision` is `released (<reason>)` (`failed`, `expired`, `closed`, `released`). A spend that settles a reservation names it in `approved_by` (`; settles R…`). Export totals count spends only, as before. |

- **Anchors in JSON exports and manifests.** A JSON export and the export manifest carry the ledger's latest 16 anchors (`anchors`), only when there is one, so other exports are unchanged. `leeway-mcp ledger verify-export --ledger <copy>` checks each against the ledger copy: it is that ledger entry (kind `ledger_anchor`, same hash), the head it anchors is the hash of the entry it names, and the list is the copy's latest anchors. Neither command looks the transaction up on the chain: do that yourself (the row names the chain and the hash) when you want the public record.
- **The verify page** (`site/verify.html`) checks a pasted `ledger.jsonl` offline: the hash chain, the portable mandates it references (signature, revocation, every payment recorded under them) and its anchors, with each transaction's explorer link shown as text. It makes no request for this.
- An anchor proves that someone holding the sending key published that head; it does not stop a rewrite, and the entries after the last anchor are covered by the head marker only ([THREAT_MODEL.md](THREAT_MODEL.md) L3, S63).

## The MCP tool `ledger_export`

Read-only, in every profile (`readonly`, `payments`, `full`). CSV or JSON for a range, at most `max_rows` (500) rows and about 200 KB per call, and at most 6 calls a minute per agent (the seventh answers `ok: false` with `retry_after_s`; page with `from_seq` and a range instead of repeating whole exports). When rows are left out the answer has `truncated: true` and `next_from_seq`: call again with `from_seq` set to it and the same range. Rows are built for the requested range only, from the cached verified snapshot. In multi-agent mode an agent exports only its own entries. A ledger that fails verification, or that went backwards, gives `ok: false` and the reason, and no rows (there is no `--allow-broken` or `--allow-rewound` for the tool). The owner makes PDFs, NDJSON and manifests with the CLI.

```json
{ "ok": true, "format": "csv", "rows": 500, "rows_in_range": 1240, "truncated": true, "next_from_seq": 501,
  "head": { "seq": 1302, "hash": "6c1f…" }, "csv": "# Leeway ledger export (leeway-ledger-export/v2)\r\n…" }
```

## Privacy

**An export contains counterparties and amounts.** It is a statement of who the agent paid, when and how much: treat it like a bank statement. Share it only with the people who need it (your accountant, an auditor), and prefer a range and `--agent` over the whole ledger. The agent can read its own entries through `ledger_export` (it could already through `spending_report` and `spend_report`); hide the tool with `LEEWAY_TOOLS` if it should not. Paid x402 URLs are never in the ledger (only a 16-hex key of them), so they are not in an export either.
