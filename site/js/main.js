// Leeway MCP · UI interactions (no dependencies)
// Shared by the English homepage and the translated ones (/zh/, /ko/): strings the script writes come as t(en, zh, ko).
import { t } from './i18n.js';
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

/* ---------- nav ---------- */
const nav = $('#nav');
const onScroll = () => nav.classList.toggle('is-scrolled', scrollY > 30);
addEventListener('scroll', onScroll, { passive: true });
onScroll();

const burger = $('#burger');
burger.addEventListener('click', () => {
  const open = !nav.classList.contains('is-open');
  nav.classList.toggle('is-open', open);
  burger.setAttribute('aria-expanded', open);
});
$$('#mobileMenu a').forEach((a) => a.addEventListener('click', () => {
  nav.classList.remove('is-open');
  burger.setAttribute('aria-expanded', 'false');
}));

// active link by section
const links = $$('.nav__links a');
// in-page links only: on /zh/ the other links are "../page.html", which is not a selector
const sections = links.map((a) => a.getAttribute('href')).filter((h) => /^#[\w-]+$/.test(h || '')).map((h) => $(h)).filter(Boolean);
const spy = new IntersectionObserver((entries) => {
  entries.forEach((e) => {
    if (!e.isIntersecting) return;
    links.forEach((a) => a.classList.toggle('is-active', a.getAttribute('href') === '#' + e.target.id));
  });
}, { rootMargin: '-45% 0px -50% 0px' });
sections.forEach((s) => spy.observe(s));

/* ---------- split hero title ---------- */
$$('[data-split]').forEach((el) => {
  const words = el.textContent.trim().split(/\s+/);
  el.innerHTML = words.map((w, i) => `<span class="w"><span style="transition-delay:${0.08 * i + 0.15}s">${w}</span></span>`).join(' ');
});

/* ---------- reveal on scroll ---------- */
const groups = new Map();
$$('.reveal').forEach((el) => {
  const parent = el.parentElement;
  const idx = groups.get(parent) || 0;
  groups.set(parent, idx + 1);
  el.style.setProperty('--d', `${Math.min(idx * 0.08, 0.4)}s`);
});
const io = new IntersectionObserver((entries) => {
  entries.forEach((e) => {
    if (!e.isIntersecting) return;
    e.target.classList.add('is-in');
    e.target.querySelectorAll('[data-count]').forEach(countUp);
    if (e.target.matches('[data-count]')) countUp(e.target);
    io.unobserve(e.target);
  });
}, { threshold: 0.12, rootMargin: '0px 0px -40px 0px' });
$$('.reveal, .tokenomics').forEach((el) => io.observe(el));

/* ---------- count up ---------- */
function countUp(el) {
  if (el.dataset.done) return;
  el.dataset.done = 1;
  const target = parseFloat(el.dataset.count);
  const dec = parseInt(el.dataset.decimals || '0', 10);
  const dur = reduced ? 1 : 1800;
  const t0 = performance.now();
  const step = (t) => {
    const p = Math.min((t - t0) / dur, 1);
    const v = target * (1 - Math.pow(1 - p, 4));
    el.textContent = v.toFixed(dec);
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/* ---------- ticker (live prices from CoinGecko; hidden when the request fails, never made-up numbers) ---------- */
const COINS = [
  { id: 'bitcoin', sym: 'BTC', name: 'Bitcoin', c: '#f7931a', g: '₿' },
  { id: 'ethereum', sym: 'ETH', name: 'Ethereum', c: '#627eea', g: 'Ξ' },
  { id: 'bittensor', sym: 'TAO', name: 'Bittensor', c: '#222', g: 'τ' },
  { id: 'solana', sym: 'SOL', name: 'Solana', c: '#9945ff', g: 'S' },
  { id: 'render-token', sym: 'RENDER', name: 'Render', c: '#e1251b', g: 'R' },
  { id: 'fetch-ai', sym: 'FET', name: 'ASI Alliance', c: '#1f2a44', g: 'F' },
  { id: 'near', sym: 'NEAR', name: 'NEAR', c: '#111', g: 'N' },
  { id: 'virtual-protocol', sym: 'VIRTUAL', name: 'Virtuals', c: '#2bb5c8', g: 'V' },
  { id: 'akash-network', sym: 'AKT', name: 'Akash', c: '#e33c2f', g: 'A' },
  { id: 'the-graph', sym: 'GRT', name: 'The Graph', c: '#6747ed', g: 'G' },
  { id: 'usd-coin', sym: 'USDC', name: 'USDC', c: '#2775ca', g: '$' },
];
const fmt = (p) => p >= 1000 ? p.toLocaleString('en-US', { maximumFractionDigits: 0 }) : p >= 1 ? p.toFixed(2) : p.toFixed(4);
const tickerBox = $('.ticker');
if (tickerBox) tickerBox.hidden = true;
function renderTicker(live) {
  const html = live.map((c) => {
    const up = c.ch >= 0;
    return `<span class="tick"><i class="tick__ico" style="background:${c.c}">${c.g}</i>${c.name} <span class="tick__sym">(${c.sym})</span>
      <span class="tick__price">$${fmt(c.p)}</span><span class="tick__chg ${up ? 'up' : 'down'}">${up ? '▲' : '▼'} ${Math.abs(c.ch).toFixed(2)}%</span></span>`;
  }).join('') + `<span class="tick tick--src">${t('prices · CoinGecko', '价格 · CoinGecko', '시세 · CoinGecko')}</span>`;
  $('#ticker').innerHTML = html + html;
  if (tickerBox) tickerBox.hidden = false;
}
fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${COINS.map((c) => c.id).join(',')}&vs_currencies=usd&include_24hr_change=true`)
  .then((r) => (r.ok ? r.json() : Promise.reject()))
  .then((d) => {
    const live = COINS.filter((c) => d[c.id]?.usd).map((c) => ({ ...c, p: d[c.id].usd, ch: d[c.id].usd_24h_change ?? 0 }));
    if (live.length) renderTicker(live);
  })
  .catch(() => {});

/* ---------- tools catalog ---------- */
// Exactly the 36 tools registered in server/src/tools.js (v1.3.0; the default `full` profile, on-chain limits and the paid MCP preview off). Nothing listed here is hypothetical.
const TOOLS = {
  market: [
    ['get_price', 'USD price, 24h change, market cap and volume for one or more tokens.', 'read', '一个或多个代币的美元价格、24 小时涨跌、市值和成交量。', '하나 이상의 토큰에 대한 USD 가격, 24시간 변동률, 시가총액, 거래량.'],
    ['trending_tokens', 'The most-searched tokens right now, with price and 24h change.', 'read', '当前搜索最多的代币，附价格和 24 小时涨跌。', '지금 가장 많이 검색되는 토큰과 가격, 24시간 변동률.'],
    ['get_gas', 'Gas in gwei plus the USD cost of a transfer and a swap, on 8 EVM chains.', 'read', '8 条 EVM 链上的 Gas（gwei），以及一笔转账和一次兑换的美元成本。', 'EVM 체인 8곳의 가스(gwei)와 전송 1건, 스왑 1건의 USD 비용.'],
    ['get_balance', 'Native balance of any address, valued in USD.', 'read', '任意地址的原生代币余额，按美元计价。', '임의 주소의 네이티브 잔액을 USD로 환산해 보여 줍니다.'],
  ],
  wallet: [
    ['wallet_info', 'Agent wallet address (EOA or smart account), enabled chains and balances. Never returns key material.', 'read', '智能体钱包地址（EOA 或智能账户）、已启用的链和余额。从不返回密钥材料。', '에이전트 지갑 주소(EOA 또는 스마트 계정), 활성화된 체인과 잔액. 키 정보는 절대 반환하지 않습니다.'],
    ['list_allowances', 'Active ERC-20 approvals with spender risk and a REVOKE / REVIEW / OK verdict.', 'read', '当前生效的 ERC-20 授权，附被授权方（spender）风险和 REVOKE / REVIEW / OK 判定。', '현재 유효한 ERC-20 승인(approve) 목록과 spender 위험도, REVOKE / REVIEW / OK 판정.'],
    ['revoke_allowance', 'approve(spender, 0) through the same simulate, policy and approval gate.', 'write', 'approve(spender, 0)，经过同样的模拟、策略和审批关口。', 'approve(spender, 0). 동일한 시뮬레이션, 정책, 승인 관문을 거칩니다.'],
    ['approval_status', 'Pending, approved, denied or expired: the owner decides, never the agent.', 'read', '待处理、已批准、已拒绝或已过期：由所有者决定，智能体说了不算。', '대기, 승인, 거부, 만료: 결정은 소유자가 하며, 에이전트가 하지 않습니다.'],
    ['list_approvals', 'Recent approval requests and their outcome.', 'read', '最近的审批请求及其结果。', '최근 승인 요청과 그 결과.'],
    ['list_grants', 'Owner-created spend grants with spent and remaining USD. The agent cannot create one.', 'read', '所有者创建的支出授权（spend grant），附已用和剩余的美元额度。智能体无法自行创建。', '소유자가 만든 지출 권한(spend grant)과 사용액, 남은 USD. 에이전트는 직접 만들 수 없습니다.'],
    ['propose_intent', 'Ask the owner to approve one scoped intent (action, chain, assets, recipients, budget, validity) as a mandate. Signs and approves nothing.', 'request', '请所有者把一个限定范围的意图（操作、链、资产、收款方、预算、有效期）批准为授权书（mandate）。本身不签名、不批准任何东西。', '범위가 정해진 인텐트 하나(작업, 체인, 자산, 수취인, 예산, 유효 기간)를 위임장(mandate)으로 승인해 달라고 소유자에게 요청합니다. 스스로는 아무것도 서명하거나 승인하지 않습니다.'],
    ['list_intents', 'Intent mandates: active, pending and ended, with the exact scope, spent and remaining USD and transactions left.', 'read', '意图授权书：生效中、待处理和已结束的，附确切范围、已用和剩余的美元额度及剩余交易数。', '인텐트 위임장: 활성, 대기, 종료 상태별로 정확한 범위, 사용액과 남은 USD, 남은 트랜잭션 수를 보여 줍니다.'],
    ['intent_status', 'One intent request or mandate: pending, active, used up, expired or ended, with its exact scope.', 'read', '单个意图请求或授权书的状态：待处理、生效中、已用完、已过期或已结束，附确切范围。', '인텐트 요청 또는 위임장 하나의 상태: 대기, 활성, 소진, 만료, 종료와 정확한 범위.'],
  ],
  risk: [
    ['scan_token', 'Honeypot, mint, hidden owner, taxes, blacklist, proxy, holders and LP lock: a 0–100 risk score.', 'read', '蜜罐、增发、隐藏 owner、交易税、黑名单、代理合约、持币分布和 LP 锁定：给出 0–100 的风险分。', '허니팟, 민트 권한, 숨은 owner, 세금, 블랙리스트, 프록시, 보유자 분포, LP 잠금: 0–100 위험 점수.'],
    ['check_address', 'Phishing, drainer and sanctions reputation of any address.', 'read', '任意地址的钓鱼、盗币（drainer）和制裁信誉。', '임의 주소의 피싱, 드레이너, 제재 관련 평판.'],
    ['simulate_tx', 'Dry-run any transaction on live state: assets in/out, approvals, reverts, gas, verdict.', 'read', '在实时链上状态上试运行任意交易：资产流入/流出、授权、回滚、Gas 和判定。', '실시간 체인 상태에서 어떤 트랜잭션이든 모의 실행: 자산 유입/유출, 승인, 리버트, 가스, 판정.'],
    ['policy_check', 'Ask the policy engine: allow, needs approval or deny, with reasons.', 'read', '询问策略引擎：放行、需要审批还是拒绝，并给出原因。', '정책 엔진에 묻기: 허용, 승인 필요, 거부와 그 이유.'],
    ['policy_explain', 'Dry-run an action through the limits and the policy file: the decision, the decision without the file, and the rule trace.', 'read', '让一个操作试跑限额和策略文件：给出决定、不含策略文件时的决定，以及规则追踪。', '한도와 정책 파일로 작업을 모의 실행: 결정, 정책 파일이 없을 때의 결정, 규칙 추적.'],
    ['verified_statement', "The owner-signed Leeway Verified statement of this agent's spending policy, to show a merchant or auditor. Only the owner issues one.", 'read', '由所有者签名的 Leeway Verified 声明，说明该智能体的支出策略，可出示给商户或审计方。只有所有者能签发。', '소유자가 서명한 이 에이전트의 지출 정책 Leeway Verified 명세서. 가맹점이나 감사인에게 보여 줄 수 있습니다. 발급은 소유자만 할 수 있습니다.'],
    ['verified_attest', 'A signed Leeway Verified attestation that one ledger entry was guarded by a specific policy, built from the ledger alone.', 'read', '一份签名的 Leeway Verified 证明，说明某条账本记录受某个具体策略约束，仅依据账本生成。', '원장 항목 하나가 특정 정책의 보호를 받았음을 증명하는 서명된 Leeway Verified 증명서. 원장만으로 만들어집니다.'],
  ],
  trade: [
    ['swap_quote', 'Best DEX route with price impact, gas share, token risk and policy checks built in.', 'read', '最优 DEX 路由，内置价格影响、Gas 占比、代币风险和策略检查。', '가격 영향, 가스 비중, 토큰 위험, 정책 검사가 포함된 최적 DEX 경로.'],
    ['execute_swap', 'Swap from the agent wallet: quoted, simulated, policy-checked, approved if needed.', 'write', '从智能体钱包兑换：先报价、模拟、过策略，需要时再经审批。', '에이전트 지갑에서 스왑: 견적, 시뮬레이션, 정책 검사를 거치고 필요하면 승인을 받습니다.'],
    ['send_transaction', 'Any transfer or call from the agent wallet: simulated, gated, then signed.', 'write', '从智能体钱包发起任意转账或调用：先模拟、过关口，再签名。', '에이전트 지갑에서 보내는 모든 전송과 호출: 시뮬레이션하고 관문을 거친 뒤에 서명합니다.'],
  ],
  pay: [
    ['x402_quote', 'Price of an HTTP 402 resource, with the policy decision, before paying.', 'read', '付款前查询 HTTP 402 资源的价格，并给出策略决定。', '결제 전에 HTTP 402 리소스의 가격과 정책 결정을 확인합니다.'],
    ['x402_pay', 'Pay an HTTP 402 resource in USDC (x402 v1 + v2, EIP-3009) within policy.', 'write', '在策略范围内用 USDC 支付 HTTP 402 资源（x402 v1 + v2，EIP-3009）。', '정책 범위 안에서 HTTP 402 리소스를 USDC로 결제합니다(x402 v1 + v2, EIP-3009).'],
    ['spending_report', "Today's spend, remaining budget, per-counterparty totals and up to 30 days of history.", 'read', '今日支出、剩余预算、按交易对手的汇总，以及最多 30 天的历史。', '오늘의 지출, 남은 예산, 거래 상대방별 합계, 최대 30일의 기록.'],
    ['list_sessions', 'Owner-started x402 budget sessions: budget used and left, payments, merchants, expiry. The agent cannot start one.', 'read', '所有者开启的 x402 预算会话：已用和剩余预算、付款、商户、到期时间。智能体无法自行开启。', '소유자가 시작한 x402 예산 세션: 사용한 예산과 남은 예산, 결제, 가맹점, 만료 시각. 에이전트는 직접 시작할 수 없습니다.'],
    ['verify_ledger', 'Recompute the hash-chained spend ledger and report the first edited entry.', 'read', '重新计算哈希链支出账本，并报告第一条被改动的记录。', '해시 체인으로 연결된 지출 원장을 다시 계산하고, 처음으로 수정된 항목을 알려 줍니다.'],
    ['ledger_export', 'CSV or JSON of the ledger for a range, only from a hash chain that verifies; an agent sees its own entries.', 'read', '导出某个时间段账本的 CSV 或 JSON，只从校验通过的哈希链导出；智能体只能看到自己的记录。', '기간별 원장을 CSV 또는 JSON으로 내보냅니다. 검증을 통과한 해시 체인에서만 내보내며, 에이전트는 자기 항목만 봅니다.'],
    ['my_budget', "What this agent may still spend: its own limits plus the shared treasury budget it counts against (multi-agent mode).", 'read', '这个智能体还能花多少：它自己的限额，加上它所占用的共享资金池预算（多智能体模式）。', '이 에이전트가 아직 쓸 수 있는 금액: 자체 한도와, 이 에이전트가 차감되는 공유 트레저리 예산(멀티 에이전트 모드).'],
    ['spend_report', 'Spend radar analytics from the verified ledger, by day, merchant, chain, tool, asset or hour. Computes nothing from a broken ledger.', 'read', '基于已校验账本的支出雷达分析，可按天、商户、链、工具、资产或小时查看。账本损坏时不做任何计算。', '검증된 원장 기반의 지출 레이더 분석. 일, 가맹점, 체인, 도구, 자산, 시간대별로 봅니다. 원장이 손상되면 아무것도 계산하지 않습니다.'],
    ['radar_alerts', 'Spend radar alerts with their rule, threshold and ledger evidence, and any radar pause in force.', 'read', '支出雷达告警，附规则、阈值和账本证据，以及当前生效的雷达暂停。', '지출 레이더 경고와 그 규칙, 임계값, 원장 근거, 그리고 현재 적용 중인 레이더 일시 정지.'],
  ],
  equity: [
    ['get_equity_quote', 'US stock reference price next to verified tokenized versions (xStocks, Ondo).', 'read', '美股参考价，与经过验证的代币化版本（xStocks、Ondo）并列展示。', '미국 주식 기준 가격을 검증된 토큰화 버전(xStocks, Ondo)과 나란히 보여 줍니다.'],
    ['parity_check', 'Parity Guard: premium or discount of a tokenized share vs the real stock.', 'read', 'Parity Guard：代币化股票相对真实股价的溢价或折价。', 'Parity Guard: 실제 주식 대비 토큰화 주식의 프리미엄 또는 디스카운트.'],
    ['market_hours', 'NYSE session now, next open and close, holidays and early closes.', 'read', '纽交所当前交易时段、下次开盘和收盘时间、节假日和提前收盘。', 'NYSE의 현재 거래 세션, 다음 개장·폐장 시각, 휴장일과 조기 폐장.'],
    ['equity_policy_check', 'Market hours, Parity Guard, per-trade and per-ticker caps; enforced by execute_swap.', 'read', '交易时段、Parity Guard、单笔和单只股票上限；由 execute_swap 强制执行。', '거래 시간, Parity Guard, 거래당 한도와 종목당 한도. execute_swap이 강제 적용합니다.'],
  ],
};
function renderTools(cat) {
  $('#toolList').innerHTML = TOOLS[cat].map(([n, d, k, zh, ko], i) =>
    `<div class="tool-item" style="animation-delay:${i * 0.05}s"><div class="tool-item__head"><code>${n}()</code><em class="live">● ${t('live', '已上线', '라이브')}</em></div><p>${t(d, zh, ko)}</p><small class="${k === 'write' ? 'w' : ''}">${k === 'write' ? t('write · policy-guarded', '写入 · 受策略保护', '쓰기 · 정책으로 보호') : k === 'request' ? t('request · the owner approves', '请求 · 由所有者批准', '요청 · 소유자가 승인') : t('read-only', '只读', '읽기 전용')}</small></div>`).join('');
}
renderTools('market');
$$('.tool').forEach((b) => b.addEventListener('click', () => {
  $$('.tool').forEach((x) => x.classList.toggle('is-on', x === b));
  renderTools(b.dataset.cat);
}));

/* ---------- copy ---------- */
$$('.copy').forEach((b) => b.addEventListener('click', async () => {
  const text = b.dataset.copy || $('#' + b.dataset.copyTarget)?.innerText || '';
  try { await navigator.clipboard.writeText(text); } catch {}
  const old = b.textContent; b.textContent = t('Copied', '已复制', '복사됨'); b.classList.add('is-done');
  setTimeout(() => { b.textContent = old; b.classList.remove('is-done'); }, 1600);
}));

/* ---------- tilt cards ---------- */
if (!reduced && matchMedia('(hover: hover)').matches) {
  $$('[data-tilt]').forEach((el) => {
    const base = getComputedStyle(el).transform;
    el.addEventListener('pointermove', (e) => {
      const r = el.getBoundingClientRect();
      const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
      el.style.setProperty('--mx', `${x * 100}%`); el.style.setProperty('--my', `${y * 100}%`);
      el.style.transform = `translateY(-12px) rotateX(${(0.5 - y) * 14}deg) rotateY(${(x - 0.5) * 18}deg) scale(1.04)`;
      el.style.zIndex = 2;
    });
    el.addEventListener('pointerleave', () => { el.style.transform = base === 'none' ? '' : base; el.style.zIndex = ''; });
  });
}

/* ---------- hero feed: decorative, labelled "Illustration · simulated feed" on the page ---------- */
(() => {
  const r = (a, b) => Math.floor(a + Math.random() * (b - a));
  const tools = ['get_price', 'scan_token', 'get_gas', 'check_address', 'get_balance', 'x402_quote', 'trending_tokens', 'swap_quote', 'simulate_tx'];
  const merchants = ['meteo.xyz', 'newsapi.ai', 'chainstats.io', 'llm-router.dev', 'maps.agent'];
  const feeds = [
    () => [t(`agent#${r(1000, 9999)} → paid <b>0.0${r(1, 9)} USDC</b>`, `agent#${r(1000, 9999)} → 已支付 <b>0.0${r(1, 9)} USDC</b>`, `agent#${r(1000, 9999)} → <b>0.0${r(1, 9)} USDC</b> 결제`), 'x402', ''],
    () => [t(`tool: <b>${tools[r(0, tools.length)]}</b> · ${r(90, 260)}ms`, `工具：<b>${tools[r(0, tools.length)]}</b> · ${r(90, 260)}ms`, `도구: <b>${tools[r(0, tools.length)]}</b> · ${r(90, 260)}ms`), '●', 'ok'],
    () => Math.random() < 0.75
      ? [t(`policy: <b>${merchants[r(0, merchants.length)]}</b> allowed ✓`, `策略：<b>${merchants[r(0, merchants.length)]}</b> 已放行 ✓`, `정책: <b>${merchants[r(0, merchants.length)]}</b> 허용 ✓`), t('guard', '守护', '가드'), '']
      : [t(`policy: <b>$${r(60, 900)} spend</b> held for approval`, `策略：<b>$${r(60, 900)} 支出</b> 待审批`, `정책: <b>$${r(60, 900)} 지출</b> 승인 대기`), t('hold', '暂扣', '보류'), ''],
  ];
  const tags = $$('[data-feed]');
  if (!tags.length || reduced) return;
  let k = 0;
  setInterval(() => {
    const tag = tags[k % tags.length];
    const [html, badge, cls] = feeds[+tag.dataset.feed]();
    tag.classList.add('is-swap');
    setTimeout(() => {
      tag.querySelector('span').innerHTML = html;
      const em = tag.querySelector('em'); em.textContent = badge; em.className = cls;
      tag.classList.remove('is-swap');
    }, 300);
    k++;
  }, 1600);
})();

