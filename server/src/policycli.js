// `leeway-mcp policy check | test <dir> | replay | templates | init`: review the policy file (policyfile.js) the way
// code is reviewed.
//   check      validate the file and print its rules in canonical form (and its sha256)
//   test       run fixture cases (an action, the expected decision) against it; exit 1 on a mismatch
//   replay     re-evaluate every ledger spend under a candidate file and summarise what it would have changed
//   templates  list the starting-point policies in examples/policies/templates
//   init       copy one into a directory (leeway.policy.json + policy-tests/<name>/cases.json), never overwriting
// Nothing here signs, records, reserves or rewrites a state file; init only creates new files.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadPolicyFile, parseStrictJson, applyRules, entryContext, describeRule, canonicalJson, normAction, normAgentId, methodSelector, historyDays, EFFECTS, ACTIONS, X402_INDEX_KEYS, PROTOCOLS, SINGLE_AGENT, RECIPIENT_STATES } from './policyfile.js';
import { canonCounterparty } from './config.js';

const USAGE = `usage: leeway-mcp policy check [--policy <file>] [--json]
       leeway-mcp policy test <dir> [--policy <file>]
       leeway-mcp policy replay [--policy <file>] [--since <YYYY-MM-DD | ISO time | 7d | 24h>] [--limit <n>] [--json]
       leeway-mcp policy templates [--json]
       leeway-mcp policy init --template <name> [--dir <dir>]
The policy file defaults to LEEWAY_POLICY_FILE (for test: <dir>/leeway.policy.json first). See docs/POLICY.md.`;
const MAX_FIXTURE_BYTES = 1024 * 1024;

/** Runs a `policy` subcommand. @returns {Promise<number>} the exit code */
export async function policyMain(argv, { out = console.log, err = console.error, env = process.env, cwd = process.cwd() } = {}) {
  const opt = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] ?? '' : undefined; };
  const flag = (name) => argv.includes(`--${name}`);
  const positional = argv.filter((a, i) => !a.startsWith('--') && !['--policy', '--since', '--limit', '--template', '--dir'].includes(argv[i - 1]));
  const sub = positional[1];
  if (sub === 'check') return check({ file: opt('policy') ?? env.LEEWAY_POLICY_FILE, json: flag('json'), out, err });
  if (sub === 'test') {
    if (!positional[2]) { err(USAGE); return 2; }
    return runTests({ dir: positional[2], file: opt('policy'), env, out, err });
  }
  if (sub === 'replay') return replay({ file: opt('policy'), since: opt('since'), limit: opt('limit'), json: flag('json'), env, out, err });
  if (sub === 'templates') return templates({ json: flag('json'), out, err });
  if (sub === 'init') return init({ name: opt('template'), dir: opt('dir') ?? cwd, out, err });
  err(USAGE);
  return 2;
}

/* ---------------- templates ---------------- */
// Starting-point policies (examples/policies/templates/<name>/leeway.policy.json + cases.json). In the npm package they
// sit next to src/ (copied by prepack); in a clone of the repository, at the repository root. `init` only ever creates
// new files, never overwrites one.
const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export function templatesDir() {
  const repo = path.join(serverDir, '..', 'examples', 'policies', 'templates');
  if (path.basename(serverDir) === 'server' && fs.existsSync(repo)) return repo; // a clone: server/ next to examples/
  return path.join(serverDir, 'examples', 'policies', 'templates'); // the npm package
}
const TEMPLATE_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** The shipped templates: name, description, rule count. Each must be a valid policy with a cases file. */
export function listTemplates(dir = templatesDir()) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((n) => TEMPLATE_RE.test(n) && fs.existsSync(path.join(dir, n, 'leeway.policy.json'))).sort().map((name) => {
    const p = loadPolicyFile(path.join(dir, name, 'leeway.policy.json'));
    return { name, description: p.doc?.description ?? null, rules: p.doc?.rules.length ?? 0, sha256: p.doc?.sha256 ?? null, errors: p.errors, policy: path.join(dir, name, 'leeway.policy.json'), cases: path.join(dir, name, 'cases.json') };
  });
}

