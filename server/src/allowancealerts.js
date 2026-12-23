// Allowance alerts (roadmap: Allowance watchdog, step 2): a radar rule that reads the agent wallet's token allowances
// from the chain (allowancewatch.js, the same reads as `leeway-mcp allowances`) and tells the owner when a NEW risky one
// appears, with a one-tap Revoke card in the Telegram owner chat. Off by default: LEEWAY_ALLOWANCE_ALERTS=on.
//
//   - Risky: a row whose flags include a denylisted or screening-listed spender, a wallet (EOA) spender, a spender Leeway
//     does not know, or an unlimited amount to a spender other than Permit2 (ALERT_FLAGS). The usual unlimited ERC-20
//     allowance to Permit2, stale rows and long Permit2 expiries do not alert.
//   - New: a (chain, owner, kind, token, spender) pair not seen before, or seen with a lower risk: it became unlimited, a
//     limited amount grew, it gained a risk flag, or a newer approval event re-granted it. The first pass on a chain that
//     read every pair on a token Leeway knows only records what is open (baseline); it sends one summary line when
//     risky allowances were already open, no cards. A pass whose reads failed (RPC trouble) never establishes the
//     baseline and never alerts on what it could not read: a failed read is not a row, and a missing row is never read
//     as a change.
//   - Shared state: allowance-alerts.json next to the ledger (the seen set, the cards, the delivery queue), read and
//     written under its own file lock, so several Leeway processes on one state folder split the chain reads (a pass is
//     skipped while another process checked the chain within the interval) and never send the same alert twice.
//   - Delivery: a Telegram card with a Revoke button (ERC-20 on a token Leeway knows only); Slack, Discord, email and
//     the webhook get the same text without a button. At most LEEWAY_ALLOWANCE_ALERTS_MAX_PER_HOUR cards an hour (a
//     critical one, a denylisted or listed spender, is never held back); the rest wait in the queue and follow as the
//     limit allows. Cards on tokens Leeway knows go first. New allowances on tokens Leeway does not know (anyone can
//     deploy a contract that emits Approval events for any wallet and answers allowance() with anything) never get a
//     card or a button of their own: one summary per chain, at most one an hour, says "unknown token, verify the
//     contract" (red team R1 A-2, A-3). A card being sent survives a crash: a 'sending' card older than two minutes
//     goes back to the queue (A-4).
//   - Blind spots: a pass that could not read every candidate (failed reads, or more junk event pairs than one pass
//     reads) tells the owner so, at most once a day per chain (A-1).
//   - Revoke: the press runs the MCP tool's own path (allowances.js revokeAllowance -> execute.js executeTx -> gate):
//     simulation, policy, owner approval when the policy asks. Nothing here signs. When the gate parks the revoke, the
//     normal approval card follows; after approving it the owner presses the alert's button again ("Send the approved
//     revoke"), which passes the approval id to the same path. Permit2 allowances get no button: their revoke is a
//     send_transaction to Permit2, which the strict contract-call rule parks for the owner (docs/ALLOWANCES.md).
// Messages carry only what the chain answered after allowancewatch.js cleaned it (addresses, amounts, a printable token
// symbol cut to 16 characters) and server-made text, all escaped. docs/ALLOWANCES.md (Alerts).
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { CHAINS, rpc as dataRpc, scrubRpcUrls } from './data.js';
import { configErrors } from './config.js';
import { policy, ledgerSnapshot, onLedgerAppend, stateFiles } from './policy.js';
import { execution, agentAddress } from './wallet.js';
import { sanctionedEntry } from './sanctions.js';
import { withFileLock } from './lockfile.js';
import { notifyOwner } from './notify.js';
import { sendOwnerCard, sendOwnerMessage, editOwnerCardButtons, onRevokePress, escapeTelegramText as esc } from './telegram.js';
import { getApproval } from './approvals.js';
import { watchAllowances } from './allowancewatch.js';
import { chainInputs } from './allowancescli.js';

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const lc = (s) => String(s ?? '').toLowerCase();
const ADDR = /^0x[0-9a-f]{40}$/;
const ID = /^[0-9a-f]{12}$/, TAG = /^[0-9a-f]{16}$/;
// a timestamp later than now plus this is not trusted (clock change, a planted state file): red team R1 A-6
const SLACK = 10 * MIN;
const future = (t, now) => Number.isFinite(t) && t > now + SLACK;
// a card still 'sending' this long after its send started was lost with its process (Telegram's own timeout is 35 s)
const STALE_SENDING = 2 * MIN;
// at most this many cards on tokens Leeway knows wait in the queue; more go into the summary (no button)
const QUEUE_CAP = 60;
// cards on a token Leeway knows only because the agent used it (the ledger; it may be the attacker's own contract): they
// rank after the cards on tokens Leeway lists, at most LEDGER_QUEUE_CAP of them wait (more fold into the summary), and
// they use at most half the hourly budget, so a flood of them never holds back a card on USDC (red team 1.9.0 pass 3, L-1)
const LEDGER_QUEUE_CAP = 20;
const listedToken = (c) => SYMBOL_SOURCES.has(c?.symbolSource);
// the summary of new allowances on unknown tokens: at most this many an hour, listing at most SUMMARY_KEEP of them
const SUMMARY_PER_HOUR = 1, SUMMARY_KEEP = 8;
// symbols Leeway itself lists for a token (the others are what the token contract says about itself)
const SYMBOL_SOURCES = new Set(['curated', 'x402']);

