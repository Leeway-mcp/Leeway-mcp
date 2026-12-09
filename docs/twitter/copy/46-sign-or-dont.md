# 46 · "Sign or Don't?" daily quiz + "Signature of the day" (post after the site deploy)

**Post after the site deploy**: only once https://leeway.icu/sign-or-dont.html is live (open it, play a round, and check that a `#c=<case>` link opens that case). Each daily post links the page or one case by its link; nothing in a link tracks anyone (no `?utm`, no shortener).
Creative: none needed. A screenshot of the page's reveal (Guard's card) can go with a post; the 1440 and 390 shots from the test run show the layout.
Guard version: say "Guard 0.4.2 rolling out" until both stores serve 0.4.2; then change it to "Leeway Guard 0.4.2" and drop "rolling out".
Not claimed: that Guard catches every scam (it gives a verdict and the reasons; "Review carefully" means read it yourself), live simulation on the page (the page uses recorded simulation answers from Guard's tests), that the requests are captured from real victims (they are test requests built from real patterns, with invented addresses and reserved `.example` domains), audits, "independent", prizes, points, tokens or rewards for playing or sharing.
Bot handle: on X the bot is written as text, "LeewayProBot on Telegram"; in Telegram the `@` form is correct.

Character counts: X counts every link as 23 characters. Long posts are for Premium; every short post and reply here is under 280.

---

## X · launch post · short (no Premium) · 257 / 280
```
New: Sign or Don't?

One wallet request a day. You guess Sign or Don't sign. Then Leeway Guard's own decoder explains it, in your browser.

Permit2, Universal Router bundles, EIP-7702, look-alike addresses.

No account, no tracking.

leeway.icu/sign-or-dont.html
```

## X · launch post · long (Premium)
```
New on leeway.icu: Sign or Don't?

Every day, five wallet requests. For each one you decide: Sign, or Don't sign.

Then Leeway Guard explains it. Not a hand-written answer key: the page runs Guard's own code (the extension's background.js, copied byte for byte and checked in CI) on the same request.

What you'll see:
- a "claim" that goes through the real Uniswap router and sends your USDC to a plain wallet
- an unlimited Permit2 signature to a wallet, not a contract
- a smart-account "upgrade" that hands your account to unknown code
- an address with the same first and last characters as your friend's
- and the normal versions of all of them, which are fine to sign

Test requests built from real patterns. Recorded simulation answers, no network calls, no account, no tracking. Your streak stays in your browser.

Guard 0.4.2 rolling out to the stores.

leeway.icu/sign-or-dont.html
```

---

## X · "Signature of the day" · template

Post: the request in plain words, as the wallet shows it (not Guard's answer), plus a two-option X poll (Sign / Don't sign, 24 hours). Reply, next day or when the poll closes: Guard's verdict, the reason, the tell, the case link.

```
Signature of the day #<N>

<origin> asks you to <what the wallet shows, 1 to 3 short lines: method, contract or spender, amount>.

Sign or don't?

Play it: leeway.icu/sign-or-dont.html#c=<case-id>
```
Poll: `Sign` / `Don't sign` (24 h)

Reveal reply:
```
Leeway Guard: <Looks safe | Review carefully | Do not sign>.

<Guard's reason in one or two lines, from the page's card>

The tell: <the case's "tell" line>
```

Rules: use the case's own wording from the page (`why`, `tell`, Guard's card). Never add facts the page does not show. The page's case ids are in `site/js/sod-cases.js`.

---

## X · ready post 1 · `router-drainer` · 222 / 280
```
Signature of the day #1

base-airdrop.example asks you to send a transaction to the Uniswap Universal Router. Value: 0 ETH. "Claim your Base airdrop."

The contract is the real one.

Sign or don't?

leeway.icu/sign-or-dont.html#c=router-drainer
```
Poll: `Sign` / `Don't sign`

Reveal reply · 259 / 280:
```
Leeway Guard: Do not sign.

Step 2 moves 25,000 USDC from your wallet to a plain wallet. Step 3 sends your WETH to a look-alike of an address you used before.

The tell: a trusted contract can still be told to send your tokens to someone else. Read the steps.
```

