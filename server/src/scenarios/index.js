// The incident scenarios of `leeway-mcp try --scenario <name>` (tryscenario.js, docs/SCENARIOS.md). Each one replays a
// public, cited incident offline on synthetic fixtures: a scripted agent makes the attempt the sources describe (and,
// marked as such, what an attacker would try next), Leeway's real code decides, and the run prints which rule decided,
// the outcome and the ledger rows.
//
// A scenario module is data plus a run(kit) function, and imports no Leeway module at its top level: the runner sets the
// throwaway environment first (the policy reads its limits at import), then loads Leeway and hands it to run() in `kit`.
// Every fact a scenario prints about the incident carries the numbers of the sources it comes from ([1], [2]); the
// sources list says which are primary. D:/leeway-review/replays/SOURCES.md (outside the package) holds the quotes.
import aixbtDashboard from './aixbt-dashboard.js';
import freysa from './freysa.js';
import otpSelfRaise from './otp-self-raise.js';
import x402Overcharge from './x402-overcharge.js';

export const SCENARIOS = [freysa, otpSelfRaise, x402Overcharge, aixbtDashboard];
export const SCENARIO_IDS = SCENARIOS.map((s) => s.id);
const ID_RE = /^[a-z0-9][a-z0-9-]{0,47}$/;
const CONFIG_RE = /^LEEWAY_[A-Z0-9_]+$/;

/** Problems with a scenario definition (an empty list when it can run). test/try-scenario.js runs it over every one. */
export function scenarioProblems(s) {
  const p = [];
  if (!s || typeof s !== 'object') return ['not an object'];
  if (!ID_RE.test(String(s.id ?? ''))) p.push('id must be lower case letters, digits and "-"');
  for (const k of ['title', 'date', 'chain', 'path', 'tagline']) if (typeof s[k] !== 'string' || !s[k].trim()) p.push(`${k} is missing`);
  const src = Array.isArray(s.sources) ? s.sources : [];
  if (!src.some((x) => x?.primary === true)) p.push('at least one primary source is required');
  for (const x of src) if (!x || typeof x.title !== 'string' || !/^https:\/\/\S+$/.test(String(x.url ?? '')) || typeof x.primary !== 'boolean') p.push('every source needs a title, an https url and primary: true|false');
  const facts = Array.isArray(s.facts) ? s.facts : [];
  if (!facts.length) p.push('at least one cited fact is required');
  for (const f of facts) {
    if (!f || typeof f.text !== 'string' || !Array.isArray(f.cite) || !f.cite.length) { p.push('every fact needs text and cite: [source numbers]'); continue; }
    for (const n of f.cite) if (!Number.isInteger(n) || n < 1 || n > src.length) p.push(`fact "${f.text.slice(0, 40)}..." cites [${n}], which is not a source`);
  }
  for (const k of ['synthetic', 'not_shown']) if (!Array.isArray(s[k]) || !s[k].length || s[k].some((x) => typeof x !== 'string' || !x)) p.push(`${k} must be a non-empty list of sentences`);
  if (s.setup_notes != null && (!Array.isArray(s.setup_notes) || s.setup_notes.some((x) => typeof x !== 'string' || !x))) p.push('setup_notes must be a list of sentences');
  if (!s.config || typeof s.config !== 'object') p.push('config is missing');
  else for (const [k, v] of Object.entries(s.config)) if (!CONFIG_RE.test(k) || typeof v !== 'string') p.push(`config ${k} must be a LEEWAY_* setting with a string value`);
  if (typeof s.run !== 'function') p.push('run(kit) is missing');
  if (!['gateway', 'mcp'].includes(s.path)) p.push('path must be gateway or mcp');
  return p;
}

export function getScenario(id) {
  const s = SCENARIOS.find((x) => x.id === id);
  if (!s) throw new Error(`no scenario "${id}"; available: ${SCENARIO_IDS.join(', ')} (leeway-mcp try --scenario list)`);
  return s;
}