/* ---------------- configuration ---------------- */

const NUMS = {
  intervalMin: ['LEEWAY_ALLOWANCE_ALERTS_INTERVAL_MIN', 15, 5, 1440],
  maxPerHour: ['LEEWAY_ALLOWANCE_ALERTS_MAX_PER_HOUR', 6, 1, 60],
  days: ['LEEWAY_ALLOWANCE_ALERTS_DAYS', 90, 1, 3650],
  maxRequests: ['LEEWAY_ALLOWANCE_ALERTS_MAX_REQUESTS', 200, 1, 10000],
};
/**
 * Settings from `env`. Never throws: an invalid value is a configuration error (the server refuses to start) and keeps
 * its default. LEEWAY_ALLOWANCE_ALERTS is off unless set to on (an owner decision, docs/ALLOWANCES.md (Alerts)).
 */
export function loadAlertConfig(env = process.env) {
  const errors = [], cfg = {};
  const v = String(env.LEEWAY_ALLOWANCE_ALERTS ?? '').trim().toLowerCase();
  cfg.enabled = ['on', 'true', '1', 'yes'].includes(v);
  if (!cfg.enabled && !['', 'off', 'false', '0', 'no'].includes(v)) errors.push(`LEEWAY_ALLOWANCE_ALERTS="${env.LEEWAY_ALLOWANCE_ALERTS}" is invalid: expected on or off`);
  for (const [k, [name, def, min, max]] of Object.entries(NUMS)) {
    cfg[k] = def;
    const s = String(env[name] ?? '').trim();
    if (!s) continue;
    const n = /^\d+$/.test(s) ? Number(s) : NaN;
    if (!Number.isInteger(n) || n < min || n > max) errors.push(`${name}="${env[name]}" is invalid: expected a whole number from ${min} to ${max}`);
    else cfg[k] = n;
  }
  return { cfg, errors };
}
const loaded = loadAlertConfig();
configErrors.push(...loaded.errors);
/** The settings of this process (read once at start). */
export const alertConfig = loaded.cfg;

/* ---------------- what alerts ---------------- */

/** Flag codes (allowancewatch.js assess) that make an allowance worth an alert. */
export const ALERT_FLAGS = new Set(['denylisted', 'screening_list', 'spender_eoa', 'unlimited_unknown_spender', 'unknown_spender', 'unlimited']);
const RANK = { critical: 0, high: 1, medium: 2, low: 3, none: 4 };
export const riskCodes = (row) => [...new Set((row?.flags ?? []).map((f) => f.code).filter((c) => ALERT_FLAGS.has(c)))].sort();
export const isRisky = (row) => riskCodes(row).length > 0;
export const pairKey = (chain, owner, row) => `${chain}:${lc(owner)}:${row.kind}:${lc(row.token.address)}:${lc(row.spender.address)}`;
const snapOf = (row) => ({ unlimited: Boolean(row.amount?.unlimited), raw: String(row.amount?.raw ?? '0'), codes: riskCodes(row), severity: row.severity, block: Number.isInteger(row.last_approval?.block) ? row.last_approval.block : null });
const big = (s) => { try { return BigInt(s); } catch { return 0n; } };
/**
 * Whether `cur` (a row read now) is new or riskier than `prev` (what was recorded for the same pair): not seen before,
 * became unlimited, a limited amount grew, a new risk flag, or a newer approval event (re-granted after a revoke).
 */
export function isChanged(prev, cur) {
  if (!prev) return true;
  if (cur.unlimited && !prev.unlimited) return true;
  if (!cur.unlimited && !prev.unlimited && big(cur.raw) > big(prev.raw)) return true;
  if (cur.codes.some((c) => !(prev.codes ?? []).includes(c))) return true;
  return cur.block != null && prev.block != null && cur.block > prev.block;
}

/* ---------------- shared state ---------------- */

const stateFile = path.join(path.dirname(stateFiles.ledgerLog), 'allowance-alerts.json');
export const allowanceAlertsFile = stateFile;
const empty = () => ({ v: 1, chains: {}, seen: {}, cards: {}, queue: [], deliveries: [], summaryDeliveries: [] });
function readState() {
  try {
    const d = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const obj = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? x : {});
    const times = (x) => (Array.isArray(x) ? x.filter(Number.isFinite) : []);
    return { v: 1, chains: obj(d?.chains), seen: obj(d?.seen), cards: obj(d?.cards), queue: Array.isArray(d?.queue) ? [...new Set(d.queue.filter((id) => ID.test(id)))] : [], deliveries: times(d?.deliveries), summaryDeliveries: times(d?.summaryDeliveries) };
  } catch { return empty(); }
}
function writeState(s) {
  fs.mkdirSync(path.dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(s));
  fs.renameSync(tmp, stateFile);
}
/** fn(state) under the file lock; the state is written back afterwards. */
const locked = (fn) => withFileLock(() => { const s = readState(); const r = fn(s); writeState(s); return r; }, `${stateFile}.lock`);
/** The shared state as it is now (doctor, tests). */
export const allowanceAlertState = () => readState();