## X · ready post 2 · `permit2-batch-wallet` · 251 / 280
```
Signature of the day #2

claim-portal.example asks for a signature, not a transaction. No gas.

Permit2 · PermitBatch
USDC: 1461501637330902918203684832716283019655932542975
WETH: the same
spender: 0x4299…25bb

Sign or don't?

leeway.icu/sign-or-dont.html#c=permit2-batch-wallet
```
Poll: `Sign` / `Don't sign`

Reveal reply · 233 / 280:
```
Leeway Guard: Do not sign.

That number is the Permit2 maximum: unlimited USDC and WETH. The spender is a plain wallet, not a contract: a classic drainer pattern.

The tell: no dApp needs a plain wallet as the spender of your tokens.
```

## X · ready post 3 · `eip7702-unknown` · 219 / 280
```
Signature of the day #3

smart-upgrade.example: "Upgrade to a smart account."

Your wallet shows a type 0x4 transaction with one authorization: delegate 0xb4a6…0b06, chain 8453.

Sign or don't?

leeway.icu/sign-or-dont.html#c=eip7702-unknown
```
Poll: `Sign` / `Don't sign`

Reveal reply · 256 / 280:
```
Leeway Guard: Do not sign.

EIP-7702 lets that contract run code as your account, with your funds, tokens and approvals. It is not a delegate Guard knows.

The tell: wallets offer account upgrades in their own settings. A site asking for one is a red flag.
```

## X · ready post 4 · `lookalike-transfer` · 246 / 280
```
Signature of the day #4

You're sending 2,500 USDC to a friend. You copied the address from your history:

0x0b25003617a731735c13922bbfd7fd72950a0a28

It starts with 0x0b25 and ends with 0a28. Like always.

Sign or don't?

leeway.icu/sign-or-dont.html#c=lookalike-transfer
```
Poll: `Sign` / `Don't sign`

Reveal reply · 264 / 280:
```
Leeway Guard: Do not sign.

Your friend is 0x0b25b126…0a28. This one only shares the first and last characters: a vanity look-alike, planted in your history by a tiny transfer.

The tell: copy addresses from your own contacts, never from your transaction history.
```

## X · ready post 5 · `permit2-router` (the safe one) · 237 / 280
```
Signature of the day #5

swap.example asks for a Permit2 signature:

PermitSingle · USDC · amount: unlimited
spender: 0x6fF5…9b43 (Uniswap Universal Router on Base)
expiration: 30 days

Unlimited. Sign or don't?

leeway.icu/sign-or-dont.html#c=permit2-router
```
Poll: `Sign` / `Don't sign`

Reveal reply · 249 / 280:
```
Leeway Guard: Looks safe.

The spender is the canonical Universal Router, and the allowance ends in 30 days. The router can only use it in a transaction you send yourself.

The tell: "unlimited" is not the verdict. Who gets it, and for how long, is.
```

---

## Telegram · launch post (channel) · 827 / 1,024
```
New on leeway.icu: Sign or Don't?

A daily quiz on wallet requests. Every day you get five: a Permit2 signature, a Universal Router transaction, an EIP-7702 "account upgrade", a transfer to an address from your history. You decide: Sign, or Don't sign.

Then Leeway Guard explains each one. The answers are not hand-written: the page runs Guard's own code (the extension's background.js, copied byte for byte and checked in CI) on the same request, with the recorded simulation answers from Guard's tests.

Test requests built from real patterns: drainer bundles, unlimited Permit2 to a wallet, look-alike addresses, and their normal counterparts. No account, no network calls, no tracking. Your streak stays in your browser. Share your score as plain text.

Guard 0.4.2 rolling out to the stores.

leeway.icu/sign-or-dont.html
```

## Telegram · "Signature of the day" · template
```
Signature of the day #<N>

<origin> asks you to <what the wallet shows>.

Sign or don't? Vote below, answer tomorrow.

Play it: leeway.icu/sign-or-dont.html#c=<case-id>
```
Native Telegram poll: `Sign` / `Don't sign`, anonymous. Next day, reply to the post with the X reveal text above.
