// `leeway-mcp upstream report`: one spend summary per UTC day across every wallet the agent uses through Leeway: each
// upstream behind the MCP spend firewall (ledger entries of tool mcp_upstream carry the upstream's name) and Leeway's
// own wallet (every other spend). Read-only, from the verified ledger: a ledger that does not verify gives no report.
//
// What a row counts is what the gateway decided on: the amount read from the arguments the agent sent. The gateway does
// not see what the upstream actually moved (docs/THREAT_MODEL.md); the upstream's own records are the other half.

import { printableText } from './teamlog.js';

export const OWN = 'leeway';
// an upstream's name as upstreams.js allows it (UPSTREAM_NAME_RE; `leeway` is reserved for the own wallet)
const NAME_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
/** The source a ledger entry names that is not an upstream name: its row says so, never the text it carries (review 180c). */
export const INVALID_SOURCE = '(invalid upstream name)';
const round = (n) => Math.round(n * 1e6) / 1e6;
const isSpend = (e) => typeof e?.valueUsd === 'number' && Number.isFinite(e.valueUsd) && (!e.kind || e.kind === 'mandate_used');
const dayOf = (t) => new Date(t).toISOString().slice(0, 10);

/** The wallet an entry belongs to: the upstream's name for a gateway entry, else Leeway's own wallet. */
export const sourceOf = (e) => (e?.tool !== 'mcp_upstream' ? OWN : typeof e.upstream === 'string' && NAME_RE.test(e.upstream) && e.upstream !== OWN ? e.upstream : INVALID_SOURCE);

const blank = () => ({ spentUsd: 0, payments: 0, zeroValueCalls: 0, unknownValueCalls: 0, approvedByOwner: 0, held: 0, refused: 0, tools: {} });

/**
 * Per day (newest first, `days` of them ending at `now`), per source: what was spent, how many payments, calls recorded
 * at $0 (hold and unmapped tools the owner let through), spends of unknown value (`unknownValueCalls`: the gateway could
 * not read the amount or price the asset, red team 1.8.0, P2-2; never counted as $0 calls), how many of the spends an owner approval allowed (the entry's `approval`; grants, sessions and mandates not counted), how many
 * requests waited for the owner (approval_requested) and how many were refused (policy_denied). Refusals and requests are
 * ledger events, which the ledger rate-limits: under a flood some are summed into one entry, so those counts can be low.
 * @param {object[]} entries verified ledger entries (policy.js ledgerSnapshot)
 * @param {{days?: number, now?: number, upstreams?: string[]}} o upstreams: names to list even with no activity
 */
export function summarize(entries, { days = 1, now = Date.now(), upstreams = [] } = {}) {
  const n = Math.min(30, Math.max(1, Math.floor(Number(days)) || 1));
  const dayList = Array.from({ length: n }, (_, i) => dayOf(now - i * 86400000));
  const want = new Set(dayList);
  const byDay = new Map(dayList.map((d) => [d, new Map([...new Set([...upstreams, OWN])].map((s) => [s, blank()]))]));
  for (const e of entries) {
    const day = typeof e?.day === 'string' ? e.day : typeof e?.at === 'string' ? e.at.slice(0, 10) : null;
    if (!day || !want.has(day)) continue;
    const src = sourceOf(e);
    const m = byDay.get(day);
    if (!m.has(src)) m.set(src, blank());
    const r = m.get(src);
    const tool = src === OWN ? (typeof e.tool === 'string' ? e.tool : 'other') : (typeof e.mcpTool === 'string' ? e.mcpTool : 'other');
    if (isSpend(e)) {
      if (e.valueUnknown === true) r.unknownValueCalls++;
      else if (e.valueUsd > 0) { r.spentUsd += e.valueUsd; r.payments++; } else r.zeroValueCalls++;
      // an owner approval only: a grant, budget session or mandate (approvedBy grant:/session:/mandate:) is the policy
      // acting on something the owner set up earlier, not an approval of this call
      if (typeof e.approval === 'string' && e.approval !== '') r.approvedByOwner++;
      const t = (r.tools[tool] ??= { spentUsd: 0, calls: 0 });
      if (e.valueUnknown !== true) t.spentUsd += e.valueUsd;
      t.calls++;
    } else if (e.kind === 'approval_requested') r.held++;
    else if (e.kind === 'policy_denied') r.refused++;
  }
  const out = dayList.map((day) => {
    const m = byDay.get(day);
    // upstreams first, by name; Leeway's own wallet last
    const names = [...m.keys()].filter((s) => s !== OWN).sort();
    const sources = [...names, OWN].map((s) => {
      const r = m.get(s);
      return { source: s, kind: s === OWN ? 'own' : 'upstream', ...r, spentUsd: round(r.spentUsd), tools: Object.fromEntries(Object.entries(r.tools).map(([k, v]) => [k, { ...v, spentUsd: round(v.spentUsd) }])) };
    });
    const total = sources.reduce((a, s) => ({ spentUsd: a.spentUsd + s.spentUsd, payments: a.payments + s.payments, zeroValueCalls: a.zeroValueCalls + s.zeroValueCalls, unknownValueCalls: a.unknownValueCalls + s.unknownValueCalls, approvedByOwner: a.approvedByOwner + s.approvedByOwner, held: a.held + s.held, refused: a.refused + s.refused }), { spentUsd: 0, payments: 0, zeroValueCalls: 0, unknownValueCalls: 0, approvedByOwner: 0, held: 0, refused: 0 });
    return { day, sources, total: { ...total, spentUsd: round(total.spentUsd) } };
  });
  return { days: out };
}

