// "Guarded by Leeway" agent profile (site/agent/index.html): loads /agent/<slug>.json (written by the Crew service when
// the owner approves a profile, community/crew/lib/profiles.mjs) and verifies its Leeway Verified statement in this
// browser with the same code the CLI runs (verified-core.js, generated from server/src/verified-core.js). The owner key
// is pinned to the fingerprint the profile was approved with. Expired shows as expired, never as valid. Everything the
// file holds is untrusted: it is shown with textContent only, never parsed as HTML. Contract: docs/specs/agent-profile-v1.md.
import { verifyStatement, webCryptoAdapters, SP_CHAIN_IDS, formatUnits } from '/js/verified-core.js';

const SLUG_RE = /^(?!.*--)[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
const MAX_BYTES = 256 * 1024;
const $ = (id) => document.getElementById(id);
const el = (tag, attrs = {}, ...kids) => {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (k === 'class') n.className = v; else n.setAttribute(k, v);
  for (const k of kids) if (k != null && k !== false) n.append(k instanceof Node ? k : String(k));
  return n;
};
const usd = (n) => `$${Number(n).toLocaleString('en-US', { maximumFractionDigits: 6 })}`;
const MARK = { pass: '✓', fail: '✗', warn: '!', skip: '·' };
const OWN_WORDS = "the owner's own words, not reviewed by Leeway";
/** 2026-12-05T13:44:45.123Z -> "2026-12-05 13:44 UTC" (the text as signed is unchanged; only its display). */
const utcMin = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? `${new Date(t).toISOString().slice(0, 16).replace('T', ' ')} UTC` : String(iso); };
const day = (iso) => String(iso ?? '').slice(0, 10);

function slugFromLocation() {
  const q = new URLSearchParams(location.search).get('name');
  if (q !== null) return q;
  const m = /^\/agent\/([^/]+?)\/?$/.exec(location.pathname);
  if (!m || m[1] === 'index.html') return '';
  try { return decodeURIComponent(m[1]); } catch { return m[1]; }
}

function showState(title, text, bad = false) {
  $('stateTitle').textContent = title;
  $('stateText').textContent = text;
  $('state').className = bad ? 'ag-state ag-state--bad' : 'ag-state';
  $('state').hidden = false;
  $('profile').hidden = true;
}

/** verifyStatement's checks -> verified | expired | invalid (expired only when the expiry is the sole failure). */
function statusOf(r) {
  const fails = r.checks.filter((c) => c.status === 'fail');
  if (!fails.length) return 'verified';
  if (fails.length === 1 && fails[0].id === 'time' && /^expired at /.test(fails[0].detail)) return 'expired';
  return 'invalid';
}

