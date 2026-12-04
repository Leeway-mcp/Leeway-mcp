# December update · "Harbour lights" · VO script and timings

Outputs: `leeway-update-dec-16x9-vo.mp4` (1920x1080, 30 fps, 34.5 s, VO + music), `leeway-update-dec-16x9-quiet.mp4` (same picture, music and sound design only), captions `leeway-update-dec-16x9-vo.srt`, poster `leeway-update-dec-poster.png`.

Style family (new): a lateral camera track along a night quay. Two lighthouses at the harbour mouth, a chain boom that drops when the chat opens, then a lantern on the quay lights for each log entry and its notice board rises out of the light. The film ends with a pull-back over the lit harbour and the lockup.

Voice: **en-US-AndrewMultilingualNeural** (edge-tts), rate +8%, pitch -2 Hz. Pauses longer than 0.24 s are tightened (`tighten.py` from the roadmap VO).

| # | Starts (s) | Scene | Line |
|---|---|---|---|
| 0 | 0.60 | Log 01 · hero, chain drops at 2.0 s | The Leeway community chat is open. |
| 1 | 2.85 | JOIN pressed, chat and news chips | Join our Telegram community. |
| 2 | 4.80 | Log 02 · Security, 0.7.2 on npm | Security: 0.7.2 is on npm. Token approvals always need a human, and expire. More hardening in the next release. |
| 3 | 13.40 | Log 03 · Robinhood stock tokens | Next release: Robinhood stock tokens, under Parity Guard. |
| 4 | 17.10 | Log 04/05 · installs (Cursor click at 18.0 s) + burn counter from 18.4 s | One-click installs, and a live burn ledger, on leeway.icu. (spoken "leeway dot I C U") |
| 5 | 21.50 | Log 06 · coming soon (tiles at 22.45 / 23.65 / 24.45 s, on each word) | Coming soon: activity seasons, bounties, and a holders chat. |
| 6 | 25.70 | Log 07 · Leeway Guard 0.3.2 | Leeway Guard 0.3.2 is rolling out to the stores. |
| 7 | 30.30 | Pull-back, lockup | Give your agents leeway, not a private key. |

75 spoken words, about 29 s of speech. The brief asked for about 20 to 25 s. Eight lines at a natural pace need 34.5 s, so the film is longer rather than rushed.

## Rebuild
1. Burn numbers: `node community/burns/snapshot.mjs --out <scratch>/burns.json`, then `node gen-data.mjs <scratch>/burns.json` (writes `update-data.js`).
2. Picture: render `update-motion.html` (`window.renderAt(t)`, 34.5 s, 1600x900 at device scale 1.2) to frames, then x264 with the low-memory flags.
3. VO: `tts.py update-vo-lines.json en-US-AndrewMultilingualNeural +8% -2Hz v`, `tighten.py 8 0.24`, then `python update-vo.py <workdir> leeway-update-dec-16x9-vo.srt` (places the clips, writes `vo_raw.wav` and the captions).
4. Music: `python update-audio.py bed.wav` (B-flat major, 90 bpm: harbour water wash, drone and add9 pad, lamp ignitions, chain run-out and splash at the opening, lantern catches, terminal keys, stamp thud, Cursor click, counter ticks, verdict bells, riser and lockup chord).
5. Mix: VO high-pass at 85 Hz, -1.5 dB at 250 Hz, +1.5 dB at 3.8 kHz, 2.5:1 compression, light room. Music sidechain-ducked under the VO (ratio 5, attack 30 ms, release 420 ms). Final -16 LUFS integrated, true peak at or below -1.5 dBTP. The quiet cut is the music alone at -16 LUFS.
6. Poster: `node shot2x.mjs update-motion.html leeway-update-dec-poster.png 1600 900 -1` (`renderAt(-1)` is the poster mode: hero at rest plus a strip with the six other log entries).
