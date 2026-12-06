# Break Leeway Round 1: owner launch kit (Windows, PowerShell)

This is for the owner of Leeway, who signs the round. You need no programming. You copy each command into **Windows PowerShell**, press Enter, and compare what you see with the "When it works" text. If something else appears, stop and send the maintainer a screenshot of the window.

**Your owner key file and your passphrase never leave your computer.** Not to the maintainer, not to a chat, not to email, not to an AI. Nobody from Leeway will ever ask for them. Everything you send back is public: your public key, your payout wallet address, the dates, and files that the tool marks as safe to share.

The rules for hunters are in [docs/BREAK_LEEWAY.md](../BREAK_LEEWAY.md); how the round is run and verified is in [docs/design/break-leeway-round.md](../design/break-leeway-round.md).

## What you do, in short

| When | You | You send back (public) |
|---|---|---|
| Now (step 1 to 3) | install Node.js, create the owner key, back it up | your **public key** and its **fingerprint**, your **payout wallet address**, the **start and end dates** |
| Before the start (step 4 to 6) | download the prepared copy, sign the program with one command | the **four files** the command lists |
| During the round | sign each leaderboard update the maintainer sends you | the two signed files |
| After the round | sign the final standings and the top-3 payout file, then pay | the signed files; the transfers are public on chain |

## Step 1: install Node.js (once)

Open **PowerShell** (Start menu, type `PowerShell`, open "Windows PowerShell"). Copy:

```powershell
winget install OpenJS.NodeJS.LTS
```

When it works: it ends with `Successfully installed`. **Close PowerShell and open it again** (so it finds Node.js), then check:

```powershell
node -v
```

When it works: it prints a version such as `v22.12.0` or `v24.x.x` (18 or newer is fine).

In this guide every command uses `npx.cmd` and `npm.cmd`, not `npx` and `npm`. On a fresh Windows, PowerShell blocks the plain names with "running scripts is disabled on this system"; the `.cmd` names always work. Do not change the PowerShell execution policy for this.

## Step 2: create your owner key (once)

```powershell
npx.cmd -y leeway-mcp@1.0.1 owner-key init
```

It asks `New owner passphrase (10+ chars):` and then `Repeat it:`. Type a long passphrase you will not forget (for example four or five unrelated words). **Nothing appears while you type: that is normal.** Press Enter after each.

When it works:

```
Owner key created: C:\Users\<you>\.leeway-mcp\owner-key.json
  public key MCowBQYDK2VwAyEA...=
  fingerprint 2B:6E:49:...:D6:68
From the next server start, approvals and grants count only when signed with it ...
Pin it in the MCP client config env ...
```

The last two lines are about running a Leeway server with an AI agent; for the round you can ignore them. If it says `an owner key already exists`, you already have one: skip to step 3 and do not create a second.

## Step 3: back it up, and send the public values

1. **Back up the key file.** Copy `C:\Users\<you>\.leeway-mcp\owner-key.json` to a USB stick you keep at home (open File Explorer, paste `%USERPROFILE%\.leeway-mcp` in the address bar). Write the passphrase on paper and keep it apart from the stick. **If you lose the key file or forget the passphrase, nothing for this round can be signed any more:** no leaderboard update, no final standings, no prizes file. A new key would mean starting the round over.
2. **Show the public key again** whenever you need it:

   ```powershell
   npx.cmd -y leeway-mcp@1.0.1 owner-key show
   ```

   When it works: `owner key MCowBQYDK2VwAyEA...= (C:\Users\<you>\.leeway-mcp\owner-key.json)` and a `fingerprint` line.
3. **Send the maintainer** (all public):
   - the whole `owner key MCowBQ...=` value and the `fingerprint` line (read the fingerprint to the maintainer on a call too, so a swapped message would be noticed);
   - the **payout wallet address** (`0x...`) that will send the prizes: a wallet you control that holds the three prizes (2,600,000 + 1,600,000 + 1,050,000 $LEEWAY) plus a little ETH on Robinhood Chain for gas. Only the address; never its private key or seed phrase;
   - the **start and end** of the round as dates and times in UTC (for example "start 2027-01-11 00:00 UTC, end 2027-01-25 00:00 UTC"). The start must still be in the future on the day you sign (step 6).

The maintainer then prepares a copy of the project with your public key and the dates filled in, and tells you its **branch name** (below: `<BRANCH>`, for example `round1-launch`).

## Step 4: download the prepared copy

Do this in a folder of your choice, for example your Documents:

