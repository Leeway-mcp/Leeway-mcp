// Renders the MCP Apps cards (LEEWAY_MCP_APPS=preview) to PNG for docs/design/mcp-apps-cards.md, the way a host shows
// them: each card's static HTML in a sandboxed iframe (allow-scripts only, opaque origin), a host page that answers
// ui/initialize with a theme, sends the tool result, and sizes the frame from ui/notifications/size-changed. The card
// data is a fixed example (no server state is read), so the pictures are reproducible.
//
// Needs a local Chrome (CHROME_PATH, or the usual install paths); nothing is downloaded and no DevTools connection is
// used: Chrome's own headless command line renders each page twice, once with --dump-dom to read the card's height
// (from ui/notifications/size-changed), then with --screenshot at that height. Output: docs/design/img/mcp-apps-*.png.
//   node scripts/render-mcp-apps-shots.mjs
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.resolve(HERE, '../../docs/design/img');
const chrome = [process.env.CHROME_PATH, 'C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', '/usr/bin/google-chrome', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find((p) => p && fs.existsSync(p));
if (!chrome) { console.error('Chrome not found (set CHROME_PATH)'); process.exit(2); }

// the cards import the server modules: keep their state in a scratch folder
process.env.LEEWAY_CONFIG = 'none';
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-shots-'));
for (const k of ['LEEWAY_LEDGER', 'LEEWAY_LEDGER_LOG', 'LEEWAY_GRANTS', 'LEEWAY_SESSIONS', 'LEEWAY_APPROVALS', 'LEEWAY_INTENTS']) process.env[k] = path.join(scratch, k.toLowerCase());
const { cardHtml, CARD_META_KEY } = await import('../src/card.js');
const { budgetHtml, BUDGET_META_KEY } = await import('../src/budgetcard.js');

const NOW = Date.now();
const t = (min) => new Date(NOW + min * 60_000).toISOString();
const ID = '3D5B8AEDC9A1F22A';
const pending = {
  v: 1, type: 'approval', id: ID, status: 'pending', used: false, action: 'x402 payment', summary: 'Pay 0.06 USDC to api.data-vendor.example for /v1/reports/eu-energy', chain: 'base',
  value_usd: 0.06, counterparty: 'api.data-vendor.example', out: [{ amount: '0.06', symbol: 'USDC', value_usd: 0.06 }], in: [{ amount: '1', symbol: 'report (HTTP 200)', value_usd: null }], allowances: [],
  risk: 'low: merchant paid 4 times before, same price', warnings: [], onchain: null, more: { out: 0, in: 0, allowances: 0, warnings: 0, reasons: 0 },
  reasons: ['above the micro-allowance ($0.01)'], agent: null, created_at: t(-1), expires_at: t(14), use_by: null, decided_by: null, quorum: null, sessions: null, notified: ['telegram'],
  decide: { tg_url: null, page: { url: `https://leeway.owner.example/decide?t=${'a'.repeat(40)}.${'b'.repeat(43)}`, expires_at: t(14) } },
  refresh: { tool: 'approval_status', arguments: { approval_id: ID } },
  budget: { remaining_usd: 47.62, limit_usd: 50, spent_usd: 2.38 },
  session_offer: { merchant: 'api.data-vendor.example', budget_usd: 0.23, per_payment_usd: 0.08, max_payments: 4, hours: 8, trust: 'verified', approvals: 4, command: 'npx -y leeway-mcp session start --merchant api.data-vendor.example --budget 0.23 --per-payment 0.08 --max-payments 4 --hours 8', covers_this: true },
};
const { decide: _d, session_offer: _o, ...decidedBase } = pending;
const used = { ...decidedBase, status: 'used', used: true, decided_by: 'owner-key (passphrase)', use_by: t(10), refresh: null };
const denied = { ...decidedBase, status: 'denied', decided_by: 'telegram:owner', refresh: null, value_usd: 240, action: 'Transaction', summary: 'Send 240 USDC to 0x7a3f…91c2 (new recipient)', counterparty: '0x7a3f00000000000000000000000000000000091c2', out: [{ amount: '240', symbol: 'USDC', value_usd: 240 }], in: [], risk: 'new recipient, above the per-transaction limit', reasons: ['above the per-transaction limit ($25)', 'recipient never paid before'] };
const budget = {
  v: 1, type: 'budget', source: 'my_budget', agent: null, day: new Date(NOW).toISOString().slice(0, 10),
  today: { spent_usd: 12.4, limit_usd: 50, remaining_usd: 37.6 }, treasury: null, effective_remaining_usd: 37.6, per_tx_usd: 25, hard_cap_usd: 500, micro_usd: 0.01,
  hour: { tx: 7, max_tx: 30, micro: 4, max_micro: 60 },
  sessions: [
    { id: 'S9AD302E0C4222084', merchants: ['api.data-vendor.example'], more_merchants: 0, total_usd: 0.5, remaining_usd: 0.32, per_payment_usd: 0.08, payments: 3, payments_left: 2, max_payments: 5, expires_at: t(312) },
    { id: 'S41C07B2A9E6D1F03', merchants: ['search.example-api.io', 'geo.example-api.io'], more_merchants: 0, total_usd: 2, remaining_usd: 1.86, per_payment_usd: 0.05, payments: 4, payments_left: null, max_payments: null, expires_at: t(95) },
  ],
  sessions_more: 0, ended: null,
  recent: [
    { seq: 128, at: t(-4), usd: 0.06, counterparty: 'api.data-vendor.example', memo: 'x402 report', via: 'session' },
    { seq: 127, at: t(-22), usd: 0.05, counterparty: 'search.example-api.io', memo: 'x402 query', via: 'session' },
    { seq: 125, at: t(-61), usd: 12, counterparty: '0x1212…1212', memo: 'invoice 0042', via: 'owner' },
    { seq: 121, at: t(-140), usd: 0.01, counterparty: 'geo.example-api.io', memo: 'x402 lookup', via: 'policy' },
  ],
  ledger: { ok: true, chain_ok: true, rewound: false, entries: 128, head: '908766d8efa2' },
};

const shots = [
  ['mcp-apps-approval-offer-dark', cardHtml(), CARD_META_KEY, pending, 'dark'],
  ['mcp-apps-approval-offer-light', cardHtml(), CARD_META_KEY, pending, 'light'],
  ['mcp-apps-approval-used-dark', cardHtml(), CARD_META_KEY, used, 'dark'],
  ['mcp-apps-approval-denied-light', cardHtml(), CARD_META_KEY, denied, 'light'],
  ['mcp-apps-budget-dark', budgetHtml(), BUDGET_META_KEY, budget, 'dark'],
  ['mcp-apps-budget-light', budgetHtml(), BUDGET_META_KEY, budget, 'light'],
];

// The host page: a neutral chat column, the card in a sandboxed frame (allow-scripts only), the host side of the MCP
// Apps messages. When the card reports its size the frame takes that height and the page writes it into the DOM.
const hostPage = (html, key, model, theme) => `<!doctype html><html><head><meta charset="utf-8"><style>
html,body{margin:0;background:${theme === 'light' ? '#ffffff' : '#1e1e22'}}
.col{width:640px;padding:24px}
iframe{display:block;width:100%;border:0;height:120px;background:transparent}
</style></head><body><div class="col"><iframe id="f" sandbox="allow-scripts"></iframe></div><div id="h"></div><script>
const f = document.getElementById('f');
let sent = false;
const model = ${JSON.stringify(model).replace(/</g, '\\u003c')};
window.addEventListener('message', (ev) => {
  if (ev.source !== f.contentWindow) return;
  const m = ev.data;
  if (m && m.method === 'ui/initialize') f.contentWindow.postMessage({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: '2026-01-26', hostInfo: { name: 'sim-host', version: '1' }, hostCapabilities: { serverTools: {}, openLinks: {} }, hostContext: { theme: ${JSON.stringify(theme)}, displayMode: 'inline' } } }, '*');
  if (m && m.method === 'ui/notifications/initialized') sent = true, f.contentWindow.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { content: [{ type: 'text', text: '{}' }], _meta: { ${JSON.stringify(key)}: model } } }, '*');
  if (m && m.method === 'ui/notifications/size-changed' && sent) { f.style.height = Math.ceil(m.params.height) + 'px'; document.getElementById('h').textContent = 'H=' + Math.ceil(m.params.height); }
});
f.srcdoc = ${JSON.stringify(html).replace(/</g, '\\u003c')};
</script></body></html>`;

fs.mkdirSync(OUT, { recursive: true });
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-shots-pages-'));
const profile = path.join(work, 'profile');
const run = (args) => spawnSync(chrome, ['--headless', '--no-sandbox', '--disable-gpu', '--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-background-networking', '--disable-sync', '--disable-component-update', '--hide-scrollbars', `--user-data-dir=${profile}`, '--disable-site-isolation-trials', '--disable-features=IsolateOrigins,site-per-process', '--virtual-time-budget=8000', ...args], { encoding: 'utf8', timeout: 120_000, maxBuffer: 64 << 20 });
try {
  for (const [name, html, key, model, theme] of shots.filter((x) => !process.env.SHOTS || process.env.SHOTS.split(',').includes(x[0]))) {
    const page = path.join(work, `${name}.html`);
    fs.writeFileSync(page, hostPage(html, key, model, theme));
    const url = pathToFileURL(page).href;
    const dom = run(['--window-size=688,1600', '--dump-dom', url]);
    const h = Number(/H=(\d+)/.exec(dom.stdout ?? '')?.[1]);
    if (!(h > 0)) { console.error(`${name}: the card reported no size (${(dom.stderr ?? '').slice(0, 300)})`); process.exitCode = 1; continue; }
    const file = path.join(OUT, `${name}.png`);
    const shot = run([`--window-size=688,${h + 48}`, '--force-device-scale-factor=2', `--screenshot=${file}`, url]);
    if (shot.status !== 0 || !fs.existsSync(file)) { console.error(`${name}: screenshot failed (${(shot.stderr ?? '').slice(0, 300)})`); process.exitCode = 1; continue; }
    console.log(`wrote ${path.relative(process.cwd(), file)} (card ${h}px high)`);
  }
} finally {
  try { fs.rmSync(work, { recursive: true, force: true }); fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* best effort */ }
}
