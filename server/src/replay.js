// `leeway-mcp replay <incident> [--case <id>] [--json] | replay --list [--json]`: re-runs a public AI-agent money-loss
// incident offline through Leeway's real simulation and policy path, and shows which rule decides under a stated
// configuration. The fixtures (replay/incidents/<id>.json) carry the incident's public transaction, decoded from chain
// data with read-only calls, the chain state it needs (recorded at the block before), cited prices and sources, and
// one or more configurations ("cases"), loose ones included.
//
// Each case runs in a process of its own (replay/engine.js), because the policy reads its limits from the environment
// at import, as the server does: a scratch environment holds only that case's LEEWAY_* settings, every state file in a
// fresh empty directory (deleted afterwards) and no config file, so neither the user's configuration nor their ledger
// changes a replay. The engine refuses every network call. Nothing is signed, recorded or sent.
//
// It answers "what does the policy decide for this transaction with this configuration", never "what would have been
// saved": not a claim about the victim's setup, nor that any setup would have prevented the loss.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
export const INCIDENTS_DIR = path.join(here, 'replay', 'incidents');
export const ENGINE = path.join(here, 'replay', 'engine.js');
export const USAGE = `usage: leeway-mcp replay <incident> [--case <id>] [--json]
       leeway-mcp replay --list [--json]
Re-runs a public AI-agent money-loss incident offline through Leeway's simulation and policy, under stated
configurations, and shows which rule decides. Offline: no network, no keys, nothing signed or sent. docs/REPLAY.md`;
export const DISCLAIMER = 'This shows what Leeway\'s policy decides for this transaction under the configuration stated above. It is not a claim about what the victim ran or could have run, nor that any configuration would have prevented the loss.';

// The settings a case may set: the policy limits and lists. Anything else stays at Leeway's default.
export const CONFIG_KEYS = ['LEEWAY_PER_TX_LIMIT_USD', 'LEEWAY_DAILY_LIMIT_USD', 'LEEWAY_HARD_CAP_USD', 'LEEWAY_MICRO_ALLOWANCE_USD', 'LEEWAY_REQUIRE_APPROVAL', 'LEEWAY_ALLOWLIST', 'LEEWAY_DENYLIST', 'LEEWAY_COUNTERPARTY_LIMITS', 'LEEWAY_CONTRACT_ALLOWLIST', 'LEEWAY_STRICT_CONTRACT_CALLS', 'LEEWAY_MAX_TX_PER_HOUR', 'LEEWAY_MAX_MICRO_PER_HOUR'];
const ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const HASH_RE = /^0x[0-9a-f]{64}$/;
const ADDR_RE = /^0x[0-9a-f]{40}$/;