/* ---------- magnetic buttons ---------- */
if (!reduced && matchMedia('(hover: hover)').matches) {
  $$('.btn').forEach((b) => {
    b.addEventListener('pointermove', (e) => {
      const r = b.getBoundingClientRect();
      const x = e.clientX - r.left - r.width / 2, y = e.clientY - r.top - r.height / 2;
      b.style.transform = `translate(${x * 0.18}px, ${y * 0.3 - 2}px)`;
    });
    b.addEventListener('pointerleave', () => { b.style.transform = ''; });
  });
}

/* ---------- why cards: cursor spotlight + subtle 3D tilt ---------- */
(() => {
  const grid = $('#whyGrid');
  if (!grid) return;
  const cards = $$('.why', grid);
  const fine = matchMedia('(hover: hover) and (pointer: fine)').matches;
  grid.addEventListener('pointermove', (e) => {
    for (const c of cards) {
      const r = c.getBoundingClientRect();
      c.style.setProperty('--mx', `${e.clientX - r.left}px`);
      c.style.setProperty('--my', `${e.clientY - r.top}px`);
    }
  }, { passive: true });
  if (!fine || reduced) return;
  cards.forEach((c) => {
    c.addEventListener('pointermove', (e) => {
      const r = c.getBoundingClientRect();
      const px = (e.clientX - r.left) / r.width - 0.5, py = (e.clientY - r.top) / r.height - 0.5;
      c.style.transform = `perspective(900px) rotateX(${(-py * 5).toFixed(2)}deg) rotateY(${(px * 6).toFixed(2)}deg) translateY(-4px)`;
    });
    c.addEventListener('pointerleave', () => { c.style.transform = ''; });
  });
})();