function facts(p, doc) {
  const rows = [];
  const add = (k, v) => { if (v != null && v !== '') rows.push(el('dt', {}, k), el('dd', {}, v)); };
  const L = p.limits; const A = p.approval;
  add('Agent', `${p.subject.agent_id} (${p.subject.mode})`);
  add('Per transaction', usd(L.per_tx_usd));
  add('Per day', usd(L.daily_usd) + (L.treasury ? ` (shared cap ${usd(L.treasury.daily_usd)})` : ''));
  add('Hard cap', `${usd(L.hard_cap_usd)}: anything above is refused`);
  add('Velocity', `${L.velocity.max_tx_per_hour} transactions / hour, ${L.velocity.max_micro_per_hour} micro-payments / hour; beyond that a human decides`);
  add('Who approves spends', `${A.mode === 'above-micro-allowance' ? `a human, for every spend above ${usd(A.required_above_usd)} (micro-allowance)` : `a human, above ${usd(A.required_above_usd)} per transaction`}${A.owner_signature_required ? ' · approvals must carry the owner signature' : ''}`);
  add('Approval channels', el('span', {}, A.channels.join(', ') || 'none listed', ' ', el('em', { class: 'ag-own' }, `(${OWN_WORDS})`)));
  if (A.team) {
    const t = A.team;
    add('Team approvals', `quorum ${t.quorum.join(', ')} · ${t.approvers_active} active approver(s) · a deny ${t.deny_veto ? 'by one approver denies the request' : 'is one vote'} · Telegram votes ${t.telegram_votes ? 'count' : 'do not count'} · no owner signature is required`);
  }
  if (p.onchain) {
    const o = p.onchain;
    add('On-chain limit', `${formatUnits(o.allowance_units, o.decimals)} ${o.token} per ${o.period_seconds === 86400 ? 'day' : `${o.period_seconds}s`} via Coinbase Spend Permissions on ${SP_CHAIN_IDS[o.chain_id] ?? `chain ${o.chain_id}`}, until ${new Date(o.end * 1000).toISOString().slice(0, 10)}${o.disclosed ? '' : ' (details not disclosed, so nobody can check it on chain)'}`);
  } else add('On-chain limit', 'none claimed');
  add('Valid', `${utcMin(p.issued_at)} → ${utcMin(p.expires_at)}`);
  add('Owner key', el('span', { class: 'ag-mono' }, p.issuer.fingerprint));
  add('Ledger head', el('span', {}, `entry ${p.ledger.seq} · `, el('span', { class: 'ag-mono' }, p.ledger.head)));
  add('Policy file', p.policy_file ? el('span', {}, el('span', { class: 'ag-mono' }, String(p.policy_file.sha256)), ` · ${p.policy_file.rules} rules, can only restrict`) : 'none');
  if (Array.isArray(p.policy_file?.summary)) add('Rules', el('div', {}, el('em', { class: 'ag-own' }, `${OWN_WORDS[0].toUpperCase()}${OWN_WORDS.slice(1)}:`), el('ul', { class: 'ag-facts' }, ...p.policy_file.summary.slice(0, 20).map((r) => el('li', {}, String(r))))));
  if (p.subject.shared_wallet) add('Wallet', 'shared with the other agents of this server');
  if (Array.isArray(p.subject.wallets)) add('Wallets', el('span', { class: 'ag-mono' }, p.subject.wallets.join(', ')));
  add('Disclosed', p.disclosed.join(', ') || 'nothing beyond limits, approval rules, hashes and the ledger head');
  add('Listed since', `${String(doc.published_at).slice(0, 10)} (by Leeway, not signed)`);
  return rows;
}

function render(doc, r, slug) {
  const status = statusOf(r);
  const p = r.payload;
  const formatOk = !r.checks.some((c) => c.id === 'format' && c.status === 'fail');
  document.title = `${doc.name} · Guarded by Leeway`;
  $('name').textContent = doc.name;
  $('where').textContent = `leeway.icu/agent/${slug}`;
  const label = { verified: 'VERIFIED', expired: 'EXPIRED', invalid: 'INVALID' }[status];
  $('verdict').textContent = label;
  $('verdict').className = `ag-badge ag-badge--${status}`;
  $('verdictText').textContent = status === 'verified'
    ? `Signed by key ${p.issuer.fingerprint}. Reviewed by Leeway on ${day(doc.reviewed_at || doc.published_at)}. Valid until ${utcMin(p.expires_at)}.`
    : status === 'expired'
      ? `This statement expired at ${utcMin(p.expires_at)}. Its limits are no longer attested: the owner has to issue a new one. Signed by key ${p.issuer.fingerprint}.`
      : 'Do not rely on this profile: its statement does not verify in your browser (see the checks below).';
  if (r.summary && status === 'verified') { $('summary').textContent = r.summary; $('summary').hidden = false; } else $('summary').hidden = true;
  const card = $('facts').closest('.ag-card');
  $('facts').replaceChildren(...(p && formatOk ? facts(p, doc) : []));
  card.hidden = !(p && formatOk);
  card.classList.toggle('ag-dim', status !== 'verified');
  $('factsTitle').textContent = status === 'verified' ? 'What the owner signed' : status === 'expired' ? 'What the owner signed (expired: no longer attested)' : 'Claimed, NOT verified: nobody signed these values';
  $('checks').replaceChildren(...r.checks.map((c) => el('li', {}, el('span', { class: `ag-s-${c.status}`, 'aria-label': c.status }, MARK[c.status] ?? '?'), el('span', { class: 'ag-id' }, c.id), el('span', { class: 'ag-detail' }, c.detail))));
  const base = location.origin;
  $('badgeImg').src = `/agent/badge/${slug}.svg`;
  $('badgeImg').alt = `Guarded by Leeway · ${status}`;
  $('snippet').textContent = `[![Guarded by Leeway · verified](${base}/agent/badge/${slug}.svg)](${base}/agent/${slug})`;
  $('cli').textContent = `npx leeway-mcp verified verify ${slug}.statement.json --key ${doc.issuer_fingerprint}`;
  $('state').hidden = true;
  $('profile').hidden = false;
}