// Which rule a policy reason comes from, the setting behind it, and the decision it pushes toward.
const RULES = [
  [/^exceeds hard cap of/, 'hard_cap', 'hard cap', 'LEEWAY_HARD_CAP_USD', 'deny'],
  [/^exceeds the hard cap of agent/, 'agent_hard_cap', 'agent hard cap', 'agents registry', 'deny'],
  [/is not on the allowlist/, 'allowlist', 'allowlist', 'LEEWAY_ALLOWLIST', 'deny'],
  [/is on the denylist/, 'denylist', 'denylist', 'LEEWAY_DENYLIST', 'deny'],
  [/sanctions|OFAC|SDN/i, 'screening', 'recipient screening', 'LEEWAY_SANCTIONS', 'deny'],
  [/^counterparty is flagged as malicious \(.*bundled malicious-address list/, 'malicious_list', 'malicious-address list', 'LEEWAY_MALICIOUS_LIST', 'deny'],
  [/^counterparty is flagged/, 'reputation', 'reputation', 'GoPlus address security', 'deny'],
  [/^the spend ledger/, 'ledger', 'ledger integrity', 'ledger', 'deny'],
  [/^above per-transaction limit/, 'per_tx', 'per-transaction limit', 'LEEWAY_PER_TX_LIMIT_USD', 'needs_approval'],
  [/^above remaining daily budget/, 'daily', 'daily budget', 'LEEWAY_DAILY_LIMIT_USD', 'needs_approval'],
  [/^above daily budget for/, 'counterparty_budget', 'counterparty budget', 'LEEWAY_COUNTERPARTY_LIMITS', 'needs_approval'],
  [/^owner requires approval/, 'owner_rule', 'owner approval rule', 'LEEWAY_REQUIRE_APPROVAL', 'needs_approval'],
  [/^contract call to a non-allowlisted contract/, 'strict_contract_calls', 'strict contract calls', 'LEEWAY_STRICT_CONTRACT_CALLS / LEEWAY_CONTRACT_ALLOWLIST', 'needs_approval'],
  [/^look-alike address/, 'lookalike', 'look-alike recipient', 'LEEWAY_LOOKALIKE_PREFIX / LEEWAY_LOOKALIKE_SUFFIX', 'needs_approval'],
  [/^more than \d+ (micro-payments|transactions) in the last hour/, 'velocity', 'velocity limit', 'LEEWAY_MAX_TX_PER_HOUR / LEEWAY_MAX_MICRO_PER_HOUR', 'needs_approval'],
  [/could not be priced/, 'unpriced', 'unpriced value', 'simulation', 'needs_approval'],
  [/^grants a token allowance|^changes ownership/, 'allowance_or_authority', 'allowance or authority change', 'simulation', 'needs_approval'],
  [/could not measure|could not be traced|not every recipient|reputation unavailable|dropped by more than/, 'simulation_unknown', 'unknown outflow', 'simulation', 'needs_approval'],
  [/^micro-payments today: .* micro daily cap/, 'micro_daily', 'micro daily cap', 'LEEWAY_MICRO_DAILY_USD', 'needs_approval'],
  [/^within micro-payment allowance/, 'micro_allowance', 'micro-payment allowance', 'LEEWAY_MICRO_ALLOWANCE_USD', 'allow'],
  [/^moves no priced value/, 'no_value', 'no priced value', '-', 'allow'],
  [/^within all limits/, 'within_limits', 'within all limits', '-', 'allow'],
];
/** The rule behind one policy reason: { rule, name, setting, effect, reason }. */
export function ruleOf(reason) {
  const r = RULES.find(([re]) => re.test(String(reason)));
  return r ? { rule: r[1], name: r[2], setting: r[3], effect: r[4], reason } : { rule: 'other', name: 'other', setting: '-', effect: null, reason };
}
/** The rules that decided (their effect is the decision) and the others, from the engine's policy result. */
export function decidedBy(policy) {
  const all = (policy.reasons || []).map(ruleOf);
  const deciding = all.filter((r) => r.effect === policy.decision);
  return { deciding: deciding.length ? deciding : all, others: deciding.length ? all.filter((r) => r.effect !== policy.decision) : [] };
}

/* ---------------- fixtures ---------------- */
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
/** Problems with a fixture (an empty list when it can be replayed). A fixture without sources is refused. */
export function fixtureProblems(f) {
  const p = [];
  if (!isObj(f)) return ['the fixture is not an object'];
  if (!ID_RE.test(String(f.id ?? ''))) p.push('id must be lower case letters, digits and "-"');
  for (const k of ['title', 'date', 'chain', 'summary', 'agent_was_told', 'loss']) if (typeof f[k] !== 'string' || !f[k].trim()) p.push(`${k} is missing`);
  const src = Array.isArray(f.sources) ? f.sources : [];
  if (src.length < 2) p.push('at least two sources are required (a primary write-up and the transaction on an explorer)');
  for (const s of src) if (!isObj(s) || typeof s.title !== 'string' || !/^https:\/\/[^\s]+$/.test(String(s.url ?? ''))) p.push('every source needs a title and an https url');
  const t = f.transaction;
  if (!isObj(t) || !HASH_RE.test(String(t.hash ?? '')) || !Number.isInteger(t.block) || !Number.isFinite(Date.parse(t.timestamp)) || !/^https:\/\//.test(String(t.explorer ?? ''))) p.push('transaction needs hash, block, timestamp and explorer');
  else if (!src.some((s) => String(s.url).toLowerCase().includes(t.hash))) p.push('the sources must include the transaction itself (an explorer link with its hash)');
  const a = f.action;
  if (!isObj(a) || !ADDR_RE.test(String(a.from ?? '')) || !ADDR_RE.test(String(a.to ?? '')) || !/^\d+$/.test(String(a.value_wei ?? '')) || !/^0x([0-9a-f]{2})*$/.test(String(a.data ?? ''))) p.push('action needs from, to (lower case addresses), value_wei and data');
  if (!isObj(f.prices) || !isObj(f.prices.native) || typeof f.prices.native.usd !== 'number' || !f.prices.native.source) p.push('prices.native needs usd and source');
  for (const [k, v] of Object.entries(f.prices?.tokens ?? {})) if (!ADDR_RE.test(k) || typeof v?.usd !== 'number' || !v.source) p.push(`prices.tokens.${k} needs usd and source`);
  if (!isObj(f.recorded) || !/^0x[0-9a-f]+$/.test(String(f.recorded.block ?? ''))) p.push('recorded.block is missing');
  const cases = Array.isArray(f.cases) ? f.cases : [];
  if (!cases.length) p.push('at least one case (a stated configuration) is required');
  const ids = new Set();
  for (const c of cases) {
    if (!isObj(c) || !ID_RE.test(String(c.id ?? '')) || ids.has(c.id)) { p.push('every case needs a unique id'); continue; }
    ids.add(c.id);
    if (typeof c.title !== 'string' || !c.title) p.push(`case ${c.id}: title is missing`);
    if (!isObj(c.config)) p.push(`case ${c.id}: config must be an object (empty: Leeway's defaults)`);
    else for (const [k, v] of Object.entries(c.config)) if (!CONFIG_KEYS.includes(k) || typeof v !== 'string') p.push(`case ${c.id}: config key ${k} is not a policy setting a replay may set (${CONFIG_KEYS.join(', ')}), or its value is not a string`);
  }
  return p;
}
/** Every fixture file name (without .json), sorted. */
export function listIncidents(dir = INCIDENTS_DIR) {
  return fs.readdirSync(dir).filter((f) => f.endsWith('.json') && ID_RE.test(f.slice(0, -5))).map((f) => f.slice(0, -5)).sort();
}
export function loadIncident(id, dir = INCIDENTS_DIR) {
  if (!ID_RE.test(String(id))) throw new Error(`"${id}" is not an incident name`);
  const file = path.join(dir, `${id}.json`);
  if (!fs.existsSync(file)) throw new Error(`no incident "${id}"; available: ${listIncidents(dir).join(', ')}`);
  const f = JSON.parse(fs.readFileSync(file, 'utf8'));
  const p = fixtureProblems(f);
  if (p.length) throw new Error(`fixture ${id} is refused:\n  ${p.join('\n  ')}`);
  if (f.id !== id) throw new Error(`fixture ${id}: its id is "${f.id}"`);
  return { file, fixture: f };
}

/* ---------------- running a case ---------------- */
/** The scratch environment one case runs in: the case's settings, state files in `dir`, no config file, no network settings. */
export function caseEnv(c, dir) {
  const keep = Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'WINDIR'].filter((k) => process.env[k] != null).map((k) => [k, process.env[k]]));
  const tmp = path.join(dir, 'tmp');
  fs.mkdirSync(tmp, { recursive: true });
  return {
    ...keep, HOME: dir, USERPROFILE: dir, TEMP: tmp, TMP: tmp, TMPDIR: tmp, LOCALAPPDATA: path.join(dir, 'AppData', 'Local'), APPDATA: path.join(dir, 'AppData', 'Roaming'), TZ: 'UTC',
    LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'),
    ...c.config,
  };
}
/**
 * Runs one case in the engine. `record` (scripts/replay-record.mjs only): a read-only JSON-RPC URL the engine may read
 * the recorded block from. @returns {object} the engine's JSON result ({ ok: false, error } on a failure)
 */
