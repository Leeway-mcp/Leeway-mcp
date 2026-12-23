// Leeway Verified browser verifier (site/verify.html). Static: the document never leaves the page. Verification is the
// same code the CLI runs (verified-core.js, generated from server/src/verified-core.js), with WebCrypto for Ed25519 and
// SHA-256. It reads statements, per-payment attestations and key documents. Network: none, except the read-only
// eth_call requests to a public RPC for a statement's on-chain check (only when the box is ticked and the owner
// disclosed the permission) and, when you ask for it, one https fetch of the owner's key document without redirects.
// Not a certification: the verdict is valid, valid with warnings or invalid, nothing stronger.
import { verifyDocument, webCryptoAdapters, PUBLIC_RPC, SP_CHAIN_IDS, formatUnits, ATTESTATION_TYPE, KEYS_TYPE } from './verified-core.js';
import { verifyMandate, MANDATE_TYPE, parseDocumentJson } from './mandate-core.js';
import { ledgerReport } from './verify-ledger.js';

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

const MAX_BYTES = 4 * 1024 * 1024;
const readFile = (input) => new Promise((ok, bad) => {
  const f = input.files?.[0];
  if (!f) return ok(null);
  if (f.size > MAX_BYTES) return bad(new Error(`${f.name} is larger than 4 MB`));
  const r = new FileReader();
  r.onload = () => ok(String(r.result));
  r.onerror = () => bad(r.error);
  r.readAsText(f);
});
/** The owner's key document over https, without following redirects, at most 4 MB. The only fetch this page makes on its own. */
export async function fetchKeys(url, fetchImpl = fetch) {
  if (!/^https:\/\//i.test(url)) throw new Error('the key document URL must be https');
  const res = await fetchImpl(url, { redirect: 'error', referrerPolicy: 'no-referrer', credentials: 'omit', signal: AbortSignal.timeout(15000) }).catch((e) => { throw new Error(`could not fetch the key document (${e.message}); redirects are not followed`); });
  if (res.redirected || !res.ok) throw new Error(`key document: HTTP ${res.status}${res.redirected ? ' (redirected; redirects are not followed)' : ''}`);
  // the body is read in chunks and cut at 4 MB before anything is decoded (a declared length above the cap is refused first)
  if (Number(res.headers.get('content-length')) > MAX_BYTES) throw new Error('the key document is larger than 4 MB');
  const reader = res.body?.getReader?.();
  if (!reader) { const t = await res.text(); if (t.length > MAX_BYTES) throw new Error('the key document is larger than 4 MB'); return t; }
  const chunks = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > MAX_BYTES) { reader.cancel().catch(() => {}); throw new Error('the key document is larger than 4 MB'); }
    chunks.push(value);
  }
  const all = new Uint8Array(n);
  let off = 0;
  for (const c of chunks) { all.set(c, off); off += c.byteLength; }
  return new TextDecoder().decode(all);
}

$('stmtFile').addEventListener('change', async () => {
  try { const t = await readFile($('stmtFile')); if (t != null) $('stmt').value = t; status(''); } catch (e) { status(e.message, true); }
});
$('keysFile').addEventListener('change', async () => {
  try { const t = await readFile($('keysFile')); if (t != null) { $('keys').value = t; status(''); } } catch (e) { status(e.message, true); }
});
$('fetchKeys').addEventListener('click', async () => {
  let url = $('keysUrl').value.trim();
  if (!url) { try { url = JSON.parse($('stmt').value)?.payload?.issuer?.keys ?? ''; } catch { url = ''; } }
  if (!url) { status('No key document URL: paste one, or paste a document that names issuer.keys.', true); return; }
  status('Fetching the key document…');
  try { $('keys').value = await fetchKeys(url); $('keysUrl').value = url; status(`Key document fetched from ${url}. It is checked when you verify.`); } catch (e) { status(e.message, true); }
});