```powershell
cd $HOME\Documents
Invoke-WebRequest https://github.com/Leeway-mcp/Leeway-mcp/archive/refs/heads/<BRANCH>.zip -OutFile leeway-round1.zip
Expand-Archive leeway-round1.zip -DestinationPath .
cd Leeway-mcp-<BRANCH>\community
```

When it works: no error, and the prompt now ends in `\community>`. (If the branch name has a `/`, the folder uses `-` instead.)

## Step 5: install the signing tool's parts

```powershell
npm.cmd ci
```

When it works: a line like `added 13 packages in 8s`. A warning line is fine; an `ERR!` line is not.

## Step 6: sign and publish the round, one command

```powershell
npm.cmd run round1:launch
```

It first checks everything without asking you anything: that your key file is where step 2 put it, that it is the key the maintainer pinned, and that the dates are set and still in the future. If one of these fails, it prints one line starting with `✕` that says what to do; nothing has been signed.

Then it shows what you are about to sign. **Read it**:

```
Break Leeway round-1: launch
  owner key   C:\Users\<you>\.leeway-mcp\owner-key.json (matches the pinned key)
  window      2027-01-11T00:00:00Z → 2027-01-25T00:00:00Z (UTC)
  prizes      1st 2,600,000 · 2nd 1,600,000 · 3rd 1,050,000 $LEEWAY
...
Sign exactly this? Type "yes":
```

Check the window and the prizes. If they are right, type `yes` and Enter; then type your owner passphrase (again invisible) and Enter. If anything is wrong, type anything else: nothing is signed.

When it works, it ends with:

```
✓ signed security-round-program of round-1 with the pinned owner key → ...\community\bounty\rounds\round-1-program.json + .sig
...
✓ page slots set from the signed files → ...\site\break-leeway.html (prizes 2,600,000 / 1,600,000 / 1,050,000, 2027-01-11 to 2027-01-25)
✓ Done. Send these four files to the maintainer (all public, safe to share):
  bounty\rounds\round-1-program.json
  bounty\rounds\round-1-program.json.sig
  ..\site\break-leeway.html
  ..\site\break-leeway\round-1.json
Never send owner-key.json or your passphrase: they stay on this computer.
```

Send those four files (they are in the `Leeway-mcp-<BRANCH>` folder you downloaded). Running the command again is safe: once the program is signed it only rebuilds the page files.

Messages you may see:

| Message | What it means | What to do |
|---|---|---|
| `no owner key file at ...` | the key is not where step 2 put it | add `-- --owner-key-file "D:\path\owner-key.json"` at the end of the command, with the real path |
| `owner public key not pinned ... Send this public key to the maintainer` | the copy you downloaded has no key pinned yet | send the printed key; download again after the maintainer says it is ready |
| `this key file holds public key ..., but ... pins ...` | another key was pinned than yours | send the maintainer your `owner-key show` line |
| `program.json has no dates yet` | the dates are not filled in | send the dates; download again |
| `the window starts ..., which is not in the future` | the start date has passed | agree new dates with the maintainer |
| `wrong passphrase` | a typo in the passphrase | run the command again |
| `not confirmed (you did not type yes); nothing was changed` | you did not type exactly `yes` | run it again when ready |

## During the round: each leaderboard update

The maintainer triages the reports privately and sends you one file, `round-1-scoreboard.json` (it holds only handles, points and counts). Download a fresh copy (step 4, into a new folder, then step 5), put the file into its `community\bounty\data\` folder, and run:

```powershell
node bounty/round.mjs score sign bounty/data/round-1-scoreboard.json --owner-key-file "$HOME\.leeway-mcp\owner-key.json"
```

It shows every row it signs (rank, handle, points), asks for `yes` and your passphrase, and ends with `✓ signed security-round-scoreboard of round-1 ...`. Then run `node bounty/round.mjs publish` and send back `bounty\rounds\round-1-scoreboard.json` and its `.sig`, plus `..\site\break-leeway\round-1.json`. A fresh copy matters: an update signed on an old copy is refused (`this scoreboard does not follow the committed one`), never published wrongly.

## After the round: final standings, top 3, prizes

1. **Final standings.** Same as a leaderboard update; the summary says `FINAL`.
2. **The top-3 file.** The maintainer collects each top-3 hunter's wallet in that hunter's own private advisory thread and sends you `round-1.json`. Put it in `community\bounty\data\` of a fresh copy and run `node bounty/round.mjs sign bounty/data/round-1.json --owner-key-file "$HOME\.leeway-mcp\owner-key.json"`. Check every line: `#1 @handle ... -> 0x... 2,600,000 $LEEWAY`, and the same for #2 and #3. This file makes each top-3 handle and wallet public.
3. **Pay.** First a dry run, which sends nothing: `node rewards/pay.mjs bounty/rounds/round-1.json`. It ends with `dry run: nothing sent`. The real payment uses the payout wallet's private key on your machine; do it together with the maintainer on a call, one recipient first (`--max-recipients 1`). The maintainer has the exact command.

