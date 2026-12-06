# Break Leeway, Round 1: a one-time, time-boxed bug bounty round

Status: design, pre-launch. Nothing in this document is announced. Every amount, date and wallet is a placeholder until the owner publishes a signed round manifest (section 7). The site says "announced at launch" until then, and CI enforces it (section 10).

Owner decisions already taken: no holder rewards, no staking, nothing hold-to-earn. Allowed: this one-time round paying $LEEWAY to people who find bugs or vulnerabilities, and contest prize payouts. $LEEWAY is never required to use Leeway.

## 1. What a round is

A round is a window `[start, end)` (UTC, whole seconds) during which private vulnerability reports against the scope below are eligible for a $LEEWAY award. After the window closes, the maintainers finish triage, the owner builds **one payout manifest for the whole round**, signs it with the owner key, pays it with the existing payout runner, and publishes the manifest and the payment transactions. Round 1 is the only round planned; a second round would need a new owner decision and a new manifest (`prevManifest` chains it to Round 1).

| | Placeholder (announced at launch) |
|---|---|
| Start | `ROUND_START` |
| End | `ROUND_END` (14 to 30 days after start are the options under discussion) |
| Pool | `community/bounties/program.json` `pool.LEEWAY` |
| Tier amounts | `program.json` `tiers.<tier>.LEEWAY` |
| Payout wallet | `program.json` `payoutWallet`, which must equal `community/rewards/config.json` `treasury` for the runner to sign |

Reports that arrive before `start` are handled under SECURITY.md as today (credit, discretionary reward); reports after `end` go back to that regime.

## 2. Scope

In scope for Round 1:

- the **1.0.0 package**: `leeway-mcp` 1.0.x on npm (`server/`), every tool profile, HTTP mode, the Firewall proxy (`leeway-mcp firewall`), the signers in preview, Leeway Verified, the team version, the Claude Code plugin and the MCP Apps approval card as shipped in 1.0.x
- **Leeway Firewall** as a component (the policy gate in front of any wallet)
- **Leeway Crew Pass**, once it is live (the hosted Telegram holder features). Until it is live it is out of scope; the manifest's `meta.round.scope` lists what was in scope on the start date