function templates({ json, out, err }) {
  const list = listTemplates();
  if (!list.length) { err(`no policy templates found in ${templatesDir()}`); return 1; }
  if (json) { out(JSON.stringify(list.map(({ name, description, rules, sha256 }) => ({ name, description, rules, sha256 })), null, 2)); return 0; }
  out('Policy templates (starting points, not compliance or legal advice; like every policy file they can only restrict):');
  for (const t of list) out(`  ${t.name.padEnd(24)} ${String(t.rules).padStart(2)} rules  ${(t.description ?? '').replace(/^Template [a-z0-9-]+( \(version \d+\))?: /, '').split(/\.\s/)[0]}`);
  out('\nCopy one into the current directory: leeway-mcp policy init --template <name>   (docs/POLICY.md, "Templates")');
  return 0;
}

function init({ name, dir, out, err }) {
  if (!name) { err('usage: leeway-mcp policy init --template <name> [--dir <dir>]   (list them with: leeway-mcp policy templates)'); return 2; }
  const t = TEMPLATE_RE.test(name) ? listTemplates().find((x) => x.name === name) : null;
  if (!t) { err(`unknown template "${name}"; available: ${listTemplates().map((x) => x.name).join(', ') || 'none'}`); return 2; }
  if (t.errors.length || !fs.existsSync(t.cases)) { err(`template ${name} is incomplete or invalid:\n  ${[...t.errors, ...(fs.existsSync(t.cases) ? [] : ['cases.json is missing'])].join('\n  ')}`); return 1; }
  const target = path.resolve(dir);
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) { err(`${target} is not a directory`); return 2; }
  const policyOut = path.join(target, 'leeway.policy.json');
  const testsDir = path.join(target, 'policy-tests', name);
  const casesOut = path.join(testsDir, 'cases.json');
  const exists = [policyOut, casesOut].filter((f) => { try { fs.lstatSync(f); return true; } catch { return false; } });
  if (exists.length) { err(`refusing to overwrite ${exists.join(' and ')}: move ${exists.length > 1 ? 'them' : 'it'} away first (nothing was written)`); return 1; }
  const policyText = fs.readFileSync(t.policy, 'utf8');
  const casesText = fs.readFileSync(t.cases, 'utf8');
  try {
    // 'wx': create only (O_EXCL), so a file or link that appeared in the meantime is never written through; mode 600, so
    // never group- or world-writable (the policy file loader refuses that)
    fs.writeFileSync(policyOut, policyText, { flag: 'wx', mode: 0o600 });
    fs.mkdirSync(testsDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(casesOut, casesText, { flag: 'wx', mode: 0o600 });
  } catch (e) { err(`could not write the template: ${e.message}`); return 1; }
  const rel = (f) => path.relative(process.cwd(), f) || f;
  out(`wrote ${rel(policyOut)} (template ${name}, ${t.rules} rules, sha256 ${t.sha256.slice(0, 16)}…) and ${rel(casesOut)}`);
  out('A template is a starting point, not compliance or legal advice. Next:');
  out(`  1. edit ${rel(policyOut)}: replace the example hosts and addresses, adjust the budgets`);
  out(`  2. leeway-mcp policy test ${rel(testsDir)} --policy ${rel(policyOut)}   (update the cases to match your edits)`);
  out(`  3. leeway-mcp policy replay --policy ${rel(policyOut)} --since 30d   (what it would have changed)`);
  out(`  4. set LEEWAY_POLICY_FILE=${policyOut} in the MCP client config env and restart the server`);
  return 0;
}

function load(file, err) {
  if (!file || !String(file).trim()) { err('no policy file: pass --policy <file> or set LEEWAY_POLICY_FILE'); return null; }
  const p = loadPolicyFile(String(file).trim());
  for (const w of p.warnings) err(`warning: ${w}`);
  if (p.errors.length) { err(`policy file is invalid:\n  ${p.errors.join('\n  ')}`); return null; }
  return p;
}
const publicDoc = ({ sha256, ...doc }) => doc;

/* ---------------- check ---------------- */
function check({ file, json, out, err }) {
  const p = load(file, err);
  if (!p) return 1;
  const d = p.doc;
  if (json) { out(JSON.stringify({ file: p.file, sha256: d.sha256, policy: publicDoc(d) }, null, 2)); return 0; }
  out(`${p.file}: valid · version ${d.version} · ${d.rules.length} rule${d.rules.length === 1 ? '' : 's'} · sha256 ${d.sha256}`);
  if (d.description) out(`  ${d.description}`);
  out('Rules (the policy file only restricts: each matching rule can park or deny, never allow more):');
  for (const r of d.rules) out(`  ${describeRule(r)}${r.description ? `\n      ${r.description}` : ''}`);
  out('\nCanonical form (keys sorted, hosts canonical, methods as selectors; the sha256 is over this):');
  out(canonicalJson(publicDoc(d)));
  return 0;
}

