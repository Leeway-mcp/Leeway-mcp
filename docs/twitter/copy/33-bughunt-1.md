# 33 · Break Leeway · Round 1 (ranked bug hunt): announce (A) now, open (B) later

Creatives: docs/twitter/creatives/bughunt-1/ (16:9 for X, 1:1 for Telegram, 4:5 for an X / Instagram portrait repost; claims → source table and owner decisions in notes.md there).
Status: draft, not posted. **A (announce)** can go out once the owner OKs it. **B (open)** only after the round dates are decided, `ROUND.start` / `ROUND.end` are filled in `bughunt.js` and the B images are rendered.

Rules kept: no dates (A), no prices or USD values, no "independent", no yield / earn / APY, no "guaranteed", no CoinGecko. Prizes in $LEEWAY only. Every text carries the beta-testing line ("small bugs count too") and says reports count only once the round opens. X counts are measured with a script (X weighting: links = 23, "…" and "→" = 2), not estimated.

Link everywhere (images and copy): `leeway.icu/break-leeway.html` (200). The clean URL `leeway.icu/break-leeway` is a 404, so it is not used.

Burn figures below: **55,439,010 $LEEWAY, 5.54% of supply, 15 burns** (site/token/burns.json, community/burns/snapshot.mjs at head block 131,455,941, 2026-12-06 12:45 UTC; percent = burned / on-chain totalSupply rounded half-up to 2 decimals, the same rule as the site). The burn line is a plain on-chain fact next to the contest, never a price or value claim. Re-run `./render.sh a all` (it re-reads the chain) right before posting; if the figures changed, update every text below to match the images.

---

## A · Announce (dates not set) · `leeway-bughunt-a-16x9.png` on X, `-a-1x1.png` on Telegram

### X · long (Premium)
```
Break Leeway. Round 1.

A ranked bug hunt. Find bugs in Leeway, big or small, report them privately, score points. The 3 hunters with the most points win $LEEWAY.

In scope: the npm package leeway-mcp 1.0, the Leeway Firewall and the Leeway Guard browser extension.

Prizes, in $LEEWAY:
1st: 2,600,000
2nd: 1,600,000
3rd: 1,050,000

Points per valid report:
Critical 100: an agent spends past its limits or gets around owner approval
High 40: a deny-list or simulation bypass that leads to a loss
Medium 15: one layer fails, another still stops the loss
Low 5: an information leak or a misleading verdict
Only the first valid report of a unique issue scores. Duplicates score 0.

How to take part:
1. Read the rules and scope on leeway.icu/break-leeway.html
2. Install Leeway and test it locally or on testnets: npx -y leeway-mcp@latest, the Firewall, the Guard extension. Never touch anyone else's funds.
3. Find a bug, big or small. One issue per report.
4. Report it privately on GitHub: github.com/Leeway-mcp/Leeway-mcp → Security tab → Report a vulnerability. Not in public issues, on X or in Telegram.
5. Once the round opens, climb the public leaderboard on leeway.icu. It shows handles and points only; details stay private until the fix ships.

Dates are announced at launch. The round starts soon. Reports count only once the round opens.

Leeway is in beta testing, and bugs are expected. That is the point. Small bugs count too: a Low finding still scores 5 points. Test on testnets only.

Also on chain: 55,439,010 $LEEWAY burned so far, 5.54% of supply, in 15 burns to 0x…dEaD.

https://leeway.icu/break-leeway.html
#Leeway #BugBounty
```

### X · short (277 / 280)
```
Break Leeway. Round 1: a ranked bug hunt.

Find bugs in leeway-mcp 1.0, the Firewall or Guard. Report privately, score points.
Top 3: 2,600,000 / 1,600,000 / 1,050,000 $LEEWAY. Reports count once it opens.

Beta testing: small bugs count. Testnets only.
https://leeway.icu/break-leeway.html
```

### Telegram caption (1:1, 951 / 1024 characters)
```
Break Leeway. Round 1: a ranked bug hunt.

Find bugs, big or small, in leeway-mcp 1.0, the Leeway Firewall or the Leeway Guard extension. Report privately, score points. The top 3 hunters win $LEEWAY.

Prizes: 1st 2,600,000 · 2nd 1,600,000 · 3rd 1,050,000 $LEEWAY

Points (first valid report of a unique issue; duplicates 0):
Critical 100 · High 40 · Medium 15 · Low 5

How to take part:
1. Read the rules: leeway.icu/break-leeway.html
2. Test locally or on testnets only. Never anyone else's funds.
3. One issue per report.
4. Report privately: GitHub → Leeway-mcp/Leeway-mcp → Security tab.
5. Once the round opens, watch the public leaderboard on leeway.icu (handles and points only).

Dates are announced at launch. Reports count only once the round opens.

Burned so far: 55,439,010 $LEEWAY, 5.54% of supply, 15 burns.

Leeway is in beta testing; bugs are expected, that is the point. Small bugs count too (Low = 5 points). Test on testnets only.
```