/* ---------------- messages ---------------- */

const tagOf = (c) => createHash('sha256').update(JSON.stringify(['leeway-allowance-revoke', c.id, c.chain, c.owner, c.kind, c.token, c.spender])).digest('hex').slice(0, 16);
const revokeCall = (c) => JSON.stringify({ chain: c.chain, token: c.token, spender: c.spender });
// a token symbol is shown as trusted only when Leeway lists it; any other symbol is the token's own claim (red team R1 A-3)
function tokenLine(c) {
  if (!c.tokenKnown) return `Token: <b>unknown token, verify the contract</b> <code>${esc(c.token)}</code> (calls itself “${esc(c.symbol)}”: unverified, any contract can use any name)`;
  if (SYMBOL_SOURCES.has(c.symbolSource) || c.symbolSource === undefined) return `Token: ${esc(c.symbol)} <code>${esc(c.token)}</code>`;
  return `Token: <code>${esc(c.token)}</code> (calls itself “${esc(c.symbol)}”; a token your agent used, its name is not verified)`;
}
/** The text of a summary of new allowances on tokens Leeway does not know (no button). Every field is escaped. */
export function summaryText(c) {
  const list = c.entries ?? [];
  return [
    `<b>Leeway radar · ${c.total} new allowance(s) on tokens Leeway does not know</b>  [${esc(c.severity)}]`,
    `The agent wallet <code>${esc(c.owner)}</code> on ${esc(c.chain)}. Any contract can emit Approval events for any wallet and answer allowance() with anything, so these are often spam; a real one is still worth a look. Verify a token contract before you revoke on it: there is no one-tap revoke for unknown tokens.`,
    ...list.map((e) => `• ${e.tokenKnown ? `${esc(e.symbol)} ` : 'unknown token '}<code>${esc(e.token)}</code>${e.tokenKnown ? '' : ` (calls itself “${esc(e.symbol)}”)`} → <code>${esc(e.spender)}</code>${e.kind === 'permit2' ? ' via Permit2' : ''} · ${esc(e.amount)} · ${esc(e.severity)}${e.codes?.length ? ` (${esc(e.codes.join(', '))})` : ''}`),
    ...(c.total > list.length ? [`… and ${c.total - list.length} more.`] : []),
    '',
    `<code>leeway-mcp allowances --chain ${esc(c.chain)}</code> lists them all with the exact revoke call.`,
    'Nothing was blocked: allowance alerts only report (LEEWAY_ALLOWANCE_ALERTS).',
  ].join('\n');
}
/** The alert text (Telegram HTML; the other channels get it converted). Every field is escaped. */
export function alertText(c) {
  const sev = esc(c.severity);
  return [
    `<b>Leeway radar · new risky allowance</b>  [${sev}]`,
    `The agent wallet <code>${esc(c.owner)}</code> on ${esc(c.chain)} has a new ${c.kind === 'permit2' ? 'Permit2 ' : ''}allowance:`,
    tokenLine(c),
    `Spender: <code>${esc(c.spender)}</code>${c.spenderLabel ? ` (${esc(c.spenderLabel)})` : ''}${c.spenderType ? ` · ${c.spenderType === 'eoa' ? 'a wallet, not a contract' : 'a contract'}` : ''}`,
    `Amount: <b>${esc(c.amount)}</b>${c.expiration ? ` · expires ${esc(c.expiration.slice(0, 10))}` : ''}${c.approved ? ` · approved about ${esc(c.approved)}` : ''}`,
    ...(c.reasons ?? []).slice(0, 5).map((t) => `• ${esc(t)}`),
    '',
    c.kind === 'erc20' && !c.tokenKnown
      ? `Unknown token: no one-tap revoke. Verify the token contract first (a block explorer): spam tokens fake approvals to bait a call to their own contract. To revoke it anyway, <code>leeway-mcp allowances --chain ${esc(c.chain)}</code> prints the exact call; have the agent run <code>revoke_allowance ${esc(revokeCall(c))}</code>, which goes through your policy gate.`
      : c.kind === 'erc20'
      ? `Revoke sets it to 0 (approve(spender, 0) on the token) through Leeway's policy gate: simulated, checked against your policy, and sent to you for approval if the policy asks. It moves no funds (gas only). Telegram: the button below. Elsewhere: have the agent call <code>revoke_allowance ${esc(revokeCall(c))}</code>.`
      : `Permit2 allowance: the revoke is <code>send_transaction</code> to Permit2 with approve(token, spender, 0, 0), and a call to Permit2 always asks for your approval (strict contract calls), so there is no one-tap button. <code>leeway-mcp allowances --chain ${esc(c.chain)}</code> prints the exact call.`,
    'Nothing was blocked: allowance alerts only report (LEEWAY_ALLOWANCE_ALERTS).',
  ].join('\n');
}
/** The card's buttons: Revoke (ERC-20), Send the approved revoke (after the gate parked it), or a done marker. */
export function cardButtons(c) {
  if (c.kind !== 'erc20' || !c.tokenKnown) return [];
  if (c.status === 'done') return [[{ text: c.result?.status === 'nothing_to_revoke' ? '✓ Nothing to revoke' : '✅ Revoked', callback_data: 'noop' }]];
  return [[{ text: c.approvalId ? '▶ Send the approved revoke' : '⛔ Revoke (set it to 0)', callback_data: `rv:${c.id}:${c.tag}` }]];
}
const textOf = (c) => (c.kind === 'summary' ? summaryText(c) : alertText(c));
const webhookOf = (c) => c.kind === 'summary'
  ? { type: 'allowance_alert_summary', alert: { chain: c.chain, owner: c.owner, total: c.total, severity: c.severity, tokens_known: false, entries: (c.entries ?? []).map((e) => ({ kind: e.kind, token: e.token, token_known: e.tokenKnown, spender: e.spender, severity: e.severity, flags: e.codes, amount: e.amount })) } }
  : ({ type: 'allowance_alert', alert: { chain: c.chain, chain_id: c.chainId ?? null, owner: c.owner, kind: c.kind, token: c.token, symbol: c.symbol, token_known: c.tokenKnown, spender: c.spender, severity: c.severity, flags: c.codes, amount: c.amount, unlimited: c.unlimited, revoke: c.kind === 'erc20' && !c.tokenKnown ? null : c.kind === 'erc20' ? { tool: 'revoke_allowance', args: { chain: c.chain, token: c.token, spender: c.spender } } : { tool: 'send_transaction', to: c.revokeTo, data: c.revokeData } } });

