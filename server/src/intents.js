// Intent mandates: the owner approves an agent's INTENT once, as a scoped, signed mandate, and the server then checks
// that every transaction it covers matches that scope exactly.
//
//   propose_intent (MCP)   the agent submits a structured intent: action (swap, transfer, x402, contract-call), chain,
//                          assets, max total and per-transaction USD, counterparties (recipients or merchant hosts) or a
//                          contract with method pins, exact allowance pins, max slippage for swaps, validity window,
//                          max number of transactions and a purpose. It only creates a PENDING request.
//   owner                  approves it in the Telegram owner chat (the message shows the whole scope; the button is bound
//                          to a hash of it) or with `leeway-mcp intent approve <id>` (owner passphrase with an owner key).
//                          Ending a mandate is owner-only too: `leeway-mcp intent end <id>`.
//
// The vocabulary follows Google's Agent Payments Protocol (AP2 v0.1 "IntentMandate": natural-language description,
// merchants, expiry) and the wallet permission work around ERC-7715 / ERC-7710 and MetaMask's caveat enforcers (allowed
// targets, allowed methods, value limits, limited calls, timestamps). See docs/INTENTS.md for the comparison.
//
// What a mandate can and cannot do (enforced in claimMandate, policy.js, and coverByMandate below):
//   - it only stands in for the owner's approval of a spend that needs one because of the approval rule, the
//     per-transaction limit or the remaining daily budget, plus (contract-call only) the strict contract-call rule for
//     the pinned contract and methods, and an allowance only when the mandate pins that exact token, spender and amount
//   - it never overrides a deny (deny lists, flagged counterparties, the hard cap, the allowlist), never waives a velocity
//     limit, a counterparty budget, unknown reputation, unpriced value, simulation warnings, an authority change
//     (ownership, admin, roles, upgrades, account owners or modules) or the equity guardrails
//   - a spend is charged to exactly one permission: a grant or session that covers it is used first (unchanged), the
//     mandate only when neither does, and its use is recorded as a mandate_used ledger entry, so nothing counts twice
//   - budget and count are computed from the hash-chained ledger plus in-flight claims, under the ledger lock; a ledger
//     that fails its chain or went backwards stops every mandate
//   - with an owner key, a mandate counts only with the owner's signature (CLI) or the server's Telegram attestation
//     over its id, scope hash and validity, checked on every use; the ledger records the approval (mandate_created) with
//     the same scope hash and end, and a mandate whose record is missing or different covers nothing
//   - team mode (team.js): a mandate is approved only when the quorum LEEWAY_QUORUM sets for it (kind:mandate, its
//     max_total_usd as the value, its agent) has approved it, each vote signed by its approver over (id, scope hash,
//     request expiry) and recorded in the ledger (approval_vote); the votes are checked again on every use
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { policy, intentsFile, recordMandateCreated, recordMandateEnded, mandateUsage, mandateLedgerOk, claimMandate, normSessionMerchant, checkGrantAgent, recordVote, ledgerVotes, recordEvent, setMandateNamesResolver, normCounterparty, deniedBy } from './policy.js';
import { teamEnabled, requirementFor, tally, castVote, verifyVote, getApprover, progressText, needCount, repeatVoteRefusal, notApproverMessage } from './team.js';
import { ownerKeyConfigured, ownerProofRequired, proofFor, verifyProof, OWNER_KEY_HINT } from './owner.js';
import { probationTeamProblem } from './probation.js';
import { readNumEnv, unattendedSetting, UNATTENDED_REASON } from './config.js';
import { CHAINS, X402_USDC as X402_PINS, pinSymbol, pinSchemes } from './data.js';
import { x402AssetsText } from './x402-networks.js';
import { TOKENS } from './onchain.js';
import { ACCOUNT_CALL } from './contracts.js';
import { screenPayload } from './sanctions.js';
import { withFileLock } from './lockfile.js';

const HOUR_MS = 3600_000;
const lc = (s) => String(s ?? '').toLowerCase();
const round = (n) => Number(Number(n).toFixed(6));
export const INTENT_ACTIONS = ['swap', 'transfer', 'x402', 'contract-call'];
export const INTENT_ID_RE = /^M[0-9A-F]{16}$/i;
const ADDR = /^0x[0-9a-f]{40}$/;
// x402 settles in the asset pinned per chain (data.js X402_USDC, every network x402_pay settles on): Circle USDC, and
// USDG on Robinhood Chain
const X402_USDC = Object.fromEntries(Object.entries(X402_PINS).map(([c, p]) => [c, p.address]));
// x402 schemes a mandate may name: exact (one EIP-3009 authorization for the price) and upto (Permit2, charged at the
// maximum). A mandate covers only the schemes it names; without any, exact only.
export const X402_SCHEMES = ['exact', 'upto'];
// wire protocols an x402 mandate may name (MPP preview, docs/MPP.md): without any, it covers both
export const X402_PROTOCOLS = ['x402', 'mpp'];
const MAX_PENDING = 10, MAX_LIST = 20, MAX_TX = 1000, MAX_UNLIMITED = 2n ** 255n;
// a pending request expires like an approval request (LEEWAY_APPROVAL_TTL_MIN, validated in approvals.js)
const ttlMin = () => readNumEnv('LEEWAY_APPROVAL_TTL_MIN', 15, { min: 0, max: 1440, minExclusive: true, failClosed: 0 }).value;

