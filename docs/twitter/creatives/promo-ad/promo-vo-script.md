# Promo ad · VO scripts, timings and build notes

Style family (new): **spatial keynote**. Real frame-by-frame captures of the live site float as glass browser windows in one 3D space; a single camera flies between them (whip moves with motion blur), then pulls back to a receding "wall of proof". Left text column with kinetic type (Instrument Sans + Instrument Serif italic gold accents + JetBrains Mono), oversized cursor with gold click ripples, gold horizon light, parallax motes, grain. Different from earlier pieces: no single scrolling browser (site-tour), no two-window split (firefox-live), no flat card grids.

Voice: **en-US-AndrewMultilingualNeural** (edge-tts), rate +10%, pitch -2 Hz; pauses over 0.26-0.28 s tightened. VO chain: high-pass 85 Hz, -1.5 dB at 250 Hz, +1.5 dB at 3.8 kHz, 2.5:1 compression, short multi-tap room. Music: synthesized (numpy), F minor, 110 bpm, i-VI-III-VII, ducked under the voice (sidechain ratio 5), about 8.5 dB under the VO. Final: -16 LUFS integrated, true peak about -2 dBTP. No-VO cuts: music only, about -16.7 LUFS.

## 16:9 · leeway-promo-16x9-vo.mp4 · 1920x1080 · 30 fps · 34.4 s
| # | Starts (s) | Scene | Line |
|---|---|---|---|
| 0 | 0.35 | Hook, kinetic type | Your AI agent can move money. |
| 1 | 2.25 | System-prompt card; injected line types in; the $50 limit shatters ("LIMIT GONE") | But if its limits live in a prompt, one injection erases them. |
| 2 | 5.95 | Flash, sail mark, env code card (LEEWAY_PER_TX_LIMIT_USD=25 / DAILY=50 / HARD_CAP=500) | Leeway puts the limits in code. |
| 3 | 7.75 | Live hero window flies in; feature rows 01-04 on the words; Telegram approval card (labelled illustration); verify_ledger card | A policy-gated wallet for AI agents. Every spend is simulated first, checked against your limits, and sent to your Telegram when it matters. |
| 4 | 16.6 | Playground: simulate_tx on the drainer preset, real eth_simulateV1, DO NOT SIGN, zoom | Watch it catch a drainer, live. |
| 5 | 18.05 | Policy simulator: $640 DENY (hard cap $500), prompt-injection toggle, "injected instruction ignored" | Try to trick the policy. It won't budge. |
| 6 | 20.45 | Install tabs (Cursor, VS Code, Claude Code), then the site's Leeway Guard demo verdict | Install in one click. Guard your own wallet, too. |
| 7 | 23.25 | Pull back to the wall of live windows (incl. the burn ledger); MIT, 25 (counts up), 0.7.2; `npx -y leeway-mcp` types | Open source, MIT. Twenty-five MCP tools. And a security release, on npm now. |
| 8 | 29.5 | Lockup: sail mark, tagline, leeway.icu + npx pills, "Open source · MIT · Leeway MCP 0.7.2 on npm" | Give your agents leeway, not a private key. Leeway dot I C U. |

## 9:16 · leeway-promo-9x16-vo.mp4 · 1080x1920 · 30 fps · 17.6 s · captions burned in (word highlight)
| # | Starts (s) | Scene | Line |
|---|---|---|---|
| 0 | 0.25 | Big hook type, then prompt card with injection and shattered limit | Your AI agent can move money. Its limits shouldn't live in a prompt. |
| 1 | 4.15 | Sail mark + env code card | Leeway puts them in code. |
| 2 | 5.5 | Playground window (portrait crop): Run, DO NOT SIGN | Every spend, simulated before signing. |
| 3 | 8.15 | Policy simulator crop: DENY, injection toggle | Try to trick it. It won't budge. |
| 4 | 10.05 | Telegram approval card (illustration), then MIT / 25 MCP tools / 0.7.2 on npm | Human approval in Telegram. Open source, MIT. |
| 5 | 13.3 | Lockup with leeway.icu and npx pills | Give your agents leeway, not a private key. |

## Footage
Captured from https://leeway.icu on Dec 4, 2026 with Playwright (Chrome channel), 1600x900 at device scale 1.25, frame by frame under a virtual clock (rAF, timers, Date, performance.now and every CSS/Web animation stepped 1/30 s per frame); mouse moves and clicks are real input events, logged for the overlay cursor. Clips: hero (page intro), sim (simulate_tx, drainer preset, real eth_simulateV1 on Base), policy (simulator $40 to $1 ALLOW, $180 APPROVE?, $640 DENY, injection toggle), install (tab clicks), guard (the site's own Guard demo, labelled "illustration · fictional site" on the site), burns (live burn ledger scroll). The burn ledger in the wall shows the live figures at capture time (37,589,624 $LEEWAY, 3.76%, 8 burns); no figure is spoken or captioned.

## Rebuild
Sources in this folder: `capture.mjs` (footage), `lw.js` + `lw.css` (runtime), `promo-16x9.html`, `promo-9x16.html`, `poster.html` (each exposes `window.renderAt(t)`), `music.py` (bed, `python music.py 16|9 out.wav`), `build_vo.py` + `cfg16.json` / `cfg9.json` (VO placement and .srt), `mix.sh`. Render with render-dsf.mjs (VW/VH/DSF env: 1600/900/1.2 and 900/1600/1.2). Raw frames and footage (about 1 GB) are not kept in the repo.