export function runCase(file, c, { record = null, execArgv = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-replay-'));
  try {
    const r = spawnSync(process.execPath, [...execArgv, ENGINE, file, c.id, ...(record ? ['--record', record] : [])], { env: caseEnv(c, dir), cwd: dir, encoding: 'utf8', timeout: 120_000, maxBuffer: 64 * 1024 * 1024 });
    const line = String(r.stdout || '').trim().split('\n').filter(Boolean).at(-1);
    try { return JSON.parse(line); } catch { return { ok: false, error: `the engine gave no result (exit ${r.status ?? r.signal}): ${String(r.stderr || '').trim().split('\n').slice(-3).join(' | ')}` }; }
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** Replays every case (or one) of an incident. @returns {object} the report (as --json prints it) */
export function replayIncident(id, { caseId = null, execArgv = [] } = {}) {
  const { file, fixture: f } = loadIncident(id);
  const cases = caseId ? f.cases.filter((c) => c.id === caseId) : f.cases;
  if (!cases.length) throw new Error(`incident ${id} has no case "${caseId}"; cases: ${f.cases.map((c) => c.id).join(', ')}`);
  return {
    incident: { id: f.id, title: f.title, date: f.date, chain: f.chain, summary: f.summary, agent_was_told: f.agent_was_told, how_it_happened: f.how_it_happened ?? null, loss: f.loss },
    transaction: f.transaction,
    action: f.action,
    counterparties: f.counterparties ?? [],
    prices: f.prices,
    recorded: { block: Number(BigInt(f.recorded.block)), rpc: f.recorded.rpc ?? null, recorded_at: f.recorded.recorded_at ?? null },
    cases: cases.map((c) => {
      const r = runCase(file, c, { execArgv });
      if (!r.ok) return { id: c.id, title: c.title, config: c.config, ok: false, error: r.error };
      // a read the fixture did not record: the simulation failed closed (deny), which says nothing about the incident
      if (r.simulation.status === 'unavailable') return { id: c.id, title: c.title, config: c.config, ok: false, error: `the recorded chain state is incomplete, so the simulation could not run (${r.simulation.error ?? 'unavailable'}); re-record the fixture with scripts/replay-record.mjs` };
      const { deciding, others } = decidedBy(r.policy);
      return {
        id: c.id, title: c.title, config: c.config, ok: true, effective_config: r.config,
        decision: r.policy.decision, verdict: r.simulation.verdict, value_usd: r.simulation.value_out_usd, counterparty: r.policy.counterparty,
        asset_changes: r.simulation.asset_changes, warnings: (r.simulation.warnings || []).map((w) => `${w.severity}: ${w.message}`),
        decided_by: deciding, other_reasons: others, needs_human: r.policy.decision === 'needs_approval',
        human: humanLine(r.policy.decision, deciding, others, c), note: c.note ?? null,
      };
    }),
    sources: f.sources,
    disclaimer: DISCLAIMER,
  };
}

function humanLine(decision, deciding, others, c) {
  if (decision === 'deny') {
    const asks = others.filter((r) => r.effect === 'needs_approval').map((r) => r.name);
    return `No human is asked: a deny holds even with an owner approval; only a different configuration lets it through.${asks.length ? ` Below the deny, ${asks.join(', ')} would also have needed a human.` : ''}`;
  }
  if (decision === 'needs_approval') return `Yes: the owner (or the approvers) would have had to approve this exact transfer (${deciding.map((r) => r.name).join(', ')}).${c.human ? ` ${c.human}` : ''}`;
  return `No: under this configuration it is signed without a human. Leeway does not stop it.${c.human ? ` ${c.human}` : ''}`;
}

/* ---------------- output ---------------- */
const usd = (n) => (n == null ? 'unpriced' : `$${Number(n).toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`);
const short = (a) => (ADDR_RE.test(String(a)) ? `${a.slice(0, 6)}...${a.slice(-4)}` : String(a));
const wrap = (text, indent, width = 100) => {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let line = '';
  for (const w of words) { if (line && (indent.length + line.length + 1 + w.length) > width) { lines.push(indent + line); line = w; } else line = line ? `${line} ${w}` : w; }
  if (line) lines.push(indent + line);
  return lines;
};
function configText(e) {
  const yes = (b) => (b ? 'on' : 'off');
  return [`per-tx ${usd(e.per_tx_usd)}`, `daily ${usd(e.daily_usd)}`, `hard cap ${usd(e.hard_cap_usd)}`, `micro ${usd(e.micro_usd)}`, `owner approval ${yes(e.require_approval)}`, `allowlist ${e.allowlist.length ? e.allowlist.join(',') : 'none'}`, `strict contract calls ${yes(e.strict_contract_calls)}${e.contract_allowlist ? ` (allowlisted: ${e.contract_allowlist})` : ''}`].join(' · ');
}
/** The report as text. */
export function formatReport(rep) {
  const o = [];
  const say = (s = '') => o.push(s);
  const i = rep.incident, t = rep.transaction, a = rep.action;
  say(`Leeway incident replay · ${i.id} · offline: no network, nothing is signed or sent`);
  say(`${i.title} (${i.chain}, ${t.timestamp.replace('T', ' ').replace(/:\d\dZ$/, ' UTC')})`);
  say();
  say('What happened');
  o.push(...wrap(i.summary, '  '));
  say('What the agent was told');
  o.push(...wrap(i.agent_was_told, '  '));
  if (i.how_it_happened) o.push(...wrap(i.how_it_happened, '  '));
  say('Reported loss');
  o.push(...wrap(i.loss, '  '));
  say();
  say('The transaction (public chain data, read with read-only calls)');
  say(`  tx     ${t.hash}`);
  say(`  block  ${t.block} · ${t.explorer}`);
  o.push(...wrap(t.decoded, '  '));
  say('Replayed action');
  say(`  ${a.description}`);
  say(`  from ${a.from} to ${a.to}${a.data !== '0x' ? ` · calldata ${a.data.slice(0, 10)}... (${(a.data.length - 2) / 2} bytes)` : ''}${a.value_wei !== '0' ? ` · value ${a.value_wei} wei` : ''}`);
  o.push(...wrap(a.why_this_call, '  '));
  o.push(...wrap(`Path: simulateTx -> policy, the checks send_transaction runs before signing, at the incident's time, on state recorded at block ${rep.recorded.block}${rep.recorded.recorded_at ? ` (recorded ${rep.recorded.recorded_at})` : ''}; empty ledger (no earlier spends); reputation lookups answer "no flags" (labels added after the incident are not used).`, '  '));
  const prices = [`ETH ${usd(rep.prices.native.usd)} (${rep.prices.native.source})`, ...Object.entries(rep.prices.tokens || {}).map(([k, v]) => `${short(k)} ${v.usd} USD (${v.source})`)];
  o.push(...wrap(`Prices: ${prices.join('; ')}`, '  '));
  rep.cases.forEach((c, n) => {
    say();
    say(`Case ${n + 1}/${rep.cases.length} · ${c.id} · ${c.title}`);
    if (!c.ok) { say(`  ERROR  ${c.error}`); return; }
    o.push(...wrap(`config: ${configText(c.effective_config)}`, '  '));
    say(`  value  ${usd(c.value_usd)} leaves the wallet (${(c.asset_changes || []).filter((x) => x.direction === 'out').map((x) => `${x.amount} ${x.symbol}`).join(', ') || 'nothing priced'}); counterparty ${c.counterparty || '-'}`);
    say(`  DECISION  ${c.decision.toUpperCase()}   (simulation verdict ${c.verdict})`);
    for (const r of c.decided_by) o.push(...wrap(`decided by: ${r.name} [${r.setting}]: ${r.reason}`, '    ').map((l, k) => (k ? `      ${l.trimStart()}` : l)));
    for (const r of c.other_reasons) o.push(...wrap(`also: ${r.name} [${r.setting}]: ${r.reason}`, '    ').map((l, k) => (k ? `      ${l.trimStart()}` : l)));
    o.push(...wrap(`a human? ${c.human}`, '  '));
    if (c.note) o.push(...wrap(`note: ${c.note}`, '  '));
  });
  say();
  say('Sources');
  rep.sources.forEach((s, n) => { say(`  [${n + 1}] ${s.title}`); say(`      ${s.url}`); });
  say();
  o.push(...wrap(rep.disclaimer, ''));
  return o.join('\n');
}

/** Runs `replay`. Synchronous (replay-early.js runs it before any other module loads). @returns {number} exit code */
export function replayMain(argv, { out = (s) => process.stdout.write(`${s}\n`), err = (s) => process.stderr.write(`${s}\n`) } = {}) {
  const args = argv[0] === 'replay' ? argv.slice(1) : argv;
  const json = args.includes('--json');
  const caseAt = args.indexOf('--case');
  const caseId = caseAt >= 0 ? args[caseAt + 1] : null;
  if (caseAt >= 0 && (!caseId || caseId.startsWith('--'))) { err('--case needs a case id'); return 2; }
  const pos = args.filter((x, k) => !x.startsWith('--') && !(caseAt >= 0 && k === caseAt + 1));
  const unknown = args.filter((x) => x.startsWith('--') && !['--json', '--case', '--list', '--help'].includes(x));
  if (args.includes('--help') || args.includes('-h')) { out(USAGE); return 0; }
  if (unknown.length || pos.length > 1) { err(`${unknown.length ? `unknown option ${unknown[0]}` : 'one incident at a time'}\n${USAGE}`); return 2; }
  if (args.includes('--list') || !pos.length) {
    const rows = listIncidents().map((id) => { const { fixture: f } = loadIncident(id); return { id, title: f.title, date: f.date, chain: f.chain, cases: f.cases.map((c) => c.id), sources: f.sources.length }; });
    if (json) { out(JSON.stringify(rows, null, 2)); return 0; }
    if (!pos.length && !args.includes('--list')) out(USAGE + '\n');
    out('Incidents (public AI-agent money-loss cases, replayed offline):');
    for (const r of rows) out(`  ${r.id.padEnd(12)} ${r.date}  ${r.chain.padEnd(8)} ${r.title}  · cases: ${r.cases.join(', ')}`);
    out('\nRun one: leeway-mcp replay <incident> [--case <id>] [--json]');
    return 0;
  }
  let rep;
  try { rep = replayIncident(pos[0], { caseId }); } catch (e) { err(e.message); return 2; }
  out(json ? JSON.stringify(rep, null, 2) : formatReport(rep));
  return rep.cases.every((c) => c.ok) ? 0 : 1;
}