/* ---------------- test ---------------- */
const INPUT_KEYS = ['action', 'chain', 'counterparty', 'parties', 'agent', 'value_usd', 'at', 'asset', 'contract', 'method', 'slippage_bps', 'x402_index', 'protocol', 'recipient'];
const CASE_KEYS = ['name', 'description', 'input', 'base', 'history', 'expect'];
const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** A fixture input as the action context rules match on. Throws on a malformed input. */
export function fixtureInput(i, where) {
  if (!isObj(i)) throw new Error(`${where}: "input" must be an object`);
  for (const k of Object.keys(i)) if (!INPUT_KEYS.includes(k)) throw new Error(`${where}: unknown input key "${k}" (expected ${INPUT_KEYS.join(', ')})`);
  if (typeof i.value_usd !== 'number' || !(i.value_usd >= 0)) throw new Error(`${where}: input.value_usd must be a number from 0`);
  if (i.action != null && !ACTIONS.includes(i.action)) throw new Error(`${where}: input.action must be one of ${ACTIONS.join(', ')}`);
  let at;
  if (i.at != null) { at = Date.parse(i.at); if (typeof i.at !== 'string' || !Number.isFinite(at)) throw new Error(`${where}: input.at must be an ISO time (2026-12-01T09:30:00Z)`); }
  let method;
  if (i.method != null) { method = methodSelector(i.method); if (!method) throw new Error(`${where}: input.method must be a selector or a function signature`); }
  const who = i.counterparty != null ? canonCounterparty(i.counterparty) : '';
  if (who == null) throw new Error(`${where}: input.counterparty "${i.counterparty}" is not a host or 0x address`);
  // x402_index: the facts the index would give ({ "uptime_7d": 0.8, "age_days": 3, "flags": [] }); a fact left out is unknown
  if (i.x402_index != null && (!isObj(i.x402_index) || Object.keys(i.x402_index).some((k) => !X402_INDEX_KEYS.includes(k)))) throw new Error(`${where}: input.x402_index must be an object of x402 index facts (${X402_INDEX_KEYS.join(', ')})`);
  // protocol: the wire protocol of an x402 payment (x402 or mpp), as execution states it; left out, it is unknown
  if (i.protocol != null && (i.action !== 'x402' || !PROTOCOLS.includes(i.protocol))) throw new Error(`${where}: input.protocol must be one of ${PROTOCOLS.join(', ')}, for action x402 only`);
  const act = normAction({ type: i.action, chain: i.chain, assets: i.asset, contract: i.contract, method, slippageBps: i.slippage_bps, protocol: i.protocol, ...(i.x402_index != null && { x402Index: { status: 'ok', ...i.x402_index } }) });
  if (i.chain != null && !act.chain) throw new Error(`${where}: input.chain "${i.chain}" is not a known chain`);
  const parties = (Array.isArray(i.parties) ? i.parties : i.parties != null ? [i.parties] : []).map((p) => canonCounterparty(p)).filter(Boolean);
  // agent: the acting agent (a registered id in multi-agent mode, or "_single"); left out, it is unknown
  if (i.agent != null && normAgentId(i.agent) == null) throw new Error(`${where}: input.agent must be an agent id (a-z, 0-9, "-", "_", 1-32 characters) or "${SINGLE_AGENT}"`);
  // recipient: "new" or "known" (whether the owner knows the counterparty, as the engine computes it); left out, it is unknown
  if (i.recipient != null && !RECIPIENT_STATES.includes(i.recipient)) throw new Error(`${where}: input.recipient must be ${RECIPIENT_STATES.join(' or ')}`);
  return { ...act, counterparty: who, parties, ...(i.agent != null && { agent: i.agent }), ...(i.recipient != null && { recipient: i.recipient }), valueUsd: i.value_usd, ...(at != null && { at }) };
}

function readCases(dir, policyName) {
  const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && f !== policyName).sort();
  const cases = [];
  for (const f of files) {
    const full = path.join(dir, f);
    const st = fs.lstatSync(full);
    if (!st.isFile()) throw new Error(`${full} is not a regular file`);
    if (st.size > MAX_FIXTURE_BYTES) throw new Error(`${full} is larger than 1 MB`);
    const p = parseStrictJson(fs.readFileSync(full, 'utf8'));
    if (p.error) throw new Error(`${full}: ${p.error}`);
    const list = Array.isArray(p.value) ? p.value : isObj(p.value) && Array.isArray(p.value.cases) && Object.keys(p.value).every((k) => k === 'cases' || k === 'description') ? p.value.cases : [p.value];
    list.forEach((c, n) => cases.push({ file: f, n, c }));
  }
  return { files, cases };
}

