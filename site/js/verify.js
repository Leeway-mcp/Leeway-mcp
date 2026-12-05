// Leeway Verified browser verifier (site/verify.html). Static: the statement never leaves the page. Verification is the
// same code the CLI runs (verified-core.js, generated from server/src/verified-core.js), with WebCrypto for Ed25519 and
// SHA-256. The on-chain check sends read-only eth_call requests to a public RPC of the statement's chain, only when the
// box is ticked and the owner disclosed the permission.
import { verifyStatement, webCryptoAdapters, PUBLIC_RPC, SP_CHAIN_IDS, formatUnits } from './verified-core.js';

const $ = (id) => document.getElementById(id);
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (k === 'class') n.className = v; else n.setAttribute(k, v);
  for (const k of kids) if (k != null) n.append(k instanceof Node ? k : String(k));
  return n;
};
const status = (msg, bad = false) => { const s = $('status'); s.textContent = msg; s.className = bad ? 'vf-status vf-status--bad' : 'vf-status'; };

function rpcFor(url) {
  const ALLOWED = new Set(['eth_chainId', 'eth_getCode', 'eth_call', 'eth_getBlockByNumber']);
  let id = 0;
  return async (method, params) => {
    if (!ALLOWED.has(method)) throw new Error(`${method} is not used by the verifier`);
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }), referrerPolicy: 'no-referrer', credentials: 'omit' });
    const j = await r.json();
    if (j.error) throw new Error(`RPC error ${j.error.code}: ${j.error.message}`);
    return j.result;
  };
}

const readFile = (input) => new Promise((ok, bad) => {
  const f = input.files?.[0];
  if (!f) return ok(null);
  if (f.size > 4 * 1024 * 1024) return bad(new Error(`${f.name} is larger than 4 MB`));
  const r = new FileReader();
  r.onload = () => ok(String(r.result));
  r.onerror = () => bad(r.error);
  r.readAsText(f);
});

$('stmtFile').addEventListener('change', async () => {
  try { const t = await readFile($('stmtFile')); if (t != null) $('stmt').value = t; status(''); } catch (e) { status(e.message, true); }
});

const MARK = { pass: '✓', fail: '✗', warn: '!', skip: '·' };
const usd = (n) => `$${Number(n).toLocaleString('en-US', { maximumFractionDigits: 6 })}`;

function details(p) {
  const rows = [];
  const add = (k, v) => { if (v != null && v !== '') rows.push(el('dt', {}, k), el('dd', {}, v)); };
  const L = p.limits, A = p.approval;
  add('Agent', `${p.subject.agent_id} (${p.subject.mode})`);
  add('Statement', p.id);
  add('Valid', `${p.issued_at} → ${p.expires_at}`);
  add('Owner key', el('span', { class: 'vf-mono' }, p.issuer.fingerprint));
  add('Per transaction', usd(L.per_tx_usd));
  add('Per day', usd(L.daily_usd) + (L.treasury ? ` (shared cap ${usd(L.treasury.daily_usd)})` : ''));
  add('Hard cap', `${usd(L.hard_cap_usd)}: anything above is refused`);
  add('Velocity', `${L.velocity.max_tx_per_hour} transactions / hour, ${L.velocity.max_micro_per_hour} micro-payments / hour; beyond that a human decides`);
  add('Human approval', A.mode === 'above-micro-allowance' ? `every spend above ${usd(A.required_above_usd)} (micro-allowance)` : `above ${usd(A.required_above_usd)} per transaction`);
  add('Approval channels', `${A.channels.join(', ')}${A.owner_signature_required ? ' · approvals must carry the owner signature' : ''}`);
  if (A.team) {
    const t = A.team;
    add('Team approvals', `quorum ${t.quorum.join(', ')} · ${t.approvers_active} active approver(s) · a deny ${t.deny_veto ? 'by one approver denies the request' : 'is one vote'} · Telegram votes ${t.telegram_votes ? 'count' : 'do not count'}${t.via_key_rules.length ? ` (key-signed votes only under ${t.via_key_rules.join(', ')})` : ''} · decision links can only deny · no owner signature is required`);
  }
  if (p.subject.shared_wallet) add('Wallet', 'shared with the other agents of this server: a wallet binding cannot tell this agent\'s payments from another agent\'s');
  const pa = A.pre_approvals;
  if (pa) add('Owner pre-approvals at issue', `${pa.grants?.active ?? 0} grants (${usd(pa.grants?.remaining_usd ?? 0)} left), ${pa.sessions?.active ?? 0} x402 sessions (${usd(pa.sessions?.remaining_usd ?? 0)} left), ${pa.mandates?.active ?? 0} intent mandates (${usd(pa.mandates?.remaining_usd ?? 0)} left)`);
  if (p.lists) add('Lists', `${p.lists.allowlist_count} allowed, ${p.lists.denylist_count} denied, ${p.lists.counterparty_budgets_count} counterparty budgets${p.lists.allowlist ? `: ${p.lists.allowlist.join(', ') || 'no allowlist'}` : ''}`);
  add('Policy file', p.policy_file ? el('span', {}, el('span', { class: 'vf-mono' }, p.policy_file.sha256), ` · ${p.policy_file.rules} rules, can only restrict`) : 'none');
  if (p.policy_file?.summary) add('Rules', el('ul', { class: 'vf-facts' }, ...p.policy_file.summary.map((r) => el('li', {}, r))));
  add('Ledger head', el('span', {}, `entry ${p.ledger.seq} · `, el('span', { class: 'vf-mono' }, p.ledger.head)));
  if (p.onchain) {
    const o = p.onchain;
    add('On-chain limit', `${formatUnits(o.allowance_units, o.decimals)} ${o.token} per ${o.period_seconds === 86400 ? 'day' : `${o.period_seconds}s`} on ${SP_CHAIN_IDS[o.chain_id] ?? o.chain_id}, until ${new Date(o.end * 1000).toISOString()}${o.disclosed ? '' : ' (details not disclosed)'}`);
    if (o.disclosed) add('Spender / owner wallet', el('span', { class: 'vf-mono' }, `${o.permission.spender} / ${o.permission.account}`));
  } else add('On-chain limit', 'none claimed');
  if (p.subject.wallets) add('Wallets', el('span', { class: 'vf-mono' }, p.subject.wallets.join(', ')));
  add('Disclosed', p.disclosed.join(', ') || 'nothing beyond limits, approval rules, hashes and the ledger head');
  return el('dl', { class: 'vf-kv' }, ...rows);
}

