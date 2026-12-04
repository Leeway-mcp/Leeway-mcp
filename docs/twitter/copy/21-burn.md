# 21 · $LEEWAY burns: 33,719,772.8432 sent to the dead address (on-chain, as of 3 Dec 2026 22:46 UTC, block 129,347,645)

> **v2 numbers (7 burns).** Re-read on chain with community/burns/snapshot.mjs as of 2026-12-03 22:46 UTC (head block 129,347,645; balanceOf(0x…dEaD) re-checked at block 129,349,446, unchanged). Use the `-v2` creatives below; the v1 files show the earlier 6-burn snapshot.

Creatives:
- creatives/burn/leeway-burn-16x9-v2.png (static 16:9, 3200x1800): headline, total, 3.37% supply meter, seven-row burn ledger with BURN #01 to #07 chips, BURNED FOREVER pills and full ember bars, verify-on-chain block with the dEaD address
- creatives/burn/leeway-burn-1x1-v2.png (static 1:1, 2160x2160): same content for Telegram and feeds
- creatives/burn/leeway-burn-16x9-v2.mp4 (motion 16:9, 1920x1080, 12 s, synthesized sound): rows ignite one by one, bars burn across, pills stamp, counter rolls up to the total, supply meter fills to 3.37%, verify block lands
- v1 files (leeway-burn-16x9.png, leeway-burn-1x1.png, leeway-burn-16x9.mp4) show the old 6-burn, 29,227,136.0252 snapshot; do not post them

Tone: corporate, measured, verifiable. No arrows, no emoji bullets in X copy, no price talk, no promises of future burns.
Who burned: say only "sent to the dead address from 0xeffb…2ad3". The repo does not identify that wallet, so do not call it the team.

## X · long (Premium)
```
33,719,772 $LEEWAY. Burned forever.

Seven transfers on Robinhood Chain have sent 33,719,772.8432 $LEEWAY to 0x000000000000000000000000000000000000dEaD, an address with no known private key. That is 3.37% of the 1,000,000,000 total supply, now out of reach of anyone.

The ledger, block times in UTC, 3 December 2026:

Burn 01 · 18:20 · 15,732,111.1872
Burn 02 · 18:39 · 764,916.2612
Burn 03 · 19:02 · 1,214,522.5042
Burn 04 · 19:58 · 2,916,670.2128
Burn 05 · 20:24 · 5,208,770.6146
Burn 06 · 21:08 · 3,390,145.2449
Burn 07 · 22:29 · 4,492,636.8179

All seven were sent to the dead address from 0xeffb…2ad3.

You do not have to take our word for any of it. Every burn is a Transfer event of the token contract to 0x…dEaD, readable from the public Robinhood Chain RPC, and the dead address's balance equals the sum of the seven transfers to the last decimal.

Token: 0x5be29ba60b02e87e50c50b7a75b28cba204ab986
Dead address on Blockscout:
robinhoodchain.blockscout.com/address/0x000000000000000000000000000000000000dEaD
```

## X · short (no Premium) · 258 / 280 (link counted as 23)
```
33.7M $LEEWAY. Burned forever.

Seven transfers on Robinhood Chain have sent 33,719,772 $LEEWAY, 3.37% of the total supply, to the dead address. No known private key controls it. Every burn is verifiable on chain.

Ledger and balance:
robinhoodchain.blockscout.com/address/0x000000000000000000000000000000000000dEaD
```

## Reply 1 (verify it yourself)
```
To check the burns without any explorer, ask the chain directly.

eth_getLogs on rpc.mainnet.chain.robinhood.com, address 0x5be29ba60b02e87e50c50b7a75b28cba204ab986, topic0 Transfer (0xddf252ad…3b3ef), topic2 the dead address padded to 32 bytes, from block 129188988.

It returns seven logs. Their values add up to 33,719,772.8432 $LEEWAY, which is exactly what balanceOf(0x…dEaD) returns.

The largest single burn, 15,732,111.1872:
robinhoodchain.blockscout.com/tx/0x6e415ff24a968dd3940483094fb32cb5b6540f1922e6712466cc2469acef5e4b
```

## Reply 2 (what a dead-address burn means)
```
A precise note on how this works.

The token's totalSupply() still reads 1,000,000,000. A transfer to 0x…dEaD does not change that number. What changes is where the tokens sit: 33,719,772.8432 $LEEWAY are held by an address that no one is known to have a private key for, so they cannot be moved.

That is why we show the balance and the seven transactions rather than a new supply figure.
```