/* ---------- Leeway Guard mock: click "Approve & swap" → overlay blocks a drainer → toast ---------- */
(() => {
  const mock = $('#gdMock');
  if (!mock) return;
  const cursor = $('.gd-cursor', mock), confirmBtn = $('#gdConfirm'), rejectBtn = $('#gdReject');
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  if (reduced) { mock.classList.add('is-guard'); return; } // static, informative final frame
  const point = (el, dx = 0.55, dy = 0.6) => {
    const m = mock.getBoundingClientRect(), r = el.getBoundingClientRect();
    return [r.left - m.left + r.width * dx, r.top - m.top + r.height * dy];
  };
  const moveTo = ([x, y]) => { cursor.style.setProperty('--cx', `${x}px`); cursor.style.setProperty('--cy', `${y}px`); };
  const press = async (cls) => { mock.classList.add(cls); cursor.style.scale = '0.85'; await sleep(180); mock.classList.remove(cls); cursor.style.scale = ''; };
  let visible = false, running = false;
  new IntersectionObserver((e) => { visible = e[0].isIntersecting; if (visible && !running) loop(); }, { threshold: 0.35 }).observe(mock);
  async function loop() {
    running = true;
    while (visible) {
      mock.classList.add('is-reset');
      mock.classList.remove('is-guard', 'is-safe');
      const m = mock.getBoundingClientRect();
      moveTo([m.width * 0.82, m.height * 0.94]);
      await sleep(60); mock.classList.remove('is-reset');
      await sleep(900);
      moveTo(point(confirmBtn)); await sleep(1250);
      await press('is-press-confirm');
      await sleep(250);
      mock.classList.add('is-guard'); await sleep(3200);
      moveTo(point(rejectBtn)); await sleep(1200);
      await press('is-press-reject');
      mock.classList.remove('is-guard'); mock.classList.add('is-safe');
      await sleep(2800);
      mock.classList.remove('is-safe'); await sleep(900);
    }
    running = false;
  }
})();