async function runTests({ dir, file, env, out, err }) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) { err(`${dir} is not a directory`); return 2; }
  const local = path.join(dir, 'leeway.policy.json');
  const p = load(file ?? (fs.existsSync(local) ? local : env.LEEWAY_POLICY_FILE), err);
  if (!p) return 2;
  let cases;
  try { ({ cases } = readCases(dir, 'leeway.policy.json')); } catch (e) { err(`fixtures: ${e.message}`); return 2; }
  if (!cases.length) { err(`no test cases in ${dir} (*.json files other than leeway.policy.json)`); return 2; }
  out(`policy ${p.file} (sha256 ${p.doc.sha256.slice(0, 16)}…) · ${cases.length} case${cases.length === 1 ? '' : 's'}`);
  let failed = 0, broken = 0;
  for (const { file: f, n, c } of cases) {
    const where = `${f}${cases.filter((x) => x.file === f).length > 1 ? `#${n + 1}` : ''}`;
    try {
      if (!isObj(c)) throw new Error(`${where}: a case must be an object`);
      for (const k of Object.keys(c)) if (!CASE_KEYS.includes(k)) throw new Error(`${where}: unknown key "${k}" (expected ${CASE_KEYS.join(', ')})`);
      if (!isObj(c.expect) || !EFFECTS.includes(c.expect.decision) || Object.keys(c.expect).some((k) => !['decision', 'rules'].includes(k))) throw new Error(`${where}: "expect" must be { "decision": ${EFFECTS.join('|')}, "rules"?: [names] }`);
      if (c.expect.rules != null && (!Array.isArray(c.expect.rules) || c.expect.rules.some((r) => typeof r !== 'string'))) throw new Error(`${where}: expect.rules must be a list of rule names`);
      if (c.base != null && !EFFECTS.includes(c.base)) throw new Error(`${where}: "base" must be one of ${EFFECTS.join(', ')}`);
      if (c.history != null && !Array.isArray(c.history)) throw new Error(`${where}: "history" must be a list of inputs`);
      const input = fixtureInput(c.input, where);
      const history = (c.history ?? []).map((h, k) => fixtureInput(h, `${where} history[${k}]`));
      const res = applyRules(p.doc, input, { base: c.base ?? 'allow', history });
      const got = res.matched.map((m) => m.rule).sort();
      const wantRules = c.expect.rules ? [...c.expect.rules].sort() : null;
      const ok = res.decision === c.expect.decision && (!wantRules || canonicalJson(got) === canonicalJson(wantRules));
      const label = c.name ?? where;
      if (ok) out(`✓ ${label}  · ${res.decision}${got.length ? ` (${got.join(', ')})` : ''}`);
      else {
        failed++;
        out(`✕ ${label}  · expected ${c.expect.decision}${wantRules ? ` (${wantRules.join(', ') || 'no rule'})` : ''}, got ${res.decision} (${got.join(', ') || 'no rule'})`);
        for (const t of res.trace) out(`    ${t.matched ? 'matched' : 'skipped'} ${t.rule}${t.matched ? ` → ${t.effect}${t.fail_closed ? ` (matched: ${t.fail_closed.join(', ')} unknown, fail closed)` : ''}` : `: ${t.failed} did not match`}`);
        for (const r of res.reasons) out(`    ${r}`);
      }
    } catch (e) { broken++; out(`✕ ${e.message}`); }
  }
  out(failed || broken ? `\n${failed} mismatch(es), ${broken} invalid case(s) of ${cases.length}` : `\nall ${cases.length} policy cases passed`);
  return broken ? 2 : failed ? 1 : 0;
}

/* ---------------- replay ---------------- */
/** Parses --since: YYYY-MM-DD, an ISO time, or a duration back from now (7d, 24h). @returns {number|null|NaN} */
export function parseSince(s, now = Date.now()) {
  if (s == null) return null;
  const m = /^(\d+)([dh])$/.exec(String(s).trim());
  if (m) return now - Number(m[1]) * (m[2] === 'd' ? 86400000 : 3600000);
  if (/^\d{4}-\d{2}-\d{2}$/.test(String(s).trim())) return Date.parse(`${String(s).trim()}T00:00:00Z`);
  return /^\d{4}-\d{2}-\d{2}T/.test(String(s).trim()) ? Date.parse(String(s).trim()) : NaN;
}

