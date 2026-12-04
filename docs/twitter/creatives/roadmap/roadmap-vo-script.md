# Roadmap film · VO cut · script and timings

Output: `leeway-roadmap-16x9-vo.mp4` (1920x1080, 30 fps, 43.3 s) and `leeway-roadmap-16x9-quiet.mp4` (same picture, music only). Captions: `leeway-roadmap-16x9-vo.srt`.

Voice: **en-US-AndrewMultilingualNeural** (Microsoft neural voice via `edge-tts`), rate +6%, pitch -2 Hz; pauses longer than 0.30 s tightened. Auditioned: AndrewMultilingual, Christopher, Guy, en-GB Ryan.

Every claim matches `docs/ROADMAP.md` on main; the burn figures match `creatives/burn/burn-data.js` (on-chain read, 3 Dec 2026). "More burns planned" carries no amounts or dates.

| # | Starts (s) | Scene | Line |
|---|---|---|---|
| 0 | 0.70 | Horizon, headline | What we're building next. |
| 1 | 3.50 | Now · v0.7.2 | Now: token allowances always need a human. Approvals are owner-signed, and expire unused. |
| 2 | 10.00 | Next · v0.8 Spend Permissions | Next, 0.8 puts limits on chain, with Coinbase Spend Permissions. Even if the server is compromised, the contract refuses anything over the allowance. ("refuses" lands on the ExceededSpendPermission revert, about 17.1 s) |
| 3 | 20.30 | Robinhood stocks | Plus Robinhood stock tokens, priced by Chainlink, under Parity Guard. |
| 4 | 25.00 | Then · after 0.8 | Then: one-click installs, the MCP Registry and Smithery, and an external audit. Verifiable seasons are already underway. |
| 5 | 33.35 | $LEEWAY burn beat | Twenty-nine point two million LEEWAY tokens, already burned. And more burns are planned. (stamp at 37.05 s) |
| 6 | 40.10 | Lockup | Give your agents leeway, not a private key. |

88 spoken words, about 35 s of speech. The original 23 s timeline could not hold the six required beats at a natural pace, so the scenes are held longer.

## How it is built
- Picture: `roadmap-motion.html` rendered through `roadmap-render-warp.mjs` (1600x900 at device scale 1.2). The script maps each output time to a source time with a monotone cubic through `roadmap-warp.json` ([output s, source s] knots) and calls `renderAt(source, output)`. The second argument drives only the burn beat (`renderBurn`, constants `BU`). Called with one argument, `renderAt` renders the original 23 s cut unchanged.
- Music: `roadmap-audio-vo.py` is the original sound design with each event moved through the same warp, plus burn-beat sounds (whoosh, low ember bed, counter ticks, stamp thud and bell).
- Mix: music -1.3 dB (-25.0 LUFS on its own, 9 dB under the original -16 LUFS mix), sidechain-ducked under the voice (ratio 5, attack 30 ms, release 420 ms). VO chain: high-pass at 85 Hz, -1.5 dB at 250 Hz, +1.5 dB at 3.8 kHz, 2.5:1 compression, short multi-tap room. Final trim and limiter: -16 LUFS integrated, true peak at or below -1.5 dBTP.