$('copy')?.addEventListener('click', async () => {
  const text = $('snippet').textContent;
  try { await navigator.clipboard.writeText(text); $('copy').textContent = 'Copied'; } catch {
    const range = document.createRange(); range.selectNodeContents($('snippet'));
    const sel = getSelection(); sel.removeAllRanges(); sel.addRange(range);
    $('copy').textContent = 'Selected: press Ctrl+C';
  }
});

let current = null;
$('download')?.addEventListener('click', () => {
  if (!current) return;
  const url = URL.createObjectURL(new Blob([`${JSON.stringify(current.doc.statement, null, 2)}\n`], { type: 'application/json' }));
  const a = el('a', { href: url, download: `${current.slug}.statement.json` });
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
});

async function main() {
  const slug = slugFromLocation();
  if (!slug) return showState('Agent profiles', 'Each profile lives at leeway.icu/agent/<name>. Crew Pass members publish them from a Leeway Verified statement with /profile in @LeewayProBot.');
  if (!SLUG_RE.test(slug)) return showState('No such profile', 'Profile names are 3 to 32 characters: a-z, 0-9 and hyphens.', true);
  let res;
  try { res = await fetch(`/agent/${slug}.json`, { credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer' }); } catch { return showState('Could not load the profile', 'The network request failed. Please try again.', true); }
  if (res.status === 404) return showState('No such profile', `There is no published profile named "${slug}". It may have been deleted by its owner.`, true);
  if (!res.ok) return showState('Could not load the profile', `The server answered HTTP ${res.status}.`, true);
  const text = await res.text();
  if (text.length > MAX_BYTES) return showState('This profile cannot be shown', 'The profile file is too large.', true);
  let doc;
  try { doc = JSON.parse(text); } catch { return showState('This profile cannot be shown', 'The profile file is not valid JSON.', true); }
  if (!doc || typeof doc !== 'object' || doc.type !== 'leeway.agent.profile' || doc.version !== 1 || doc.slug !== slug || typeof doc.name !== 'string' || !doc.name || doc.name.length > 80 || typeof doc.issuer_fingerprint !== 'string' || !doc.issuer_fingerprint || !doc.statement || typeof doc.statement !== 'object' || Array.isArray(doc.statement)) {
    return showState('This profile cannot be shown', 'The profile file is malformed, or belongs to another name.', true);
  }
  let adapters;
  try { adapters = webCryptoAdapters(); } catch (e) { return showState('This browser cannot check the profile', e.message, true); }
  let r;
  try { r = await verifyStatement(doc.statement, { ...adapters, pinnedKey: doc.issuer_fingerprint }); } catch (e) { return showState('Could not verify the profile', String(e?.message ?? e), true); }
  current = { doc, slug };
  render(doc, r, slug);
}

main();