/**
 * Re-evaluates each spend under `doc` as if the environment policy had allowed it (it did, or the owner approved it),
 * with the history the live decision had: the earlier spends of the same UTC days the budgets look at (historyDays:
 * today for daily budgets, up to 33 days for monthly ones). Pure. `multiAgent`: the acting agent is the one each entry
 * records (multi-agent mode), otherwise SINGLE_AGENT, as in the live decision.
 */
export function replayEntries(doc, entries, { since = null, multiAgent = false, knownConfig = [] } = {}) {
  const rows = [];
  // the recipient condition (a decision-time fact, never stored): rebuilt from the counterparties of earlier entries an
  // owner approval covered or a grant, session or mandate was charged to, and the configured ones the caller passes
  // (knownConfig). An approximation: grants on record and recipients behind a contract are not seen here
  const usesRecipient = doc.rules.some((r) => r.when.recipient);
  const ownerSeen = new Set(knownConfig.map((x) => String(x).toLowerCase()));
  const days = historyDays(doc);
  const DAY = 86400000;
  let seen = []; // earlier entries; trimmed to the last 40 days of the newest one (only ever more than a window needs)
  let newest = -Infinity;
  for (const e of entries) {
    const ctx = entryContext(e, { multiAgent });
    if (!Number.isFinite(ctx.at)) continue;
    if (usesRecipient && ctx.counterparty) ctx.recipient = ownerSeen.has(String(ctx.counterparty).toLowerCase()) ? 'known' : 'new';
    if (usesRecipient && ctx.counterparty && ((typeof e.approval === 'string' && e.approval) || /^approval:/.test(String(e.approvedBy ?? '')) || e.grant || e.session || e.mandate)) ownerSeen.add(String(ctx.counterparty).toLowerCase());
    const dayStart = Math.floor(ctx.at / DAY) * DAY;
    // exactly the live history: entries recorded before this one whose UTC day is one of the `days` days ending today
    const history = seen.filter((h) => h.at >= dayStart - (days - 1) * DAY && h.at < dayStart + DAY);
    if (since == null || ctx.at >= since) {
      const r = applyRules(doc, ctx, { base: 'allow', history, failClosed: Boolean(e.action) }); // entries before 0.9 carry no context: matched strictly (see the note below)
      rows.push({ seq: e.seq, at: e.at, valueUsd: ctx.valueUsd, counterparty: ctx.counterparty, memo: e.memo, type: ctx.type ?? null, chain: ctx.chain ?? null, decision: r.decision, rules: r.matched.filter((m) => m.effect !== 'allow').map((m) => m.rule), effects: Object.fromEntries(r.matched.filter((m) => m.effect !== 'allow').map((m) => [m.rule, m.effect])), reasons: r.reasons, context: Boolean(e.action) });
    }
    seen.push(ctx);
    if (ctx.at > newest) { newest = ctx.at; if (seen.length > 512) seen = seen.filter((h) => h.at >= newest - 40 * DAY); }
  }
  return rows;
}

export function summarise(rows) {
  const s = { entries: rows.length, usd: 0, allow: 0, needs_approval: 0, deny: 0, usd_parked: 0, usd_denied: 0, byRule: {}, without_context: rows.filter((r) => !r.context).length };
  for (const r of rows) {
    s.usd += r.valueUsd;
    s[r.decision]++;
    if (r.decision === 'needs_approval') s.usd_parked += r.valueUsd;
    if (r.decision === 'deny') s.usd_denied += r.valueUsd;
    for (const name of r.rules) {
      const b = (s.byRule[name] ??= { needs_approval: 0, deny: 0, usd: 0 });
      b[r.effects[name] === 'deny' ? 'deny' : 'needs_approval']++;
      b.usd += r.valueUsd;
    }
  }
  for (const k of ['usd', 'usd_parked', 'usd_denied']) s[k] = Number(s[k].toFixed(2));
  for (const b of Object.values(s.byRule)) b.usd = Number(b.usd.toFixed(2));
  return s;
}