/* ---------------- store ---------------- */
const read = () => { try { const d = JSON.parse(fs.readFileSync(intentsFile, 'utf8')); return Array.isArray(d.intents) ? d.intents.filter((x) => x && typeof x === 'object') : []; } catch { return []; } };
function write(intents) {
  fs.mkdirSync(path.dirname(intentsFile), { recursive: true });
  const tmp = `${intentsFile}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ intents }, null, 2));
  fs.renameSync(tmp, intentsFile);
}
// Cross-process lock around every read-modify-write of intents.json: the shared lock file of lockfile.js (owner, token and
// heartbeat), as approvals.js uses since 1.5.1. A waiter breaks it only when its holder is gone or its heartbeat is older
// than LOCK.staleMs, never because it is held long (a holder waiting for the ledger lock inside it keeps its heartbeat
// fresh), and a holder removes it only while it still holds its own token (red team round 1, 19). Lock order: the intents
// lock first, then the ledger lock inside it.
const locked = (fn) => withFileLock(fn, intentsFile + '.lock');
// the one stored request with this id; two sharing an id (a hand-edited file) are never acted on
function only(items, id) {
  const key = String(id ?? '').trim().toUpperCase();
  const all = items.filter((x) => x.id === key);
  if (all.length > 1) throw new Error(`intent ${key} is ambiguous: ${all.length} stored requests share this id; check ${intentsFile}`);
  return all[0] ?? null;
}

/* ---------------- scope ---------------- */
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v ?? null));
/** SHA-256 of the canonical scope: what the Telegram button, the owner signature and the ledger entry are bound to. */
export const scopeHashOf = (scope) => crypto.createHash('sha256').update(canonical(scope)).digest('hex');

const symbolOf = (chain, a) => (a === 'native' ? CHAINS[chain]?.symbol ?? 'native' : Object.entries(TOKENS[chain] || {}).find(([, [x]]) => lc(x) === a)?.[0] ?? (X402_USDC[chain] === a ? pinSymbol(X402_PINS[chain]) : null));
// "native", the chain's native symbol, a curated symbol (TOKENS) or a 0x address -> "native" or a lower-case address
function asset(chain, raw) {
  const s = String(raw ?? '').trim();
  if (!s) throw new Error('an asset is empty');
  if (lc(s) === 'native' || s.toUpperCase() === CHAINS[chain].symbol) return 'native';
  if (ADDR.test(lc(s))) return lc(s);
  const hit = TOKENS[chain]?.[s.toUpperCase()];
  if (hit) return lc(hit[0]);
  if (X402_USDC[chain] && s.toUpperCase() === pinSymbol(X402_PINS[chain])) return X402_USDC[chain];
  throw new Error(`unknown asset "${s}" on ${chain}: use native, a curated symbol (${[CHAINS[chain].symbol, ...Object.keys(TOKENS[chain] || {})].join(', ')}) or a 0x token address`);
}
// Allowance pins are priced (red team round 1, 32/68): an allowance moves nothing when it is signed, but its spender can
// take up to the pinned amount later, so a pin is charged to the mandate like a spend of that amount. Only USD stablecoins
// Leeway knows are priced, at $1 per token (the curated USDC, USDT and DAI and the x402 USDC of each network, with their
// decimals): a pin in any other token cannot be bounded by the mandate budget and is refused (fail closed).
const PIN_STABLES = (() => {
  const m = new Map();
  for (const [chain, list] of Object.entries(TOKENS)) for (const [sym, [addr, dec]] of Object.entries(list)) if (['USDC', 'USDT', 'DAI'].includes(sym)) m.set(`${chain}:${lc(addr)}`, { symbol: sym, decimals: dec });
  for (const [chain, p] of Object.entries(X402_PINS)) if (p?.address && Number.isInteger(p.decimals)) m.set(`${chain}:${lc(p.address)}`, { symbol: 'USDC', decimals: p.decimals });
  return m;
})();
const unitsText = (raw, dec) => { const v = BigInt(raw), d = 10n ** BigInt(dec), f = (v % d).toString().padStart(dec, '0').replace(/0+$/, ''); return `${(v / d).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${f ? `.${f}` : ''}`; };
/** A pin's token, human amount and USD value ({symbol, decimals, amount, usd}), or null when Leeway cannot price it. */
export function pinValue(chain, token, amountRaw) {
  const st = PIN_STABLES.get(`${chain}:${lc(token)}`);
  if (!st) return null;
  let raw;
  try { raw = BigInt(String(amountRaw)); } catch { return null; }
  if (raw < 0n) return null;
  return { symbol: st.symbol, decimals: st.decimals, amount: unitsText(raw, st.decimals), usd: Number(raw) / 10 ** st.decimals };
}
const set = (xs) => [...new Set(xs)].sort();
const none = (v) => v == null || (Array.isArray(v) && !v.length) || v === '';
const usdNum = (v, name) => { const n = Number(v); if (!(Number.isFinite(n) && n > 0)) throw new Error(`${name} must be a positive USD value`); return round(n); };

/**
 * Validates an agent's proposed intent and returns the canonical scope (the exact thing the owner approves). Throws on
 * anything outside the rules: unknown action or chain, fields that do not belong to the action, limits above
 * LEEWAY_INTENT_MAX_USD / LEEWAY_INTENT_MAX_HOURS or the hard cap, denylisted counterparties, wildcard merchants,
 * unlimited allowance pins.
 */
export function canonScope(input = {}) {
  const action = String(input.action ?? '');
  if (!INTENT_ACTIONS.includes(action)) throw new Error(`action must be one of ${INTENT_ACTIONS.join(', ')}`);
  const chain = String(input.chain ?? '');
  if (!CHAINS[chain]) throw new Error(`unknown chain "${chain}"`);
  if (action === 'x402' && !X402_USDC[chain]) throw new Error(`x402 mandates settle on the networks x402_pay pays on only, in the asset pinned there (${x402AssetsText()})`);
  const maxTotalUsd = usdNum(input.max_total_usd, 'max_total_usd'), maxPerTxUsd = usdNum(input.max_per_tx_usd, 'max_per_tx_usd');
  const cap = Math.min(policy.intentMaxUsd, policy.hardCapUsd);
  if (maxTotalUsd > cap) throw new Error(`max_total_usd $${maxTotalUsd} is above LEEWAY_INTENT_MAX_USD ($${cap})`);
  if (maxPerTxUsd > maxTotalUsd) throw new Error('max_per_tx_usd must be at most max_total_usd');
  const hours = Number(input.valid_hours ?? input.hours); // valid_hours from the MCP tool, hours internally
  if (!(Number.isFinite(hours) && hours > 0)) throw new Error('valid_hours must be a positive number');
  if (hours > policy.intentMaxHours) throw new Error(`valid_hours ${hours} is above LEEWAY_INTENT_MAX_HOURS (${policy.intentMaxHours}h)`);
  const maxTx = Number(input.max_transactions);
  if (!(Number.isInteger(maxTx) && maxTx >= 1 && maxTx <= MAX_TX)) throw new Error(`max_transactions must be a whole number from 1 to ${MAX_TX}`);
  const purpose = String(input.purpose ?? '').replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ').trim();
  if (!purpose || purpose.length > 280) throw new Error('purpose must be 1 to 280 characters');
  const deny = (x) => { const e = deniedBy(x); if (e) throw new Error(e === x ? `${x} is on the denylist` : `${x} is on the denylist (a subdomain of ${e})`); };
  // multi-agent mode: a mandate is bound to the one agent that proposed it (part of the scope and its hash, so the owner
  // approves and signs it); single-agent mode: no agent, and the scope is as before
  const agent = checkGrantAgent(input.agent ?? null);
  const scope = { v: 1, action, chain, assets: [], buyAssets: null, counterparties: null, contract: null, methods: null, allowances: null, maxSlippageBps: null, maxTotalUsd, maxPerTxUsd, hours: round(hours), maxTx, purpose, ...(agent && { agent }) };
  const must = (cond, msg) => { if (!cond) throw new Error(msg); };
  const forbid = (names) => { for (const n of names) must(none(input[n]), `${n} does not apply to ${action} mandates`); };
  const list = (v, name, max) => { must(Array.isArray(v) && v.length >= 1 && v.length <= max, `${name} must list 1 to ${max} entries`); return v; };
  if (action !== 'x402') forbid(['schemes', 'protocols']);
  if (action === 'swap') {
    forbid(['counterparties', 'contract', 'methods', 'allowances']);
    scope.assets = set(list(input.assets, 'assets (the tokens that may be sold)', 10).map((a) => asset(chain, a)));
    scope.buyAssets = set(list(input.buy_assets, 'buy_assets', 10).map((a) => asset(chain, a)));
    const bps = Number(input.max_slippage_bps);
    must(Number.isInteger(bps) && bps >= 1 && bps <= 300, 'max_slippage_bps must be a whole number from 1 to 300 for swaps');
    scope.maxSlippageBps = bps;
  } else if (action === 'transfer') {
    forbid(['buy_assets', 'contract', 'methods', 'allowances', 'max_slippage_bps']);
    scope.assets = set(list(input.assets, 'assets', 10).map((a) => asset(chain, a)));
    scope.counterparties = set(list(input.counterparties, 'counterparties (recipient addresses)', 20).map((x) => { const a = lc(String(x).trim()); must(ADDR.test(a), `transfer counterparties are 0x recipient addresses, got "${x}"`); deny(a); return a; }));
  } else if (action === 'x402') {
    forbid(['buy_assets', 'contract', 'methods', 'allowances', 'max_slippage_bps']);
    if (!none(input.assets)) for (const a of input.assets) must(asset(chain, a) === X402_USDC[chain], `x402 mandates on ${chain} pay in ${pinSymbol(X402_PINS[chain])} only`);
    scope.assets = [X402_USDC[chain]];
    const schemes = none(input.schemes) ? ['exact'] : list(input.schemes, 'schemes', 2).map((x) => String(x).trim().toLowerCase());
    for (const x of schemes) must(X402_SCHEMES.includes(x), `x402 schemes must be exact or upto ("${x}")`);
    for (const x of schemes) must(pinSchemes(X402_PINS[chain]).includes(x), `x402_pay pays ${pinSymbol(X402_PINS[chain])} on ${chain} with ${pinSchemes(X402_PINS[chain]).join(' or ')} only ("${x}")`);
    scope.schemes = set(schemes);
    // protocols (MPP preview): the wire protocols the mandate covers. Absent: both (an x402 mandate for a host covers an MPP
    // charge to the same host, bounded identically); named: only those. Not stored when absent, so older mandates keep their hash
    if (!none(input.protocols)) {
      const protocols = list(input.protocols, 'protocols', 2).map((x) => String(x).trim().toLowerCase());
      for (const x of protocols) must(X402_PROTOCOLS.includes(x), `x402 protocols must be x402 or mpp ("${x}")`);
      scope.protocols = set(protocols);
    }
    scope.counterparties = set(list(input.counterparties, 'counterparties (merchant hosts)', 20).map((x) => {
      must(!String(x).trim().startsWith('*'), `x402 mandates name exact merchant hosts, not wildcards ("${x}")`);
      const h = normSessionMerchant(x);
      deny(h.replace(/:\d+$/, ''));
      return h;
    }));
  } else {
    forbid(['buy_assets', 'counterparties', 'max_slippage_bps']);
    const to = lc(String(input.contract ?? '').trim());
    must(ADDR.test(to), 'contract-call mandates need the contract address (contract)');
    deny(to);
    scope.contract = to;
    scope.methods = set(list(input.methods, 'methods (4-byte selectors)', 10).map((m) => { const x = lc(String(m).trim()); must(/^0x[0-9a-f]{8}$/.test(x), `a method pin is a 4-byte selector such as 0xa9059cbb, got "${m}"`); return x; }));
    scope.assets = set((input.assets ?? []).map((a) => asset(chain, a)));
    if (!none(input.allowances)) {
      scope.allowances = list(input.allowances, 'allowances', 5).map((x) => {
        const token = lc(x?.token), spender = lc(x?.spender), amount = String(x?.amount_atomic ?? '').trim();
        must(ADDR.test(token) && ADDR.test(spender), 'an allowance pin needs token and spender addresses');
        must(/^\d+$/.test(amount) && BigInt(amount) > 0n, 'an allowance pin needs amount_atomic, a positive whole number of the token\'s smallest unit');
        must(BigInt(amount) < MAX_UNLIMITED, 'an allowance pin cannot be unlimited');
        const pv = pinValue(chain, token, amount);
        must(pv, `an allowance pin must be in a USD stablecoin Leeway can price (USDC, USDT or DAI on ${chain}): ${token} cannot be charged to the mandate budget, so an allowance of it needs the owner each time`);
        must(pv.usd <= maxPerTxUsd, `the allowance pin of ${pv.amount} ${pv.symbol} (about $${round(pv.usd)}) is above max_per_tx_usd ($${maxPerTxUsd}): a pin is charged to the mandate like a spend of its amount`);
        deny(spender);
        return { token, spender, amount: BigInt(amount).toString() };
      }).sort((a, b) => canonical(a).localeCompare(canonical(b)));
    }
  }
  return scope;
}

/* ---------------- views ---------------- */
// what the owner signs when approving (owner key mode): this request, this exact scope, this validity window
const mandatePayload = (i) => ({ t: 'leeway-intent', v: 1, id: i.id, scopeHash: i.scopeHash, validFrom: i.validFrom, validUntil: i.validUntil });
const past = (iso, now) => !(now <= Date.parse(iso));
const endedSeenHere = new Set();
// team mode: what each approver signs for a mandate, and the votes counted against its quorum
const mandateRef = (i) => ({ subject: 'mandate', id: i.id, hash: i.scopeHash, useBy: i.expiresAt ?? null });
const mandateTally = (i) => tally(mandateRef(i), i.votes, requirementFor({ kind: 'mandate', valueUsd: i.scope?.maxTotalUsd, agentId: i.scope?.agent ?? null }), { ledger: ledgerVotes('mandate', i.id) });

function statusOf(i, now, u = null) {
  if (i.status === 'pending') return past(i.expiresAt, now) ? 'expired' : 'pending';
  if (i.status === 'denied') return 'denied';
  if (i.status !== 'approved') return 'invalid';
  let hash = null;
  try { hash = scopeHashOf(i.scope); } catch { /* invalid below */ }
  if (!hash || hash !== i.scopeHash || !INTENT_ID_RE.test(i.id)) return 'invalid';
  // the approval is recorded in the hash-chained ledger with the same scope hash and end: a file edit cannot widen it
  if (!u?.created || u.created.scopeHash !== i.scopeHash || u.created.validUntil !== i.validUntil) return 'unrecorded';
  if (i.endedAt || u.ended || endedSeenHere.has(i.id)) { endedSeenHere.add(i.id); return 'ended'; }
  // 1.9.0 probation (probation.js probationTeamProblem): in team mode the votes are bounded like the owner key on
  // probation, so an intent mandate (a standing authority) counts for nothing while it lasts
  if (teamEnabled() ? !mandateTally(i).met || Boolean(probationTeamProblem(mandatePayload(i))) : ownerProofRequired() && !verifyProof(mandatePayload(i), i.proof)) return 'unsigned';
  if (!(Date.parse(i.validUntil) - Date.parse(i.validFrom) <= i.scope.hours * HOUR_MS + 1000)) return 'invalid';
  if (now < Date.parse(i.validFrom)) return 'not_yet_valid';
  if (past(i.validUntil, now) || now === Date.parse(i.validUntil)) return 'expired';
  // limits tightened after the approval apply at once
  if (i.scope.maxTotalUsd > Math.min(policy.intentMaxUsd, policy.hardCapUsd) || i.scope.hours > policy.intentMaxHours) return 'over_limit';
  const remaining = round(i.scope.maxTotalUsd - u.spentUsd - u.inFlightUsd);
  if (remaining <= 0 || i.scope.maxTx - u.transactions - u.inFlight <= 0) return 'used_up';
  return 'active';
}

// New recipients (policy.js recipientKnown, LEEWAY_NEW_RECIPIENT): the counterparties an approved mandate names are
// known to the owner: a transfer's recipients, an x402 mandate's merchants, a contract-call mandate's contract. Only a
// mandate the owner approved and the ledger records (not invalid, unrecorded or unsigned), for the same agent. One the
// owner ended is the owner taking the trust back: its counterparties are new again (an expired one still names them)
const NAMED_STATUSES = new Set(['active', 'used_up', 'expired', 'over_limit', 'not_yet_valid']);
setMandateNamesResolver((usage, now, agentId) => {
  const out = new Set();
  for (const i of read()) {
    if (i.status !== 'approved' || !i.scope || (i.scope.agent ?? null) !== (agentId ?? null)) continue;
    let st = 'invalid';
    try { st = statusOf(i, now, usage(i.id)); } catch { /* invalid */ }
    if (!NAMED_STATUSES.has(st)) continue;
    for (const x of Array.isArray(i.scope.counterparties) ? i.scope.counterparties : []) if (typeof x === 'string') out.add(normCounterparty(x));
    if (typeof i.scope.contract === 'string') out.add(lc(i.scope.contract));
  }
  return out;
});

const pubScope = (s) => ({
  action: s.action, chain: s.chain,
  assets: s.assets.map((a) => ({ asset: a, symbol: symbolOf(s.chain, a) })),
  ...(s.buyAssets && { buy_assets: s.buyAssets.map((a) => ({ asset: a, symbol: symbolOf(s.chain, a) })) }),
  ...(s.counterparties && { counterparties: s.counterparties }),
  ...(s.contract && { contract: s.contract, methods: s.methods }),
  ...(s.allowances && { allowances: s.allowances.map((x) => { const pv = pinValue(s.chain, x.token, x.amount); return { token: x.token, spender: x.spender, amount_atomic: x.amount, ...(pv ? { symbol: pv.symbol, decimals: pv.decimals, amount: pv.amount, value_usd: round(pv.usd) } : { symbol: symbolOf(s.chain, x.token), value_usd: null }) }; }) }),
  ...(s.maxSlippageBps != null && { max_slippage_bps: s.maxSlippageBps }),
  ...(s.schemes && { schemes: s.schemes }),
  ...(s.protocols && { protocols: s.protocols }),
  max_total_usd: s.maxTotalUsd, max_per_tx_usd: s.maxPerTxUsd, hours: s.hours, max_transactions: s.maxTx, purpose: s.purpose,
  ...(s.agent && { agent: s.agent }),
});

function view(i, now = Date.now(), u = null) {
  u ??= i.status === 'approved' ? mandateUsage(i.id) : null;
  const status = statusOf(i, now, u);
  const scope = i.scope && typeof i.scope === 'object' && Array.isArray(i.scope.assets) ? pubScope(i.scope) : null;
  return {
    id: i.id, status, scope, scope_hash: i.scopeHash, created_at: i.createdAt,
    ...(i.status === 'pending' && { expires_at: i.expiresAt }),
    ...(i.validFrom && { valid_from: i.validFrom, valid_until: i.validUntil }),
    ...(u && scope && {
      spent_usd: u.spentUsd, transactions: u.transactions, in_flight: u.inFlight,
      remaining_usd: Math.max(0, round(i.scope.maxTotalUsd - u.spentUsd - u.inFlightUsd)),
      transactions_left: Math.max(0, i.scope.maxTx - u.transactions - u.inFlight),
    }),
    ...(teamEnabled() && Array.isArray(i.votes) && (() => { const t = mandateTally(i); return { quorum: { required: needCount(t.need), approved_by: t.approvers, denied_by: t.denials, met: t.met, progress: progressText(t) } }; })()),
    decided_by: i.decidedBy ?? null, ...(i.endedAt && { ended_at: i.endedAt, ended_by: i.endedBy ?? null }), ...(i.proof && { signed_via: i.proof.via }),
  };
}

/* ---------------- agent: propose, read ---------------- */
/** propose_intent: stores a pending request for the owner. Never approves anything. */
export function proposeIntent(input, now = Date.now()) {
  // unattended mode: no owner will decide the request, so none is stored (the agent is told at once)
  if (unattendedSetting().deny) throw new Error(`no intent: ${UNATTENDED_REASON}`);
  const scope = canonScope(input);
  // recipient screening: a mandate naming a listed address could never cover a spend to it (the policy denies it)
  const listed = screenPayload(scope);
  if (listed) throw new Error(`no intent: ${listed}`);
  const scopeHash = scopeHashOf(scope);
  return locked(() => {
    const all = read();
    const pending = all.filter((x) => x.status === 'pending' && !past(x.expiresAt, now));
    if (pending.length >= MAX_PENDING) throw new Error(`${pending.length} intent requests are already waiting for the owner: wait until they are decided or expire`);
    const taken = new Set(all.map((x) => String(x.id).toUpperCase()));
    let id;
    for (let k = 0; ; k++) { id = 'M' + crypto.randomBytes(8).toString('hex').toUpperCase(); if (!taken.has(id) && !mandateUsage(id).created) break; if (k > 16) throw new Error('could not draw an unused intent id'); }
    const i = { id, status: 'pending', scope, scopeHash, createdAt: new Date(now).toISOString(), expiresAt: new Date(now + ttlMin() * 60_000).toISOString(), ...(teamEnabled() && { votes: [] }) };
    // keep approved mandates until a week after their end, everything else a week after creation
    write([...all.filter((x) => now - Date.parse(x.validUntil ?? x.createdAt) < 7 * 24 * HOUR_MS), i]);
    return view(i, now);
  });
}
/** intent_status: one request or mandate, with spent and remaining budget from the ledger. */
const mineOnly = (i, agent) => agent === undefined || (i?.scope?.agent ?? null) === (agent ?? null);
/** One intent (`agent`, multi-agent mode: another agent's intent reads as not found). */
export function getIntent(id, now = Date.now(), { agent } = {}) { const i = only(read(), id); return i && mineOnly(i, agent) ? view(i, now) : null; }
/** list_intents: the newest requests and mandates (active ones first). */
export function listIntents({ now = Date.now(), agent } = {}) {
  const out = read().filter((i) => mineOnly(i, agent)).map((i) => view(i, now));
  return [...out.filter((x) => x.status === 'active'), ...out.filter((x) => x.status !== 'active').reverse()].slice(0, MAX_LIST);
}

/* ---------------- owner: decide, end ---------------- */
/** Short tag for the Telegram button, bound to the id and the hash of the scope recomputed from the stored request. */
const tagOf = (id, hash) => crypto.createHash('sha256').update(JSON.stringify(['leeway-intent-callback', 'ia', id, hash])).digest('hex').slice(0, 16);
export function intentCallbackTag(id) { const i = only(read(), id); return i ? tagOf(i.id, scopeHashOf(i.scope)) : null; }

/**
 * The owner's decision on a pending intent. Approving needs, with an owner key, `signer` (the unlocked owner key from a
 * terminal, or 'telegram' for a press in the owner chat); a Telegram press must carry the tag of the scope its message
 * showed (`tag`). The validity window starts now. The approval is written to the ledger first (mandate_created).
 */
export function decideIntent(id, decision, by = 'owner', { signer = null, tag = null, approver = null, vote = null, now = Date.now() } = {}) {
  return locked(() => {
    const all = read();
    const i = only(all, id);
    if (!i) throw new Error(`no intent with id ${id}`);
    // team mode: a refused vote (expired or decided mandate, replay, unknown approver, bad signature) is written to the ledger
    const refuse = (reason, message) => { if (teamEnabled()) recordEvent('vote_refused', { target: i.id, subject: 'mandate', by, ...(approver && { approver: String(approver) }), reason, agentId: i.scope?.agent ?? null }, now); throw new Error(message); };
    let hash = null;
    try { hash = scopeHashOf(i.scope); } catch { /* below */ }
    if (tag != null && (!hash || tagOf(i.id, hash) !== String(tag))) throw new Error(`this button does not match intent ${i.id} any more: nothing was decided`);
    if (i.status !== 'pending') refuse(`mandate already ${i.status}`, `intent ${i.id} is already ${i.status}`);
    if (past(i.expiresAt, now)) refuse('mandate expired', `intent ${i.id} expired at ${i.expiresAt}: the agent must propose it again`);
    if (!hash || hash !== i.scopeHash) throw new Error(`intent ${i.id} was changed after it was proposed (its scope no longer matches its hash): nothing was decided; check ${intentsFile}`);
    if (decision !== 'approve' && decision !== 'deny') throw new Error('decision must be approve or deny');
    // team mode: one approver's signed vote; the mandate is approved when its quorum is met, denied on a veto
    let teamVotes = null;
    if (teamEnabled()) {
      if (!approver && decision === 'approve') throw new Error('team approvals are on: approve the mandate as a registered approver (`leeway-mcp intent approve <id> --as <approver>`, or your own button in the Telegram group)');
      if (approver) {
        const ap = getApprover(approver);
        if (!ap) refuse('not an active approver', notApproverMessage(approver));
        // a vote signed on the approver's own machine (teamhttp.js): checked against the roster like a stored one
        if (vote) {
          if (vote.via !== 'key' || vote.approver !== ap.id || vote.decision !== decision || !verifyVote(mandateRef(i), vote)) refuse('bad signature', `the signed vote does not verify for approver ${ap.id} on intent ${i.id}`);
          signer = ap.key;
        }
        const prior = [...(i.votes ?? []).filter((v) => v?.approver === ap.id), ...ledgerVotes('mandate', i.id).filter((v) => v.approver === ap.id)];
        const again = repeatVoteRefusal(prior, { decision, signer, need: mandateTally(i).need });
        if (again) refuse(vote && prior.some((v) => v?.sig === vote.sig) ? 'replayed vote' : 'already voted', `approver ${ap.id} has already decided on intent ${i.id}: ${again}`);
        if (decision === 'approve' && !mandateLedgerOk()) throw new Error('the ledger fails verification or went backwards: no mandate can be approved until the owner checks it');
        const cast = vote ? { approver: ap.id, decision, via: 'key', sig: vote.sig, at: new Date(now).toISOString() } : castVote({ ...mandateRef(i), decision, approver: ap.id, signer, now });
        recordVote({ subject: 'mandate', id: i.id, hash: i.scopeHash, useBy: i.expiresAt ?? null, vote: cast, agentId: i.scope.agent ?? null }, now);
        i.votes = [...(i.votes ?? []), cast];
        const t = mandateTally(i);
        teamVotes = t;
        if (!t.met && !t.denied) { write(all); return view(i, now); }
        if (t.denied) decision = 'deny';
      }
    }
    if (decision === 'approve') {
      // the scope must still pass today's rules (limits may have been tightened since the proposal)
      const again = canonScope({ action: i.scope.action, chain: i.scope.chain, assets: i.scope.assets, buy_assets: i.scope.buyAssets, counterparties: i.scope.counterparties, contract: i.scope.contract, methods: i.scope.methods, allowances: i.scope.allowances?.map((x) => ({ token: x.token, spender: x.spender, amount_atomic: x.amount })), max_slippage_bps: i.scope.maxSlippageBps, max_total_usd: i.scope.maxTotalUsd, max_per_tx_usd: i.scope.maxPerTxUsd, hours: i.scope.hours, max_transactions: i.scope.maxTx, purpose: i.scope.purpose, agent: i.scope.agent ?? null, ...(i.scope.schemes && { schemes: i.scope.schemes }), ...(i.scope.protocols && { protocols: i.scope.protocols }) });
      if (scopeHashOf(again) !== hash) throw new Error(`intent ${i.id} is not in canonical form: nothing was decided`);
      if (!mandateLedgerOk()) throw new Error('the ledger fails verification or went backwards: no mandate can be approved until the owner checks it');
      const validFrom = new Date(now).toISOString(), validUntil = new Date(now + i.scope.hours * HOUR_MS).toISOString();
      const proof = teamVotes ? null : proofFor(signer, mandatePayload({ id: i.id, scopeHash: hash, validFrom, validUntil }));
      if (!teamVotes && ownerKeyConfigured() && !proof) throw new Error('an owner key is configured: intent mandates must be signed with it (run `leeway-mcp intent approve <id>` in a terminal and enter the owner passphrase) or approved in the Telegram owner chat');
      if (!teamVotes && ownerProofRequired() && !proof) throw new Error(`intent approve refused: no owner key. ${OWNER_KEY_HINT[0].toUpperCase()}${OWNER_KEY_HINT.slice(1)}. Telegram approvals still work.`);
      recordMandateCreated({ mandate: i.id, scopeHash: hash, validUntil, agentId: i.scope.agent ?? null, now });
      Object.assign(i, { status: 'approved', validFrom, validUntil, ...(proof && { proof }) });
    } else if (decision === 'deny') i.status = 'denied';
    else throw new Error('decision must be approve or deny');
    i.decidedBy = String(by);
    i.decidedAt = new Date(now).toISOString();
    write(all);
    return view(i, now);
  });
}

/** Owner-only (CLI): ends an approved mandate now, in intents.json and durably in the ledger (mandate_ended). */
export function endIntent(id, by = 'owner', now = Date.now()) {
  const v = locked(() => {
    const all = read();
    const i = only(all, id);
    if (!i) throw new Error(`no intent with id ${id}`);
    if (i.status !== 'approved') throw new Error(`intent ${i.id} is ${i.status}: only an approved mandate can be ended (deny a pending one)`);
    if (i.endedAt || mandateUsage(i.id).ended) throw new Error(`mandate ${i.id} has already ended`);
    endedSeenHere.add(i.id);
    Object.assign(i, { endedAt: new Date(now).toISOString(), endedBy: String(by) });
    write(all);
    return i;
  });
  recordMandateEnded(v.id, by, now, v.scope?.agent ?? null);
  return view(v, now);
}

/* ---------------- coverage ---------------- */
const exactAllowance = (g, pins) => g.amount != null && !g.owner && !g.all && !g.token_id && !g.operator && !g.from_calldata && !g.authority && !g.from_logs
  && (pins ?? []).some((p) => p.token === lc(g.token) && p.spender === lc(g.spender) && p.amount === String(g.amount));

/**
 * Why this mandate's scope does not cover `fact`, or null when every field is within it. `fact` is built by the
 * executor from what it verified: the simulation, the quote, the paid URL. Amount, count and expiry are checked by the
 * caller (budget and count under the ledger lock).
 */
export function scopeMismatch(s, fact) {
  if (fact.chain !== s.chain) return `chain ${fact.chain} is not ${s.chain}`;
  const v = Number(fact.valueUsd);
  if (!(v >= 0)) return 'value is not priced';
  if (v > s.maxPerTxUsd) return `$${v} is above the mandate's $${s.maxPerTxUsd} per transaction`;
  const outs = fact.outAssets ?? [];
  if (s.action === 'swap') {
    if (fact.action !== 'swap') return `this is not a swap (${fact.action})`;
    if (!s.assets.includes(lc(fact.sell))) return `selling ${fact.sell} is outside the mandate's assets (${s.assets.join(', ')})`;
    if (!s.buyAssets.includes(lc(fact.buy))) return `buying ${fact.buy} is outside the mandate's buy assets (${s.buyAssets.join(', ')})`;
    if (!(Number(fact.slippageBps) <= s.maxSlippageBps)) return `slippage ${fact.slippageBps} bps is above the mandate's ${s.maxSlippageBps} bps`;
    return null;
  }
  if (s.action === 'x402') {
    if (fact.action !== 'x402') return `this is not an x402 payment (${fact.action})`;
    if (!fact.host || !s.counterparties.includes(fact.host)) return `merchant ${fact.host ?? '(no https host a mandate may cover)'} is not one of the mandate's merchants (${s.counterparties.join(', ')})`;
    if (lc(fact.asset) !== s.assets[0]) return 'the payment asset is not USDC';
    const schemes = s.schemes ?? ['exact'];
    if (!schemes.includes(String(fact.scheme ?? 'exact'))) return `scheme ${fact.scheme} is not one the mandate names (${schemes.join(', ')})`;
    // an MPP charge is an EIP-3009 authorization for the exact price (the shape of x402 exact); covered unless the mandate names protocols
    const protocol = String(fact.protocol ?? 'x402');
    if (s.protocols && !s.protocols.includes(protocol)) return `protocol ${protocol} is not one the mandate names (${s.protocols.join(', ')})`;
    return null;
  }
  if (fact.action !== 'tx') return `this is not a transaction (${fact.action})`;
  if ((fact.allowances ?? []).some((g) => !exactAllowance(g, s.allowances))) return 'the transaction grants an allowance or right the mandate does not pin exactly (token, spender and amount)';
  if (s.action === 'transfer') {
    if (!fact.transfer) return 'this is not a plain transfer';
    if (!s.counterparties.includes(fact.transfer.recipient)) return `recipient ${fact.transfer.recipient} is not one of the mandate's counterparties (${s.counterparties.join(', ')})`;
    if (!s.assets.includes(fact.transfer.asset)) return `asset ${fact.transfer.asset} is outside the mandate's assets (${s.assets.join(', ')})`;
    if (outs.some((a) => a !== fact.transfer.asset)) return 'assets other than the transferred one leave the wallet';
    if ((fact.allowances ?? []).length) return 'a transfer mandate never covers an allowance';
    return null;
  }
  if (fact.to !== s.contract) return `contract ${fact.to} is not the mandate's contract ${s.contract}`;
  if (!s.methods.includes(fact.selector)) return `method ${fact.selector} is not one of the mandate's methods (${s.methods.join(', ')})`;
  const extra = outs.filter((a) => !s.assets.includes(a));
  if (extra.length) return `assets outside the mandate leave the wallet (${extra.join(', ')})`;
  return null;
}

// what no mandate ever covers, whatever its scope
export function factRefusal(fact, prior) {
  if (!prior || prior.decision === 'deny') return 'policy denies it';
  if (fact.unpriced || !(Number(fact.valueUsd) >= 0)) return 'outgoing value could not be priced';
  if (fact.reputationUnavailable) return 'counterparty reputation is unavailable';
  if (fact.stock) return 'tokenized-stock buys are never covered by a mandate (equity guardrails)';
  if (fact.authority) return 'the transaction changes ownership, admin rights, roles, code or account owners';
  if (fact.untraced) return 'the simulation could not trace asset changes (no eth_simulateV1)';
  // a hold only the simulation can know (an address argument with non-zero upper bytes, a balance drop no transfer
  // explains, a smart account whose transfers were not traced, ...): the mandate's own re-evaluation would not see it
  if (fact.simulationHolds?.length) return `the simulation held it for a human (${fact.simulationHolds.join(', ')})`;
  if (fact.otherAccount) return 'value leaves an account other than the agent wallet (a Safe or smart account in the call chain): a human decides';
  if (fact.warnings) return `the simulation raised warnings: ${fact.warnings}`;
  if (fact.checksFailing) return `the quote did not pass every check: ${fact.checksFailing}`;
  if (fact.strictOther) return fact.strictOther;
  return null;
}

/**
 * Called by the executor when a spend needs a human: if an active mandate covers it exactly, reserves it (claim) under
 * the ledger lock and returns { claim, mandate, policy }. Otherwise { refused: [{ mandate?, why }] } (empty when no
 * mandate exists for this action and chain), and the normal approval flow runs.
 */
export function coverByMandate(fact, prior, now = Date.now()) {
  const kind = (a) => (a === 'transfer' || a === 'contract-call' ? 'tx' : a);
  // a mandate covers only the agent it was approved for (multi-agent mode), never another one
  const cands = read().filter((i) => i.status === 'approved' && i.scope && kind(i.scope.action) === fact.action && i.scope.chain === fact.chain && (i.scope.agent ?? null) === (fact.agent ?? null));
  if (!cands.length) return { refused: [] };
  const why = factRefusal(fact, prior);
  if (why) return { refused: [{ why: `no mandate covers this: ${why}` }] };
  // the pinned allowances the transaction grants are charged with the spend (pinValue): an unpriced one is never covered
  let allowanceUsd = 0;
  for (const g of fact.allowances ?? []) {
    if (g?.amount == null) continue; // not an amount allowance: scopeMismatch refuses it (never pinned)
    const pv = pinValue(fact.chain, g.token, g.amount);
    if (!pv) return { refused: [{ why: `no mandate covers this: the allowance of ${lc(g.token)} cannot be priced, so it cannot be charged to a mandate budget` }] };
    allowanceUsd += pv.usd;
  }
  const value = (Number(fact.valueUsd) || 0) + allowanceUsd; // unrounded: the spend is re-evaluated and charged at its exact value
  if (allowanceUsd > 0) fact = { ...fact, valueUsd: value };
  return claimMandate({
    prior, valueUsd: value, allowanceUsd, now,
    // `at`: the time claimMandate decides at, once it holds the ledger lock (later than `now` by the wait)
    pick: (usage, at = now) => {
      const refused = [];
      for (const i of cands.sort((a, b) => Date.parse(a.validUntil) - Date.parse(b.validUntil))) {
        const u = usage(i.id);
        const st = statusOf(i, at, u);
        if (st !== 'active') { refused.push({ mandate: i.id, why: `mandate is ${st}` }); continue; }
        const miss = scopeMismatch(i.scope, fact);
        if (miss) { refused.push({ mandate: i.id, why: miss }); continue; }
        const remaining = round(i.scope.maxTotalUsd - u.spentUsd - u.inFlightUsd);
        if (value > remaining) { refused.push({ mandate: i.id, why: `$${value} is above the $${remaining} left of the mandate's $${i.scope.maxTotalUsd}` }); continue; }
        if (i.scope.maxTx - u.transactions - u.inFlight < 1) { refused.push({ mandate: i.id, why: `the mandate's ${i.scope.maxTx} transactions are used` }); continue; }
        return { mandate: i.id, reason: `covered by intent mandate ${i.id} ($${remaining.toFixed(2)} of $${i.scope.maxTotalUsd} left, ${i.scope.maxTx - u.transactions - u.inFlight} of ${i.scope.maxTx} transactions left, valid until ${i.validUntil.slice(0, 16).replace('T', ' ')} UTC)` };
      }
      return { refused };
    },
  });
}

/* ---------------- facts from the executors ---------------- */
const PLAIN_TRANSFER = /^0xa9059cbb0{24}([0-9a-f]{40})[0-9a-f]{64}$/;
/**
 * The fact a mandate is matched against for send_transaction, from the simulation the executor ran and the strict
 * contract-call reason (null when none). A mandate stands in for the strict rule only for its pinned contract and
 * method (contract-call) or a plain transfer of a named asset to a named recipient (transfer), never for the
 * smart-account rule.
 */
export function txFact({ chain, to, data, sim, strict }) {
  const d = lc(data || '0x'), t = lc(to);
  const m = PLAIN_TRANSFER.exec(d);
  const transfer = d === '0x' ? { asset: 'native', recipient: t } : m ? { asset: t, recipient: '0x' + m[1] } : null;
  const outs = (sim?.asset_changes || []).filter((x) => x.direction === 'out');
  const allowances = sim?.granted_allowances || [];
  return {
    action: 'tx', chain, to: t, data: d, selector: d === '0x' ? null : d.slice(0, 10), transfer,
    valueUsd: sim?.value_out_usd_exact ?? sim?.value_out_usd ?? 0, outAssets: outs.map((x) => lc(x.token)),
    unpriced: outs.some((x) => x.value_usd == null), reputationUnavailable: sim?.reputation === 'unavailable',
    untraced: !sim?.traced,
    // every simulation-level hold by kind (onchain.js simulateTx: dirty address arguments, unattributed balance drops,
    // an untraced smart-account call, ...): no mandate covers any of them
    simulationHolds: Array.isArray(sim?.policy?.simulationHolds) ? sim.policy.simulationHolds.map(String) : [],
    // since 0.7.5 (D-1) value that leaves another account of the wrapper chain counts; a mandate never covers it
    otherAccount: outs.some((x) => x.account), warnings: (sim?.warnings || []).map((w) => w.message).join('; '),
    authority: allowances.some((g) => g.authority),
    // an allowlisted Safe or smart account called with a method that is not a decoded execution call: possibly an
    // account or authority change, so no mandate stands in for that human decision
    ...(strict && String(strict).startsWith(ACCOUNT_CALL) && { strictOther: strict }),
    allowances,
  };
}

/** What an approver signs for this mandate ({subject, id, hash, useBy}), for a vote made on another machine (teamhttp.js). */
export function intentVoteRef(id) {
  const i = only(read(), id);
  return i ? { ...mandateRef(i), status: i.status } : null;
}