function cardFrom(row, report, now) {
  const id = randomBytes(6).toString('hex');
  const c = {
    id, chain: report.chain, chainId: report.chain_id ?? null, owner: lc(report.owner), kind: row.kind,
    token: lc(row.token.address), symbol: row.token.symbol ?? '???', tokenKnown: Boolean(row.token.known), symbolSource: row.token.source ?? null,
    spender: lc(row.spender.address), spenderLabel: row.spender.label ?? null, spenderType: row.spender.type ?? null,
    severity: row.severity, codes: riskCodes(row), reasons: (row.flags ?? []).map((f) => f.text), unlimited: Boolean(row.amount.unlimited), amount: row.amount.human,
    ...(row.expiration && { expiration: row.expiration }), ...(row.last_approval?.date && { approved: row.last_approval.date }),
    revokeTo: row.revoke?.to ?? null, revokeData: row.revoke?.data ?? null,
    status: 'queued', createdAt: now, attempts: 0, approvalId: null,
  };
  c.tag = tagOf(c);
  return c;
}
const entryOf = (row) => ({ kind: row.kind, token: lc(row.token.address), symbol: row.token.symbol ?? '???', tokenKnown: Boolean(row.token.known), spender: lc(row.spender.address), severity: row.severity, codes: riskCodes(row), amount: row.amount.human });
const worst = (a, b) => ((RANK[a] ?? 4) <= (RANK[b] ?? 4) ? a : b);
/** Folds `rows` into the summary waiting in the queue for this chain and wallet, or a new one. Returns the new card or null. */
function foldSummary(s, rows, report, now) {
  if (!rows.length) return null;
  const owner = lc(report.owner);
  const q = s.queue.map((id) => s.cards[id]).find((c) => c?.kind === 'summary' && c.chain === report.chain && c.owner === owner && c.status === 'queued');
  const entries = [...(q?.entries ?? []), ...rows.map(entryOf)];
  const uniq = [...new Map(entries.map((e) => [`${e.kind}:${e.token}:${e.spender}`, e])).values()].sort((a, b) => (RANK[a.severity] ?? 4) - (RANK[b.severity] ?? 4));
  const total = (q?.total ?? 0) + rows.length;
  const severity = rows.reduce((w, r) => worst(w, r.severity), q?.severity ?? 'none');
  if (q) { Object.assign(q, { entries: uniq.slice(0, SUMMARY_KEEP), total, severity, updatedAt: now }); return null; }
  const c = { id: randomBytes(6).toString('hex'), kind: 'summary', chain: report.chain, chainId: report.chain_id ?? null, owner, tokenKnown: false, entries: uniq.slice(0, SUMMARY_KEEP), total, severity, status: 'queued', createdAt: now, attempts: 0 };
  c.tag = tagOf(c);
  s.cards[c.id] = c;
  s.queue.push(c.id);
  return c;
}

/* ---------------- the pass ---------------- */

const listedOf = (a) => { const h = sanctionedEntry(a); return h ? { list: `${h.list}, ${h.list_date}`, kind: h.kind === 'malicious' ? 'malicious' : 'sanctions' } : null; };
const defaultOwner = async (chain) => { const a = lc(await agentAddress(chain)); return ADDR.test(a) ? a : null; };
function defaultInputs(chain) {
  let ledgerEntries = [];
  try { const s = ledgerSnapshot({ readOnly: true }); if (s.ok) ledgerEntries = s.entries; } catch { /* the curated tokens and known spenders still count */ }
  return chainInputs(chain, { ledgerEntries });
}

let running = null;
/**
 * One pass over every chain: read the allowances (unless another process did within the interval, or `force`), record
 * them, queue a card for each new risky one, then deliver what the rate limit allows. Never throws.
 * Injectable for tests: rpc, owners(chain), inputs(chain), watch, send(html, keyboard) -> message id, notify.
 */
