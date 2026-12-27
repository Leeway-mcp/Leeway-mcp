# Budget accounting for authorized maximums

Status: 1.6.0, on npm from 1.9.0 (built on `feat/authorized-max-budget` from `next/1.5.0`). No flag. Threat model: [THREAT_MODEL.md S65](../THREAT_MODEL.md). Code: `server/src/policy.js`
(reservations), `server/src/execute.js` (gate, x402 `upto`, MPP charge), `server/src/radar.js` (rule
`reserved_at_risk`), `server/src/ledgerexport.js` (rows). Tests: `server/test/reservations.js`,
`server/test/reserve-x402-upto.js`.

## Problem

Several payment schemes sign an authorization for a **maximum** and settle the real price later:

- x402 `upto`: the client signs a Permit2 witness transfer for at most `amount`; the facilitator settles any amount up
  to it (`specs/schemes/upto/scheme_upto_evm.md`: "The settled `amount` MUST be `<=` the authorized maximum").
- MPP `charge`: one EIP-3009 authorization for a fixed amount that the merchant may submit until `validBefore`.
- Cumulative vouchers (x402 `batch-settlement`, MPP `session`): a channel is funded once and drawn down by signed
  cumulative totals.

Once such an authorization has left the process, the money at risk is the authorized maximum, not the price that
will eventually settle. Before this change Leeway charged `upto` at its maximum in the ledger (correct for risk, but
the real price was never reflected), and in-flight spends were held by a claims file next to the ledger: not hash
chained, lapsing after 10 minutes.

The goal: hold the authorized maximum against every limit from the moment it can be spent, keep it held across
processes and restarts, release what was not used once the real amount is known, and never let two concurrent agents
both pass a cap with the same remaining budget. This limits the blast radius of a signed authorization to what the
owner's limits allow, whatever the merchant settles later.

## Model

Three ledger records, all in the existing hash chain:

| entry | fields | meaning |
| --- | --- | --- |
| `reservation_opened` | `reservation` (R + 16 hex), `usd` (the maximum), `until`, `protocol`, `counterparty`, `grant` / `session` / `mandate`, `agentId`, `action`, x402 metadata (`tool`, `chain`, `urlKey`, `payTo`, ...) | the maximum is held |
| spend entry with `reservation`, `reservationFinal` | `valueUsd` = what settled | a settlement; a final one closes the reservation and releases the rest |
| `reservation_released` | `reservation`, `usd` (released), `reason`: `failed`, `expired`, `closed`, `released` | the rest is released without (more) settlement |

An open reservation holds `usd − settled` until it is closed or `until` passes. The ledger cache (`ingest`) keeps every
reservation and the set of open ones; `readClaims()` adds the open ones to the in-flight claims every limit already
reads. So a reservation counts against:

- the daily limit and per-agent limits, counterparty budgets, velocity (one in-flight transaction),
- the grant, budget session or intent mandate it was made under (their remaining room),
- the policy file's budgets (`policyHistory`).

A hold counts from the time it is stamped with (`at`). A decision about now (a `now` no more than 30 s before the clock,
or later: what `reserveSpend`, `evaluate` and the budget views ask) counts every open hold and claim, also one stamped
after `now`, as made at `now`: such a hold was made before the clock stepped back (a manual change, a large NTP
correction) or by a process whose clock is ahead, and it is in flight. Before 1.12 it was left out until the clock caught
up, so a backwards step freed its amount for that time. A question about a time well before the clock (a replay of
another day, `stateAt(t)` for a past `t`) still counts only what was in flight at or before `t`.