const MARK = { pass: '✓', fail: '✗', warn: '!', skip: '·' };
const usd = (n) => `$${Number(n).toLocaleString('en-US', { maximumFractionDigits: 6 })}`;
const mono = (s) => el('span', { class: 'vf-mono' }, s);

function statementDetails(p) {
  const rows = [];
  const add = (k, v) => { if (v != null && v !== '') rows.push(el('dt', {}, k), el('dd', {}, v)); };
  const L = p.limits, A = p.approval;
  add('Agent', `${p.subject.agent_id} (${p.subject.mode})`);
  add('Statement', `${p.id} (format v${p.version})`);
  add('Valid', `${p.issued_at} → ${p.expires_at}`);
  add('Owner key', el('span', {}, mono(p.issuer.fingerprint), p.issuer.keys ? ` · key document: ${p.issuer.keys}` : ''));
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
  add('Policy file', p.policy_file ? el('span', {}, mono(p.policy_file.sha256), ` · ${p.policy_file.rules} rules, can only restrict`) : 'none');
  if (p.policy_file?.summary) add('Rules', el('ul', { class: 'vf-facts' }, ...p.policy_file.summary.map((r) => el('li', {}, r))));
  add('Ledger head', el('span', {}, `entry ${p.ledger.seq} · `, mono(p.ledger.head)));
  if (p.onchain) {
    const o = p.onchain;
    add('On-chain limit', `${formatUnits(o.allowance_units, o.decimals)} ${o.token} per ${o.period_seconds === 86400 ? 'day' : `${o.period_seconds}s`} on ${SP_CHAIN_IDS[o.chain_id] ?? o.chain_id}, until ${new Date(o.end * 1000).toISOString()}${o.disclosed ? '' : ' (details not disclosed)'}`);
    if (o.disclosed) add('Spender / owner wallet', mono(`${o.permission.spender} / ${o.permission.account}`));
  } else add('On-chain limit', 'none claimed');
  if (p.subject.wallets) add('Wallets', mono(p.subject.wallets.join(', ')));
  add('Disclosed', p.disclosed.join(', ') || 'nothing beyond limits, approval rules, hashes and the ledger head');
  return el('dl', { class: 'vf-kv' }, ...rows);
}

function attestationDetails(p) {
  const rows = [];
  const add = (k, v) => { if (v != null && v !== '') rows.push(el('dt', {}, k), el('dd', {}, v)); };
  const E = p.entry, D = p.decision, A = D.approval;
  add('Agent', `${p.subject.agent_id} (${p.subject.mode})`);
  add('Attestation', `${p.id} (format v${p.version})`);
  add('Valid', `${p.issued_at} → ${p.expires_at}`);
  add('Issuer key', el('span', {}, mono(p.issuer.fingerprint), ` (${p.issuer.role ?? 'issuer'})`, p.issuer.keys ? ` · key document: ${p.issuer.keys}` : ''));
  add('Ledger entry', el('span', {}, `#${E.seq} · ${E.at} · ${usd(E.value_usd)}${E.tool ? ` · ${E.tool}` : ''}${E.chain ? ` on ${E.chain}` : ''}${E.counterparty ? ` · to ${E.counterparty}` : ''} · `, mono(E.hash)));
  add('Entry format', E.format === 1 ? '1.0: decision evidence recorded with the spend' : 'before 1.0: no approval link, simulation hash or policy digest in the ledger');
  const how = D.path === 'approval' ? (A.team ? `team quorum: ${A.team.approved} approving vote(s), ${A.team.required} required (${A.team.quorum.join(', ') || 'rules unrecorded'})` : `owner approval ${A.id} via ${A.channel}${A.decided_at ? ` at ${A.decided_at}` : ''}`)
    : D.path === 'grant' ? `owner grant ${D.grant}` : D.path === 'session' ? `budget session ${D.session}` : D.path === 'mandate' ? `intent mandate ${D.mandate}` : D.path === 'policy' ? 'allowed by the policy within every limit' : 'unrecorded (entry written before 1.0)';
  add('Decision path', how);
  if (A?.team) add('Votes', el('ul', { class: 'vf-facts' }, ...A.team.votes.map((v) => el('li', {}, `${v.approver}: ${v.decision} via ${v.via}`, v.fingerprint ? el('span', {}, ' · key ', mono(v.fingerprint)) : ' · key not known'))));
  add('Policy file', p.policy.file ? el('span', {}, mono(p.policy.file.sha256), p.policy.file.matched.length ? ` · matched rules: ${p.policy.file.matched.join(', ')}` : ' · no rule matched') : 'none in force');
  add('Limits digest', p.policy.env_digest ? mono(p.policy.env_digest) : 'not recorded');
  add('Statement in force', p.policy.statement ? el('span', {}, `${p.policy.statement.id} (ledger entry #${p.policy.statement.seq}) · `, mono(p.policy.statement.hash)) : 'none');
  add('Simulation', p.simulation ? el('span', {}, `verdict ${p.simulation.verdict} · summary `, mono(p.simulation.sha256)) : 'not recorded');
  add('Ledger head at issue', el('span', {}, `entry ${p.ledger.seq} · `, mono(p.ledger.head)));
  add('Disclosed', p.disclosed.join(', ') || 'no counterparty');
  return el('dl', { class: 'vf-kv' }, ...rows);
}