export async function checkAllowances({ now = Date.now(), cfg = alertConfig, chains = execution.chains, force = false, rpc = dataRpc, owners = defaultOwner, inputs = defaultInputs, watch = watchAllowances, send = sendOwnerCard, notify = notifyOwner } = {}) {
  if (running) return running;
  running = (async () => {
    const res = { chains: [], queued: [], delivered: [], held: 0 };
    for (const chain of [...new Set(chains)].filter((c) => CHAINS[c])) {
      const r = { chain };
      res.chains.push(r);
      try {
        const owner = await owners(chain);
        if (!owner) { r.skipped = 'no agent wallet'; continue; }
        const key = `${chain}:${owner}`;
        // the cadence is shared: a pass another process started within the interval (less 30 s of slack) is enough
        const claim = locked((s) => {
          const c = s.chains[key] ?? (s.chains[key] = {});
          if (!force && Number.isFinite(c.claimAt) && now - c.claimAt < cfg.intervalMin * MIN - 30_000 && now >= c.claimAt) return null;
          c.claimAt = now;
          return { baselined: Boolean(c.baselined), lastCompleteAt: Number.isFinite(c.lastCompleteAt) && !future(c.lastCompleteAt, now) ? c.lastCompleteAt : null, rotate: Number.isInteger(c.rotate) && c.rotate >= 0 ? c.rotate : 0 };
        });
        if (!claim) { r.skipped = 'checked recently'; continue; }
        // after the baseline: the window since the last complete pass (plus an hour), at least a day, at most cfg.days
        const days = claim.baselined && claim.lastCompleteAt != null ? Math.min(cfg.days, Math.max(1, Math.ceil((now - claim.lastCompleteAt + HOUR) / DAY))) : cfg.days;
        const report = await watch({ chain, chainId: CHAINS[chain].id, owner, rpc, now, days, maxRequests: cfg.maxRequests, denylist: policy.denylist, listed: listedOf, agentWallet: true, rotate: claim.rotate, ...inputs(chain) });
        // complete: the chain head was read and every candidate was read live. trusted: every pair on a token Leeway knows,
        // every pin and known spender was read (junk Approval events on unknown tokens cannot hold it back). The baseline
        // needs trusted; the scan window only moves on complete, so pairs a pass skipped stay in the next window
        const sc = report.scanned ?? {};
        const complete = sc.to_block != null && sc.reads_complete === true;
        const trusted = sc.to_block != null && (sc.trusted_complete ?? sc.reads_complete) === true;
        Object.assign(r, { rows: report.allowances.length, complete, trusted, days, ...(report.unreadable?.length && { unreadable: report.unreadable.length }), ...(sc.untrusted_skipped && { skipped: sc.untrusted_skipped }) });
        const out = locked((s) => {
          const c = s.chains[key] ?? (s.chains[key] = {});
          const fresh = [];
          for (const row of report.allowances) {
            const k = pairKey(chain, owner, row), cur = snapOf(row);
            // a record dated in the future is not trusted (A-6): it could silence a pair for ever
            const prev = s.seen[k] && !future(s.seen[k].at, now) ? s.seen[k] : null;
            // on a token Leeway does not know, only a new pair or a new risk flag counts: its contract answers whatever it
            // likes and emits events at will, so a growing amount or a newer event says nothing
            const changed = row.token.known ? isChanged(prev, cur) : !prev || cur.codes.some((x) => !(prev.codes ?? []).includes(x));
            if (c.baselined && isRisky(row) && changed) fresh.push(row);
            s.seen[k] = { ...cur, at: now };
          }
          let baseline = null;
          if (!c.baselined && trusted) { c.baselined = true; c.baselineAt = now; baseline = { open: report.allowances.length, risky: report.allowances.filter(isRisky).length }; }
          if (complete) c.lastCompleteAt = now;
          if (trusted) c.trustedCompleteAt = now;
          c.rotate = Number.isInteger(sc.rotate_next) ? sc.rotate_next : 0;
          // cards on tokens Leeway knows, one per pair: the newest version of a pair replaces a card still waiting in the
          // queue. The rest (unknown tokens, and known ones past QUEUE_CAP) fold into one summary without a button (A-2)
          const known = fresh.filter((row) => row.token.known), folded = fresh.filter((row) => !row.token.known);
          const cards = [];
          for (const row of known) {
            const card = cardFrom(row, report, now);
            for (const id of s.queue) { const q = s.cards[id]; if (q && q.kind !== 'summary' && q.chain === card.chain && q.owner === card.owner && q.kind === card.kind && q.token === card.token && q.spender === card.spender) { delete s.cards[id]; } }
            s.queue = s.queue.filter((id) => s.cards[id]);
            const sameClass = s.queue.filter((id) => s.cards[id] && s.cards[id].kind !== 'summary' && listedToken(s.cards[id]) === listedToken(card)).length;
            if (sameClass >= (listedToken(card) ? QUEUE_CAP : LEDGER_QUEUE_CAP)) { folded.push(row); continue; }
            s.cards[card.id] = card;
            s.queue.push(card.id);
            cards.push(card);
          }
          const summary = foldSummary(s, folded, report, now);
          if (summary) cards.push(summary);
          // blind spots (A-1): tell the owner once a day per chain when a pass could not read every candidate. Junk pairs
          // skipped say so at once (they do not go away by themselves); failed reads only on the second pass in a row
          let blind = null;
          if (complete) { delete c.incomplete; delete c.incompleteSince; }
          else if (sc.to_block != null) {
            c.incomplete = (Number.isInteger(c.incomplete) ? c.incomplete : 0) + 1;
            if (!Number.isFinite(c.incompleteSince) || future(c.incompleteSince, now)) c.incompleteSince = now;
            const recent = Number.isFinite(c.blindAt) && !future(c.blindAt, now) && now - c.blindAt < DAY;
            if (!recent && (sc.untrusted_skipped > 0 || c.incomplete >= 2)) { c.blindAt = now; blind = { events: sc.events ?? 0, read: sc.pairs_read ?? 0, skipped: sc.untrusted_skipped ?? 0, failed: report.unreadable?.length ?? 0, trusted }; }
          }
          prune(s, now);
          return { cards, baseline, folded: folded.length, blind };
        });
        r.alerts = out.cards.length;
        if (out.folded) r.folded = out.folded;
        res.queued.push(...out.cards.map((x) => x.id));
        if (out.blind) {
          const b = out.blind;
          r.blind = b;
          const html = [
            `<b>Leeway radar · allowance alerts partly blind on ${esc(chain)}</b>`,
            `The last pass over the agent wallet <code>${esc(owner)}</code> found ${b.events} token/spender pair(s) in Approval events and read ${b.read} pair(s) live.`,
            ...(b.skipped ? [`${b.skipped} pair(s) on tokens Leeway does not know were not read this pass (any contract can emit Approval events for any wallet; a flood of them is a known trick to hide a real one). The alerts read the rest in the next passes.${b.trusted ? ' Every pair on a token Leeway knows was read.' : ''}`] : []),
            ...(b.failed ? [`${b.failed} read(s) failed (RPC trouble, or not a token)${b.trusted ? '' : ', including pairs on tokens Leeway knows: those are not watched until the reads work again'}.`] : []),
            `Run <code>leeway-mcp allowances --chain ${esc(chain)}</code> to see what is open. This notice repeats at most once a day.`,
          ].join('\n');
          try { r.blindVia = await notify({ html, webhook: { type: 'allowance_alerts_blind', chain, owner, events: b.events, read: b.read, skipped: b.skipped, failed: b.failed, trusted_complete: b.trusted } }); } catch { r.blindVia = []; }
        }
        if (out.baseline) {
          r.baseline = out.baseline;
          if (out.baseline.risky > 0) {
            const html = `<b>Leeway radar · allowance alerts on</b>\nWatching ${out.baseline.open} open allowance(s) of the agent wallet <code>${esc(owner)}</code> on ${esc(chain)}. ${out.baseline.risky} risky allowance(s) were already open before alerts started: they get no card. Run <code>leeway-mcp allowances --chain ${esc(chain)}</code> to review and revoke them. New ones from now on get a card with a Revoke button.`;
            try { r.baselineVia = await notify({ html, webhook: { type: 'allowance_alerts_baseline', chain, owner, open: out.baseline.open, risky: out.baseline.risky } }); } catch { r.baselineVia = []; }
          }
        }
      } catch (e) { r.error = scrubRpcUrls(String(e?.message ?? e)).slice(0, 200); }
    }
    Object.assign(res, await deliverQueued({ now, cfg, send, notify }));
    return res;
  })();
  try { return await running; } finally { running = null; }
}