A hold's `until` is on the clock it was stamped with. A hold stamped more than 30 s ahead lapses one time to live after
this process first sees it so: its end is `min(until, seen + (until - at))`, where `seen` is that first read. Since 1.13
the time since `seen` is measured on the monotonic clock (`performance.now()`), not the wall clock, and a hold seen
ahead keeps that end once the clock gets within 30 s of its stamp. So a later step of the wall clock does not end it
before one real time to live has passed since it was seen, while the clock stays before its stamped `until` (the
monotonic clock may not advance while the machine sleeps: the hold then counts longer, never past its `until`). That step can be forward (a correction back to the right
time, or part of the way). A step back does not make it count for longer, and a hold already lapsed this way does not
count again when the clock catches up to its stamp (1.12 counted it again from about `at - 30 s` to its `until`).
Without
this, a hold left open by a process that stopped before a large step back (days) would hold its amount for the whole step
plus its time to live, with nothing to release it. `seen` is kept in each process (the stamps are never rewritten), so
a process started later counts such a hold one time to live from its start, and never past its `until`. The same end
applies to marking it sent and to signing a voucher under it. A hold marked sent keeps its rule: it counts until it is
recorded or released, past its `until` too.

Settlements are ordinary spend entries, so every existing aggregate (day totals, sessions, grants, mandates, radar,
Verified attestations, export totals) counts what settled, once.

### Lifecycle

```
gate passes ──► reservation_opened (max)  ──► spend { reservation, final }       settle: actual counted, rest released
   (under the                │            ├─► spend { reservation, partial } × n  vouchers, then reservation_released (closed)
    ledger lock)             │            ├─► reservation_released (failed)        nothing was signed or sent
                             └─ until ────►  stops counting; the next reservation write records reservation_released (expired)
```

### Atomicity

Every write happens under the existing cross-process ledger lock (`withLock`):

- `reserveSpend(prior, max, now, { reservation })` re-evaluates the spend against the ledger plus every open
  reservation and claim, then appends `reservation_opened`, in one lock. Two processes racing for the last dollar of a
  cap: the second one re-evaluates after the first one's entry is in the ledger and is refused or parked.