function keysDetails(p) {
  const rows = [];
  const add = (k, v) => { if (v != null && v !== '') rows.push(el('dt', {}, k), el('dd', {}, v)); };
  add('Owner key', mono(p.owner.fingerprint));
  add('Issued', p.issued_at);
  if (p.publish) add('Published at', p.publish);
  add('Keys', el('ul', { class: 'vf-facts' }, ...p.keys.map((k) => el('li', {}, `${k.role}${k.label ? ` (${k.label})` : ''}: `, mono(k.fingerprint), ` · from ${k.valid_from}${k.valid_until ? ` until ${k.valid_until} (rotated out)` : ' (current)'}`))));
  add('Revoked', p.revoked.length ? el('ul', { class: 'vf-facts' }, ...p.revoked.map((r) => el('li', {}, mono(r.fingerprint), ` · at ${r.revoked_at}${r.reason ? ` (${r.reason})` : ''}`))) : 'none');
  return el('dl', { class: 'vf-kv' }, ...rows);
}

function mandateDetails(p) {
  const rows = [];
  const add = (k, v) => { if (v != null && v !== '') rows.push(el('dt', {}, k), el('dd', {}, v)); };
  const B = p.budget;
  add('Agent', `${p.agent.agent_id} (${p.agent.mode})`);
  add('Mandate', `${p.id} (format v${p.version})`);
  add('Valid', `${p.issued_at} → ${p.expires_at}`);
  add('Owner key', mono(p.issuer.fingerprint));
  add('Budget', `${usd(B.amount)} ${B.period === 'total' ? 'in total' : `per ${B.period} (UTC)`}, at most ${usd(B.max_per_payment)} per payment${B.asset === 'USDC' ? ', USDC only' : ''}`);
  add('Payees', el('ul', { class: 'vf-facts' }, ...p.payees.map((x) => el('li', {}, mono(x)))));
  add('Rails', p.rails.join(', '));
  add('Chains', p.chains.join(', '));
  add('Policy in force', el('span', {}, 'limits digest ', mono(p.policy.env_digest), p.policy.file_sha256 ? el('span', {}, ' · policy file ', mono(p.policy.file_sha256)) : ' · no policy file'));
  if (p.purpose) add('Purpose', p.purpose);
  return el('dl', { class: 'vf-kv' }, ...rows);
}

