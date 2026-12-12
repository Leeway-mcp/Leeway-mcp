// docs/APPROVAL_PATTERN.md ("How many prompts should you get?", TASKS 4.5), offline, reads files only (no module that
// loads settings or state is imported): every relative link in it and in docs/APPROVAL_CHANNELS.md resolves (file and
// #heading), README and APPROVAL_CHANNELS.md link to it, the numbers it quotes match the code and the templates
// (init's session defaults, the micro-allowance default, the x402-agent session and prices, mcp-budget's allowance),
// and it never says what the honest-marketing rules forbid.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8');
const PAGE = path.join(root, 'docs', 'APPROVAL_PATTERN.md');
const page = fs.readFileSync(PAGE, 'utf8');

/* ---------- links ---------- */
// GitHub's heading anchors (as test/tutorials.js computes them)
const slug = (h) => h.trim().toLowerCase().replace(/<[^>]+>/g, '').replace(/[^\p{L}\p{N}\s_-]/gu, '').replace(/\s/g, '-');
const anchorsOf = (f) => {
  const seen = new Map();
  return new Set(fs.readFileSync(f, 'utf8').replace(/```[\s\S]*?```/g, '').split(/\r?\n/).filter((l) => /^#{1,6} /.test(l)).map((l) => {
    const s = slug(l.replace(/^#+ /, '').replace(/`/g, ''));
    const n = seen.get(s) ?? 0; seen.set(s, n + 1);
    return n ? `${s}-${n}` : s;
  }));
};
for (const f of [PAGE, path.join(root, 'docs', 'APPROVAL_CHANNELS.md')]) {
  const md = fs.readFileSync(f, 'utf8').replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
  let n = 0;
  for (const m of md.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
    const href = m[1];
    if (/^(https?:|mailto:)/.test(href)) continue;
    n++;
    const [p, anchor] = href.split('#');
    const target = p ? path.resolve(path.dirname(f), decodeURIComponent(p)) : f;
    const exists = fs.existsSync(target);
    const ok = exists && (!anchor || !target.endsWith('.md') || anchorsOf(target).has(anchor));
    check(`${path.basename(f)} → ${href} resolves`, ok, exists ? `no heading #${anchor}` : 'no such file');
  }
  check(`${path.basename(f)} has relative links to check`, n > 0);
}
check('README links the page', read('README.md').includes('](docs/APPROVAL_PATTERN.md)'));
check('docs/APPROVAL_CHANNELS.md links the page', read('docs', 'APPROVAL_CHANNELS.md').includes('](APPROVAL_PATTERN.md)'));

/* ---------- the numbers it quotes ---------- */
const init = read('server', 'src', 'init.js');
const d = init.match(/SESSION_DEFAULTS = \{ budgetUsd: ([\d.]+), perPaymentUsd: ([\d.]+), maxPayments: (\d+), hours: (\d+) \}/);
check('init\'s session defaults are the ones quoted ($1, $0.10, 10 payments, 8 hours)', d && Number(d[1]) === 1 && Number(d[2]) === 0.1 && Number(d[3]) === 10 && Number(d[4]) === 8 && page.includes('$1 in total, $0.10 per payment, 10 payments, 8 hours'), d?.slice(1).join(', '));
check('init offers it at step 6 of 7', /6\/7 Approve once/.test(init) && page.includes('step 6 of 7'));
const micro = read('server', 'src', 'policy.js').match(/microAllowanceUsd: usd\('LEEWAY_MICRO_ALLOWANCE_USD', ([\d.]+)\)/);
check('the micro-allowance default quoted (1) is the code\'s', micro?.[1] === '1' && page.includes('`LEEWAY_MICRO_ALLOWANCE_USD`, default `1`'), micro?.[1]);
const agent = read('server', 'templates', 'x402-agent', 'agent.ts');
const s = agent.match(/const SESSION = \{ budget: '([\d.]+)', perPayment: '([\d.]+)', hours: '(\d+)', maxPayments: '(\d+)' \}/);
check('x402-agent: the session quoted is the template\'s ($0.50, $0.10 per payment, 5 payments, 1 hour)', s && s[1] === '0.50' && s[2] === '0.10' && s[3] === '1' && s[4] === '5' && page.includes('$0.50 in total, $0.10 per payment, 5 payments, 1 hour'), s?.slice(1).join(', '));
const merchant = read('server', 'templates', 'x402-agent', 'merchant.ts');
const prices = Object.fromEntries([...merchant.matchAll(/'\/(\w+)': \[([\d.]+),/g)].map((m) => [m[1], Number(m[2])]));
check('x402-agent: the prices quoted are the stub\'s (0.02, 0.03, 0.05 covered; 0.40 above the cap)', prices.forecast === 0.02 && prices.tides === 0.03 && prices.air === 0.05 && prices.report === 0.4 && page.includes('($0.02, $0.03, $0.05)') && page.includes('the $0.40 report'), JSON.stringify(prices));
check('x402-agent: three covered and one above the per-payment cap, so four payments and two owner decisions', [prices.forecast, prices.tides, prices.air].every((p) => p <= Number(s?.[2])) && prices.report > Number(s?.[2]) && page.includes('four payments and two owner decisions'));
const budget = JSON.parse(read('server', 'templates', 'mcp-budget', '_mcp.json'));
const entry = Object.values(budget.mcpServers ?? {})[0] ?? {};
check('mcp-budget: the micro-allowance is 0, as quoted', entry.env?.LEEWAY_MICRO_ALLOWANCE_USD === '0' && /micro-allowance is `0`/.test(page), JSON.stringify(entry.env?.LEEWAY_MICRO_ALLOWANCE_USD));
check('session suggest: three approvals in 14 days, as quoted', /at least three times in the last 14 days/.test(read('docs', 'tutorials', 'approve-once.md')) && page.includes('at least three times in the last 14 days'));

/* ---------- honest wording ---------- */
const forbidden = [/no approvals? needed/i, /fully autonomous/i, /safe autonomous/i, /\baudited\b/i, /\bguarantee/i, /\bAPY\b|\byield\b|\brewards?\b/i];
const hits = forbidden.filter((re) => re.test(page)).map(String);
check('no forbidden claim ("no approvals needed", "fully autonomous", "safe autonomous", audited, guarantees, yield)', hits.length === 0, hits.join(', '));
check('says what a session never covers, and that approvals stay on', /A session never covers/.test(page) && /nothing on this page turns approvals off/.test(page));

console.log(failed ? `\n${failed} of ${passed + failed} approval pattern check(s) FAILED` : `\nall ${passed} approval pattern checks passed`);
process.exitCode = failed ? 1 : 0;