The per-component examples and the out-of-scope list of [SECURITY.md](../../SECURITY.md#scope) apply unchanged. The $LEEWAY token contract and the Pons launchpad stay out of scope.

## 3. Severity ladder and reward tiers

The four tiers are the ones already on the page and in SECURITY.md; the round adds nothing to their definitions. Amounts are tier amounts, not ranges, so a payout is reproducible from the manifest and `program.json` alone.

| Tier | Definition (unchanged) | Reward (placeholder) |
|---|---|---|
| Critical | an agent spends past its limits, or gets around owner approval, without the owner key being compromised | `tiers.critical.LEEWAY` |
| High | a deny list or simulation bypass that leads to a loss | `tiers.high.LEEWAY` |
| Medium | a defense-in-depth gap: one layer fails, another still stops the loss | `tiers.medium.LEEWAY` |
| Low | an information leak or a UX problem with a security angle | `tiers.low.LEEWAY` |

The maintainers rate on demonstrated impact on a default setup of the latest release. A report can be re-rated during triage; the manifest carries the final tier. Round 1 pays in $LEEWAY only (the payout runner pays one token); a USDC award, if the owner ever decides one, goes through `community/bounties/security.mjs` outside the manifest.

## 4. Rules

1. **Private reporting only.** GitHub private vulnerability reporting (the repository's Security tab) or security@leeway.icu. A public issue, pull request, post or Telegram message about the bug disqualifies the report.
2. **Testnets and your own wallets only.** No mainnet theft, no touching other people's funds, servers or accounts.
3. **First valid report wins.** Validity is decided by the maintainers' triage, ordered by the time the private report was opened. Duplicates get **credit only**: a Hall of Fame line and a `credits` entry in the manifest, no payment.
4. **One root cause, one report.** Several bugs, several reports. A report that bundles unrelated issues is split by the maintainers and each part is ordered by the original report time.
5. **90-day disclosure.** Details stay private for 90 days after the report, or until the fix is published on npm, whichever comes first, or a date agreed with the reporter. The advisory is published after the fix.
6. **Safe harbour** as in [SECURITY.md](../../SECURITY.md#safe-harbour), unchanged.
7. **Not eligible:** maintainers, anyone with commit access, their household, and anyone who worked on the reported code under contract; wallets excluded by `program.json` and `community/rewards/config.json` (team, treasury, payout wallet, the token, the Pons pool, zero and dEaD). Rewards are not available where prohibited by law; the reporter is responsible for taxes.
8. **Payment for work, not an investment.** No yield, no promise of future rounds, no token price implied.

## 5. Triage SLA (targets, not guarantees)

| Step | Target |
|---|---|
| Acknowledge | 72 hours |
| First assessment (valid or not, tier, duplicate or first) | 7 days |
| Fix for a Critical | as fast as possible, aiming for 14 days |
| Fix for High / Medium / Low | a following release, 30 to 90 days |
| Round manifest built | within 14 days after `end`, once every in-window report has a first assessment |
| Payment | after the manifest is signed; the reporter is told the transaction hash |
| Advisory | after the fix is on npm, at the agreed date |

A reporter who disagrees with a rating can ask once for a second look by a maintainer who did not do the first triage.

## 6. Anti-sybil and anti-self-report

- **One wallet per reporter, one reporter per wallet.** A handle maps to exactly one wallet in a round; a wallet that appears under two handles makes the builder refuse. Two first-valid reports by the same reporter are two `awards` under one recipient (the payout schema needs unique addresses).
- **The wallet comes from the private report**, never from a public comment, DM or Telegram message. A wallet change before payment is a new message in the same private advisory thread.
- **Duplicates by the same person count once.** A duplicate report from a handle that already holds the first valid report for the same advisory earns nothing extra.
- **Self-reports are refused.** `community/bounty/config.json` `maintainers` lists the GitHub handles of everyone with commit access; the builder refuses an award to any of them, and the excluded-wallet set (section 4, rule 7) is applied to every recipient. A maintainer who finds a bug gets a CHANGELOG line ("internal review"), not a payment.
- **No amount without a committed source.** Amounts come only from `program.json` at build time; the manifest snapshots the tiers it used (`meta.tiers`) and the SHA-256 of the canonical `program.json` (`meta.programManifest`), so a later edit of `program.json` is visible, and the payout runner re-derives every amount from `program.json` and refuses on any difference.
- **No payment twice.** The runner's journal (`community/rewards/payouts/security-round-<id>.jsonl`), lock and on-chain scan from `meta.awardedBlock` apply as to every other payout kind.

## 7. The payout manifest

One JSON per round, in the shared payout schema the runner already accepts (`kind: "security-round"`), built by `community/bounty/round.mjs` from a private input file and `program.json`:

```json
{
  "kind": "security-round", "id": "round-1",
  "token": "0x5be29ba60b02e87e50c50b7a75b28cba204ab986", "chainId": 4663, "decimals": 18,
  "total": "<wei>",
  "recipients": [
    { "address": "0x…", "amount": "<wei>", "handle": "@name",
      "awards": [ { "advisory": "GHSA-xxxx-xxxx-xxxx", "severity": "high", "tokens": "<whole tokens>" } ] }
  ],
  "meta": {
    "program": "break-leeway",
    "round": { "id": "round-1", "start": "<ISO UTC>", "end": "<ISO UTC>", "scope": ["leeway-mcp 1.0.x", "Leeway Firewall", "Leeway Crew Pass (when live)"] },
    "tiers": { "critical": "<tokens>", "high": "<tokens>", "medium": "<tokens>", "low": "<tokens>" },
    "programManifest": "<sha256 of canonical program.json>",
    "awardedBlock": 130000000,
    "credits": [ { "advisory": "GHSA-…", "handle": "@other", "note": "duplicate" } ]
  },
  "prevManifest": "000…000", "manifest": "<sha256 of the canonical file without manifest>"
}
```

- `handle` is the public name the reporter chose, or `"anonymous"`. The wallet is in the file because the payment is public on chain anyway and the runner needs it.
- `advisory` is the GitHub advisory id (`GHSA-…`) or, for an email report, a short private reference the maintainers assign (`REPORT_REF` in `community/bounties/security.mjs`).
- `credits` lists duplicates and valid-but-out-of-window reports that earn a Hall of Fame line and no payment.
- `awardedBlock` is the Robinhood Chain block at build time: the runner scans the payout wallet's transfers from there.
- `prevManifest` is 64 zeros for Round 1, and the previous round's manifest for any later round. The published files therefore form a hash chain, like the holder-rewards epochs and the contest draws.

**Signing.** The owner signs the manifest hash with the owner key (the Ed25519 key `leeway-mcp owner-key init` creates, the same key that signs approvals and Leeway Verified statements). `round.mjs sign` unlocks the owner key file with a passphrase typed on a terminal (never from an argument or the environment) and writes `round-1.json.sig` next to the manifest: `{ alg: "ed25519", publicKey, manifest, signedAt, sig }`, where `sig` is the signature over the canonical JSON of `{ kind, id, manifest }`. The private key never leaves the owner's machine; CI only verifies.

**Verification**, by anyone:

```bash
cd community && npm install
node bounty/round.mjs verify bounty/rounds/round-1.json --owner-pubkey <base64 SPKI, as leeway-mcp owner-key show prints it>
node rewards/verify.mjs bounty/rounds/round-1.json      # the generic check: schema, manifest, recipients sum to total
```

`round.mjs verify` checks the schema, the manifest, the hash chain to genesis, that every award's amount equals the tier in `program.json`, that the tier snapshot and `programManifest` match the committed `program.json`, that no recipient is excluded or a maintainer, that advisories are unique, and the owner signature when `--owner-pubkey` is given (without it the result says UNSIGNED CHECK, exit code 2, like `team log verify` without `--owner-key`). `rewards/verify.mjs` is the generic "contest mode" check (no recompute): schema, manifest, sum.

**Payment**, owner only, with the existing runner:

```bash
node rewards/pay.mjs bounty/rounds/round-1.json --owner-pubkey <key>                       # dry run: every check, nothing sent
node rewards/pay.mjs bounty/rounds/round-1.json --owner-pubkey <key> --send --expect-manifest <manifest> --key-file ~/.leeway/treasury.key --max-recipients 1
node rewards/pay.mjs bounty/rounds/round-1.json --owner-pubkey <key> --send --expect-manifest <manifest> --key-file ~/.leeway/treasury.key
```

For `kind: "security-round"` the runner adds to its usual checks: `program.json` is launched and its `payoutWallet` is the treasury the runner signs with; every award's amount is the current tier amount in `program.json`; recipients are not excluded and not maintainers; `--send` needs a valid `round-1.json.sig` for `--owner-pubkey`. Then the journal, lock, nonce discipline and on-chain scan apply as to every payout.

**Publication.** `round.mjs publish` writes `site/break-leeway/rounds.json` (every committed round: id, window, scope, manifest, prevManifest, award count, total, and the payment transactions from the journal once paid). The manifest, its `.sig`, the journal and the site file are committed together. The page links to them. The hash chain, the signature and the on-chain transfers let anyone check that what was paid is what was announced.

## 8. Public and private

| Public (committed) | Private (never committed) |
|---|---|
| the manifest: handles (or "anonymous"), tiers, advisory ids, amounts, wallets, window, scope | report contents before the advisory is published |
| `round-1.json.sig` and the owner public key | reporters' emails, Telegram ids, real names |
| the payout journal (tx hashes) and `site/break-leeway/rounds.json` | the builder's input file `community/bounty/data/<round>.awards.json` (it is the manifest plus nothing, but it exists before signing and may hold a wallet that changed) |
| the Hall of Fame line, in the CHANGELOG wording | triage notes, who did the second look |
| `program.json` amounts, once set | the mapping from an email report reference to the reporter |

A reporter can ask to be `"anonymous"` in the manifest; the wallet still appears, since the chain shows it.

## 9. Owner decisions needed before launch

- [ ] Tier amounts and the pool (`program.json` `tiers.<tier>.LEEWAY`, `pool.LEEWAY`).
- [ ] The payout wallet (`program.json` `payoutWallet`), equal to `community/rewards/config.json` `treasury`.
- [ ] `ROUND_START` and `ROUND_END`.
- [ ] Whether Leeway Crew Pass is live at `start` (it decides the scope line).
- [ ] The `maintainers` list in `community/bounty/config.json` (everyone with commit access).
- [ ] Private vulnerability reporting enabled on GitHub (in progress) and security@leeway.icu restored (in progress).
- [ ] Whether a second look (section 5) is offered, and by whom.

## 10. What CI enforces on the site

`server/scripts/check-site-claims.mjs` fails when `site/break-leeway.html`:

- shows any `$LEEWAY` or USDC amount that is not in `program.json`, or any amount while `payoutWallet` is unset (existing rule);
- shows a date (`YYYY-MM-DD`) that is not the `start` or `end` of a committed `community/bounty/rounds/round-*.json`;
- has a Round section (`data-round="N"`) whose window slot (`data-round-window`) carries digits while no `round-N.json` is committed, or dates that differ from the committed one; without a committed manifest the slot must say "announced at launch";
- states that a round is live, open or paid while no manifest is committed.

Until the owner commits and signs `round-1.json`, the page can only say that Round 1 is coming and that amounts and dates are announced at launch.