## Your inputs still needed

- [ ] Owner public key and fingerprint (step 3)
- [ ] Payout wallet address, funded with the three prizes and gas (step 3)
- [ ] Start and end, in UTC (step 3); proposal: two weeks, results within 14 days after the close
- [ ] The four signed launch files (step 6)

## For the maintainer

- **Prepare the copy:** on a branch without a `/` in its name, set `ownerPublicKey` in `community/bounty/config.json` (exactly the base64 value of `owner-key show`) and `start` / `end` in `community/bounty/program.json` (ISO UTC, whole seconds, start in the future); `treasury` in `community/rewards/config.json` is the payout wallet. Do **not** edit the page slots by hand: `round.mjs publish` (run by the owner's `round1:launch`, or by you) writes the prizes, the window and the pinned key into `site/break-leeway.html`.
- **Receive the files:** copy the four files into the branch, run `node bounty/round.mjs verify bounty/rounds/round-1-program.json` (prints `OK`), `node server/scripts/check-site-claims.mjs --base origin/main` (prints `site claims match npm`) and the community tests, then open the pull request. Merge only with green CI; the server pull waits for green CI ([OPS-DEPLOY.md](../OPS-DEPLOY.md)).
- **One scoreboard update per push or pull request.** The CI history check compares `rounds/` with the base revision and accepts exactly one step forward (seq + 1). Two signed updates in one push fail it, by design.
- **Optional:** the owner may sign the prizes first without dates (`program.json` start/end `null`, then `node bounty/round.mjs program build`, `sign`, `publish`); a program with dates replaces it once. `round1:launch` handles only the dated program.

## Rehearsal (2026-12-06)

The whole runbook was rehearsed on a scratch copy with a throwaway owner key and simulated time: key creation with `owner-key init`, pin, undated program, dated program, five scoreboards (ties, a duplicate, a report before the window, a disqualification before the final and one after it with a superseding final), the disqualification review, wallets (wrong thread, unconfirmed, shared wallet all refused), the top-3 file, `pay.mjs` dry runs against a local stub RPC (no chain contact), and the Winners page, with `check-site-claims`, the history check and the community tests at every stage. What it found and what was changed:

- **CI would have failed on the launch commit**: the claims test and the round test asserted the pre-launch state. They now follow the committed state.
- **The page needed hand edits** (prize slots and window) for CI to pass; `publish` now writes them.
- **`pay.mjs` ended a successful dry run with a crash message on Windows** (`Assertion failed ... UV_HANDLE_CLOSING`, exit 127). Fixed.
- `sign` asked for `yes` and the passphrase before noticing a wrong key file path (then printed a raw `ENOENT`); it now checks first. Amounts read as `2,600,000 $LEEWAY`, not only in wei. `score board --final` asked for the review before saying a report was still in triage. A `--reported-at` in the future was accepted.
- The page kept "coming soon" texts next to an Open or Winners status, showed an empty prize row, was unreadable at phone width in the standings, and did not show the signed top 3. Fixed.

### Why the old "How rewards work" section was removed

The page carried the standing per-report program (each valid report paid the amount of its tier, in $LEEWAY or USDC, a pool, a payout wallet, holder pledges "coming at launch") next to Round 1, which pays **by rank only**. Evidence that this confuses:

1. The newcomer review listed it as its second top issue: a reader cannot tell whether a valid report earns a tier amount or points.
2. In the rehearsal's Open and Winners screenshots the page said, at the same time, "pays by rank, not per report" and "Each valid report gets the amount of its tier", plus "Per-report awards: Announced at launch" and "Holder pledges: Coming at launch" in the hero panel.
3. The standing program promised nothing concrete: every amount in `community/bounties/program.json` is `null` and it has no payout wallet, so the section only added "announced at launch" placeholders.

So the section is gone; the page says once, in the hero panel and in the round panel, that per-report awards and pledges are not active during Round 1, and the severity tiers show Round 1 points instead. The claims rules for the standing program stay in `break-leeway-claims.mjs` (the slots are now optional, an amount outside them still fails, and their tests run on a fixture), so the section can come back after the round without weakening CI.