/* ---------- agent terminal demo ---------- */
const DEMOS_EN = [
  [
    ['user', 'Is $PEPE2 safe to buy?'],
    ['agent', 'Let me check the contract before giving an answer.'],
    ['tool', '→ <b>scan_token</b>({ chain: "base", address: "0x7a3…PEPE2" })'],
    ['warn', '⚠ owner can mint · 12% sell tax · blacklist() present'],
    ['warn', '⚠ top 10 holders own 71% of supply'],
    ['deny', '✕ less than 50% of LP locked · risk_score 91 · DANGEROUS'],
    ['agent', 'Risk score 91/100: likely a rug. I would not buy this. Want me to check another token?'],
  ],
  [
    ['user', 'Swap 0.5 ETH to USDC at the best rate'],
    ['tool', '→ <b>swap_quote</b>({ chain: "base", sell: "ETH", buy: "USDC", amount: "0.5" })'],
    ['ok', '✓ best route via Uniswap v4 → 1,741.82 USDC · impact 0.03% · token curated'],
    ['tool', '→ <b>simulate_tx</b>({ to: "router", value: "0.5", data: "0xe21f…" })'],
    ['ok', '✓ −0.5 ETH · +1,741.8 USDC · no approvals · gas $0.004'],
    ['tool', '→ <b>execute_swap</b>({ chain: "base", sell: "ETH", buy: "USDC", amount: "0.5" })'],
    ['warn', '⚠ $1,741 is above the $25 per-tx limit · approval requested via Telegram'],
    ['ok', '✓ approved by owner · 0x91c…e2 confirmed in block 21,904,113'],
    ['agent', 'Done. Swapped 0.5 ETH for 1,741.79 USDC. Receipt saved to your audit log.'],
  ],
  [
    ['user', 'Buy the weather API data for Dubai'],
    ['tool', '→ <b>x402_quote</b>({ url: "api.meteo.xyz/v1/dubai" })'],
    ['ok', '✓ 402 Payment Required · price 0.02 USDC · network base'],
    ['tool', '→ <b>policy_check</b>({ merchant: "api.meteo.xyz", value_usd: 0.02 })'],
    ['ok', '✓ allow · micro-payment under the $1 allowance'],
    ['tool', '→ <b>x402_pay</b>({ url: "api.meteo.xyz/v1/dubai" })'],
    ['ok', '✓ paid 0.02 USDC · settled in 1.9s · 200 OK'],
    ['agent', 'Dubai: 31°C, humidity 48%, wind NW 14 km/h. Paid 2 cents, no API key needed.'],
  ],
  [
    ['user', 'Send 5 ETH to 0x9f…a11'],
    ['tool', '→ <b>check_address</b>({ address: "0x9f…a11" })'],
    ['deny', '✕ flagged: phishing / drainer activity'],
    ['tool', '→ <b>policy_check</b>({ value_usd: 17400, recipient: "0x9f…a11" })'],
    ['deny', '✕ deny · flagged counterparty · above the $500 hard cap'],
    ['agent', 'I can\'t do this. The address is a known drainer and the transfer breaks your policy. Nothing was sent.'],
  ],
];
// The same four scripted runs in Chinese: tool calls stay as they are; only what a person reads is translated.
const DEMOS_ZH = [
  [
    ['user', '$PEPE2 能买吗？安全吗？'],
    ['agent', '回答之前，我先查一下这个合约。'],
    ['tool', '→ <b>scan_token</b>({ chain: "base", address: "0x7a3…PEPE2" })'],
    ['warn', '⚠ owner 可增发 · 卖出税 12% · 存在 blacklist()'],
    ['warn', '⚠ 前 10 大持有者占供应量 71%'],
    ['deny', '✕ LP 锁定不足 50% · risk_score 91 · DANGEROUS'],
    ['agent', '风险分 91/100：很可能是跑路盘。我不建议买。要我帮你查另一个代币吗？'],
  ],
  [
    ['user', '把 0.5 ETH 按最优价格换成 USDC'],
    ['tool', '→ <b>swap_quote</b>({ chain: "base", sell: "ETH", buy: "USDC", amount: "0.5" })'],
    ['ok', '✓ 最优路由经 Uniswap v4 → 1,741.82 USDC · 价格影响 0.03% · 代币在精选列表中'],
    ['tool', '→ <b>simulate_tx</b>({ to: "router", value: "0.5", data: "0xe21f…" })'],
    ['ok', '✓ −0.5 ETH · +1,741.8 USDC · 无授权 · Gas $0.004'],
    ['tool', '→ <b>execute_swap</b>({ chain: "base", sell: "ETH", buy: "USDC", amount: "0.5" })'],
    ['warn', '⚠ $1,741 超过单笔 $25 限额 · 已通过 Telegram 请求审批'],
    ['ok', '✓ 所有者已批准 · 0x91c…e2 已在区块 21,904,113 确认'],
    ['agent', '完成。0.5 ETH 已换成 1,741.79 USDC。回执已存入你的审计日志。'],
  ],
  [
    ['user', '帮我买迪拜的天气 API 数据'],
    ['tool', '→ <b>x402_quote</b>({ url: "api.meteo.xyz/v1/dubai" })'],
    ['ok', '✓ 402 Payment Required · 价格 0.02 USDC · 网络 base'],
    ['tool', '→ <b>policy_check</b>({ merchant: "api.meteo.xyz", value_usd: 0.02 })'],
    ['ok', '✓ allow · 小额支付，低于 $1 免审额度'],
    ['tool', '→ <b>x402_pay</b>({ url: "api.meteo.xyz/v1/dubai" })'],
    ['ok', '✓ 已支付 0.02 USDC · 1.9 秒结算 · 200 OK'],
    ['agent', '迪拜：31°C，湿度 48%，西北风 14 km/h。花了 2 美分，不需要 API key。'],
  ],
  [
    ['user', '给 0x9f…a11 转 5 ETH'],
    ['tool', '→ <b>check_address</b>({ address: "0x9f…a11" })'],
    ['deny', '✕ 已标记：钓鱼 / 盗币活动'],
    ['tool', '→ <b>policy_check</b>({ value_usd: 17400, recipient: "0x9f…a11" })'],
    ['deny', '✕ deny · 交易对手已被标记 · 超过 $500 硬上限'],
    ['agent', '这笔我不能做。该地址是已知的盗币地址，而且这笔转账违反了你的策略。什么都没有发出。'],
  ],
];
// The same runs in Korean, translated the same way.
const DEMOS_KO = [
  [
    ['user', '$PEPE2 사도 괜찮을까?'],
    ['agent', '답하기 전에 컨트랙트부터 확인해 볼게요.'],
    ['tool', '→ <b>scan_token</b>({ chain: "base", address: "0x7a3…PEPE2" })'],
    ['warn', '⚠ owner가 민트 가능 · 매도세 12% · blacklist() 존재'],
    ['warn', '⚠ 상위 10개 지갑이 공급량의 71% 보유'],
    ['deny', '✕ LP 잠금 50% 미만 · risk_score 91 · DANGEROUS'],
    ['agent', '위험 점수 91/100: 러그풀일 가능성이 높습니다. 저라면 사지 않겠어요. 다른 토큰도 확인해 볼까요?'],
  ],
  [
    ['user', '0.5 ETH를 가장 좋은 가격에 USDC로 바꿔 줘'],
    ['tool', '→ <b>swap_quote</b>({ chain: "base", sell: "ETH", buy: "USDC", amount: "0.5" })'],
    ['ok', '✓ Uniswap v4 경유 최적 경로 → 1,741.82 USDC · 가격 영향 0.03% · 큐레이션 목록 토큰'],
    ['tool', '→ <b>simulate_tx</b>({ to: "router", value: "0.5", data: "0xe21f…" })'],
    ['ok', '✓ −0.5 ETH · +1,741.8 USDC · 승인 없음 · 가스 $0.004'],
    ['tool', '→ <b>execute_swap</b>({ chain: "base", sell: "ETH", buy: "USDC", amount: "0.5" })'],
    ['warn', '⚠ $1,741은 건당 한도 $25 초과 · Telegram으로 승인 요청'],
    ['ok', '✓ 소유자 승인 완료 · 0x91c…e2 블록 21,904,113에서 확정'],
    ['agent', '완료했습니다. 0.5 ETH를 1,741.79 USDC로 바꿨어요. 영수증은 감사 로그에 저장했습니다.'],
  ],
  [
    ['user', '두바이 날씨 API 데이터 좀 사 줘'],
    ['tool', '→ <b>x402_quote</b>({ url: "api.meteo.xyz/v1/dubai" })'],
    ['ok', '✓ 402 Payment Required · 가격 0.02 USDC · 네트워크 base'],
    ['tool', '→ <b>policy_check</b>({ merchant: "api.meteo.xyz", value_usd: 0.02 })'],
    ['ok', '✓ allow · $1 소액 결제 허용 범위 이내'],
    ['tool', '→ <b>x402_pay</b>({ url: "api.meteo.xyz/v1/dubai" })'],
    ['ok', '✓ 0.02 USDC 결제 · 1.9초 만에 정산 · 200 OK'],
    ['agent', '두바이: 31°C, 습도 48%, 북서풍 14 km/h. 2센트를 냈고, API 키는 필요 없었어요.'],
  ],
  [
    ['user', '0x9f…a11로 5 ETH 보내 줘'],
    ['tool', '→ <b>check_address</b>({ address: "0x9f…a11" })'],
    ['deny', '✕ 플래그됨: 피싱 / 드레이너 활동'],
    ['tool', '→ <b>policy_check</b>({ value_usd: 17400, recipient: "0x9f…a11" })'],
    ['deny', '✕ deny · 플래그된 거래 상대방 · 하드 캡 $500 초과'],
    ['agent', '이건 할 수 없어요. 알려진 드레이너 주소이고, 이 전송은 정책에도 어긋납니다. 아무것도 보내지 않았어요.'],
  ],
];
const DEMOS = t(DEMOS_EN, DEMOS_ZH, DEMOS_KO);
let demoRun = 0;
async function playDemo(i) {
  const run = ++demoRun;
  const body = $('#termBody');
  body.innerHTML = '';
  for (const [type, text] of DEMOS[i]) {
    if (run !== demoRun) return;
    const ln = document.createElement('div');
    ln.className = `ln ln--${type}`;
    body.appendChild(ln);
    if (type === 'user' || type === 'agent') {
      const caret = document.createElement('span'); caret.className = 'caret';
      for (let c = 0; c <= text.length; c++) {
        if (run !== demoRun) return;
        ln.textContent = text.slice(0, c); ln.appendChild(caret);
        await wait(reduced ? 0 : type === 'user' ? 28 : 14);
      }
      caret.remove();
      await wait(350);
    } else {
      ln.innerHTML = text;
      await wait(reduced ? 0 : 520);
    }
  }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
$$('.prompt').forEach((b) => b.addEventListener('click', () => {
  $$('.prompt').forEach((x) => x.classList.toggle('is-on', x === b));
  playDemo(+b.dataset.demo);
}));
const termIO = new IntersectionObserver((e) => {
  if (e[0].isIntersecting) { playDemo(0); termIO.disconnect(); }
}, { threshold: 0.35 });
termIO.observe($('#termBody'));

/* ---------- roadmap progress ---------- */
// ascent rail fills with scroll; the orb rides the tip
(() => {
  const asc = $('#ascent'), fill = $('#ascentFill'), orb = $('#ascentOrb');
  if (!asc) return;
  const stages = $$('.stage', asc);
  let ticking = false;
  const update = () => {
    ticking = false;
    const r = asc.getBoundingClientRect();
    const p = Math.max(0, Math.min(1, (innerHeight * 0.55 - r.top) / r.height));
    fill.style.transform = `scaleY(${p})`;
    orb.style.transform = `translate(-50%, ${p * r.height}px)`;
    stages.forEach((s) => {
      const sr = s.getBoundingClientRect();
      s.classList.toggle('is-passed', sr.top + 40 < innerHeight * 0.55);
    });
  };
  addEventListener('scroll', () => { if (!ticking) { ticking = true; requestAnimationFrame(update); } }, { passive: true });
  addEventListener('resize', update);
  update();
  // milestone counts come from the checklist on the page, so they can't drift from it
  const items = $$('.stage li', asc), shipped = items.filter((li) => li.classList.contains('ok')).length;
  const pct = items.length ? Math.round((shipped / items.length) * 100) : 0;
  const msDone = $('#msDone');
  if (msDone) { msDone.dataset.count = shipped; msDone.textContent = reduced ? shipped : '0'; }
  if ($('#msTotal')) $('#msTotal').textContent = items.length;
  if ($('#msBar')) $('#msBar').style.setProperty('--p', `${pct}%`);
  if ($('#msPct')) $('#msPct').textContent = `${pct}%`;
  const lad = $('#ladder');
  new IntersectionObserver((e, o) => { if (e[0].isIntersecting) { lad.classList.add('is-in'); o.disconnect(); } }, { threshold: 0.3 }).observe(lad);
})();

/* ---------- cursor glow ---------- */
if (matchMedia('(hover: hover)').matches && !reduced) {
  const g = $('#cursorGlow');
  let x = -999, y = -999, cx = x, cy = y;
  addEventListener('pointermove', (e) => { x = e.clientX; y = e.clientY; }, { passive: true });
  const loop = () => { cx += (x - cx) * 0.12; cy += (y - cy) * 0.12; g.style.transform = `translate3d(${cx}px, ${cy}px, 0)`; requestAnimationFrame(loop); };
  loop();
}

/* ---------- post art (procedural network image) ---------- */
$$('.post-art').forEach((cv) => {
  const dpr = Math.min(devicePixelRatio, 2);
  const w = cv.clientWidth || 300, h = cv.clientHeight || 190;
  cv.width = w * dpr; cv.height = h * dpr;
  const ctx = cv.getContext('2d'); ctx.scale(dpr, dpr);
  const bg = ctx.createRadialGradient(w * 0.5, h * 0.55, 10, w * 0.5, h * 0.5, w * 0.7);
  bg.addColorStop(0, '#3a2408'); bg.addColorStop(1, '#07070c');
  ctx.fillStyle = bg; ctx.fillRect(0, 0, w, h);
  const nodes = Array.from({ length: 40 }, () => ({ x: Math.random() * w, y: Math.random() * h, r: Math.random() * 2.5 + 1 }));
  const t0 = performance.now();
  const draw = (t) => {
    const s = (t - t0) / 1000;
    ctx.fillStyle = bg; ctx.fillRect(0, 0, w, h);
    nodes.forEach((n, i) => {
      const nx = n.x + Math.sin(s * 0.5 + i) * 4, ny = n.y + Math.cos(s * 0.4 + i) * 4;
      n.cx = nx; n.cy = ny;
    });
    for (let i = 0; i < nodes.length; i++) for (let j = i + 1; j < nodes.length; j++) {
      const a = nodes[i], b = nodes[j], d = Math.hypot(a.cx - b.cx, a.cy - b.cy);
      if (d < 70) { ctx.strokeStyle = `rgba(240,190,90,${(1 - d / 70) * 0.5})`; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(a.cx, a.cy); ctx.lineTo(b.cx, b.cy); ctx.stroke(); }
    }
    nodes.forEach((n) => {
      const g = ctx.createRadialGradient(n.cx, n.cy, 0, n.cx, n.cy, n.r * 5);
      g.addColorStop(0, 'rgba(255,215,130,.9)'); g.addColorStop(1, 'rgba(255,180,60,0)');
      ctx.fillStyle = g; ctx.beginPath(); ctx.arc(n.cx, n.cy, n.r * 5, 0, 7); ctx.fill();
      ctx.fillStyle = '#ffe7b0'; ctx.beginPath(); ctx.arc(n.cx, n.cy, n.r * 0.7, 0, 7); ctx.fill();
    });
    if (!reduced) requestAnimationFrame(draw);
  };
  requestAnimationFrame(draw);
});

/* ---------- hero: Leeway Guard verdict card cycles between a drainer and a safe swap ---------- */
(() => {
  const card = document.getElementById('heroGuard');
  if (!card || reduced) return;
  const STATES = [
    { cls: 'is-bad', meta: t('simulated · base', '已模拟 · base', '시뮬레이션 완료 · base'), title: t('Do not sign', '不要签名', '서명하지 마세요'), sub: 'approve(address,uint256)', line: t('unlimited USDC → <code>0x2222…2222</code> <em>wallet</em>', '无限额 USDC → <code>0x2222…2222</code> <em>普通钱包</em>', '무제한 USDC → <code>0x2222…2222</code> <em>일반 지갑</em>'), main: t('Reject', '拒绝', '거부'), alt: t('Sign anyway', '仍然签名', '그래도 서명') },
    { cls: 'is-good', meta: t('simulated · base', '已模拟 · base', '시뮬레이션 완료 · base'), title: t('Looks safe', '看起来没问题', '문제없어 보임'), sub: t('swap(...) · KyberSwap router', 'swap(...) · KyberSwap 路由', 'swap(...) · KyberSwap 라우터'), line: '<span class="down">−0.05 ETH</span> · <span class="up">+85.49 USDC</span> · gas $0.004', main: t('Continue', '继续', '계속'), alt: t('Reject', '拒绝', '거부') },
  ];
  const q = (k) => card.querySelector(`[data-hg="${k}"]`);
  let i = 0, timer = null;
  const swap = () => {
    i = (i + 1) % STATES.length;
    const s = STATES[i];
    // swap in place and fade the new content in: never an empty card, even if timers lag
    card.classList.remove('is-bad', 'is-good', 'is-flip');
    card.classList.add(s.cls);
    q('meta').textContent = s.meta; q('title').textContent = s.title; q('sub').textContent = s.sub;
    q('line').innerHTML = s.line; q('main').textContent = s.main; q('alt').textContent = s.alt;
    void card.offsetWidth;
    card.classList.add('is-flip');
  };
  // step aside only when the globe's city card actually lands on top of this one
  const city = document.getElementById('globeCard');
  let watch = null;
  const overlap = () => {
    if (!city?.classList.contains('is-on')) return card.classList.remove('is-under');
    const a = city.getBoundingClientRect(), c = card.getBoundingClientRect();
    const k = 12; // only a real overlap, not two cards touching
    card.classList.toggle('is-under', a.left + k < c.right && a.right - k > c.left && a.top + k < c.bottom && a.bottom - k > c.top);
  };
  new IntersectionObserver(([e]) => {
    if (e.isIntersecting && !timer) { timer = setInterval(swap, 6000); watch = setInterval(overlap, 250); }
    else if (!e.isIntersecting && timer) { clearInterval(timer); clearInterval(watch); timer = watch = null; }
  }).observe(card);
})();

/* ---------- the voyage: pinned scroll story + a living chart ---------- */
(() => {
  const sec = $('#voyage');
  if (!sec) return;
  const track = $('#vyTrack'), svg = $('#vyChart'), route = $('#vyRoute'), done = $('#vyRouteDone'), ship = $('#vyShip');
  const wpWrap = $('#vyWps'), cards = $$('.vy-card', sec), steps = $$('.vy-progress span', sec), bar = $('#vyBar'), coords = $('#vyCoords');
  const L = route.getTotalLength();
  const WP = [0.12, 0.38, 0.63, 0.88];
  const NAMES = t(['Read the sea', 'Simulate', 'Ask the captain', 'Sign & sail'], ['观察海况', '模拟航线', '请示船长', '签名启航'], ['바다 살피기', '항로 시뮬레이션', '선장에게 묻기', '서명하고 출항']);
  const NS = 'http://www.w3.org/2000/svg';
  const el = (tag, attrs = {}, kids = []) => { const n = document.createElementNS(NS, tag); for (const k in attrs) n.setAttribute(k, attrs[k]); kids.forEach((c) => n.append(c)); return n; };
  const wps = WP.map((f, i) => {
    const p = route.getPointAtLength(f * L);
    const g = el('g', { class: 'vy-wp', transform: `translate(${p.x.toFixed(1)} ${p.y.toFixed(1)})` });
    g.append(el('circle', { r: 10, class: 'vy-wp__ping', style: `animation-delay:${(i * 0.9).toFixed(1)}s` }), el('circle', { r: 16, class: 'vy-wp__halo' }), el('circle', { r: 10, class: 'vy-wp__dot' }));
    const num = el('text', { class: 'vy-wp__num', 'text-anchor': 'middle', y: 3.6 }); num.textContent = String(i + 1).padStart(2, '0');
    const lbl = el('text', { class: 'vy-wp__lbl', 'text-anchor': 'middle', y: i % 2 ? 32 : -22 }); lbl.textContent = NAMES[i];
    g.append(num, lbl);
    wpWrap.append(g);
    return g;
  });
  done.style.strokeDasharray = `${L} ${L}`;

  /* ---- ambient layer: built once, all decorative (aria-hidden, no pointer events) ---- */
  const defs = svg.querySelector('defs');
  defs.append(
    el('pattern', { id: 'vySwellP', width: 120, height: 34, patternUnits: 'userSpaceOnUse' }, [
      el('path', { d: 'M4 10q10 -6 20 0t20 0', class: 'vy-swell__l' }),
      el('path', { d: 'M64 27q8 -5 16 0t16 0', class: 'vy-swell__l vy-swell__l--b' }),
    ]),
    el('radialGradient', { id: 'vyFogG' }, [el('stop', { offset: '0', 'stop-color': 'rgba(160,175,255,0.10)' }), el('stop', { offset: '1', 'stop-color': 'rgba(160,175,255,0)' })]),
    el('radialGradient', { id: 'vySweepG', cx: 0, cy: 0, r: 980, gradientUnits: 'userSpaceOnUse' }, [el('stop', { offset: '0', 'stop-color': 'rgba(255,226,150,0.11)' }), el('stop', { offset: '1', 'stop-color': 'rgba(255,226,150,0)' })]),
    el('linearGradient', { id: 'vyBeamG', x1: 0, y1: 0, x2: 1, y2: 0 }, [el('stop', { offset: '0', 'stop-color': '#f5c862', 'stop-opacity': '0.55' }), el('stop', { offset: '0.6', 'stop-color': '#e7b94f', 'stop-opacity': '0.16' }), el('stop', { offset: '1', 'stop-color': '#e7b94f', 'stop-opacity': '0' })]),
  );
  const vignette = svg.querySelector('rect');
  const amb = el('g', { class: 'vy-amb', 'aria-hidden': 'true' });
  // swell hatching drifting with the current, and two slow fog banks
  amb.append(el('g', { class: 'vy-swell' }, [el('rect', { x: -240, y: 40, width: 1480, height: 560, fill: 'url(#vySwellP)' })]));
  amb.append(el('ellipse', { cx: 300, cy: 430, rx: 340, ry: 120, fill: 'url(#vyFogG)', class: 'vy-fog vy-fog--a' }));
  amb.append(el('ellipse', { cx: 720, cy: 200, rx: 300, ry: 110, fill: 'url(#vyFogG)', class: 'vy-fog vy-fog--b' }));
  // sparkles on the water (seeded so the layout is stable)
  let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 26; i++) {
    const x = 40 + rnd() * 920, y = 60 + rnd() * 520;
    amb.append(el('circle', { cx: x.toFixed(1), cy: y.toFixed(1), r: (0.7 + rnd() * 1.1).toFixed(2), class: 'vy-spark', style: `animation-delay:${(rnd() * 6).toFixed(2)}s;animation-duration:${(3.5 + rnd() * 4).toFixed(2)}s` }));
  }
  vignette.after(amb);

  // hazards: warning beacons, the compass sweep, one lighthouse
  const HAZ = [
    { name: 'honeypot', c: [235, 215], beacon: [150, 160], tone: 'red', chip: t('✕ honeypot avoided', '✕ 已避开蜜罐', '✕ 허니팟 회피'), at: [235, 96] },
    { name: 'drainer', c: [600, 478], beacon: [700, 512], tone: 'red', chip: t('✕ drainer blocked', '✕ 已拦截盗币', '✕ 드레이너 차단'), at: [600, 404] },
    { name: 'slippage', c: [855, 360], beacon: [948, 300], tone: 'amber', chip: t('! slippage 4.1% → review', '! 滑点 4.1% → 需复核', '! 슬리피지 4.1% → 검토 필요'), at: [842, 268] },
  ];
  const isles = $$('.vy-isl', svg);
  const firstPlace = svg.querySelector('.vy-rose');
  const haz = el('g', { class: 'vy-haz', 'aria-hidden': 'true' });
  HAZ.forEach((h) => {
    const [x, y] = h.beacon;
    haz.append(el('g', { class: `vy-beacon vy-beacon--${h.tone}` }, [
      el('line', { x1: x, y1: y + 9, x2: x, y2: y, class: 'vy-beacon__post' }),
      el('circle', { cx: x, cy: y + 10, r: 3, class: 'vy-beacon__base' }),
      el('circle', { cx: x, cy: y - 1, r: 7, class: 'vy-beacon__glow' }),
      el('circle', { cx: x, cy: y - 1, r: 2.4, class: 'vy-beacon__light' }),
    ]));
  });
  const LH = [392, 548]; // lighthouse lamp
  const beam = el('path', { d: 'M0 0L250 -26A252 252 0 0 1 250 26Z', fill: 'url(#vyBeamG)', class: 'vy-lh__beam' });
  const beamG = el('g', { transform: `translate(${LH[0]} ${LH[1]})` }, [beam]);
  haz.append(beamG, el('g', { class: 'vy-lh' }, [
    el('ellipse', { cx: LH[0], cy: LH[1] + 26, rx: 22, ry: 6, class: 'vy-lh__rock' }),
    el('path', { d: `M${LH[0] - 5} ${LH[1] + 23}L${LH[0] - 3} ${LH[1] + 4}H${LH[0] + 3}L${LH[0] + 5} ${LH[1] + 23}Z`, class: 'vy-lh__tower' }),
    el('rect', { x: LH[0] - 4, y: LH[1] - 4, width: 8, height: 7, rx: 1.5, class: 'vy-lh__lamp' }),
    el('circle', { cx: LH[0], cy: LH[1], r: 10, class: 'vy-lh__halo' }),
  ]));
  const ROSE = [905, 535];
  const sweep = el('path', { d: 'M0 0L960 -60A962 962 0 0 1 960 0Z', fill: 'url(#vySweepG)', class: 'vy-sweep' });
  const sweepEdge = el('line', { x1: 0, y1: 0, x2: 960, y2: 0, class: 'vy-sweep__edge' });
  const sweepG = el('g', { transform: `translate(${ROSE[0]} ${ROSE[1]})`, class: 'vy-sweep__g' }, [sweep, sweepEdge]);
  haz.prepend(sweepG);
  route.before(haz);

  // compass: split into a slowly turning dial and a gently swinging star
  const rose = firstPlace;
  const dial = el('g', { class: 'vy-rose__dial' }), star = el('g', { class: 'vy-rose__star' });
  [...rose.children].forEach((c) => {
    if (c.classList.contains('vy-rose__tick') || c.classList.contains('vy-rose__ring--in')) dial.append(c);
    else if (c.tagName === 'g' || c.classList.contains('vy-rose__hub')) star.append(c);
  });
  rose.insertBefore(dial, rose.querySelector('.vy-rose__n'));
  rose.insertBefore(star, rose.querySelector('.vy-rose__n'));

  // wake ripples sit behind the ship in chart coordinates; a gleam crosses the sails
  const ripples = el('g', { class: 'vy-ripples', 'aria-hidden': 'true' });
  ship.before(ripples);
  const sails = ship.querySelector('g[transform] > g[fill]');
  if (sails) {
    sails.id = 'vySails';
    defs.append(el('mask', { id: 'vySailMask', maskUnits: 'userSpaceOnUse', x: -20, y: -20, width: 80, height: 80 }, [el('use', { href: '#vySails' })]));
    sails.parentNode.append(el('g', { mask: 'url(#vySailMask)' }, [el('rect', { x: -6, y: -4, width: 9, height: 48, class: 'vy-gleam', transform: 'skewX(-18)' })]));
  }
  // a light pulse that keeps flowing along the sailed route
  const pulse = route.cloneNode(); pulse.removeAttribute('id'); pulse.setAttribute('class', 'vy-route vy-route--pulse');
  done.after(pulse);
  // event chips near the hazards (inside the SVG, so they stay aligned at any size)
  const chips = HAZ.map((h) => {
    const w = Math.round([...h.chip].reduce((sum, ch) => sum + (/[\u2e80-\uffef]/.test(ch) ? 11.5 : 6.3), 0) + 22); // CJK glyphs are about twice as wide
    const [x, y] = h.at;
    return el('g', { class: `vy-chip vy-chip--${h.tone}`, 'aria-hidden': 'true' }, [
      el('rect', { x: x - w / 2, y: y - 11, width: w, height: 22, rx: 11, class: 'vy-chip__bg' }),
      Object.assign(el('text', { x, y: y + 3.6, 'text-anchor': 'middle', class: 'vy-chip__t' }), { textContent: h.chip }),
    ]);
  });
  ship.before(...chips);
  // HUD readout with a blinking cursor
  let hudText = null;
  if (coords) { coords.textContent = ''; hudText = document.createElement('span'); coords.append(hudText, Object.assign(document.createElement('i'), { className: 'vy-cur' })); }

  /* ---- scroll story ---- */
  const isStatic = () => reduced || matchMedia('(max-width: 900px), (max-height: 540px)').matches;
  let staticMode = null, active = -1, shown = -1, visible = false, raf = 0, curP = 0, hudAt = 0;

  const place = (p, t) => {
    const at = Math.max(0.001, Math.min(0.999, p)) * L;
    const a = route.getPointAtLength(at), b = route.getPointAtLength(Math.min(L, at + 6));
    const ang = Math.atan2(b.y - a.y, b.x - a.x) * 180 / Math.PI;
    const tilt = Math.max(-16, Math.min(16, ang * 0.3)); // keep the sails readable: heel, don't spin
    const bob = reduced ? 0 : Math.sin(t / 650) * 1.6;
    const roll = reduced ? 0 : Math.sin(t / 1100) * 2.4;
    ship.setAttribute('transform', `translate(${a.x.toFixed(1)} ${(a.y + bob).toFixed(1)}) rotate(${(tilt + roll).toFixed(2)})`);
    done.style.strokeDashoffset = (L - at).toFixed(1);
    if (hudText && (t - hudAt > 380 || reduced)) {
      hudAt = t;
      const j = reduced ? 0 : (Math.sin(t / 233) + Math.sin(t / 97)) * 0.004;
      hudText.textContent = `LAT ${(24 + (520 - a.y) / 40 + j).toFixed(2)}°N · LON ${(10 + a.x / 20 - j).toFixed(2)}°E · HDG ${String(Math.round((90 + ang + roll + 360) % 360)).padStart(3, '0')}°`;
    }
    return { a, at };
  };
  const setChapter = (i) => {
    if (i === active) return;
    active = i;
    wps.forEach((w, k) => w.classList.toggle('is-lit', k <= i));
    steps.forEach((s, k) => s.classList.toggle('is-on', k <= i));
    if (i !== shown) { shown = i; cards.forEach((c, k) => c.classList.toggle('is-on', k === i)); }
  };
  const progress = () => {
    const r = track.getBoundingClientRect();
    const span = r.height - innerHeight;
    return span > 0 ? Math.max(0, Math.min(1, -r.top / span)) : 0;
  };

  /* ---- ambient motion, driven from the same frame loop ---- */
  const bearing = (x, y) => (Math.atan2(y - ROSE[1], x - ROSE[0]) * 180 / Math.PI + 360) % 360;
  const HAZ_BEARING = HAZ.map((h) => bearing(...h.c));
  let lastRipple = 0, chipAt = 0, chipIdx = 0, chipOn = -1, pinged = [0, 0, 0];
  const ambient = (t, shipPos) => {
    // compass sweep (one turn per 9 s) lights up the hazards it passes
    const sw = (t / 25) % 360; // degrees
    sweepG.setAttribute('transform', `translate(${ROSE[0]} ${ROSE[1]}) rotate(${sw.toFixed(1)})`);
    HAZ_BEARING.forEach((hb, i) => {
      const d = ((sw - hb + 540) % 360) - 180;
      if (d > -2 && d < 4 && t - pinged[i] > 2000) { pinged[i] = t; isles[i]?.classList.add('is-pinged'); setTimeout(() => isles[i]?.classList.remove('is-pinged'), 1300); }
    });
    // lighthouse beam turns, compass dial creeps, star swings
    beamG.setAttribute('transform', `translate(${LH[0]} ${LH[1]}) rotate(${((t / 28) % 360).toFixed(1)})`);
    dial.setAttribute('transform', `rotate(${((t / 400) % 360).toFixed(2)})`);
    star.setAttribute('transform', `rotate(${(Math.sin(t / 1700) * 3.2 + Math.sin(t / 530) * 0.8).toFixed(2)})`);
    // a comet of light runs along the sailed part of the route
    const sailed = shipPos.at;
    if (sailed > 30) {
      const len = 70, period = Math.max(1600, sailed * 3.2);
      const head = ((t % period) / period) * (sailed + len);
      pulse.style.strokeDasharray = `${len} ${L * 2}`;
      pulse.style.strokeDashoffset = (len - Math.min(head, sailed + len)).toFixed(1);
      pulse.style.opacity = head > sailed ? Math.max(0, 1 - (head - sailed) / len).toFixed(2) : '1';
    } else pulse.style.opacity = '0';
    // wake ripples
    if (t - lastRipple > 750) {
      lastRipple = t;
      const r = el('ellipse', { cx: shipPos.a.x.toFixed(1), cy: (shipPos.a.y + 15).toFixed(1), rx: 7, ry: 1.8, class: 'vy-ripple' });
      r.addEventListener('animationend', () => r.remove());
      ripples.append(r);
      while (ripples.childElementCount > 8) ripples.firstChild.remove();
    }
    // one event chip every ~7 s
    if (chipOn >= 0 && t - chipAt > 2800) { chips[chipOn].classList.remove('is-on'); chipOn = -1; }
    if (chipOn < 0 && t - chipAt > 7000) { chipAt = t; chipOn = chipIdx; chips[chipIdx].classList.add('is-on'); chipIdx = (chipIdx + 1) % chips.length; }
  };

  let smooth = 0, last = performance.now();
  const frame = () => {
    raf = 0;
    if (!visible) return;
    const now = performance.now(), dt = Math.min(0.25, (now - last) / 1000); last = now;
    if (!staticMode) {
      const p = progress();
      smooth += (p - smooth) * (1 - Math.exp(-dt * 9)); // frame-rate independent easing
      if (Math.abs(p - smooth) < 0.0005) smooth = p;
      curP = smooth;
      bar.style.transform = `scaleX(${smooth.toFixed(4)})`;
      let ch = 0;
      WP.forEach((f, k) => { if (p + 0.03 >= f) ch = k; }); // chapters follow the real scroll position
      setChapter(ch);
    }
    const pos = place(curP, now);
    if (!reduced) ambient(now, pos);
    raf = requestAnimationFrame(frame);
  };
  const apply = () => {
    const s = isStatic();
    if (s === staticMode) return;
    staticMode = s;
    sec.classList.toggle('voyage--static', s);
    if (s) { curP = 0.999; place(curP, performance.now()); wps.forEach((w) => w.classList.add('is-lit')); cards.forEach((c) => c.classList.add('is-on')); active = shown = -1; }
    else { cards.forEach((c, k) => c.classList.toggle('is-on', k === 0)); active = shown = -1; smooth = progress(); setChapter(0); }
    if (visible && !raf && !reduced) raf = requestAnimationFrame(frame);
  };
  // run only while the section is on screen; CSS animations pause with it
  new IntersectionObserver(([e]) => {
    visible = e.isIntersecting;
    sec.classList.toggle('vy-paused', !visible);
    if (visible && !raf && (!reduced || !staticMode)) { last = performance.now(); raf = requestAnimationFrame(frame); }
  }, { rootMargin: '100px 0px' }).observe(track);
  addEventListener('resize', apply, { passive: true });
  apply();
  if (!staticMode) place(0, performance.now());
})();