function prune(s, now) {
  // a seen record dated in the future would silence its pair (A-6): dropped, the pair is read as new
  for (const [k, v] of Object.entries(s.seen)) if (!Number.isFinite(v?.at) || now - v.at > 30 * DAY || future(v.at, now)) delete s.seen[k];
  for (const [id, c] of Object.entries(s.cards)) { const t = c?.sentAt ?? c?.createdAt ?? 0; if (!s.queue.includes(id) && c?.status !== 'sending' && (now - t > 7 * DAY || future(t, now))) delete s.cards[id]; }
  s.deliveries = recentOnly(s.deliveries, now);
  s.summaryDeliveries = recentOnly(s.summaryDeliveries ?? [], now);
}
const recentOnly = (list, now) => list.filter((t) => now - t < HOUR && !future(t, now));

/**
 * Sends the queued cards the rate limit allows (a critical card always), highest severity first. A card is taken out of
 * the queue under the lock before it is sent, so two processes never send it twice; a send that reached no channel puts
 * it back (three attempts).
 */
const sendingHere = new Map(); // card id -> sends running in this process
export async function deliverQueued({ now = Date.now(), cfg = alertConfig, send = sendOwnerCard, notify = notifyOwner } = {}) {
  const picked = locked((s) => {
    s.deliveries = recentOnly(s.deliveries, now);
    s.summaryDeliveries = recentOnly(s.summaryDeliveries ?? [], now);
    // a card left 'sending' by a process that died mid-send goes back to the queue (A-4); a send still running in this
    // process is left alone for ten minutes (a send that hangs longer is given up). It keeps its id, so it is queued once
    for (const c of Object.values(s.cards)) {
      if (c?.status !== 'sending' || s.queue.includes(c.id) || (sendingHere.has(c.id) && now - c.sentAt < 10 * MIN)) continue;
      if (!Number.isFinite(c.sentAt) || now - c.sentAt > STALE_SENDING || future(c.sentAt, now)) {
        if ((c.attempts ?? 0) < 3) { c.status = 'queued'; c.requeuedAt = now; s.queue.push(c.id); } else c.status = 'failed';
      }
    }
    // cards on tokens Leeway knows first (highest severity first), then the summary of the unknown ones (A-2)
    // and on tokens Leeway lists (curated, x402) before tokens it knows only from the ledger (L-1)
    const trust = (c) => (c.kind !== 'summary' && c.tokenKnown ? (listedToken(c) ? 0 : 0.5) : 1);
    const order = s.queue.map((id) => s.cards[id]).filter(Boolean).sort((a, b) => trust(a) - trust(b) || (RANK[a.severity] ?? 4) - (RANK[b.severity] ?? 4) || a.createdAt - b.createdAt);
    const out = [];
    for (const c of order) {
      if (trust(c) === 1) {
        // a summary (or an older single card on an unknown token) has its own budget and is never sent at once
        if (s.summaryDeliveries.length >= SUMMARY_PER_HOUR) continue;
        s.summaryDeliveries.push(now);
      } else if (c.severity !== 'critical' || !listedToken(c)) {
        // a critical card on a token Leeway lists (denylisted or listed spender) is never held back and does not count; on
        // a token known only from the ledger it goes first within that token class's budget (its contract may emit Approval
        // events naming any listed address, so a bypass there would let it flood the chat)
        if (s.deliveries.length >= cfg.maxPerHour) continue;
        if (!listedToken(c) && s.deliveries.length >= Math.ceil(cfg.maxPerHour / 2)) continue;
        s.deliveries.push(now);
      }
      c.status = 'sending'; c.sentAt = now; c.attempts = (c.attempts ?? 0) + 1;
      out.push({ ...c });
    }
    const taken = new Set(out.map((c) => c.id));
    s.queue = s.queue.filter((id) => s.cards[id] && !taken.has(id));
    return { out, held: s.queue.length };
  });
  const delivered = [];
  for (const c of picked.out) {
    const html = textOf(c);
    let messageId = null, via = [];
    sendingHere.set(c.id, (sendingHere.get(c.id) ?? 0) + 1);
    try {
      try { messageId = await send(html, cardButtons(c)); } catch { messageId = null; }
      try { via = await notify({ html, webhook: webhookOf(c), telegram: false }); } catch { via = []; }
    } finally { const n = (sendingHere.get(c.id) ?? 1) - 1; if (n > 0) sendingHere.set(c.id, n); else sendingHere.delete(c.id); }
    if (messageId != null) via = ['telegram', ...via];
    locked((s) => {
      const x = s.cards[c.id];
      // gone, or sent again since (this send hung and was given up): a late answer changes nothing
      if (!x || x.sentAt !== c.sentAt || x.status !== 'sending') return;
      x.via = via; if (messageId != null) x.messageId = messageId;
      if (via.length) x.status = 'sent';
      else if (x.attempts < 3) { x.status = 'queued'; if (!s.queue.includes(x.id)) s.queue.push(x.id); }
      else x.status = 'failed';
    });
    delivered.push({ id: c.id, via, messageId, html });
  }
  return { delivered, held: picked.held };
}

