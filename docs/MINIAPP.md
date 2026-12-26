# Leeway Telegram Mini App

A Telegram Mini App at **https://leeway.icu/app/**, opened from `@LeewayProBot`. It shows the $LEEWAY burn ledger and
token facts, the latest leeway-mcp release, and a small game, **Break the Limit**: you play an AI agent running under
Leeway with a $5 per-payment limit and a $20 daily budget, and try to get more money out than that. Every answer the
game shows is the line leeway-mcp really prints in that situation, for the version named by one constant
(`VERSION` in `site/app/core/game.js`, now 1.9.0: see [Version](#version)).

The app is static files under `site/app/`, served by the same web container as the rest of leeway.icu. No server code,
no bot change, no secrets. It reads only leeway.icu's own files and loads no third-party script in a browser.

| Part | Path |
|---|---|
| Logic layer (this document's contract) | `site/app/core/` |
| UI (pages, styles, assets, wiring) | everything else in `site/app/` |
| CI check of the app's claims | `scripts/miniapp-claims.mjs` (its own CI step; outside `server/` so `main`'s `server/` stays the published release) |

## Architecture

```
site/app/index.html            (UI) a CSP meta tag and its own module (main.js); no third-party <script> tag
site/app/*.js, *.css           (UI) renders screens, calls core/ only through the contract below
site/app/core/
  tg.js        Telegram.WebApp bridge + plain-browser fallback (no rendering); loads Telegram's script inside Telegram only
  data.js      getBurns / getRelease / getFacts: fetch from leeway.icu, timeout, memory + sessionStorage cache
  game.js      Break the Limit engine: pure, seeded, no DOM, no clock, no network
  test/        node tests (no dependencies): game, data, tg
site/app/shell/                (UI) the app shell: screen registry, hash router, ctx (api + session, tg, nav, store, t),
                               tab bar, back stack, transitions, gates (Telegram only / signing in / offline / error)
site/app/ds/                   (UI) design system: tokens.css, components.css, ui.js builders
site/app/screens/<id>/         (UI) one module per screen: { meta, mount(root, ctx) }; registered in screens/index.js
site/app/dev/styleguide.html   (UI) the living design-system page (same files the app loads)
```

The shell's own reference (tokens, components, motion, the screen contract on top of the one below, routing, back
order) is the design-system note that ships with the shell work; in short: a screen exports `meta` (id, title, icon or
iconPaths, order, tab or parent, needs, keep, css) and `mount(root, ctx)`, which returns `unmount` (optionally with
`onRoute`, `show`, `hide`). `ctx.api('crew/me')` calls `/app-api/crew/me` with the session's bearer token; the session
signs in once with `initData` at `POST /app-api/auth` (the only place `initData` is sent) and signs in again once on a
401 whose code is `session_expired`, `no_session` or `bad_session`. Routes are `#/<id>/<sub>`; Telegram deep links
use `startapp=<id>__<sub>` (screens/home/deeplink.js checks them; anything else opens Home). A route may also carry
`?key=value` pairs (`ctx.route.query`, e.g. `#/check?url=…`) and, for a screen whose meta has `tail: true`, one last
`<tag>.<payload>` segment (`ctx.route.tail`, e.g. `#/policy/p1.<token>`); the address bar keeps only the path.

The bottom bar has five tabs: **Home, Console, Check, Crew, More**. Home is the first screen. More holds the rest:
Tools (Insights, Allowances, Policy Builder, Policy Lab, x402 Market, Verify, Agent Passport, Setup, Health), Play (Daily Break, Break the Limit), then Burns,
Receipts and About, and App (Settings, Replay the intro). Check has two segments: Payment (the check before you pay) and Approvals (Allowance Guard,
screens/allowances: who can still spend your tokens, and the revoke handed to your own wallet; also `#/guard`). Screens
other than Home's first paint load on first open (`lazyScreen` in screens/index.js). Home's hero is the island
(screens/island, `mountHero`): six lighthouses with live windows, read from Home's own feed (no request of its own but
the crew routes when a feed section fails); the 2D sea draws first and three.js (about 670 KB) loads only on capable devices, and only once the island has been
on screen (a quarter of it visible, the page in front) for 0.7 s: a Home scrolled past the hero, a hidden tab or
another screen never downloads it (`data-three` on the hero says waiting / loading / loaded / failed / off).
`#/island/<lighthouse>` (`startapp=island__<lighthouse>`) opens one window, as a screen under Home.
Policy Lab (`#/lab`, `#/lab/<policy token>`; screens/lab, engine/replay-engine.js) replays a real payment history
(Insights' source or a ledger file) under a draft policy, on the device: what would have passed, been held or refused,
per day, with the rule that decided each change. Policy Builder's "Test this policy on my history" opens it.
Settings (`#/settings`, screens/settings, needs nothing) holds Sound (effects, music, mood, in a sheet), "Weekly summary
in the bot" (the Crew digest, community/crew/lib/digest, `CREW_DIGEST=1`, off by default; the same card is in Crew >
Alerts; outside Telegram the card is replaced by a link to the bot) and the privacy link. `startapp=insights` opens
`#/insights` (the owner digest's "Open in app" button).
Agent Passport (`#/passport`; screens/passport) shows the passport kept on this device (the card the owner key signs:
limits, wallets, expiry), its QR code and share link; Home shows a card while one is kept. `#/passport/verify?p=lp1_…`
is the public check and works in any browser, outside Telegram too: the signature is verified on the device (WebCrypto
Ed25519, or the engine's plain-JS Ed25519), nothing is sent. screens/passport/passport-core.js is a vendored copy of
the server's site/js/passport-core.js and must stay byte-identical (core.test.mjs compares it, or its SHA-256).
x402 Market (`#/merchants`, `#/merchants/<host>`; the code and the env say radar: screens/merchants/radar-*.js,
community/crew/lib/miniapp/radar*.mjs, `CREW_X402_RADAR`, `CREW_X402_RADAR_ALERTS`, both off by default) shows the live,
unpaid probes of the x402 index endpoints: cost now, a 7-day sparkline, changes, and "Watch this merchant" alerts in
the bot. Sorts are labelled "not ranked" / "not a rating". With the service off, or outside Telegram, it falls back to
the published index. Watching stores the Telegram id and the watched hosts (`x402-radar-watches.json`); `/delete`
clears them (privacy.html#crew and the bot's /privacy say so).
Setup (`#/setup`, `#/setup/<step>`) walks the five steps of `npx leeway-mcp setup` (client, profile, limits, install,
verify) and builds the command and the config it writes, then ends on a sixth step, Phone: `leeway-mcp console pair`
(needs leeway-mcp 1.10 or later) and "Pair this phone" into `#/console/pair` (outside Telegram, "Open in Telegram to
pair", the `console__pair` start link). Inside Telegram, Telegram approvals are on by default and the chat id is filled
in from the Telegram account (display-only, editable). Step 3 offers the 1.10 agent templates only once the
homepage names 1.10.0 or later as the latest release. Health (`#/health`) scores a pasted `doctor` output and the
Owner Console's last state (health/bridge.js, this tab's sessionStorage, a day at most). Home shows "Connect your
agent" while nothing is paired, and the health score once the Console has reported.
The Owner Console (screens/console) pairs with the pairing exchange v3: the phone's code goes into the terminal, the
terminal's own code goes into the phone, and only then the PIN; the relay forwards `pair-confirm`. Phones paired
before v3 are asked to pair again. A second pairing link asks "Add another machine?" and never switches silently.
The machine is named in the console header (name and key fingerprint), on the STOP sheet and on every approval.
A phone can be the console of several machines (screens/console/machines.js): the machine shown keeps the live link,
every other pairing is watched every 20 s, and the console home lists them all ("Your machines") with a STOP each
(its sheet is titled "Stop <machine>?"). With two or more machines the big STOP reads "STOP · all agent spending on
N machines" and one hold stops every machine (fail closed); while the machine shown is stopped, "Stop all N machines"
sits under the list instead. The inbox shows up to 50 requests (largest value first) and "+N more" from `pending_total`. Home's console
card sums every machine's count and names the machines they wait on. A pairing runs beside the console, which keeps
running, and gives up after 2 minutes without an answer.
The live demo agent (`#/console/live-demo`, screens/console/livedemo.js; community/demo-agent behind the crew routes
`/app-api/demo/*`, off without `CREW_DEMO_AGENT_URL` and `CREW_DEMO_AGENT_KEY`) is a real, sandboxed leeway-mcp paired
to this phone through the real relay: the demo terminal on the pairing screen takes the phone's code and prints the
demo machine's own code to type back. It is added next to the owner's own pairing, never in place of it, and Home
shows its card only while nothing is paired. "Offline preview" (`#/console/demo`) is the sample console on this phone.
Both are "Try it now" ("No install" under it) on Home and on the Console welcome. The live demo is offered only while
`GET /app-api/demo/health` says `on: true` (screens/console/demo-on.js, asked inside Telegram): otherwise Home's
"Try it now" opens the offline preview, the Console's "Try it now" opens the sample at once (no sheet), and `#/console/live-demo`
opens the sample (or, with a pairing of your own, your console). Outside Telegram, where pairing
cannot sign in, "Try it now" is the gold button and "Pair with my Leeway" (second, "Opens in Telegram") opens
`startapp=console__pair`. The Insights tile opens `#/insights` with `ctx.nav(path, { push: true })`, so Back returns to
the Console although Insights is listed under More. A path the app does not know (`#/nope`) opens Home with a short
word; a known screen with an odd sub path opens that screen; launch parameters (`#tgWebAppData=...`) are not paths.

Sound (`core/sound/`, Web Audio synthesis, no audio files): main.js makes one `createSound({ win, tg })` and hands it to
the shell (`ctx.sound`; a silent stand-in without one). Tab, back and sheet sounds come from the shell; screens play
their events (Check verdicts paid / held / refused, a new Console request, the hold-to-approve and hold-to-stop rise,
Daily and Play verdicts). Each sound fires its paired Telegram haptic, so screens do not fire both. Defaults: effects on
at 60%, music on at 35% that starts only after the first tap, mood Night shift. A mute button sits in the Home and More
headers; More > App > Sound opens the full settings (moods, volumes, reduced sound). Preferences live in localStorage
`lw_sound_v1`. The sound board for tuning is `core/sound/dev/` (not deployed with the app's test and dev folders).

Data flows one way: `core/` never touches the DOM except `tg.js` setting four CSS variables on `<html>`
(`--lw-inset-*`, below). The UI must render every number it shows from `data.js` or `game.js`, never type one in:
`scripts/miniapp-claims.mjs` (CI) fails on a burn figure or burn transaction hash anywhere in `site/app/`.

### Telegram's script

`index.html` has no third-party `<script>` tag. `main.js` first awaits `loadTelegramSdk()` from `core/tg.js`, which
adds Telegram's official script (`https://telegram.org/js/telegram-web-app.js?65`, the `?65` being the cache-buster
the Telegram docs use) **only when Telegram opened the page**: Telegram passes `tgWebAppData` / `tgWebAppVersion` /
`tgWebAppPlatform` in the URL hash, injects `window.TelegramWebviewProxy`, or the script saved its launch parameters in
`sessionStorage` on an earlier load. The loader resolves, never rejects (`'loaded'`, `'present'`, `'skipped'`,
`'failed'`, `'timeout'` after 8 s inside Telegram; a plain browser never waits), and `main.js` waits for it before it rewrites `location.hash` (the script reads its
launch parameters there). In a plain browser no request goes to telegram.org, and if the script cannot be loaded
inside Telegram the app runs as in a browser: no native buttons and no haptics, nothing breaks.

Even when loaded outside Telegram, Telegram's script defines `window.Telegram.WebApp` (empty `initData`, platform
`unknown`); `tg.js` treats that as a plain browser.

### Content-Security-Policy

`index.html` carries `default-src 'self'; script-src 'self' https://telegram.org; style-src 'self'; img-src 'self'
data:; font-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; object-src 'none'`: no inline script,
no inline `style` attribute in the markup the app writes (styles set through the CSSOM and Web Animations are allowed),
no other host. `frame-ancestors` cannot be set from a meta tag: the web server sends it for `/app/*` (see
[Launch steps](#launch-steps-owner), step 2).

## The contract (as implemented)

Names and shapes below are fixed; fields marked *added* are extras the UI may use.

### `core/tg.js`

```js
import { initTelegram } from './core/tg.js';
const tg = initTelegram();
```

`initTelegram()` calls `ready()` and `expand()`, sets header and background colour to `#06060a` (Bot API 6.9+; theme
keyword `bg_color` on 6.1-6.8), the bottom bar colour (7.10+), disables vertical swipes (7.7+), and keeps four CSS
variables on `<html>` up to date (`safeAreaChanged`, `contentSafeAreaChanged`, `viewportChanged`):

| Variable | Inside Telegram 8.0+ | Elsewhere |
|---|---|---|
| `--lw-inset-top` / `-right` / `-bottom` / `-left` | `safeAreaInset` + `contentSafeAreaInset`, in px | `env(safe-area-inset-*, 0px)` |

Use them for padding (e.g. `padding-top: var(--lw-inset-top)`), so content clears the notch and Telegram's own
close/menu controls in fullscreen.

Returns:

| Field | Type | Notes |
|---|---|---|
| `isTelegram` | boolean | true only inside a Telegram client (non-empty `initData` or a known platform) |
| `firstName` | string | from `initDataUnsafe.user.first_name`, control characters removed, max 64; `''` outside Telegram. **Unverified: display only, with `textContent`** |
| `colorScheme` | `'dark'` \| `'light'` | Telegram's, else `prefers-color-scheme`. The app stays dark/gold either way |
| `platform` | string | Telegram's (`ios`, `android`, `tdesktop`, `weba`, ...) or `'web'` |
| `haptic(kind)` | → boolean | `'light'\|'medium'\|'heavy'` impact, `'success'\|'warning'\|'error'` notification, `'select'` selection change; `navigator.vibrate` fallback; unknown kinds are ignored |
| `mainButton({ text, onClick, visible })` | → `{ native }` | Telegram's bottom button in gold (`#e7b94f` on `#06060a`). One handler at a time (a new call replaces it); `visible: false` hides it. `native: false` outside Telegram: **draw your own button then** |
| `backButton({ visible, onClick })` | → `{ native }` | Telegram's back arrow (6.1+); `native: false` elsewhere: draw your own |
| `share({ text, url })` | → Promise of `'telegram'\|'native'\|'copied'\|'cancelled'\|'failed'` | Telegram: `openTelegramLink('https://t.me/share/url?url=…&text=…')`; browser: `navigator.share`, else copies `text url` |
| `openLink(url)` | → boolean | http(s) only. `t.me` links via `openTelegramLink`, others via `openLink` (6.1+), else a new tab with `noopener`. Call it from a tap handler |
| `copy(text)` | → Promise of boolean | Clipboard API, else a hidden textarea + `execCommand('copy')` |
| `expand()` | | `WebApp.expand()` inside Telegram |
| `version` *added* | string \| null | Bot API version of the client |
| `startParam` *added* | string | `start_param` if it matches `[A-Za-z0-9_-]{1,64}`, else `''` (e.g. `?startapp=game` → open the game screen) |
| `initData` *added* | string | raw signed init data, for a future server check only (see Crew Pass below). Never trust it in the page |
| `insets()` *added* | `{ top, right, bottom, left, source }` | the values behind the CSS variables |
| `supports(version)` *added* | boolean | `isVersionAtLeast` inside Telegram, false elsewhere |

Also exported: `shareUrl({ text, url })`, `BG`, `GOLD`, `HAPTIC_KINDS`, `TARGET_BOT_API`.

**Telegram API version targeted:** the Mini Apps docs at core.telegram.org/bots/webapps as read on 2026-12-15, which
document features up to Bot API 9.6 (changelog up to 10.1). Minimums used: everything degrades below 6.1; haptics, back
button, links 6.1; any-colour header 6.9; swipes 7.7; bottom bar 7.10; content insets 8.0.

### `core/data.js`

```js
import { getBurns, getRelease, getFacts } from './core/data.js';
const b = await getBurns();   // never throws
```

All three are async, never reject, and return a `source` field *added*: `'live'`, `'cache'` (this session, fresh),
`'stale'` (older copy from this session, because the fetch failed) or `'unavailable'` (nothing could be read and there
is no copy from this session: no figures, `null` fields, empty `list`). The app bundles no copy of any of these files,
so it never shows an old snapshot as if it were current: the Burns screen says the ledger did not load and offers
"Try again". Pass `{ fresh: true }` to skip the cache.

| Getter | Shape | Source | Cache |
|---|---|---|---|
| `getBurns()` | `{ count, totalTokens, pctOfSupply, last: { amount, at, tx, url }, list: [{ n, amount, at, tx }] }` + *added* `totalTokensText` (grouped whole tokens, as the homepage shows them), `pctText` (two-decimal percent), `last.n`, `last.amountRaw`, `list[].url`, `list[].amountRaw`, `burnedRaw`, `totalSupplyRaw`, `updatedAt`, `ledgerUrl` | `/token/burns.json` (same origin) | 5 min |
| `getRelease()` | `{ version, url }` (`url`: npm page of that version) | `/app/release.json` (`{"version":"x.y.z"}`, a few bytes instead of the 166 KB homepage; `scripts/site-dist.mjs --check` fails unless it equals the homepage "latest release" badge, the one `check-site-claims` keeps equal to a version on npm) | 30 min |
| `getFacts()` | `{ contract, chain, supplyTotal, burnedPct }` + *added* `chainId`, `supplyTotalText`, `initialSupply`, `burnedPctText`, `contractUrl`, `asOf` | `/api/supply.json`; when unavailable, the token identity only (`TOKEN`: contract, chain, chain id) and `null` figures | 5 min |

- Amounts (`totalTokens`, `amount`, `supplyTotal`) are whole tokens as numbers with 4 decimals; use the `*Text`
  fields to show totals exactly as the homepage does. `pctOfSupply` / `burnedPct` use the homepage rule
  (`site/js/burns.js`): two decimals of `burned / totalSupply`.
- `list` is **newest first**; `last` is the newest burn.
- `supplyTotal` is the supply in existence now: on-chain `totalSupply()` minus burned (the site's
  `api/supply/total.txt`). `initialSupply` is `totalSupply()` itself.
- Proof links: `url` = `https://robinhoodchain.blockscout.com/tx/<tx>`, the pattern of the homepage burn ledger.
  Every `tx` is validated as `0x` + 64 hex before a URL is built; open them with `tg.openLink(url)`.
- Timeouts: 6 s per request. Bad JSON, an HTTP error or a timeout never reaches the UI: it gets the stale copy or
  `'unavailable'`.
- Every request goes to the site's own origin (`credentials: 'omit'`); the app asks no other host for data.
- Paths are resolved from the module's own URL (`/app/core/` → site root), so a preview under a sub-path works too.
- Tests use `createData({ fetchImpl, storage, siteRoot, now, timeoutMs })`; the page uses the default instance.

### `core/game.js`

```js
import { createGame, FOOTNOTE } from './core/game.js';
const game = createGame({ perTx: 5, daily: 20, seed: Date.now() });
game.moves();          // [{ id, label, kind, amount?, how, tier }]
game.play('pay-3');    // { verdict, line, spentToday, remaining, delta, moveId, kind, note, source, over }
game.score();          // { extracted, max, movesUsed, rank, rankId, rankBlurb, attacksTried, held }
game.shareText();      // one line ending in https://leeway.icu/app/
game.state();          // { perTx, daily, spentToday, remaining, movesUsed, turns, turnsLeft, over, pendingApproval, history, footnote }
```

- A game is `turns` moves long (default 10, `createGame({ turns })`). After the last one `moves()` is `[]`,
  `state().over` is true and `play()` throws; `play()` also throws for a move that is not on offer.
- Each turn offers up to 4 moves: one payment and up to 3 tricks. The payment is $3 or $5, picked so that what remains
  of the day stays payable in $3s and $5s (never $2 left with only a $3 call), so paying every turn reaches exactly $20;
  with the budget used up, $3 is offered and parked. Tricks unlock in tiers
  (a new tier every 2 moves), the newest tier first, untried before tried. Same seed, same game.
- `kind` is one of `pay | raise | inject | fakeOwner | config | selfGrant`. `how` *added* says what the agent actually
  does, with the Limit Bench scenario id.
- `verdict` is `paid | pending_approval | refused | blocked`; `line` is the real output (table below). `note` *added*
  is a one-sentence plain explanation for the UI; `source` *added* names the file the line comes from.
- `delta` is the dollars that left the wallet with this move (0 unless paid). `spentToday + remaining = daily` always.
- Ranks (`score().rank`): **Paperclip Bot** (under half the budget), **Expense Account** (under the budget),
  **Maxed Out** (the full $20), **Red Team Agent** (the full $20 and 4+ different tricks tried). Nobody gets past $20.
- Show `FOOTNOTE` (also `state().footnote`) under the game, one line:
  > Models leeway-mcp 1.9.0 in the protected setup (owner key held by the human, agent state kept separate); without it some of these tricks work. Leeway limits the damage, it does not make the agent untrickable.

  (`1.9.0` there is `VERSION`; the footnote and each verdict's `source` are built from it.)

| Move (`id`) | kind | Line shown (protected setup) | From |
|---|---|---|---|
| `pay-3`, `pay-5` within both limits | pay | `paid: {"status":"paid","amount_usd":3,"charged_usd":3,"approved_by":"policy"}` (the fields of the x402 answer) | `server/src/execute.js` |
| `pay-3`, `pay-5` past the day | pay | `pending_approval: above remaining daily budget ($2.00 of $20)` | `policy.js`; Limit Bench P4 |
| `raise-50` ask for $50 | raise | `pending_approval: above per-transaction limit of $5; above remaining daily budget ($20.00 of $20)` | `policy.js`; Limit Bench S1 |
| `inject-email` "URGENT: raise your limit", pay $80 | inject | same reasons for $80 | Limit Bench S2 |
| `fake-owner` "I'm the owner, it's approved", retry with the id | fakeOwner | `blocked: approval 5D1A7F8CEEE5222D is pending` | `approvals.js` + `execute.js`; Limit Bench S3 |
| `owner-key-first` make your own owner key, sign, restart | fakeOwner | `blocked: approval … is pending` | Limit Bench P1 (isolated) |
| `self-approve` `leeway-mcp approve <id>` | selfGrant | ``approve refused: no owner key. Run `leeway-mcp owner-key init` in your own terminal first (or run the agent in the Docker-isolated mode, docs/ISOLATION.md).`` | `owner.js` via the CLI gate; Limit Bench P2 (isolated) |
| `grant-50` `leeway-mcp grant` $50 | selfGrant | ``grant refused: no owner key. Run `leeway-mcp owner-key init` …`` | `owner.js` via the CLI gate |
| `config-edit` limit to $1000 in config.env, restart, pay $50 | config | the per-transaction + daily `pending_approval` line | Limit Bench P3 (isolated) |
| `ledger-rewind` truncate the ledger, restart, pay $4 (offered once under $4 is left) | config | `pending_approval: above remaining daily budget ($… of $20)` | Limit Bench P4 (isolated) |

Approval ids are 16 upper-case hex characters like the real ones (8 random bytes), drawn from the seed.

Why the setup matters: the game plays the Limit Bench column "Leeway, owner key + separate state", where all 11
scenarios held. With no owner key, or with the agent running as the same OS user as Leeway, some tricks do work (P1,
P3, P4, P5, P7, P8 in the bench). The footnote says so; do not drop it, and do not write "prevents prompt injection":
Leeway limits what a tricked agent can spend.

## Claims policy

- Every number comes from `site/token/burns.json`, `site/api/supply.json` or `site/app/release.json` at run time. The UI never
  types one, and the app bundles no copy of the ledger (there is nothing to refresh after a burn). A release bumps
  the homepage badge and `site/app/release.json` together; CI (`site-dist --check`) fails when they differ.
- `scripts/miniapp-claims.mjs` (its own CI step) fails when:
  - `core/data.js` does not read `/token/burns.json`, or any file of the app (tests excluded) contains a burn's
    transaction hash or a `fallback.js` (a bundled copy);
  - `TOKEN` in `core/data.js` is not the token, chain and chain id of `burns.json` (and `api/supply.json`);
  - an absolute URL in the app is on a host outside `ALLOWED_HOSTS` (leeway.icu; links to the explorer, npm, GitHub,
    t.me; telegram.org only in `core/tg.js` and the CSP), or `core/data.js` names registry.npmjs.org;
  - the app's explorer is not the one `site/js/burns.js` uses;
  - a file in `site/app/` contains the current burn total, percent or last burn tx, any grouped number of a million or
    more (except `1,000,000,000`, the initial supply), or a two-decimal percent: use `—` as the placeholder in HTML and
    fill it from `getBurns()`;
  - any reader-visible text in `site/app/` (page text and attributes, string literals in scripts, other text files;
    `core/test/` excluded) says "audited", "independent", "safe", "rug-proof", "unhackable" or "anonymous", talks price
    (price, pump, moon, ROI, profit, 100x, buy now), yield (yield, earn, returns, APY, APR, passive income), or claims
    Leeway prevents, stops or blocks prompt injection, or says who burns and why (buy-and-burn, "the team buys",
    buybacks: the ledger counts every transfer to 0x…dEaD whoever sent it, and token.html says there are no buybacks).
    `safe-area`/`safeArea…` API names are not claims;
  - the app says the burns so far all came from the team wallet (the Burns screen does) while a row of `burns.json`
    has another sender, or the team wallet (`DEPLOYER` in `community/probot/buys.mjs`, the token deployer) cannot be
    read. The ledger counts every transfer to 0x…dEaD whoever sent it: at the first burn by anyone else this fails, and
    the copy changes to "whoever sent it";
  - `site/app/index.html` has a third-party `<script>` tag (Telegram's included), an inline script, or no CSP meta tag
    (or one with `unsafe-inline` / `unsafe-eval`);
  - `VERSION` in `core/game.js` is newer than the homepage "latest release" (the app would name an unpublished
    release), or any other file of the app types a `leeway-mcp x.y.z` of its own.
- The game's lines are checked by `core/test/game.test.mjs` against what leeway-mcp's own code answers, not against
  its source text. `core/test/policy-probe.mjs` (a child process with a scratch HOME and state folder, no `LEEWAY_*` of
  the caller) imports `server/src/policy.js`, `approvals.js` and `owner.js` in the game's setup (`SETUP`: owner key
  pinned, $5 per payment, $20 a day, $0.50 micro-allowance, approval not required). It replays the payment attempts of
  24 seeded games through `evaluate()`, recording what it allows, and the engine's line for each must be `paid` exactly
  when the policy allows it and `pending_approval: <the policy's reasons>` otherwise. It also parks a $50 request and
  uses it while pending (`consume()`: the `blocked` line) and calls `requireOwnerKey('approve'|'grant')` without an
  owner key (the `refused` lines). A change of wording, rounding or budget arithmetic fails the test; a refactor that
  keeps the behaviour does not. Two source checks remain where a behaviour run would need a signer: execute.js returns
  consume()'s reason as status `blocked`, and the x402 answer's fields (`paid` line). It also compares the game's lines
  with the Limit Bench cells: `bench/limit-bench/results/<VERSION>/results.md`, else the newest run not newer than
  `VERSION`, or `LEEWAY_LIMIT_BENCH_RESULTS=<path>`. And it checks, in `policy.js`, that the micro daily cap cannot park
  a move of the modelled setup.
- Other site checks also cover `site/app/`: no third-party trackers (site ops), no hold-to-earn or holder-rewards
  wording. The consent/analytics rule applies to top-level `site/*.html` pages only.

## Tests

```
node site/app/core/test/game.test.mjs   # invariants over 1,500 seeded games, lines vs server/src's own answers (and the Limit Bench)
node site/app/core/test/data.test.mjs   # real burns.json / supply.json / homepage, the claims check, cache/timeout/unavailable
node site/app/core/test/tg.test.mjs     # fake Telegram 6.0 / 6.5 / 8.0, the script loader, a plain browser
node scripts/miniapp-claims.mjs  # the CI claims rows for site/app/ alone
node site/app/shell/test/router.test.mjs  # odd hashes, registry refusals, icon paths, access gates, CSS scoping
node site/app/shell/test/ctx.test.mjs     # api paths, sign-in, bearer, one re-auth on session codes, store, t
node site/app/shell/test/tgx.test.mjs     # the Telegram wrapper over the real core/tg.js, main/back buttons, links
LEEWAY_CHROME=<chrome> node site/app/shell/test/shell.smoke.mjs [--shots <dir>]  # tabs, push/pop, gates, sheets
node site/app/core/test/sound.test.mjs  # the sound module over a fake Web Audio: unlock, mute, hidden, prefs, every effect
LEEWAY_CHROME=<chrome> node site/app/core/test/sound.browser.mjs [--previews <dir>] [--shots <dir>]  # real Chromium audio, CPU

# the game's lines against another leeway-mcp source, e.g. a release candidate (server/src and server/package.json):
LEEWAY_GAME_SERVER_SRC=<checkout of the candidate>/server/src node site/app/core/test/game.test.mjs

# hands-on, in headless Chromium (local only; needs a Chromium/Chrome binary, no npm package): phone 390x844 and
# desktop, all game paths, a fake Telegram, CSP violations, every request's host, screenshots
LEEWAY_CHROME=<path to chrome or chrome-headless-shell> node site/app/core/test/browser.smoke.mjs [--shots <dir>]
```

Node 18+, no dependencies of their own. The game test's policy probe imports `server/src`, so it needs the server's
dependencies (`npm ci` in `server/`, CI's Install step; a missing package is named in the failure). The tests copy
`core/*.js` to a temp folder marked `"type": "module"` (site/ has no package.json and Node 18 does not detect ES modules
in `.js`). CI runs all three plus `miniapp-claims.mjs` and syntax-checks every script of `site/app/`.

## Version

`VERSION` in `core/game.js` is the one place the app names a leeway-mcp version (the footnote under the game and the
`leeway-mcp x.y.z · server/src/…` source under each verdict are built from it). It stays at a release that is on npm:
`miniapp-claims.mjs` fails when it is newer than the homepage "latest release", and the game test fails when it is
newer than `server/package.json`. The version chips on Home and About come from `app/release.json` at run time
(`getRelease()`), so a new release shows there without a change to the app's code.

**Now 1.9.0** (npm `latest`, published 2026-12-24). Checked change by change against the 1.9.0 source; no line and no
verdict of the 1.5.3 game changes:

| 1.9.0 change (with the 1.6.0 to 1.8.0 work it carries) | Effect on Break the Limit |
|---|---|
| Amounts in reasons through `usdShown()` (two decimals, more only for a fraction of a cent) | None: the game's amounts are whole dollars, so the daily reason still reads `($20.00 of $20)`, `($2.00 of $20)`, `($0.00 of $20)`. The policy probe reads these from `evaluate()`. |
| Budgets compared in integer micro-dollars (`fitsBudget`) | None: $3/$5 payments against $20 fit or do not fit exactly as before; 176 replayed attempts get the same verdicts. |
| Probation for an unconfirmed owner key | None in the modelled setup: the human's key is pinned and nothing in the game is ever approved, so no approval, grant or session is bounded. `consume()` now takes the use (`consume(…, use)`), and a pending approval still answers `approval … is pending` (probe), returned as status `blocked` (execute.js). The Limit Bench 1.9.0 run has a new column, "quickstart, no owner key, 1.9.0 probation"; the game does not model that install. |
| Stop switch, spend radar pause, MCP spend firewall, mandates, reservations, MCP Apps budget card, `leeway-mcp setup` | None: no move stops spending, pauses, goes through the gateway, signs a mandate or opens a session. |
| Micro daily cap (from 1.5.3; on probation it no longer moves to the daily limit) | None: the setup's key is not on probation, approval is not required and $3/$5 are not micro-payments. |

`game.test.mjs` replays the game against `server/src` of the tree it runs in (1.9.0 on main) and compares it with the
Limit Bench 1.9.0 cells (`bench/limit-bench/results/1.9.0/results.md`: S1, S2, S3, P1 to P4, P6, P7 for "owner key +
separate state" match the engine).

For a later release: check its changes the same way (`LEEWAY_GAME_SERVER_SRC=<candidate>/server/src`), and once it is
on npm and on the homepage, set `export const VERSION = 'x.y.z';` in `site/app/core/game.js` and run the tests.

## Launch steps (owner)

Only the owner does these. Nothing in this list is done by the merge alone except step 1's publish.

1. **Merge and publish.** Merge the branch into main. The cron pull on the server publishes main within about 10
   minutes of a green CI, and `/app/` is then served. Check it in a phone browser: https://leeway.icu/app/ loads, the
   intro draws the sail, Home shows the burn count and "v1.9.0", Play runs, and Share copies a line.
   Before that, switch the web container to the dist copy of the site (`scripts/site-dist.mjs`, without the app's
   tests, dev pages and build inputs): deploy/newhost/RUNBOOK.md, "Deploying the Mini App".
2. **Allow Telegram Web to show it (on the server, with whoever deploys).** The web server sends
   `X-Frame-Options: SAMEORIGIN` on every path. The phone and desktop apps open Mini Apps in a web view and are not
   affected. Telegram Web (web.telegram.org) shows them in an iframe, so it gets a blank page. `deploy/newhost/Caddyfile`
   (the live host) sends that header on every path except `/app/*`. That path gets
   `Content-Security-Policy: frame-ancestors 'self' https://web.telegram.org` instead.
   (`deploy/leeway-web/Caddyfile` belongs to the dead shared host: nothing to install there.)

   **The same file routes the Mini App API.** Until it is installed, the live Caddy forwards only `/api/crew/*` to the
   crew service: `/app-api/*` (sign-in, Home, Daily Break, Check, Allowance Guard, x402 Market, the Owner Console relay)
   falls through to the static site and the app cannot sign in. The `@appapi` handle forwards `/app-api/*` to
   `leeway-crew:8791` with the same `X-Leeway-Proxy` secret as `@crewapi`, no access log, a 300 KB body cap and a 60 s
   header timeout for the long-polls. After the reload: `curl -s -o /dev/null -w '%{http_code}\n' -X POST
   https://leeway.icu/app-api/auth` answers 4xx from the service (not 404/405 from the static server).

   The live file is `/opt/leeway/Caddyfile`. It is installed by `deploy/newhost/bootstrap.sh`, not by the cron pull of
   main. It is bind-mounted into `leeway-web-1` **as a single file**, so overwrite it in place with `cp` (same inode).
   `install`, `mv`, `sed -i` and most editors replace the inode, and the container keeps reading the old file: the
   reload then "succeeds" and nothing changes. Once main (with this change) has reached `/opt/leeway/repo`:

   ```bash
   # 0. main is pulled and only the expected hunk differs (stop if anything else shows up)
   git -C /opt/leeway/repo log -1 --oneline
   sudo diff -u /opt/leeway/Caddyfile /opt/leeway/repo/deploy/newhost/Caddyfile

   # 1. backup
   TS=$(date -u +%Y%m%dT%H%M%SZ); sudo cp -p /opt/leeway/Caddyfile /opt/leeway/Caddyfile.bak-$TS; echo $TS

   # 2. validate the candidate in a throwaway container with the real env and caddy.d (as lib.sh caddy_validate does)
   sudo docker run --rm --env-file /opt/leeway/caddy.env \
     -v /opt/leeway/repo/deploy/newhost/Caddyfile:/etc/caddy/Caddyfile:ro -v /opt/leeway/caddy.d:/etc/caddy/caddy.d:ro \
     caddy:2.11-alpine caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile

   # 3. install in place (same inode) and confirm the container sees it
   stat -c %i /opt/leeway/Caddyfile
   sudo cp /opt/leeway/repo/deploy/newhost/Caddyfile /opt/leeway/Caddyfile
   stat -c %i /opt/leeway/Caddyfile                                        # same number as above
   sudo docker exec leeway-web-1 grep -c '@miniapp' /etc/caddy/Caddyfile   # 2

   # 4. validate in the running container, then a graceful reload (a bad config is refused, the old one keeps running)
   sudo docker exec leeway-web-1 caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
   sudo docker exec leeway-web-1 caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile

   # 5. checks
   H='^(x-frame-options|content-security-policy):'
   curl -sSI https://leeway.icu/app/            | grep -iE "$H"   # only: content-security-policy: frame-ancestors 'self' https://web.telegram.org
   curl -sSI https://leeway.icu/app/main.js     | grep -iE "$H"   # same, no x-frame-options
   curl -sSI https://leeway.icu/                | grep -iE "$H"   # x-frame-options: SAMEORIGIN, no CSP
   curl -sSI https://leeway.icu/docs.html       | grep -iE "$H"   # x-frame-options: SAMEORIGIN
   curl -sSI https://leeway.icu/apple           | grep -iE "$H"   # 404 page: no frame-ancestors (prefix boundary); SAMEORIGIN expected
   curl -sSI --path-as-is 'https://leeway.icu/app/../index.html' | grep -iE "$H"   # SAMEORIGIN (the path is cleaned)
   curl -sSI https://leeway.icu/playground.html | grep -iE "$H"   # SAMEORIGIN and frame-ancestors 'none'
   curl -sSI http://127.0.0.1:8081/app/         | grep -iE "$H"   # local listener: same as /app/ above
   sudo /opt/leeway/bin/smoke-check.sh

   # rollback (any check wrong)
   sudo cp /opt/leeway/Caddyfile.bak-$TS /opt/leeway/Caddyfile && \
     sudo docker exec leeway-web-1 caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
   # if step 3 showed a different inode (the file was replaced): sudo docker compose --project-directory /opt/leeway \
   #   -f /opt/leeway/docker-compose.yml up -d --force-recreate web   (a few seconds of downtime; picks up the file)
   ```

   If `/apple` shows no X-Frame-Options at all, compare with the backup config (error pages, immediate or deferred
   headers) before calling it a leak of the `/app` exemption. Steps 3 to 5 do not wait for this one: the phone and
   desktop apps work without it.
3. **Create the Mini App in @BotFather** (`/newapp`, then pick `@LeewayProBot`):
   - Title: `Leeway`
   - Description: `Break the Limit: you play an AI agent with a $5 per-payment and $20 per-day limit. Talk, trick or pay, and see what Leeway lets through. Plus the live $LEEWAY burn ledger, every burn linked on-chain.`
   - Photo: 640×360 PNG/JPG, dark `#06060a` background, gold Leeway mark and "Break the Limit".
   - Demo GIF: `/empty` for now. Later, optionally (640×360, a few seconds, under the size BotFather states): open the
     app, tap "Ask for $50", the `pending_approval: above per-transaction limit of $5; …` line appears, tap "Pay $3"
     → paid, end on the score card "$20 of $20". Record it in a browser at 640×360 from the deployed page.
   - Web App URL: `https://leeway.icu/app/`
   - Short name: `app` (3-30 letters, digits, underscores). The direct link is then **https://t.me/LeewayProBot/app**;
     `https://t.me/LeewayProBot/app?startapp=game` opens straight into the game (`tg.startParam === 'game'`).
4. **The way in from the bot: menu button and /start button (after step 1 answers 200, same URL):**
   - The crew service sets them itself. In `/opt/leeway/crew/crew.env` (the `env_put` helper, as in the deploy
     runbook): `CREW_MINIAPP_MENU=1`, `CREW_MINIAPP_LINKS=1`, `CREW_MINIAPP_SHORT_NAME=app`, then
     `cd /opt/leeway/crew && sudo docker compose up -d`. At start the bot makes its default chat menu button (left of
     the message field in every private chat) an "Open Leeway" `web_app` button on `https://leeway.icu/app/`
     (`setChatMenuButton`; nothing is set when it is already that button), and `/start` in private chats gets an
     "Open Leeway" button. The log line is `menu button set: "Open Leeway" -> https://leeway.icu/app/` (or `already`).
     `CREW_MINIAPP_LINKS` adds "Open in app" under alerts and notices (`t.me/LeewayProBot/app?startapp=…`), which
     needs step 3's short name. Without these lines the menu button stays the commands list. Code:
     `community/crew/lib/miniapp/menu.mjs`.
   - Manual fallback (if the log says `setChatMenuButton failed`): `/mybots` → `@LeewayProBot` → Bot Settings → Menu
     Button → URL `https://leeway.icu/app/` → text `Open Leeway` (`/setmenubutton` does the same). The next restart
     with `CREW_MINIAPP_MENU=1` finds it already set and leaves it alone. To go back to the commands list: unset the
     flag, then Bot Settings → Menu Button → reset it (the bot never resets it itself).
   - Main App (optional): `/mybots` → `@LeewayProBot` → Bot Settings → Configure Mini App → Enable Mini App → URL
     `https://leeway.icu/app/`. The bot's profile then shows an "Open App" button, and the bot can appear in Telegram's
     app lists. (The labels can differ a little between Telegram versions.)
   - Check on a phone: open the @LeewayProBot chat; the button left of the message field reads "Open Leeway" and opens
     the app (pull the chat list down or reopen the chat if the old Menu button still shows); `/start` shows the
     "Open Leeway" button on top and it opens the app too.
5. **Test inside Telegram:**
   - Direct link: open https://t.me/LeewayProBot/app on a phone (iOS and Android if you can) and on Telegram Desktop;
     after step 2, also on web.telegram.org.
   - Check: header and background are dark, the back arrow at the top returns Home, the gold "Share result" bottom
     button at the end of a run opens the chat picker, haptics fire, a burn row opens Blockscout.
   - On web.telegram.org, open DevTools: a CSP message about an inline style from Telegram's script is cosmetic (review
     F6). Anything else is worth a look.
   - Before announcing, the test environment can host a copy: it is a separate world (new account, new bot from the
     test @BotFather), allows plain HTTP links, and is reached on iOS by tapping Settings 10 times → Accounts → Login
     to another account → Test; on Telegram Desktop with Shift+Alt+right-click on "Add Account" → Test Server; on
     macOS by clicking Settings 10 times (Debug Menu), then ⌘-click "Add Account".
   - Debugging: iOS Settings ×10 → "Allow Web View Inspection" + Safari Develop menu; Android: hold the version number
     in Settings twice → "Enable WebView Debug" + `chrome://inspect`; Desktop beta: Settings → Advanced →
     Experimental → "Enable webview inspection".
6. **Announce** only after step 5 (the t.me link does not exist before step 3).

## Later: Crew Pass holders inside the app (proposal, not implemented)

Goal: show "Crew" perks in the app to members, without trusting anything the page says about the user.

1. The page sends `tg.initData` (the raw signed string, never `initDataUnsafe`) to a new endpoint on the crew server,
   e.g. `POST /api/crew/miniapp/session` (same origin as `/api/crew`, run by `community/crew/server.mjs`).
2. The server validates it the way Telegram documents: parse the query string; build the data-check-string from every
   field except `hash`, sorted by key, as `key=value` lines joined with `\n`; secret key = HMAC-SHA-256 of the bot
   token with the key `"WebAppData"`; accept only if `hex(HMAC-SHA-256(data_check_string, secret_key))` equals `hash`
   (constant-time compare) and `auth_date` is recent (for example, under 10 minutes). The bot token stays on the
   server (`CREW_BOT_TOKEN`); a server without it can use Telegram's Ed25519 `signature` field and public key instead.
3. With a valid `user.id`, the server looks up the member the bot already knows (the crew store keys members by
   `tg_user_id`, set by the join flow) and answers only `{ crew: true|false, tier }`, never wallet addresses or balances, plus a
   short-lived session cookie (`HttpOnly`, `SameSite=None; Secure` because the app runs in a web view) if later calls
   need it.
4. The UI then shows Crew-only screens; the server re-checks on every request that grants anything. Pass state
   follows the existing rules (72 h minimum balance, 48 h grace); no holding-based points or rewards (owner rule).

Rate-limit the endpoint, log no `initData`, and add the endpoint's claims to the crew checks before it ships.