function render(r) {
  const box = $('result');
  box.replaceChildren();
  const cls = r.verdict === 'valid' ? 'ok' : r.verdict === 'invalid' ? 'bad' : 'warn';
  const label = r.verdict === 'valid' ? 'VALID' : r.verdict === 'invalid' ? 'INVALID' : 'VALID, WITH WARNINGS';
  const card = el('div', { class: `vf-card` },
    el('div', { class: 'vf-verdict' }, el('span', { class: `vf-badge vf-badge--${cls}` }, label), el('span', { class: 'vf-id' }, r.payload?.id ?? '')),
    r.summary ? el('p', { class: 'vf-summary' }, r.summary) : null,
    el('h2', {}, 'Checks'),
    el('ul', { class: 'vf-checks' }, ...r.checks.map((c) => el('li', {}, el('span', { class: `vf-s-${c.status}`, 'aria-label': c.status }, MARK[c.status] ?? '?'), el('span', { class: 'vf-id' }, c.id), el('span', { class: 'vf-detail' }, c.detail)))),
    // the payload of a statement whose signature does not verify is shown only as claims nobody signed
    r.payload && !r.checks.some((c) => c.id === 'format' && c.status === 'fail') ? el('div', {}, el('h2', {}, r.signed ? 'What the owner signed' : 'Claimed, NOT verified: the signature does not verify, nobody signed these values'), details(r.payload)) : null,
  );
  box.append(card);
  box.hidden = false;
  card.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

$('go').addEventListener('click', async () => {
  status('Verifying…');
  let env;
  try { env = JSON.parse($('stmt').value); } catch { status('That is not JSON: paste the whole statement file.', true); return; }
  let adapters;
  try { adapters = webCryptoAdapters(); } catch (e) { status(e.message, true); return; }
  let ledger = null;
  try { ledger = await readFile($('ledgerFile')); } catch (e) { status(e.message, true); return; }
  const oc = env?.payload?.onchain;
  const rpc = $('chain').checked && oc?.disclosed && PUBLIC_RPC[oc.chain_id] ? rpcFor(PUBLIC_RPC[oc.chain_id]) : null;
  try {
    const r = await verifyStatement(env, { ...adapters, pinnedKey: $('pin').value.trim() || undefined, wallet: $('wallet').value.trim() || undefined, ledger, rpc });
    render(r);
    status(r.ok ? '' : 'This statement does not verify: see the checks in the result below.', !r.ok);
  } catch (e) { status(`Could not verify: ${e.message}`, true); }
});