- When something other than the policy let the spend through (an owner approval, an intent mandate's claim),
  `openReservation` moves the claim into the ledger in one lock (no window where neither holds it), without
  re-evaluating what the owner or the mandate decided.
- `settleVoucher` checks a cumulative total and records its increase in one lock, before the voucher is signed.
- A busy lock refuses a reservation (fail closed, nothing signed); a settlement after the money moved goes to the
  pending-spend journal as before, and a final journalled settlement stands in for its reservation.

### TTL and restarts

`LEEWAY_RESERVATION_TTL_SECONDS` (default 900, 60 to 86400; a config file may only raise it). Protocol callers never
hold a reservation for less than 360 s: Leeway signs x402 and MPP authorizations for at most 300 s. Reservations are
read back from the ledger, so a restarted server (or any other process sharing the ledger) counts them immediately.
After `until` a reservation stops counting; the next reservation write records it as released with reason
`expired`, so the ledger and the export show what happened.

## Wiring

### x402 `upto`

`payX402` passes `reserve: { protocol: 'x402-upto' }` to the gate, so the maximum is held before the Permit2
authorization is signed, whatever let the payment through. After the paid request:

- **Proven settlement**: the merchant's SettlementResponse `amount` is charged only when the chain proves it
  (`provenUptoSettlement`): the `transaction` it names is a direct call of the pinned `x402UptoPermit2Proxy`
  (`settle` or `settleWithPermit`, ABI from `contracts/evm/src/x402UptoPermit2Proxy.sol`) whose decoded arguments
  carry this very authorization (token, maximum, Permit2 nonce, owner, pay-to, facilitator, signature) and the reported
  amount; the receipt succeeded, the proxy logged `Settled`, and the only USDC transfer from the payer in it is that
  amount to `pay_to`. The settlement entry records the actual amount and the rest of the maximum is released (to the
  daily budget, the session, the grant or the mandate). The result says `settlement: proven_onchain`,
  `charged_usd`, `reserved_usd`, `released_usd`.
- **Anything else** (no transaction, a $0 report, a relayed or batched settle call, a mismatch, an unreadable chain, a
  failed response): the maximum stays charged, exactly as before this change, with `settlement: unproven` and the
  reason. The merchant's figure stays information only (`settled_reported_usd`).

### MPP `charge`

`payMPP` reserves the charge (`protocol: 'mpp-charge'`) before signing; the recorded spend settles it, a static-call
revert or a signing failure releases it. The amount is fixed, so the gain is persistence: the authorization is held in
the hash-chained ledger while it is in flight, across processes and restarts.

### Cumulative vouchers

`settleVoucher(reservation, cumulativeUsd)` is the primitive for channel-style schemes: a total above the reserved
maximum, below what already settled (vouchers only grow), or under a closed or expired reservation is refused and
nothing is recorded. It is tested, but not wired to a protocol: x402 `batch-settlement` and MPP `session` stay refused
(THREAT_MODEL S6a, S35) because the channel deposit leaves the wallet before any service. Lifting that refusal is an
owner decision (below).

## What the agent and the owner see

- `my_budget`: `spentTodayUsd` (what the limits count, unchanged), `settledTodayUsd` (ledger spends only), `atRiskUsd`
  and `reservations` (open count, TTL, up to 10 items with maximum, settled, at risk, expiry, grant / session).
- `spending_report`: `reserved` (the same view).
- `spend_report` (radar): `reservations` for the period: opened, reserved, settled, released, expired, open now and
  at risk now.
- Radar rule `reserved_at_risk` (warn): at least `LEEWAY_RADAR_RESERVED_COUNT` (default 5) reservations open, or at
  least `LEEWAY_RADAR_RESERVED_PCT` (default 50) percent of the daily limit at risk, with one of them opened in the
  look-back window. Both thresholds may only be lowered by a config file. The full pass (`detect`) and the incremental
  one (`detectLive`) share the same function. The `x402_price_change` rule reads a reservation's maximum as the price,
  never its settlement (an `upto` merchant settles what was used).
- Ledger export: `reservation_opened` rows (`usd_value` = the maximum, decision `reserved`), `reservation_released`
  rows (`usd_value` = what was released, decision `released (<reason>)`); a settling spend row names the reservation in
  `approved_by` (`; settles R…`). Export totals count spends only, as before.

## Compatibility

- New entry kinds are not spends: older readers skip them (a kind without `valueUsd` is never counted). They are in
  `MARKER_ERA_KINDS` (only a version that writes head markers appends them).
- A ledger without reservations behaves exactly as before; `upto` without a proven settlement is charged and recorded
  as before (same memo, same `settled_reported_usd`).
- Settlements make `upto` spend entries carry the actual amount instead of the maximum when proven; replay and radar
  see the actual amount for those entries.

## Open points and owner decisions

1. **$0 and late settlements of `upto`.** A merchant that reports $0 (no transaction) or settles after the response
   keeps the maximum charged. A follow-up could read the Permit2 nonce bitmap after the authorization's deadline and
   release the maximum when the nonce was never used (provable), or settle from a later transaction.
2. **Expiry of a reservation whose authorization was signed.** If the process dies after signing and before recording,
   the reservation lapses at `until` like the old claim did after 10 minutes. The default TTL (15 min) outlives every
   authorization Leeway signs (at most 5 min), so nothing can be settled after it lapses; but whatever the merchant
   settled meanwhile is not in the ledger. Alternative: expire such reservations as charged at the maximum.
3. **Channel schemes.** Wiring `settleVoucher` to MPP `session` / x402 `batch-settlement` needs the owner to accept
   an escrow deposit model (the reservation would hold the deposit as the maximum). Today both are refused.
4. **x402 `exact`.** Still uses the claims file (its amount is fixed and recorded right after the response). Moving it
   to ledger reservations would make every in-flight x402 spend restart-safe at the cost of one more ledger entry per
   payment.
