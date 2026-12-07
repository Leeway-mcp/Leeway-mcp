# Leeway on X and Telegram: strategy

Owner-approved direction (2026-12-07). Public copy in English; every claim traces to the repo (see the claims tables in `copy/`).

## The problem with the current feed

The feed has been a loop of burn → update → burn → giveaway. That speaks to people who already hold the token. The product is built for people who build AI agents that spend money, and they rarely see why Leeway matters to them. The strength we under-use: a real, honest, heavily tested product.

## Two tracks

| Track | Share | Audience | What it shows |
|---|---|---|---|
| Product | ~70% | Developers building agents, wallet and payment teams | What Leeway does, live: demos, explainers, tutorials, integrations, proof |
| Community | ~30% | Holders and the community | Burns, Break Leeway, the weekly digest |

Burns stop being one post each: they go into the weekly digest (below). A large or special burn can still get its own post.

## Content pillars

1. **Show, don't tell (short videos, 20–40 s).** Screen recordings with sound and captions:
   - an agent tries to spend over its limit → Leeway blocks it → the approval card arrives in Telegram;
   - Leeway Guard catches a drainer (a Permit2 signature, a fake "revoke", a Universal Router bundle): "here is what you almost signed";
   - on-chain limits: the agent goes around Leeway, the Coinbase contract itself refuses (from the fork e2e run, docs/E2E-ONCHAIN.md).
2. **Threads that teach.** Series that keep working for months:
   - "How AI agents lose money": prompt injection into payments, address poisoning, EIP-7702 delegations, unlimited approvals;
   - "Signature of the day": one dangerous signature taken apart;
   - "5 minutes: guard your agent": a tutorial per framework.
3. **News-jacking, honestly.** When an agent or wallet exploit is in the news: a breakdown of how it worked and, honestly, where Leeway would have stopped it and where it would not.
4. **Ecosystem.** A tutorial per integration that tags the project: Vercel AI SDK, OpenAI Agents SDK, LangChain, Coinbase AgentKit and CDP, Mastra, Google ADK, x402, MPP, Robinhood Chain. Their audiences are large and they share builders on their stack.
5. **Proof.** Internal red-team rounds, the external audit package (docs/audit/), fork and local end-to-end runs, the Break Leeway leaderboard. Wording rule: never "independent" about our own work, never "audited" until an audit exists.
6. **Ship log.** Releases as short posts (text + one creative or motion piece), plus the automatic Telegram release post (community/announce/).

## Leeway Week (weekly digest)

Every Sunday, one post (X thread + Telegram) that sums up the week:
- what shipped (releases, Guard, site);
- burns of the week and the running total (from community/burns/snapshot.mjs, never typed by hand);
- Break Leeway: leaderboard changes while a round runs;
- one number from the public metrics page (site/metrics.html): GitHub stars, npm downloads, listings;
- what is next (from docs/ROADMAP.md "Now").

One recurring creative template, so the series is recognisable.

Tool: `node community/digest/digest.mjs --week <ISO week> --ref main` builds the thread, the Telegram post and the claims table (README: community/digest/README.md); the creative is `creatives/leeway-week/` (render.mjs). Manual workflow: `.github/workflows/leeway-week.yml` (artifact only, posts nothing).

## Other channels

- **GitHub:** the README, release notes and stars are the developer's first stop.
- **Official MCP Registry and directories:** steady developer traffic once listed (docs/REGISTRY.md, docs/distribution/).
- **Hacker News (Show HN):** when Guard 0.4.2 (drainer decoding) ships.
- **Reddit:** r/ethdev, r/LocalLLaMA (rules first, no spam).
- **Farcaster**, and long reads on dev.to or Mirror.
- **Grants and hackathons:** Base Builder Grants, Gitcoin, ETHGlobal and x402 hackathons.

## Metrics

Weekly: GitHub stars, npm weekly downloads, X followers and engagement per post, Telegram members, which pillar performed. Numbers we cannot read are unknown, never estimated.

## Two-week plan (from 2026-12-07)

| When | Post | Pillar |
|---|---|---|
| After npm publish | Leeway 1.0.2 mini update + motion piece (creatives/update-102/) | Ship log |
| Dec 9 | Break Leeway Round 1 opens: "here is how Leeway works, break it" thread | Community + proof |
| Week 1 | Video thread: an agent tries to overspend → blocked → approval card | Show, don't tell |
| Week 1 | Thread: "How AI agents lose money" #1 (prompt injection into payments) | Teach |
| Dec 13–14 | Leeway Week #1 | Digest |
| Week 2 | Video thread: Leeway Guard catches a drainer (Permit2 / Universal Router, Guard 0.4.2) + Show HN | Show, don't tell |
| Week 2 | Thread: 30 tokenized stocks under Parity Guard (after the owner's yes on the list) | Ecosystem |
| Week 2 | MCP Registry listing announcement (after the owner publishes) | Ecosystem |
| Week 2 | Tutorial: "5 minutes: guard your Vercel AI SDK agent" | Teach |
| Dec 20–21 | Leeway Week #2 | Digest |

## Rules

- No prices, no "to the moon", no yield / earn / APY, no holder rewards or staking.
- Previews are called previews; "built" is not "in the stores"; "on npm" only after publish.
- Burn and supply numbers only from the on-chain snapshot scripts.