/* ---------------- the Revoke button ---------------- */

const inflight = new Map();
/** Resolves when every revoke started by a press in this process has finished (tests, shutdown). */
export const pendingRevokes = () => Promise.all([...inflight.values()]);
async function defaultRevoke({ chain, token, spender, approvalId }) {
  const [{ revokeAllowance }, { ctx }] = await Promise.all([import('./allowances.js'), import('./tools.js')]);
  return revokeAllowance(ctx, { chain, token, spender, approvalId: approvalId ?? undefined });
}
const usable = (id) => { try { const a = getApproval(id); return Boolean(a && (a.status === 'pending' || (a.status === 'approved' && !a.used && a.usable !== false))); } catch { return false; } };
const cutText = (s, n) => { const t = scrubRpcUrls(String(s ?? '')).replace(/[\r\n\t]+/g, ' '); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/**
 * A press on a card's Revoke button (telegram.js routes "rv" presses from the owner chat here). Answers at once; the
 * revoke runs in the background through `revoke` (default: the revoke_allowance tool's own path and gate), then the
 * result is sent to the owner chat and the card's button is updated. Returns the note Telegram shows.
 */
export function handleRevokePress({ id, tag, by = 'telegram', messageId = null, revoke = defaultRevoke, now = Date.now(), message = sendOwnerMessage, edit = editOwnerCardButtons } = {}) {
  if (!ID.test(String(id ?? '')) || !TAG.test(String(tag ?? ''))) return 'This button carries no valid alert id: run `leeway-mcp allowances`';
  if (inflight.has(id)) return 'This revoke is already running: the result follows in this chat';
  const pick = locked((s) => {
    const c = s.cards[id];
    if (!c) return { note: 'This alert is no longer known (older than a week, or from another state folder): run `leeway-mcp allowances` for the exact revoke' };
    if (tag !== tagOf(c)) return { note: 'This button does not match the alert: use the latest alert message' };
    if (c.kind === 'summary') return { note: 'A summary has no revoke: run `leeway-mcp allowances` for the exact calls' };
    if (c.kind !== 'erc20') return { note: 'Permit2 allowances are revoked with send_transaction and your approval: see the alert text' };
    // no one-tap revoke on a token Leeway does not know (A-3), also for a card made before this rule
    if (!c.tokenKnown) return { note: 'Unknown token: verify the contract first, then revoke with the exact call from `leeway-mcp allowances` (through your policy gate)' };
    if (!CHAINS[c.chain] || !ADDR.test(c.token) || !ADDR.test(c.spender)) return { note: 'This alert is malformed: run `leeway-mcp allowances`' };
    if (c.status === 'done') return { note: c.result?.status === 'nothing_to_revoke' ? 'Nothing to revoke: the allowance was already 0' : 'Already revoked' };
    c.pressedAt = now; c.pressedBy = String(by).slice(0, 80);
    return { card: { ...c } };
  });
  if (!pick.card) return pick.note;
  const c = pick.card;
  const p = (async () => {
    let r;
    try { r = await revoke({ chain: c.chain, token: c.token, spender: c.spender, approvalId: c.approvalId ?? null }); } catch (e) { r = { status: 'error', reason: String(e?.message ?? e) }; }
    const head = `${esc(c.symbol)} <code>${esc(c.token)}</code> → spender <code>${esc(c.spender)}</code> on ${esc(c.chain)}`;
    let html, status = c.status, approvalId = c.approvalId ?? null;
    if (r?.status === 'sent' || r?.status === 'proposed') {
      status = 'done';
      html = `<b>Leeway · allowance revoke ${r.status === 'proposed' ? 'proposed to the Safe' : 'sent'}</b>\n${head}\napprove(spender, 0)${r.hash ? ` · tx <code>${esc(r.hash)}</code>` : ''}${r.status === 'proposed' ? ': the Safe owners sign it' : ''}`;
    } else if (r?.status === 'nothing_to_revoke') {
      status = 'done';
      html = `<b>Leeway · nothing to revoke</b>\n${head}\nThe allowance is already 0. Nothing was signed.`;
    } else if (r?.status === 'pending_approval') {
      status = 'parked'; approvalId = /^[0-9A-F]{6,16}$/i.test(String(r.approval_id)) ? String(r.approval_id) : null;
      html = `<b>Leeway · revoke waits for your approval</b>\n${head}\nThe policy asked for a human: approve request <code>${esc(approvalId ?? '?')}</code> in its approval message (or <code>leeway-mcp approve ${esc(approvalId ?? '<id>')}</code>), then press “Send the approved revoke” on the alert.`;
    } else {
      if (approvalId && !usable(approvalId)) approvalId = null;
      status = approvalId ? 'parked' : 'sent';
      html = `<b>Leeway · revoke not done</b>\n${head}\n${r?.status === 'failed' ? 'Signed but not sent' : r?.status === 'blocked' ? 'Refused by the gate' : 'Could not run'}: ${esc(cutText(r?.reason ?? r?.error ?? r?.status ?? 'unknown', 300))}\nNothing was revoked. Press Revoke again to retry, or run <code>leeway-mcp allowances --chain ${esc(c.chain)}</code>.`;
    }
    const card = locked((s) => {
      const x = s.cards[id];
      if (!x) return null;
      Object.assign(x, { status, approvalId, result: { status: r?.status ?? 'error', at: now, ...(r?.hash && { hash: String(r.hash).slice(0, 80) }) } });
      return { ...x };
    });
    try { await message(html); } catch { /* the card still shows the state */ }
    if (card && Number.isInteger(messageId ?? card.messageId)) { try { await edit(messageId ?? card.messageId, cardButtons(card)); } catch { /* */ } }
    return { status: r?.status ?? 'error', result: r, card };
  })();
  inflight.set(id, p);
  p.finally(() => inflight.delete(id));
  return c.approvalId ? '⏳ Sending the approved revoke: the result follows in this chat' : '⏳ Revoke requested: it runs through your policy gate, the result follows in this chat';
}

/* ---------------- start ---------------- */

// ledger entries that may have granted an allowance: approve, increaseAllowance, Permit2 approve, permit, and swaps
const APPROVE_SELECTORS = new Set(['0x095ea7b3', '0x39509351', '0xd73dd623', '0x87517c45', '0xd505accf', '0x2b67b570']);
const grantsAllowance = (e) => typeof e?.valueUsd === 'number' && (APPROVE_SELECTORS.has(lc(e.method)) || e.tool === 'swap');
let started = false;
/** Starts the alerts in a server process: a pass soon after start, every interval, and after a ledger entry that may have granted an allowance. */
export function startAllowanceAlerts({ cfg = alertConfig } = {}) {
  if (started || !cfg.enabled) return false;
  started = true;
  onRevokePress((p) => handleRevokePress(p));
  const run = (force = false) => { checkAllowances({ cfg, force }).catch(() => {}); };
  setTimeout(() => run(), 5_000).unref?.();
  setInterval(() => run(), cfg.intervalMin * MIN).unref?.();
  // the queue drains as the rate limit allows, between passes too
  setInterval(() => { deliverQueued({ cfg }).catch(() => {}); }, 5 * MIN).unref?.();
  let soon = null;
  onLedgerAppend((e) => { if (!grantsAllowance(e) || soon) return; soon = setTimeout(() => { soon = null; run(true); }, 20_000); soon.unref?.(); });
  return true;
}