## Telegram (RU)
```
<b>33,7 млн $LEEWAY сожжены навсегда</b>

Семью переводами в Robinhood Chain на адрес 0x000000000000000000000000000000000000dEaD отправлено <b>33 719 772,8432 $LEEWAY</b>. Приватный ключ к этому адресу никому не известен. Это <b>3,37%</b> от общего предложения в 1 000 000 000 токенов.

Журнал сжиганий (время блоков, UTC, 3 декабря 2026):

• Сжигание 01 · 18:20 · 15 732 111,1872
• Сжигание 02 · 18:39 · 764 916,2612
• Сжигание 03 · 19:02 · 1 214 522,5042
• Сжигание 04 · 19:58 · 2 916 670,2128
• Сжигание 05 · 20:24 · 5 208 770,6146
• Сжигание 06 · 21:08 · 3 390 145,2449
• Сжигание 07 · 22:29 · 4 492 636,8179

Все семь переводов отправлены на мёртвый адрес с 0xeffb…2ad3.

Каждое сжигание проверяется в блокчейне: это события Transfer контракта токена на адрес 0x…dEaD, их можно прочитать через публичный RPC Robinhood Chain. Баланс мёртвого адреса совпадает с суммой семи переводов до последнего знака.

Важная деталь: totalSupply() контракта по-прежнему показывает 1 000 000 000. Перевод на 0x…dEaD не меняет это число, но токены на этом адресе никто не может переместить.

Контракт токена: <code>0x5be29ba60b02e87e50c50b7a75b28cba204ab986</code>
<a href="https://robinhoodchain.blockscout.com/address/0x000000000000000000000000000000000000dEaD">Мёртвый адрес в Blockscout</a>
```

## Alt text (16:9 and 1:1)
```
Leeway burn ledger on Robinhood Chain. Headline: 33.7M $LEEWAY. Burned forever. Total 33,719,772.8432 LEEWAY sent to 0x…dEaD, 3.37% of the 1,000,000,000 total supply. Seven rows, BURN #01 to #07, dated 3 Dec 2026 with amounts, short transaction hashes and a BURNED FOREVER status. A verify box shows the full dead address and the Blockscout link.
```

## Caveats
- Numbers are as of 3 Dec 2026 22:46 UTC (snapshot head block 129,347,645, last burn #07 at block 129,338,219, 22:29:46 UTC; balanceOf(0x…dEaD) re-checked at block 129,349,446 = same total). If more burns land before posting, re-run the query and update totals, the creatives (burn-data.js) and this copy.
- Amounts are truncated to 4 decimals, never rounded up. The seven truncated rows sum to 33,719,772.8428; the exact on-chain total is 33,719,772.843205… and is shown as 33,719,772.8432.
- "3.37%" is the dead address's share of the unchanged totalSupply(); Reply 2 states plainly that totalSupply() still reads 1,000,000,000.
- The sender 0xeffb0d7e9c0bea93de231bbfdd3a76111ace2ad3 is not identified anywhere in the repo, so the copy does not say who controls it.
- "No known private key" is the standard description of 0x…dEaD, not something an RPC query can prove. The site uses the same framing ("an address nobody controls").
- The site's burn ledger section (site/index.html, site/js/burns.js, site/token/burns.json) is uncommitted in the working tree. Once it is live on leeway.icu, the long post and Telegram can link it as well.

## Claims and sources
| Claim | Source |
|---|---|
| 7 burns to 0x000000000000000000000000000000000000dEaD | RPC `eth_getLogs` on https://rpc.mainnet.chain.robinhood.com: address 0x5be29ba60b02e87e50c50b7a75b28cba204ab986, topics [0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef, null, 0x000…000dead], fromBlock 0x7b33f7c (earlier than deploy block 129188988 = 0x7b3447c), toBlock latest; 7 logs (community/burns/snapshot.mjs, as of 3 Dec 2026 22:46 UTC, head block 129347645) |
| Total 33,719,772.8432 LEEWAY (raw 33719772843205812288071882 wei, 18 decimals) | Sum of the 7 log `data` values from the query above |
| balanceOf(0x…dEaD) equals the burn total | RPC `eth_call` balanceOf(0x…dEaD) on the token = 33719772843205812288071882 wei (block 129349446) |
| Total supply 1,000,000,000; still unchanged | RPC `eth_call` totalSupply() (0x18160ddd) = 1000000000 × 10^18 |
| 3.37% of supply | 33719772.8432 / 1,000,000,000 = 3.3719% (truncated; burnedBps 337) |
| Per-burn block, amount, tx | Log fields blockNumber, data, transactionHash: 129191467 · 15,732,111.1872 · 0x6e415ff2…ef5e4b; 129202784 · 764,916.2612 · 0x386da8e1…88091b; 129216374 · 1,214,522.5042 · 0xde5751f4…913ca; 129249492 · 2,916,670.2128 · 0x6e4a15fe…e83ce; 129264914 · 5,208,770.6146 · 0x10a49bf2…c6eea; 129291025 · 3,390,145.2449 · 0xd3c9cb15…d8ec4; 129338219 · 4,492,636.8179 · 0xe4cc608a…1871f |
| Dates and times (3 Dec 2026, 18:20 to 22:29 UTC) | RPC `eth_getBlockByNumber` timestamp for each burn block: 18:20:40, 18:39:32, 19:02:18, 19:58:44, 20:24:42, 21:08:42, 22:29:46 UTC |
| All sent from 0xeffb…2ad3 | Log topic1 = 0x…effb0d7e9c0bea93de231bbfdd3a76111ace2ad3 on all 7 logs |
| Robinhood Chain, chain ID 4663; token contract | community/burns/snapshot.mjs (RPC, TOKEN, DEAD, DEPLOY_BLOCK); site/token/burns.json (chainId 4663) |
| Explorer links | https://robinhoodchain.blockscout.com/address/0x000000000000000000000000000000000000dEaD and /tx/<hash> (same base URL as site/index.html burn section) |