const KIND_LABEL = { statement: 'statement', attestation: 'attestation', keys: 'key document', mandate: 'mandate' };
export function render(r) {
  const box = $('result');
  box.replaceChildren();
  const cls = r.verdict === 'valid' ? 'ok' : r.verdict === 'invalid' ? 'bad' : 'warn';
  const label = r.verdict === 'valid' ? 'VALID' : r.verdict === 'invalid' ? 'INVALID' : 'VALID, WITH WARNINGS';
  const kind = KIND_LABEL[r.kind] ?? 'document';
  const details = r.kind === 'attestation' ? attestationDetails : r.kind === 'keys' ? keysDetails : r.kind === 'mandate' ? mandateDetails : statementDetails;
  const card = el('div', { class: 'vf-card', id: 'verdict' },
    el('div', { class: 'vf-verdict' }, el('span', { class: `vf-badge vf-badge--${cls}`, 'data-verdict': r.verdict }, label), el('span', { class: 'vf-id' }, `${kind} ${r.payload?.id ?? ''}`)),
    r.summary ? el('p', { class: 'vf-summary' }, r.summary) : null,
    el('h2', {}, 'Checks'),
    el('ul', { class: 'vf-checks' }, ...r.checks.map((c) => el('li', {}, el('span', { class: `vf-s-${c.status}`, 'aria-label': c.status }, MARK[c.status] ?? '?'), el('span', { class: 'vf-id' }, c.id), el('span', { class: 'vf-detail' }, c.detail)))),
    // the payload of a document whose signature does not verify is shown only as claims nobody signed
    r.payload && !r.checks.some((c) => c.id === 'format' && c.status === 'fail') ? el('div', {}, el('h2', {}, r.signed ? 'What was signed' : 'Claimed, NOT verified: the signature does not verify, nobody signed these values'), (() => { try { return details(r.payload); } catch { return el('p', { class: 'vf-sub' }, 'The payload cannot be displayed.'); } })()) : null,
    el('p', { class: 'vf-sub' }, 'Not a certification: these are open checks of a signature and its consistency. Trust in the key comes from a fingerprint the owner published.'),
  );
  box.append(card);
  box.hidden = false;
  card.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

export async function run() {
  status('Verifying…');
  let env;
  // strict JSON (mandate-core.js parseDocumentJson): a duplicate key is refused, so what is shown is what is verified
  const parsed = parseDocumentJson($('stmt').value);
  if (parsed.error) { status(/duplicate key|nesting|after the end/.test(parsed.error) ? `Refused: ${parsed.error}. A document with a duplicate key can read differently in another parser.` : 'That is not JSON: paste the whole statement, attestation or key document.', true); return null; }
  env = parsed.value;
  let adapters;
  try { adapters = webCryptoAdapters(); } catch (e) { status(e.message, true); return null; }
  let ledger = null, statement = null;
  try { ledger = await readFile($('ledgerFile')); statement = await readFile($('statementFile')); } catch (e) { status(e.message, true); return null; }
  const keys = $('keys').value.trim() || null;
  const type = env?.payload?.type;
  const oc = type === ATTESTATION_TYPE || type === KEYS_TYPE ? null : env?.payload?.onchain;
  const rpc = $('chain').checked && oc?.disclosed && PUBLIC_RPC[oc.chain_id] ? rpcFor(PUBLIC_RPC[oc.chain_id]) : null;
  try {
    // an owner-signed mandate (leeway-mandate/v1): mandate-core.js, the same code as `leeway-mcp mandate verify`
    if (type === MANDATE_TYPE) {
      const r = await verifyMandate(env, { ...adapters, pinnedKey: $('pin').value.trim() || undefined, ledger });
      if (r.digest) r.checks = [...r.checks, { id: 'digest', status: 'pass', detail: `sha256 of the signed bytes: ${r.digest}` }];
      render(r);
      status(r.ok ? '' : 'This mandate does not verify: see the checks in the result below.', !r.ok);
      return r;
    }
    const r = await verifyDocument(env, { ...adapters, pinnedKey: $('pin').value.trim() || undefined, keys, wallet: $('wallet').value.trim() || undefined, ledger, statement, rpc });
    render(r);
    status(r.ok ? '' : `This ${KIND_LABEL[r.kind] ?? 'document'} does not verify: see the checks in the result below.`, !r.ok);
    return r;
  } catch (e) { status(`Could not verify: ${e.message}`, true); return null; }
}
$('go').addEventListener('click', run);

/* ---------------- ledger export: chain, mandates, anchors (verify-ledger.js; no network) ---------------- */
const ledgerStatus = (msg, bad = false) => { const s = $('ledgerStatus'); s.textContent = msg; s.className = bad ? 'vf-status vf-status--bad' : 'vf-status'; };
export function renderLedger(rep) {
  const box = $('ledgerResult');
  box.replaceChildren();
  const li = (mark, ...kids) => el('li', {}, el('span', { class: mark === '✓' ? 'vf-s-pass' : mark === '✗' ? 'vf-s-fail' : 'vf-s-skip' }, mark), ...kids);
  box.append(
    el('p', { class: 'vf-summary', 'data-chain': rep.ok ? 'ok' : 'bad' }, rep.chainLine),
    el('h2', {}, `Mandates referenced (${rep.mandates.length})`),
    rep.mandates.length ? el('ul', { class: 'vf-checks' }, ...rep.mandates.map((m) => li(m.mark, el('span', { class: 'vf-detail' }, m.line, m.summary ? el('div', { class: 'vf-sub' }, m.summary) : null, m.digest ? el('div', {}, 'digest ', mono(m.digest)) : null, ...(m.problems ?? []).map((p) => el('div', { class: 'vf-s-fail' }, p)))))) : el('p', { class: 'vf-sub' }, 'No mandate is registered in this ledger.'),
    el('h2', {}, `Ledger head anchors (${rep.anchors.length})`),
    rep.anchors.length ? el('ul', { class: 'vf-checks' }, ...rep.anchors.map((a) => li(a.mark, el('span', { class: 'vf-detail' }, a.line, a.explorer ? el('div', {}, 'explorer (not opened, not fetched): ', mono(a.explorer)) : null, a.detail ? el('div', { class: 'vf-sub' }, a.detail) : null)))) : el('p', { class: 'vf-sub' }, 'No anchor record in this ledger.'),
    rep.issues.length ? el('div', {}, el('h2', {}, 'Issues'), el('ul', { class: 'vf-facts' }, ...rep.issues.map((x) => el('li', {}, x)))) : null,
    el('p', { class: 'vf-sub' }, `${rep.payments.total} payment(s), ${rep.payments.under_mandates} under a mandate. An anchor's transaction is not looked up here: open the explorer link yourself to compare the calldata with the anchored head.`),
  );
  box.hidden = false;
}
export async function runLedger() {
  ledgerStatus('Checking…');
  const text = $('ledgerText').value.trim();
  if (!text) { ledgerStatus('Paste a ledger export (ledger.jsonl) or open the file.', true); return null; }
  let adapters;
  try { adapters = webCryptoAdapters(); } catch (e) { ledgerStatus(e.message, true); return null; }
  try {
    const rep = await ledgerReport(text, { ...adapters, pinnedKey: $('ledgerPin').value.trim() || null });
    renderLedger(rep);
    ledgerStatus(rep.ok ? '' : 'The ledger has problems: see below.', !rep.ok);
    return rep;
  } catch (e) { ledgerStatus(`Could not read the ledger: ${e.message}`, true); return null; }
}
$('ledgerOnlyFile').addEventListener('change', async () => {
  try { const t = await readFile($('ledgerOnlyFile')); if (t != null) $('ledgerText').value = t; ledgerStatus(''); } catch (e) { ledgerStatus(e.message, true); }
});
$('checkLedger').addEventListener('click', runLedger);