Alt hooks: A) "Leeway has bugs. Find them first." B) "One beam, one crack, one reticle. Round 1 of Break Leeway starts soon."

---

## B · Open (after the dates are set) · `leeway-bughunt-b-16x9.png` on X, `-b-1x1.png` on Telegram

Fill `<START>` and `<END>` with exactly the text in `ROUND.start` / `ROUND.end` (bughunt.js) so the copy matches the chip. Re-measure the short post after filling (the dummy "11 Jan 2027" / "25 Jan 2027" gives 273 / 280; that leaves 7 characters of room for longer dates in total).

### X · long (Premium)
```
Break Leeway. Round 1 is open: <START> – <END>.

A ranked bug hunt. Find bugs in Leeway, big or small, report them privately, score points. The 3 hunters with the most points when the round closes win $LEEWAY.

In scope: the npm package leeway-mcp 1.0, the Leeway Firewall and the Leeway Guard browser extension.

Prizes, in $LEEWAY:
1st: 2,600,000
2nd: 1,600,000
3rd: 1,050,000

Points per valid report:
Critical 100: an agent spends past its limits or gets around owner approval
High 40: a deny-list or simulation bypass that leads to a loss
Medium 15: one layer fails, another still stops the loss
Low 5: an information leak or a misleading verdict
Only the first valid report of a unique issue scores. Duplicates score 0.

How to take part:
1. Read the rules and scope on leeway.icu/break-leeway.html
2. Install Leeway and test it locally or on testnets: npx -y leeway-mcp@latest, the Firewall, the Guard extension. Never touch anyone else's funds.
3. Find a bug, big or small. One issue per report.
4. Report it privately on GitHub: github.com/Leeway-mcp/Leeway-mcp → Security tab → Report a vulnerability. Not in public issues, on X or in Telegram.
5. Climb the public leaderboard on leeway.icu. It shows handles and points only; details stay private until the fix ships.

Leeway is in beta testing, and bugs are expected. That is the point. Small bugs count too: a Low finding still scores 5 points. Test on testnets only.

Also on chain: <BURNED> $LEEWAY burned so far, <PCT>% of supply, in <N> burns to 0x…dEaD.

https://leeway.icu/break-leeway.html
#Leeway #BugBounty
```

### X · short
```
Break Leeway. Round 1: <START> – <END>.

Find bugs, big or small, in leeway-mcp 1.0, the Firewall or Guard. Report privately, score points.
Top 3: 2,600,000 / 1,600,000 / 1,050,000 $LEEWAY.

Beta testing: small bugs count too. Testnets only.
https://leeway.icu/break-leeway.html
```

### Telegram caption (1:1)
```
Break Leeway. Round 1 is open: <START> – <END>.

Find bugs, big or small, in leeway-mcp 1.0, the Leeway Firewall or the Leeway Guard extension. Report privately, score points. The top 3 hunters win $LEEWAY.

Prizes: 1st 2,600,000 · 2nd 1,600,000 · 3rd 1,050,000 $LEEWAY

Points (first valid report of a unique issue; duplicates 0):
Critical 100 · High 40 · Medium 15 · Low 5

How to take part:
1. Read the rules: leeway.icu/break-leeway.html
2. Test locally or on testnets only. Never anyone else's funds.
3. One issue per report.
4. Report privately: GitHub → Leeway-mcp/Leeway-mcp → Security tab.
5. Watch the public leaderboard on leeway.icu (handles and points only).

Burned so far: <BURNED> $LEEWAY, <PCT>% of supply, <N> burns.

Leeway is in beta testing; bugs are expected, that is the point. Small bugs count too (Low = 5 points). Test on testnets only.
```
`<BURNED>`, `<PCT>`, `<N>`: copy them from `burns-data.js` after the B render (the same snapshot the B images show).

---

## Posting notes
- A: X 16:9 first, Telegram 1:1 within the hour; the 4:5 is for a portrait repost. If people ask when: "Dates are announced at launch."
- B: replaces A as the pinned post on the start day. Post only after `./render.sh b all` succeeded (it refuses while a date is missing).
- Replies: never discuss a reported bug in public; point people to the Security tab. Never ask for or accept a wallet address in a public reply.
- Caveats for the owner: see "Owner decisions" in creatives/bughunt-1/notes.md (ranked format vs the committed tier design, Guard in scope, leaderboard page not built yet).