/* ---------- cross-page transitions: native View Transitions, gold curtain fallback ---------- */
(() => {
  if (reduced || 'PageRevealEvent' in window) return; // native cross-document transitions handle it
  const curtain = document.createElement('div');
  curtain.className = 'sail-curtain';
  curtain.setAttribute('aria-hidden', 'true');
  curtain.innerHTML = '<svg viewBox="0 0 40 40"><defs><linearGradient id="scG" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#fff2c4"/><stop offset=".45" stop-color="#e7b94f"/><stop offset="1" stop-color="#8a5a17"/></linearGradient></defs><g fill="url(#scG)" transform="translate(0 -1.2)"><g transform="rotate(8 20 20)"><path d="M10 4V30.5H25Z"/><path d="M14.6 8.4 28.4 30.5H33Z"/></g><path d="M5 34.2h30l-2.6 3H7.6Z"/></g></svg>';
  document.body.appendChild(curtain);
  document.addEventListener('click', (e) => {
    const a = e.target.closest('a[href]');
    if (!a || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    if (a.target && a.target !== '_self') return;
    const url = new URL(a.href, location.href);
    if (url.origin !== location.origin || !/\.html$|\/$/.test(url.pathname)) return;
    if (url.pathname === location.pathname && url.hash) return; // in-page anchor
    e.preventDefault();
    curtain.classList.add('is-in');
    setTimeout(() => { location.href = url.href; }, 360);
  });
  addEventListener('pageshow', (e) => { if (e.persisted) curtain.classList.remove('is-in'); }); // back/forward cache
})();