async function replay({ file, since, limit, json, env, out, err }) {
  const p = load(file ?? env.LEEWAY_POLICY_FILE, err);
  if (!p) return 1;
  const from = parseSince(since);
  if (Number.isNaN(from)) { err(`--since "${since}" is not a date (YYYY-MM-DD), an ISO time or a duration (7d, 24h)`); return 2; }
  const n = limit == null ? 20 : Number(limit);
  if (!Number.isInteger(n) || n < 0) { err('--limit must be a whole number'); return 2; }
  const { readLedgerSpends, activePolicyFile, stateFiles, policyMultiAgent, configKnownCounterparties } = await import('./policy.js');
  await import('./agents.js'); // the registry decides multi-agent mode, as in the server
  const multiAgent = policyMultiAgent();
  const { entries, verify } = readLedgerSpends();
  const knownConfig = configKnownCounterparties();
  const rows = replayEntries(p.doc, entries, { since: from, multiAgent, knownConfig });
  const sum = summarise(rows);
  // against the file in force, when replaying a different candidate
  const active = activePolicyFile();
  let vs = null;
  if (file && active.doc && active.doc.sha256 !== p.doc.sha256) {
    const cur = replayEntries(active.doc, entries, { since: from, multiAgent, knownConfig });
    const RANK = { allow: 0, needs_approval: 1, deny: 2 };
    vs = { file: active.file, sha256: active.doc.sha256, stricter: 0, looser: 0, same: 0, changed: [] };
    rows.forEach((r, i) => {
      const d = RANK[r.decision] - RANK[cur[i].decision];
      if (d > 0) vs.stricter++; else if (d < 0) vs.looser++; else vs.same++;
      if (d) vs.changed.push({ seq: r.seq, active: cur[i].decision, candidate: r.decision });
    });
  }
  const changed = rows.filter((r) => r.decision !== 'allow');
  if (json) {
    out(JSON.stringify({ policy: { file: p.file, sha256: p.doc.sha256 }, ledger: { file: stateFiles.ledgerLog, entries: verify.entries, chain_ok: verify.ok, ...(verify.ok ? {} : { first_bad_seq: verify.firstBadSeq, error: verify.error }) }, since: from == null ? null : new Date(from).toISOString(), summary: sum, ...(vs && { versus_active: vs }), changed }, null, 2));
    return 0;
  }
  out(`replay of ${p.file} (sha256 ${p.doc.sha256.slice(0, 16)}…) over ${stateFiles.ledgerLog}`);
  out(`ledger: ${verify.entries} line(s), chain ${verify.ok ? 'intact' : `BROKEN at entry ${verify.firstBadSeq} (${verify.error}): replayed as read`}${from != null ? ` · spends since ${new Date(from).toISOString().slice(0, 16).replace('T', ' ')} UTC` : ''}`);
  out(`${sum.entries} spend(s), $${sum.usd.toFixed(2)} in total, each re-evaluated as if the environment policy allowed it (it did, or the owner approved it):`);
  out(`  would allow          ${sum.allow}`);
  out(`  would park (approve) ${sum.needs_approval}  · $${sum.usd_parked.toFixed(2)}`);
  out(`  would deny           ${sum.deny}  · $${sum.usd_denied.toFixed(2)}`);
  const rules = Object.entries(sum.byRule).sort((a, b) => (b[1].deny + b[1].needs_approval) - (a[1].deny + a[1].needs_approval));
  if (rules.length) {
    out('by rule (an entry can match several):');
    for (const [name, b] of rules) out(`  ${name.padEnd(28)} ${b.deny ? `deny ${b.deny}` : ''}${b.deny && b.needs_approval ? ' · ' : ''}${b.needs_approval ? `park ${b.needs_approval}` : ''}  · $${b.usd.toFixed(2)}`);
  }
  if (sum.without_context) out(`note: ${sum.without_context} entr${sum.without_context === 1 ? 'y was' : 'ies were'} recorded before 0.9 without an action context: type and chain are read from the memo where it says, and a condition on asset, contract, method or slippage does not match them`);
  if (vs) out(`versus the policy in force (${vs.file}, ${vs.sha256.slice(0, 16)}…): ${vs.stricter} stricter, ${vs.looser} looser, ${vs.same} unchanged`);
  if (changed.length && n) {
    out(`\nfirst ${Math.min(n, changed.length)} of ${changed.length} changed:`);
    for (const r of changed.slice(0, n)) out(`  #${r.seq} ${String(r.at).slice(0, 16).replace('T', ' ')} $${r.valueUsd.toFixed(2)} ${r.counterparty || '-'} [${r.type ?? '?'}${r.chain ? ` ${r.chain}` : ''}] → ${r.decision} (${r.rules.join(', ')})`);
  }
  out('\nNothing was changed: replay only reads the ledger.');
  return 0;
}