const usd = (v) => `$${Number(v).toFixed(2)}`;
const pad = (s, n) => String(s).padEnd(n);

/** The text `upstream report` prints. `limits`: { dailyLimitUsd, spentUsd, remainingUsd } of today (policy.js report). */
export function renderSummary(s, { limits = null, ledger = null } = {}) {
  const lines = [];
  const [today, ...earlier] = s.days;
  const lim = limits ? ` · daily limit ${usd(limits.dailyLimitUsd)}, counted today ${usd(limits.spentUsd)}, left ${usd(limits.remainingUsd)}` : '';
  lines.push(`Spend across wallets · ${today.day} (UTC)${lim}`);
  const W = Math.max(22, ...today.sources.map((x) => x.source.length + (x.kind === 'own' ? 13 : 2)));
  lines.push(`  ${pad('wallet', W)}${pad('spent', 12)}${pad('payments', 10)}${pad('$0 calls', 10)}${pad('unknown $', 11)}${pad('held', 6)}refused`);
  for (const x of today.sources) lines.push(`  ${pad(x.kind === 'own' ? `${x.source} (own wallet)` : x.source, W)}${pad(usd(x.spentUsd), 12)}${pad(x.payments, 10)}${pad(x.zeroValueCalls, 10)}${pad(x.unknownValueCalls, 11)}${pad(x.held, 6)}${x.refused}`);
  lines.push(`  ${pad('total', W)}${pad(usd(today.total.spentUsd), 12)}${pad(today.total.payments, 10)}${pad(today.total.zeroValueCalls, 10)}${pad(today.total.unknownValueCalls, 11)}${pad(today.total.held, 6)}${today.total.refused}`);
  if (earlier.length) {
    lines.push('Earlier days:');
    for (const d of earlier) lines.push(`  ${d.day}  ${usd(d.total.spentUsd)} in ${d.total.payments} payment(s)${d.total.payments ? `: ${d.sources.filter((x) => x.spentUsd > 0).map((x) => `${x.source} ${usd(x.spentUsd)}`).join(', ')}` : ''}${d.total.unknownValueCalls ? `; ${d.total.unknownValueCalls} of unknown value` : ''}${d.total.held ? `; ${d.total.held} held` : ''}${d.total.refused ? `; ${d.total.refused} refused` : ''}`);
  }
  if (ledger) lines.push(`Ledger: verified, ${ledger.count} entries, head ${String(ledger.head).slice(0, 16)}`);
  // the gateway's limit, only under a gateway row: Leeway's own wallet row counts what Leeway itself signed (review 1.8.0, P4-4)
  if (s.days.some((d) => d.sources.some((x) => x.kind === 'upstream'))) lines.push('Amounts are what the gateway read from the arguments the agent sent; it does not see what an upstream actually moved. Check each provider\'s own records too.');
  // spends the owner let through whose value the gateway could not read or price: not in "spent" or the daily limit
  if (s.days.some((d) => d.total.unknownValueCalls)) lines.push('"unknown $": spends you approved whose amount the gateway could not read or whose asset it cannot price (not a USD stablecoin); they are not in "spent", and count against the daily limit only when the gateway could not read the asset at all (at one dollar a unit). The ledger entry\'s memo names what was read.');
  // every line can carry ledger text (a tool or source name): printed safely (teamlog.js printableText)
  return `${printableText(lines.join('\n'))}\n`;
}
