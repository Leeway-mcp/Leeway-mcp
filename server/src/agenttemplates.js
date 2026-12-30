// Agent templates: sane limits for a kind of agent in one command (`leeway-mcp init --template <name>`,
// `leeway-mcp template list | show <name> | apply <name> [--dry-run]`).
//
// A template is a data file in src/agent-templates/<name>.json (schema `leeway-agent-template/v1`, checked by
// validateTemplate below): settings for ~/.leeway-mcp/config.env, each with the reason it is there, the questions it asks
// (a merchant allowlist, a budget per provider), companions (a policy-file template, a gateway preset) and what it does
// not cover. Only shipped templates can be applied: there is no path argument.
//
// What keeps a template honest and harmless:
//   - every setting is one the existing engine already enforces from an untrusted config file: validateTemplate merges
//     the settings into a default environment with the config file's own rule (configfile.js mergeConfig) and refuses a
//     template unless every value is applied unchanged. So on a fresh install a template can only tighten, and nothing
//     it says is silently ignored;
//   - `apply` compares each setting with what is in effect now (the environment Leeway started with, plus the current
//     config.env, plus the defaults) and never makes anything looser by default: where the install is already stricter,
//     the current value is kept and the row says so;
//   - loosening (`--loosen`) is the same owner change as a manual edit, and the engine is what holds it: the looser value
//     is written to config.env and, at the next start, Leeway's owner state (ownerstate.js) keeps the anchored stricter
//     value in force until the owner confirms the change with the anchored owner key (`owner-key confirm`) or the
//     Telegram owner chat. So `--loosen` is offered only for settings the owner state anchors (TRACKED below), only once an
//     owner state is anchored with an owner key or a Telegram owner chat that can confirm it (not with the owner key on
//     1.9.0 probation, which `owner-key confirm` refuses for a loosening, unless a Telegram owner chat anchored before
//     that key can), and only at a terminal (never with --yes). A setting the owner state does not anchor (the tool profile, for example) is never loosened by
//     a template;
//   - the plan (a row per setting and a diff of config.env) is shown before anything is written, the write needs a yes
//     (a terminal, or --yes for a plan that only tightens), the old file is kept as a backup, and --dry-run writes nothing.
// It writes config.env only: never the MCP client config, the owner key, a policy file or the gateway's upstreams.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseConfig, mergeConfig, formatConfig, writeConfigFile, readConfigFile, configFilePath, KNOWN_KEYS, NUM, NUM_HIGHER } from './configfile.js';
import { normCounterparty, counterpartyEntryError } from './config.js';
import { resolveTools } from './profiles.js';
import { lineDiff, setupTargets, planConfigEdit } from './setup.js';
import { loadBreakerConfig } from './breaker.js';
import { parseRouters, parseTokenCaps, formatRouters, formatTokenCaps, routersWithin, tokenCapsWithin } from './trading-core.js';
import { loadTradingConfig } from './trading.js';
import { parseDelay, formatDelay } from './ownersafety-core.js';

export const AGENT_TEMPLATES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'agent-templates');
export const SCHEMA = 'leeway-agent-template/v1';
/** The template `init` and `template list` suggest for a first install (an owner decision: docs/TEMPLATES.md). */
export const SUGGESTED_TEMPLATE = 'read-only';
export const NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const FLAG_RE = /^[a-z][a-z-]{1,23}$/;
const CTRL = /[\u0000-\u001f\u007f\u2028\u2029]/;
const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
const text = (v, max) => typeof v === 'string' && v.trim().length > 0 && v.length <= max && !CTRL.test(v);
const NUM_RE = /^[+]?(\d+(\.\d*)?|\.\d+)$/;
const ON_WORDS = ['on', 'true', '1', 'yes'], OFF_WORDS = ['off', 'false', '0', 'no'];
const lc = (v) => String(v ?? '').trim().toLowerCase();
const items = (v) => String(v ?? '').split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);

/**
 * The settings a template may hold, and how each compares (which value is stricter). Every one is a setting the config
 * file applies (configfile.js mergeConfig) and the engine enforces; validateTemplate checks both for each template.
 *   lower      a number, lower is stricter (default: configfile.js NUM; null there = the effective daily limit)
 *   higher     a number, higher is stricter (configfile.js NUM_HIGHER)
 *   on         a protection, on is stricter (LEEWAY_ALLOWLIST_PARTIES: off by default; a strict template may turn it on)
 *   execution  LEEWAY_EXECUTION, off is stricter
 *   tools      LEEWAY_PROFILE / LEEWAY_TOOLS, fewer tools is stricter (the two are one setting)
 *   allowlist  LEEWAY_ALLOWLIST, a list that narrows (empty = anyone)
 *   union      a list where more entries are stricter (denylist, radar pause rules)
 *   budgets    LEEWAY_COUNTERPARTY_LIMITS, name=USD, lower or more budgets are stricter
 *   enum       LEEWAY_NEW_RECIPIENT, deny > approve > off
 *   routers    LEEWAY_TRADE_ROUTERS (trading.js, 1.14), a list that narrows (unset = any contract, "none" = no contract)
 *   tokencaps  LEEWAY_TRADE_TOKEN_CAPS, per-token caps per trade: lower for every chain and token is stricter (unset = none)
 *   delay      LEEWAY_LOOSEN_DELAY (1.15, docs/LOOSEN_DELAY.md), a longer delay is stricter (unset = off)
 * The circuit breaker (1.11, docs/BREAKER.md, docs/TRADING.md): LEEWAY_BREAKER is a protection a file can only turn on
 * (off by default, unlike the other protections), its counts and amounts only lower and its windows only longer
 * (configfile.js NUM, NUM_HIGHER, ON_ONLY); validateTemplate also checks them against the breaker's own ranges.
 * LEEWAY_BREAKER_SIGNALS is not here: unset is every signal, and a file can only add to a list the environment set.
 */
export const TEMPLATE_KEYS = Object.freeze({
  LEEWAY_DAILY_LIMIT_USD: 'lower', LEEWAY_PER_TX_LIMIT_USD: 'lower', LEEWAY_HARD_CAP_USD: 'lower', LEEWAY_MICRO_ALLOWANCE_USD: 'lower',
  LEEWAY_MICRO_DAILY_USD: 'lower', LEEWAY_MAX_TX_PER_HOUR: 'lower', LEEWAY_MAX_MICRO_PER_HOUR: 'lower', LEEWAY_GRANT_MAX_HOURS: 'lower',
  LEEWAY_GRANT_MAX_USD: 'lower', LEEWAY_SESSION_MAX_HOURS: 'lower', LEEWAY_SESSION_DAILY_CAP_USD: 'lower', LEEWAY_INTENT_MAX_HOURS: 'lower',
  LEEWAY_INTENT_MAX_USD: 'lower', LEEWAY_INTENT_DAILY_CAP_USD: 'lower', LEEWAY_APPROVAL_TTL_MIN: 'lower', LEEWAY_APPROVAL_USE_MIN: 'lower',
  LEEWAY_EQ_MAX_TRADE_USD: 'lower', LEEWAY_EQ_MAX_POSITION_USD: 'lower',
  LEEWAY_RADAR_PAUSE_MIN: 'higher', LEEWAY_RESERVATION_TTL_SECONDS: 'higher',
  LEEWAY_BREAKER_OUTFLOW_PCT: 'lower', LEEWAY_BREAKER_OUTFLOW_USD: 'lower', LEEWAY_BREAKER_DENIALS: 'lower', LEEWAY_BREAKER_NEW_PAYEES: 'lower',
  LEEWAY_BREAKER_FAILED_PAYMENTS: 'lower', LEEWAY_BREAKER_OUTFLOW_MIN: 'higher', LEEWAY_BREAKER_DENIALS_MIN: 'higher',
  LEEWAY_BREAKER_NEW_PAYEES_MIN: 'higher', LEEWAY_BREAKER_FAILED_PAYMENTS_MIN: 'higher', LEEWAY_BREAKER: 'on',
  LEEWAY_REQUIRE_APPROVAL: 'on', LEEWAY_STRICT_CONTRACT_CALLS: 'on', LEEWAY_SANCTIONS: 'on', LEEWAY_MALICIOUS_LIST: 'on', LEEWAY_RADAR: 'on', LEEWAY_UNATTENDED: 'on',
  LEEWAY_ALLOWLIST_PARTIES: 'on',
  LEEWAY_EXECUTION: 'execution',
  LEEWAY_PROFILE: 'tools', LEEWAY_TOOLS: 'tools',
  LEEWAY_ALLOWLIST: 'allowlist',
  LEEWAY_DENYLIST: 'union', LEEWAY_RADAR_PAUSE_ON: 'union',
  LEEWAY_COUNTERPARTY_LIMITS: 'budgets',
  LEEWAY_NEW_RECIPIENT: 'enum',
  LEEWAY_TRADE_MAX_LOSS_PCT: 'lower', LEEWAY_TRADE_DAILY_LOSS_USD: 'lower',
  LEEWAY_TRADE_ROUTERS: 'routers', LEEWAY_TRADE_TOKEN_CAPS: 'tokencaps',
  LEEWAY_LOOSEN_DELAY: 'delay',
});
/**
 * The settings Leeway's owner state anchors (ownerstate.js LOWER, HIGHER, FLAGS, the lists, LEEWAY_NEW_RECIPIENT and execution):
 * a looser value of one of these, written anywhere, is held at the next start until the owner confirms it. Only these
 * may be loosened with --loosen. test/agent-templates.js checks this list against ownerstate.js.
 */
export const TRACKED = Object.freeze([
  'LEEWAY_DAILY_LIMIT_USD', 'LEEWAY_PER_TX_LIMIT_USD', 'LEEWAY_HARD_CAP_USD', 'LEEWAY_MICRO_ALLOWANCE_USD', 'LEEWAY_MAX_TX_PER_HOUR',
  'LEEWAY_MAX_MICRO_PER_HOUR', 'LEEWAY_GRANT_MAX_HOURS', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_SESSION_MAX_HOURS', 'LEEWAY_SESSION_DAILY_CAP_USD',
  'LEEWAY_INTENT_MAX_HOURS', 'LEEWAY_INTENT_MAX_USD', 'LEEWAY_INTENT_DAILY_CAP_USD', 'LEEWAY_MICRO_DAILY_USD', 'LEEWAY_RESERVATION_TTL_SECONDS',
  'LEEWAY_REQUIRE_APPROVAL', 'LEEWAY_COUNTERPARTY_LIMITS', 'LEEWAY_ALLOWLIST', 'LEEWAY_DENYLIST', 'LEEWAY_NEW_RECIPIENT', 'LEEWAY_EXECUTION',
  'LEEWAY_ALLOWLIST_PARTIES',
]);
const PROMPT_KINDS = { counterparties: 'LEEWAY_ALLOWLIST', budgets: 'LEEWAY_COUNTERPARTY_LIMITS' };
const COMPANION_KINDS = ['policy-template', 'gateway-preset'];
const NEW_RECIPIENT_ORDER = ['deny', 'approve', 'off']; // strictest first

/* ---------------- reading the effective value of a setting ---------------- */

const isSet = (e, k) => e[k] != null && String(e[k]).trim() !== '';
/** The value of setting `k` in the merged environment `e`, as the engine reads it (defaults included). */
export function readSetting(k, e) {
  const kind = TEMPLATE_KEYS[k];
  if (kind === 'lower') {
    if (isSet(e, k)) return Number(String(e[k]).trim());
    return NUM[k] ?? readSetting('LEEWAY_DAILY_LIMIT_USD', e);
  }
  if (kind === 'higher') return isSet(e, k) ? Number(String(e[k]).trim()) : NUM_HIGHER[k];
  if (kind === 'on') {
    const v = lc(e[k]);
    if (k === 'LEEWAY_REQUIRE_APPROVAL') return String(e[k] ?? 'true') !== 'false'; // policy.js: on unless exactly "false"
    if (k === 'LEEWAY_UNATTENDED') return v === 'deny';
    if (k === 'LEEWAY_BREAKER') return ON_WORDS.includes(v); // breaker.js: off unless on (an invalid word stops the server)
    if (k === 'LEEWAY_ALLOWLIST_PARTIES') return v !== '' && v !== 'off'; // config.js: off unless set; an invalid value reads as on
    return !OFF_WORDS.includes(v); // strict contract calls, screening, the malicious-address list and the radar are on by default
  }
  if (kind === 'execution') return !OFF_WORDS.includes(lc(e[k])); // true: signing is on
  if (kind === 'tools') return resolveTools(e);
  if (kind === 'allowlist') return [...new Set(String(e[k] ?? '').split(',').map((x) => x.trim()).filter(Boolean).map((x) => (counterpartyEntryError(x) ? x : normCounterparty(x))))].sort();
  if (kind === 'union') return [...new Set(items(e[k]))].sort();
  if (kind === 'budgets') {
    const out = {};
    for (const p of String(e[k] ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
      const i = p.lastIndexOf('='), name = i > 0 && !counterpartyEntryError(p.slice(0, i)) ? normCounterparty(p.slice(0, i)) : p, n = Number(p.slice(i + 1));
      out[name] = name in out ? Math.min(out[name], n) : n;
    }
    return out;
  }
  if (kind === 'enum') { const v = lc(e[k]); return !v ? 'off' : NEW_RECIPIENT_ORDER.includes(v) ? v : 'deny'; }
  if (kind === 'routers') return parseRouters(e[k]);
  if (kind === 'tokencaps') return parseTokenCaps(e[k]);
  if (kind === 'delay') return parseDelay(e[k]).seconds;
  throw new Error(`${k} is not a template setting`);
}
/** How `b` compares with `a` for setting `k`: 'tighter', 'same' or 'looser'. */
export function compareSetting(k, a, b) {
  const kind = TEMPLATE_KEYS[k];
  const sub = (x, y) => x.every((v) => y.includes(v)); // x ⊆ y
  const sets = (x, y) => (x.length === y.length && sub(x, y) ? 'same' : sub(y, x) ? 'tighter' : 'looser'); // y ⊆ x is tighter
  if (kind === 'lower') return b === a ? 'same' : b < a ? 'tighter' : 'looser';
  if (kind === 'higher' || kind === 'delay') return b === a ? 'same' : b > a ? 'tighter' : 'looser';
  if (kind === 'on') return a === b ? 'same' : b ? 'tighter' : 'looser';
  if (kind === 'execution') return a === b ? 'same' : !b ? 'tighter' : 'looser';
  if (kind === 'tools') return sets(a.tools, b.tools);
  if (kind === 'allowlist') {
    if (!a.length) return b.length ? 'tighter' : 'same';
    if (!b.length) return 'looser';
    return sets(a, b);
  }
  if (kind === 'union') return a.length === b.length && sub(a, b) ? 'same' : sub(a, b) ? 'tighter' : 'looser';
  if (kind === 'budgets') {
    let tighter = false;
    for (const [n, v] of Object.entries(a)) { if (!(n in b) || b[n] > v) return 'looser'; if (b[n] < v) tighter = true; }
    return tighter || Object.keys(b).some((n) => !(n in a)) ? 'tighter' : 'same';
  }
  if (kind === 'enum') { const i = NEW_RECIPIENT_ORDER.indexOf(a), j = NEW_RECIPIENT_ORDER.indexOf(b); return i === j ? 'same' : j < i ? 'tighter' : 'looser'; }
  if (kind === 'routers' || kind === 'tokencaps') {
    const within = kind === 'routers' ? routersWithin : tokenCapsWithin;
    const bInA = within(a, b), aInB = within(b, a);
    return bInA && aInB ? 'same' : bInA ? 'tighter' : 'looser';
  }
  throw new Error(`${k} is not a template setting`);
}
/** A setting's value as a row shows it. */
export function showSetting(k, v) {
  const kind = TEMPLATE_KEYS[k];
  if (kind === 'lower' || kind === 'higher') return !Number.isFinite(v) ? 'off' : /USD/.test(k) ? `$${v}` : k === 'LEEWAY_TRADE_MAX_LOSS_PCT' ? `${v}%` : String(v);
  if (kind === 'routers') return v.all ? 'any contract' : formatRouters(v);
  if (kind === 'tokencaps') return v.all ? 'none' : formatTokenCaps(v);
  if (kind === 'delay') return formatDelay(v);
  if (kind === 'on') return v ? 'on' : 'off';
  if (kind === 'execution') return v ? 'on' : 'off';
  if (kind === 'tools') return v.errors.length ? `invalid (${v.errors[0]})` : v.source === 'LEEWAY_TOOLS' ? `${v.tools.length} listed tools` : `${v.profile} (${v.tools.length} tools)`;
  if (kind === 'allowlist') return v.length ? v.join(',') : 'anyone';
  if (kind === 'union') return v.length ? v.join(',') : 'none';
  if (kind === 'budgets') return Object.keys(v).length ? Object.entries(v).map(([n, x]) => `${n}=$${x}`).join(',') : 'none';
  return String(v);
}

/** The environment Leeway would run with: `env`'s LEEWAY_* settings with the config file `values` merged in. */
export function effectiveEnv(env, values, { trusted = false } = {}) {
  const e = Object.fromEntries(Object.entries(env ?? {}).filter(([k]) => k.startsWith('LEEWAY_')));
  const st = mergeConfig(e, values, { trusted });
  return { env: e, status: st };
}

/* ---------------- the template files ---------------- */

/** The shipped templates (name and file), sorted by name. */
export function templateFiles(dir = AGENT_TEMPLATES_DIR) {
  let names = [];
  try { names = fs.readdirSync(dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).filter((n) => NAME_RE.test(n)).sort(); } catch { /* none */ }
  return names.map((name) => ({ name, file: path.join(dir, `${name}.json`) }));
}

/**
 * Checks a template document. Returns the list of problems (empty: valid). `policyTemplates` and `presets` are the names
 * a companion may refer to (left out: not checked).
 */
export function validateTemplate(doc, { name = null, policyTemplates = null, presets = null } = {}) {
  const errs = [];
  if (!isObj(doc)) return ['the template is not a JSON object'];
  const allowed = ['schema', 'name', 'title', 'for', 'settings', 'prompts', 'companions', 'not_covered'];
  for (const k of Object.keys(doc)) if (!allowed.includes(k)) errs.push(`unknown field "${k}"`);
  if (doc.schema !== SCHEMA) errs.push(`schema must be "${SCHEMA}"`);
  if (typeof doc.name !== 'string' || !NAME_RE.test(doc.name)) errs.push('name must be lower-case letters, digits and dashes (at most 40)');
  else if (name != null && doc.name !== name) errs.push(`name "${doc.name}" does not match the file name "${name}"`);
  if (!text(doc.title, 120)) errs.push('title must be one line of at most 120 characters');
  if (!text(doc.for, 600)) errs.push('for must be text of at most 600 characters (who the template is for)');
  if (!isObj(doc.settings) || !Object.keys(doc.settings).length) { errs.push('settings must be an object with at least one setting'); return errs; }
  const values = {};
  for (const [k, s] of Object.entries(doc.settings)) {
    if (!TEMPLATE_KEYS[k]) { errs.push(`${k}: not a setting a template may hold${KNOWN_KEYS.has(k) ? ' (the config file cannot tighten it, or it is env-only)' : ' (unknown setting)'}`); continue; }
    if (!isObj(s) || Object.keys(s).some((x) => !['value', 'why'].includes(x))) { errs.push(`${k}: must be { "value": "...", "why": "..." }`); continue; }
    if (typeof s.value !== 'string' || !s.value.trim() || CTRL.test(s.value) || s.value.length > 2000) errs.push(`${k}: value must be a non-empty string`);
    if (!text(s.why, 500)) errs.push(`${k}: why must say, in at most 500 characters, why the template sets it`);
    const kind = TEMPLATE_KEYS[k];
    if ((kind === 'lower' || kind === 'higher') && !NUM_RE.test(String(s.value).trim())) errs.push(`${k}: "${s.value}" is not a number`);
    values[k] = String(s.value);
  }
  if ('LEEWAY_PROFILE' in values && 'LEEWAY_TOOLS' in values) errs.push('LEEWAY_PROFILE and LEEWAY_TOOLS are one setting: use one of them');
  // the engine check: merged into a default environment as an untrusted config file, every value is applied unchanged
  if (!errs.length) {
    const { env: e, status: st } = effectiveEnv({}, values);
    for (const x of st.errors) errs.push(`the config file would refuse it: ${x}`);
    for (const x of st.ignored) errs.push(`${x.key}: the config file would ignore it (${x.why}): a template may only hold what Leeway applies`);
    for (const k of Object.keys(values)) if (!st.errors.length && !st.ignored.some((x) => x.key === k) && e[k] !== values[k]) errs.push(`${k}: the config file would apply ${JSON.stringify(e[k] ?? null)}, not ${JSON.stringify(values[k])}: write the value as Leeway applies it`);
    if (!st.errors.length) {
      const t = resolveTools(e);
      for (const x of t.errors) errs.push(x);
      const num = (k) => readSetting(k, e);
      if (num('LEEWAY_PER_TX_LIMIT_USD') > num('LEEWAY_DAILY_LIMIT_USD')) errs.push('the per-transaction limit is above the daily limit');
      if (num('LEEWAY_PER_TX_LIMIT_USD') > num('LEEWAY_HARD_CAP_USD')) errs.push('the per-transaction limit is above the hard cap');
      if (num('LEEWAY_MICRO_ALLOWANCE_USD') > num('LEEWAY_PER_TX_LIMIT_USD')) errs.push('the micro-allowance is above the per-transaction limit');
      // the circuit breaker's own ranges (a value the config file applies but the breaker refuses stops the server)
      for (const x of loadBreakerConfig(e).errors) errs.push(`the circuit breaker would refuse it: ${x}`);
      // the trading limits' own checks (chain names, ranges: trading.js)
      for (const x of loadTradingConfig(e).errors) errs.push(`the trading limits would refuse it: ${x}`);
      { const d = parseDelay(e.LEEWAY_LOOSEN_DELAY); if (d.error) errs.push(d.error); }
      for (const k of ['LEEWAY_ALLOWLIST', 'LEEWAY_DENYLIST']) for (const x of String(values[k] ?? '').split(',').map((y) => y.trim()).filter(Boolean)) { const why = counterpartyEntryError(x); if (why) errs.push(`${k} entry "${x}": ${why}`); }
    }
  }
  if (!Array.isArray(doc.prompts)) errs.push('prompts must be a list (may be empty)');
  else {
    const flags = new Set();
    doc.prompts.forEach((p, i) => {
      const at = `prompts[${i}]`;
      if (!isObj(p) || Object.keys(p).some((x) => !['key', 'flag', 'kind', 'question', 'why', 'required'].includes(x))) { errs.push(`${at}: must have key, flag, kind, question, why and required`); return; }
      if (PROMPT_KINDS[p.kind] == null) errs.push(`${at}: kind must be one of ${Object.keys(PROMPT_KINDS).join(', ')}`);
      else if (p.key !== PROMPT_KINDS[p.kind]) errs.push(`${at}: a ${p.kind} prompt sets ${PROMPT_KINDS[p.kind]}`);
      if (p.key in (doc.settings ?? {})) errs.push(`${at}: ${p.key} is also in settings`);
      if (typeof p.flag !== 'string' || !FLAG_RE.test(p.flag) || ['dry-run', 'yes', 'loosen', 'json', 'help'].includes(p.flag)) errs.push(`${at}: flag must be a lower-case word (not a flag of apply itself)`);
      else if (flags.has(p.flag)) errs.push(`${at}: flag --${p.flag} is used twice`); else flags.add(p.flag);
      if (!text(p.question, 200)) errs.push(`${at}: question must be one line of at most 200 characters`);
      if (!text(p.why, 500)) errs.push(`${at}: why must say why the template asks`);
      if (typeof p.required !== 'boolean') errs.push(`${at}: required must be true or false`);
    });
  }
  if (!Array.isArray(doc.companions)) errs.push('companions must be a list (may be empty)');
  else doc.companions.forEach((c, i) => {
    const at = `companions[${i}]`;
    if (!isObj(c) || Object.keys(c).some((x) => !['kind', 'name', 'why'].includes(x))) { errs.push(`${at}: must have kind, name and why`); return; }
    if (!COMPANION_KINDS.includes(c.kind)) errs.push(`${at}: kind must be one of ${COMPANION_KINDS.join(', ')}`);
    if (typeof c.name !== 'string' || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(c.name)) errs.push(`${at}: invalid name`);
    else if (c.kind === 'policy-template' && policyTemplates && !policyTemplates.includes(c.name)) errs.push(`${at}: no policy template "${c.name}" (leeway-mcp policy templates)`);
    else if (c.kind === 'gateway-preset' && presets && !presets.includes(c.name)) errs.push(`${at}: no gateway preset "${c.name}" (leeway-mcp upstream presets list)`);
    if (!text(c.why, 500)) errs.push(`${at}: why must say what the companion adds`);
  });
  if (!Array.isArray(doc.not_covered) || doc.not_covered.some((x) => !text(x, 500))) errs.push('not_covered must be a list of sentences (what the template does not do)');
  return errs;
}

// the companion names a template may refer to: the shipped policy templates and gateway presets
async function companionNames() {
  const [{ listTemplates }, { listPresets }] = await Promise.all([import('./policycli.js'), import('./presets.js')]);
  return { policyTemplates: listTemplates().filter((t) => !t.errors.length).map((t) => t.name), presets: listPresets() };
}

/** Loads and checks one shipped template. Throws for an unknown name, with the names there are. */
export async function loadTemplate(name, { dir = AGENT_TEMPLATES_DIR, names = null } = {}) {
  const files = templateFiles(dir);
  const f = files.find((x) => x.name === name);
  if (!f) throw new Error(`unknown template "${String(name ?? '').slice(0, 60)}"; available: ${files.map((x) => x.name).join(', ') || 'none'} (leeway-mcp template list)`);
  let doc;
  try { doc = JSON.parse(fs.readFileSync(f.file, 'utf8')); } catch (e) { return { name, file: f.file, doc: null, errors: [`${f.file} is not valid JSON: ${e.message}`] }; }
  return { name, file: f.file, doc, errors: validateTemplate(doc, { name, ...(names ?? await companionNames()) }) };
}

/** Every shipped template, checked. */
export async function listAgentTemplates({ dir = AGENT_TEMPLATES_DIR } = {}) {
  const names = await companionNames();
  const out = [];
  for (const f of templateFiles(dir)) out.push(await loadTemplate(f.name, { dir, names }));
  return out;
}

/* ---------------- prompts ---------------- */

/** Parses an answer to a prompt: the config value, or null for "none". Throws a readable error. */
export function parseAnswer(p, raw) {
  const a = String(raw ?? '').trim();
  if (!a || a === '-') { if (p.required) throw new Error(`${p.key} is needed for this template: ${p.question}`); return null; }
  if (CTRL.test(a)) throw new Error('control characters are not allowed');
  const parts = [...new Set(a.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean))];
  if (parts.length > 50) throw new Error('at most 50 entries');
  if (p.kind === 'counterparties') {
    const out = [];
    for (const x of parts) {
      const why = counterpartyEntryError(x);
      if (why) throw new Error(`"${x.slice(0, 80)}" is not a counterparty Leeway can match: ${why}`);
      const n = normCounterparty(x);
      if (!out.includes(n)) out.push(n);
    }
    return out.join(',');
  }
  if (p.kind === 'budgets') {
    const out = new Map();
    for (const x of parts) {
      const i = x.lastIndexOf('='), name = x.slice(0, i), usd = x.slice(i + 1);
      if (i <= 0 || counterpartyEntryError(name) || !NUM_RE.test(usd) || !Number.isFinite(Number(usd))) throw new Error(`"${x.slice(0, 80)}" is not <host or 0x address>=<USD>`);
      const n = normCounterparty(name);
      out.set(n, out.has(n) ? Math.min(out.get(n), Number(usd)) : Number(usd));
    }
    return [...out].map(([n, v]) => `${n}=${v}`).join(',');
  }
  throw new Error(`unknown prompt kind ${p.kind}`);
}

/* ---------------- the plan ---------------- */

const union = (a, b) => [...new Set([...items(a), ...items(b)])].join(',');
function minBudgets(a, b) {
  const m = new Map();
  for (const s of [a, b]) for (const p of String(s ?? '').split(',').map((x) => x.trim()).filter(Boolean)) {
    const i = p.lastIndexOf('='), n = normCounterparty(p.slice(0, i)), v = Number(p.slice(i + 1));
    m.set(n, m.has(n) ? Math.min(m.get(n), v) : v);
  }
  return [...m].map(([n, v]) => `${n}=${v}`).join(',');
}

/**
 * What applying `wanted` (setting -> value: the template's settings and the answers) to config.env does.
 *   env        the environment Leeway starts with (LEEWAY_*), without the config file
 *   values     the config file's current values
 *   trusted    the config file is trusted (POSIX, root-owned): its values are not tighten-only
 *   loosen     --loosen: a looser value of a TRACKED setting is written (held by the owner state until confirmed)
 *   owner      the owner state that would hold it: {anchored, mode, telegram} (from ownerstate.js), or null
 * Returns {rows: [{key, kind, current, template, result, status, note}], values (the new file values), changed,
 * loosened (keys written looser), kept (keys kept stricter), errors}.
 * status: tighter | same | kept (the install is stricter: kept) | loosen (written, held until confirmed) | refused |
 *   overridden (written, but NOT in force: the MCP client config env sets a wider value a config file cannot narrow)
 */
export function planApply({ wanted, env = {}, values = {}, trusted = false, loosen = false, owner = null } = {}) {
  const errors = [];
  const cur = effectiveEnv(env, values, { trusted });
  if (cur.status.errors.length) return { rows: [], values, changed: false, loosened: [], kept: [], overridden: [], known: [], errors: cur.status.errors.map((x) => `the current config file: ${x}`) };
  const loosenWhy = !loosen ? null
    : !owner?.anchored ? 'Leeway has not anchored an owner state yet (it has not started on this state folder), so nothing would hold this change for your confirmation'
      : owner.mode === 'opt-out' ? 'the owner state is anchored with LEEWAY_UNKEYED_OWNER (no owner key): nothing would hold this change'
        : owner.mode !== 'key' && !owner.telegram ? 'no owner key or Telegram owner chat is anchored, so nothing could confirm this change'
          // 1.9.0 probation: `owner-key confirm` refuses a loosening while the owner key is unconfirmed; only a Telegram owner
          // chat anchored before that key could confirm it (owner.telegramConfirms)
          : owner.probation && !owner.telegramConfirms ? 'the owner key in force is on probation (unconfirmed: Leeway cannot tell whether you or the agent created it), and `leeway-mcp owner-key confirm` cannot confirm a loosening with it, so the looser value would never apply'
            : null;
  const confirmHow = owner?.probation ? 'the button in the Telegram owner chat (anchored before the owner key, which is on probation)'
    : owner?.mode !== 'key' ? 'the button in the Telegram owner chat' : 'your owner key (`leeway-mcp owner-key changes`, then `owner-key confirm <id>`) or the Telegram owner chat';
  // a held change nothing on this install can confirm: no owner key and no Telegram owner chat anchored (the first owner
  // key created later is adopted on probation, which cannot confirm it either), or an owner key on probation without a
  // Telegram owner chat anchored before it (ownerstate.js NO_CONFIRMER, ownertrust.js probationMayConfirm)
  const noConfirmer = Boolean(owner?.anchored) && owner.mode !== 'key' && owner.mode !== 'opt-out' && !owner.telegram;
  const stuck = noConfirmer || Boolean(owner?.anchored && owner.probation && !owner.telegramConfirms);
  const next = { ...values };
  const rows = [];
  const keys = Object.keys(wanted);
  for (const k of keys) {
    const kind = TEMPLATE_KEYS[k];
    if (!kind) { errors.push(`${k} is not a template setting`); continue; }
    const cand = { ...next };
    if (kind === 'union') cand[k] = union(values[k], wanted[k]);
    else if (kind === 'budgets') cand[k] = minBudgets(values[k], wanted[k]);
    else cand[k] = wanted[k];
    if (kind === 'tools') delete cand[k === 'LEEWAY_PROFILE' ? 'LEEWAY_TOOLS' : 'LEEWAY_PROFILE'];
    const before = effectiveEnv(env, next, { trusted }), after = effectiveEnv(env, cand, { trusted });
    if (after.status.errors.length) { errors.push(...after.status.errors); continue; }
    const a = readSetting(k, before.env), b = readSetting(k, after.env);
    const d = compareSetting(k, a, b);
    // shown: the value in effect now (before this apply); compared: the value before this setting (the rows above it
    // may have tightened a cap it follows)
    const now = showSetting(k, readSetting(k, cur.env));
    const row = { key: k, kind, current: now, template: wanted[k], result: showSetting(k, b), status: d === 'looser' ? 'kept' : d, note: '' };
    if (kind === 'tools' && b.errors.length) { errors.push(...b.errors); continue; }
    const ign = after.status.ignored.find((x) => x.key === k);
    const over = after.status.overridden.includes(k) || (kind === 'tools' && after.status.overridden.some((x) => ['LEEWAY_PROFILE', 'LEEWAY_TOOLS'].includes(x)));
    if (d === 'looser') {
      // a tool list that is neither within nor around the current one (trading-bot's list over the payments profile: it adds
      // execute_swap, leaves out x402_pay) is not "stricter": the row says what differs (DX walkthrough 1.10)
      const extra = kind === 'tools' ? b.tools.filter((x) => !a.tools.includes(x)) : [];
      const lacks = kind === 'tools' ? a.tools.filter((x) => !b.tools.includes(x)) : [];
      if (!loosen && lacks.length) { row.note = `the template's list adds ${extra.join(', ')} and leaves out ${lacks.join(', ')}; a template never adds a tool, so the current list stays. For the template's list, set LEEWAY_TOOLS to it in the MCP client config env yourself (\`leeway-mcp template show <name>\` prints it)`; row.result = row.current; }
      else if (!loosen) { row.note = 'your install is stricter: kept (a template never loosens; see --loosen)'; row.result = row.current; }
      else if (!TRACKED.includes(k)) { row.status = 'refused'; row.note = 'not loosened: Leeway does not hold a change of this setting for your confirmation, so a template never loosens it (change it yourself if you mean to)'; row.result = row.current; }
      else if (loosenWhy) { row.status = 'refused'; row.note = `not loosened: ${loosenWhy}`; row.result = row.current; }
      else { row.status = 'loosen'; row.note = `looser than now: written, and HELD at the next start until you confirm it with ${confirmHow}`; Object.assign(next, cand); if (kind === 'tools') delete next[k === 'LEEWAY_PROFILE' ? 'LEEWAY_TOOLS' : 'LEEWAY_PROFILE']; }
    } else {
      Object.assign(next, cand);
      if (kind === 'tools') delete next[k === 'LEEWAY_PROFILE' ? 'LEEWAY_TOOLS' : 'LEEWAY_PROFILE'];
      if (over || (ign && d === 'same')) {
        // the MCP client config env wins for this setting. It is stricter or equal only when what is in force is within
        // what the template asks for: a tool list (LEEWAY_PROFILE / LEEWAY_TOOLS) set there is never narrowed by a config
        // file, and a trusted file never overrides the env, so the env's value can be the WIDER one
        const own = readSetting(k, effectiveEnv({}, { [k]: cand[k] }).env);
        if (compareSetting(k, own, b) === 'looser') {
          row.status = 'overridden';
          row.result = showSetting(k, b);
          row.note = `NOT in force: the MCP client config env sets ${kind === 'tools' ? (isSet(env, 'LEEWAY_TOOLS') ? 'LEEWAY_TOOLS' : 'LEEWAY_PROFILE') : k} (${showSetting(k, b)}), which is wider than the template's and which a config file cannot narrow. Set ${k}=${cand[k]} in the MCP client config env yourself`;
        } else row.note = 'no effect now: the MCP client config env sets a stricter or equal value (written so the file says it too)';
      }
      // 1.9.0 (ownerstate.js knownGained, round 1 item 72): an allowlist set where there was none, or a budget for a new
      // counterparty, restricts spending at once, but makes those counterparties known to the owner (no new-recipient or
      // look-alike check): with an anchored owner state that part is HELD until the owner confirms the change
      // (with the opt-out anchored nothing is held: the engine applies it unprotected)
      const gained = !owner?.anchored || owner.mode === 'opt-out' || d !== 'tighter' ? []
        : kind === 'allowlist' ? (!a.length && b.length ? b : [])
          : kind === 'budgets' ? Object.keys(b).filter((n) => !Object.hasOwn(a, n)) : [];
      if (gained.length) {
        row.known = gained;
        // what confirming gives: an untrusted config file (every file on Windows) never makes a counterparty known (policy.js
        // configKnownNames reads the environment before the file), so its entries keep the new-recipient and look-alike
        // checks, confirmed or not; only a trusted file's entries count as known once the change is confirmed
        const many = gained.length > 1;
        row.note = `in force at the next start, and HELD for you (it adds ${many ? 'counterparties' : 'a counterparty'} the owner state did not have; doctor lists it): ${stuck
          ? `nothing on this install can confirm it (${noConfirmer ? 'no owner key or Telegram owner chat is anchored' : 'the owner key is on probation'}), so it stays held while config.env has ${many ? 'them' : 'it'}; it still restricts spending`
          : `confirm it with ${confirmHow}`}${trusted
          ? (stuck ? '' : `, and only then ${many ? 'these entries count' : 'this entry counts'} as known to you (no new-recipient or look-alike check)`)
          : `. ${many ? 'These entries never count' : 'This entry never counts'} as known to you from config.env, confirmed or not: the new-recipient and look-alike checks stay`}`;
      }
    }
    rows.push(row);
  }
  // defence in depth: the whole file before and after, every template setting and every derived cap; nothing may come out
  // looser than now unless --loosen wrote it on purpose
  const A = effectiveEnv(env, values, { trusted }), B = effectiveEnv(env, next, { trusted });
  if (B.status.errors.length) errors.push(...B.status.errors.map((x) => `the new config file: ${x}`));
  const loosened = rows.filter((r) => r.status === 'loosen').map((r) => r.key);
  const derivedOk = loosened.includes('LEEWAY_DAILY_LIMIT_USD') ? ['LEEWAY_GRANT_MAX_USD', 'LEEWAY_SESSION_DAILY_CAP_USD', 'LEEWAY_INTENT_MAX_USD', 'LEEWAY_INTENT_DAILY_CAP_USD'] : [];
  if (!B.status.errors.length) {
    for (const k of Object.keys(TEMPLATE_KEYS)) {
      if (k === 'LEEWAY_TOOLS') continue; // LEEWAY_PROFILE reads both
      if (compareSetting(k, readSetting(k, A.env), readSetting(k, B.env)) === 'looser' && !loosened.includes(k) && !derivedOk.includes(k) && !(k === 'LEEWAY_PROFILE' && loosened.includes('LEEWAY_TOOLS'))) errors.push(`internal check: ${k} would come out looser than now; nothing was written`);
    }
  }
  const same = JSON.stringify(Object.entries(values).sort()) === JSON.stringify(Object.entries(next).sort());
  return { rows, values: next, changed: !same, loosened, kept: rows.filter((r) => r.status === 'kept').map((r) => r.key), overridden: rows.filter((r) => r.status === 'overridden').map((r) => r.key), known: rows.filter((r) => r.known).map((r) => r.key), knownStuck: stuck, knownEver: Boolean(trusted), errors };
}

/**
 * The Leeway entries of the MCP client configs (setup.js setupTargets, read only): {client, file, entry, env}[]. The env
 * there is what a client starts Leeway with; the terminal `template apply` runs in usually has none of it. A file that is
 * missing or not plain JSON has no entries here.
 */
export function clientEnvs(targets = setupTargets({ project: process.cwd() }), readFile = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } }) {
  const found = [];
  for (const t of targets) {
    let text;
    try { text = readFile(t.path); } catch { continue; }
    if (text == null) continue;
    let p;
    try { p = planConfigEdit(text, { kind: t.kind, env: {} }); } catch { continue; }
    if (!p.ok) continue;
    for (const [entry, e] of Object.entries(p.envs ?? {})) found.push({ client: t.client, file: t.path, entry, env: e && typeof e === 'object' && !Array.isArray(e) ? e : {} });
  }
  return found;
}
/**
 * The template settings an MCP client config entry keeps WIDER than the template asks for once config.env holds `values`:
 * an env setting a config file cannot narrow (a tool list or an allowlist set there; any setting, for a trusted file).
 * {client, file, entry, key, value}[] (value: what is in force there).
 */
export function clientEnvGaps(wanted, values, entries, { trusted = false } = {}) {
  const out = [];
  for (const c of entries) {
    const { env: e, status } = effectiveEnv(c.env, values, { trusted });
    if (status.errors.length) continue;
    for (const k of Object.keys(wanted)) {
      if (!TEMPLATE_KEYS[k]) continue;
      const own = readSetting(k, effectiveEnv({}, { [k]: wanted[k] }).env), now = readSetting(k, e);
      if (compareSetting(k, own, now) === 'looser') out.push({ client: c.client, file: c.file, entry: c.entry, key: k, value: showSetting(k, now), ...(TEMPLATE_KEYS[k] === 'tools' && { extra: now.tools.filter((x) => !own.tools.includes(x)) }) });
    }
  }
  return out;
}

/* ---------------- the CLI ---------------- */

export const TEMPLATE_USAGE = 'usage: leeway-mcp template list [--json] | template show <name> [--json] | template apply <name> [--dry-run] [--yes] [--loosen] [--json] [--<answer flag> <value>]...';
const header = (name, date) => [
  'Leeway MCP config. Untrusted: it can only make settings stricter, never looser. A limit here applies only when it is',
  'lower than the MCP client config env or the default; protections can only be turned on and execution only off.',
  'An unknown LEEWAY_* key stops the server.',
  `Template ${name} applied by \`leeway-mcp template apply\` on ${date} (docs/TEMPLATES.md).`,
];

/**
 * `leeway-mcp template ...` and `leeway-mcp init --template <name>`. Everything that touches the disk, the terminal or
 * the owner state is injected (tests run it on a scratch folder):
 *   out(line), err(line)
 *   env            the environment Leeway started with, before the config file (load-config.js loaded.envBefore)
 *   file           the config file path (null: LEEWAY_CONFIG=none)
 *   isTTY          stdin and stdout are a terminal
 *   ask(question)  a visible answer (only on a terminal)
 *   ownerState()   {anchored, mode, telegram, held} as anchored now, read only (ownerstate.js), or null
 *   readFile(file) -> {exists, text, trusted, errors} (configfile.js readConfigFile)
 *   writeFile(file, text) -> backup path | null
 *   now()          the time (the header line)
 *   clientEnvs()   the Leeway entries of the MCP client configs and their env (clientEnvs), or left out
 * Resolves to the exit code: 0 done (or nothing to do), 1 refused or an error, 2 usage.
 */
export async function templateMain(argv, io) {
  const { out, err } = io;
  const sub = argv[0];
  const flag = (n) => argv.includes(`--${n}`);
  const json = flag('json');
  if (!sub || sub === 'help' || flag('help')) { out(TEMPLATE_USAGE); return sub ? 0 : 2; }
  // list and show take --json only; apply checks its own options below (with the template's prompts). An unknown option is
  // a usage error, as for every command (1.10; hands-on review 1.9.1, F1)
  if (sub === 'list' || sub === 'show') {
    const extra = argv.slice(1).find((x) => /^--?[A-Za-z]/.test(x) && x !== '--json');
    if (extra) { err(`unknown option ${extra.replace(/[^\x20-\x7e]/g, '?').slice(0, 60)}\n${TEMPLATE_USAGE}`); return 2; }
  }
  if (sub === 'list') {
    const list = await listAgentTemplates();
    if (json) { out(JSON.stringify(list.map((t) => ({ name: t.name, title: t.doc?.title ?? null, suggested: t.name === SUGGESTED_TEMPLATE, valid: !t.errors.length, ...(t.errors.length && { errors: t.errors }) })), null, 2)); return list.some((t) => t.errors.length) ? 1 : 0; }
    if (!list.length) { err(`no templates found in ${AGENT_TEMPLATES_DIR}`); return 1; }
    out('Templates: sane limits for a kind of agent, written to config.env. Like every config file setting they can only tighten.');
    const w = Math.max(...list.map((t) => t.name.length));
    for (const t of list) out(`  ${t.name.padEnd(w)}  ${t.errors.length ? `INVALID: ${t.errors[0]}` : t.doc.title}${t.name === SUGGESTED_TEMPLATE ? '   (suggested for a first install)' : ''}`);
    out('\nSee one: leeway-mcp template show <name>    Try one without writing: leeway-mcp template apply <name> --dry-run');
    out('Apply one: leeway-mcp template apply <name>  (or, on a new install: leeway-mcp init --template <name>)');
    return list.some((t) => t.errors.length) ? 1 : 0;
  }
  if (sub !== 'show' && sub !== 'apply') { err(`unknown template command "${String(sub).slice(0, 40)}"\n${TEMPLATE_USAGE}`); return 2; }
  const name = argv[1] && !argv[1].startsWith('--') ? argv[1] : null;
  if (!name) { err(TEMPLATE_USAGE); return 2; }
  let t;
  try { t = await loadTemplate(name); } catch (e) { err(e.message); return 1; }
  if (t.errors.length) { err(`template ${name} is invalid:\n  ${t.errors.join('\n  ')}`); return 1; }
  const doc = t.doc;
  if (sub === 'show') {
    if (json) { out(JSON.stringify(doc, null, 2)); return 0; }
    out(`${doc.name}: ${doc.title}${doc.name === SUGGESTED_TEMPLATE ? '   (suggested for a first install)' : ''}`);
    out(`For: ${doc.for}`);
    out('\nSettings (written to config.env; each can only tighten):');
    for (const [k, s] of Object.entries(doc.settings)) out(`  ${k}=${s.value}\n      ${s.why}`);
    if (doc.prompts.length) {
      out('\nAsked when you apply it:');
      for (const p of doc.prompts) out(`  ${p.key} (--${p.flag}${p.required ? ', required' : ', optional'}): ${p.question}\n      ${p.why}`);
    }
    if (doc.companions.length) {
      out('\nCompanions (not applied by the template; set them up yourself):');
      for (const c of doc.companions) out(`  ${c.kind === 'policy-template' ? `policy template ${c.name}: leeway-mcp policy init --template ${c.name}` : `gateway preset ${c.name}: leeway-mcp upstream presets show ${c.name}`}\n      ${c.why}`);
    }
    if (doc.not_covered.length) { out('\nNot covered:'); for (const x of doc.not_covered) out(`  - ${x}`); }
    out(`\nTry it without writing anything: leeway-mcp template apply ${doc.name} --dry-run`);
    return 0;
  }

  // apply
  const dryRun = flag('dry-run'), yesFlag = flag('yes'), loosen = flag('loosen');
  const answers = {};
  const known = new Set(['dry-run', 'yes', 'loosen', 'json', ...doc.prompts.map((p) => p.flag)]);
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { err(`unexpected argument "${a.slice(0, 60)}"\n${TEMPLATE_USAGE}`); return 2; }
    const f = a.slice(2);
    if (!known.has(f)) { err(`unknown option ${a.slice(0, 60)}${doc.prompts.length ? ` (template ${name} takes ${doc.prompts.map((p) => `--${p.flag}`).join(', ')})` : ''}\n${TEMPLATE_USAGE}`); return 2; }
    if (doc.prompts.some((p) => p.flag === f)) {
      if (argv[i + 1] == null || (argv[i + 1].startsWith('--') && argv[i + 1] !== '-')) { err(`--${f} needs a value`); return 2; }
      // a limit given twice: which one was meant is not known (re-review 1.10, R1)
      if (Object.hasOwn(answers, f)) { err(`--${f} given twice (${String(answers[f]).slice(0, 24)} and ${String(argv[i + 1]).slice(0, 24)}): give it once; nothing was written\n${TEMPLATE_USAGE}`); return 2; }
      answers[f] = argv[++i];
    }
  }
  const wanted = Object.fromEntries(Object.entries(doc.settings).map(([k, s]) => [k, s.value]));
  const unanswered = [];
  for (const p of doc.prompts) {
    let raw = answers[p.flag];
    if (raw == null && io.isTTY && !dryRun) {
      out(`${p.why}`);
      for (let i = 0; i < 5 && raw == null; i++) {
        const a = String(await io.ask(`${p.question}${p.required ? '' : ' (Enter for none)'}: `)).trim();
        try { parseAnswer(p, a); raw = a; } catch (e) { out(`  ${e.message}`); }
      }
      if (raw == null) { err('too many invalid answers, nothing was written'); return 1; }
    }
    if (raw == null) { if (p.required) unanswered.push(p); continue; }
    let v;
    try { v = parseAnswer(p, raw); } catch (e) { err(`--${p.flag}: ${e.message}`); return 2; }
    if (v != null) wanted[p.key] = v;
  }
  if (unanswered.length && !dryRun) { err(`template ${name} needs ${unanswered.map((p) => `--${p.flag} (${p.question})`).join(', ')}${io.isTTY ? '' : ': there is no terminal to ask'}`); return 2; }

  const file = io.file;
  const r = file ? io.readFile(file) : { exists: false, text: null, trusted: false, errors: [] };
  if (r.errors?.length) { err(`the config file cannot be used: ${r.errors.join('; ')}. Fix it first (leeway-mcp doctor).`); return 1; }
  const parsed = r.text != null ? parseConfig(r.text, file) : { values: {}, errors: [] };
  if (parsed.errors.length) { err(`the config file ${file} has errors (fix them first; leeway-mcp doctor):\n  ${parsed.errors.join('\n  ')}`); return 1; }
  let owner = null;
  try { owner = typeof io.ownerState === 'function' ? io.ownerState() : null; } catch (e) { owner = { error: e.message }; }
  const plan = planApply({ wanted, env: io.env, values: parsed.values, trusted: Boolean(r.trusted), loosen, owner });
  let gaps = [];
  if (!plan.errors.length && typeof io.clientEnvs === 'function') { try { gaps = clientEnvGaps(wanted, plan.values, io.clientEnvs(), { trusted: Boolean(r.trusted) }); } catch { gaps = []; } }
  const date = new Date(io.now ? io.now() : Date.now()).toISOString().slice(0, 10);
  const after = formatConfig(plan.values, header(name, date));
  if (json) {
    out(JSON.stringify({ template: name, file, dryRun, rows: plan.rows, changed: plan.changed, loosened: plan.loosened, kept: plan.kept, overridden: plan.overridden, clientOverrides: gaps, known: plan.known, unanswered: unanswered.map((p) => p.flag), errors: plan.errors, after: plan.changed ? after : null }, null, 2));
  } else {
    out(`${io.init ? 'Leeway setup from a template' : 'Template'} ${name}: ${doc.title}`);
    out(`Config file: ${file ?? '(none: LEEWAY_CONFIG=none)'}${r.exists ? '' : ' (does not exist yet)'}`);
    out('');
    const w = Math.max(...plan.rows.map((x) => x.key.length), 7);
    const cell = (v) => { const t = String(v); return (t.length > 22 ? `${t.slice(0, 21)}…` : t).padEnd(22); };
    out(`  ${'setting'.padEnd(w)}  ${cell('now')}  ${cell('after')}  change`);
    for (const x of plan.rows) out(`  ${x.key.padEnd(w)}  ${cell(x.current)}  ${cell(x.result)}  ${x.status}${x.note ? `: ${x.note}` : ''}`);
    for (const p of unanswered) out(`  ${p.key.padEnd(w)}  (not given: pass --${p.flag} <value>; asked at apply)`);
    if (plan.kept.length && !loosen) out(`\n${plan.kept.length} setting${plan.kept.length > 1 ? 's are' : ' is'} stricter on your install than in the template and stay${plan.kept.length > 1 ? '' : 's'} as ${plan.kept.length > 1 ? 'they are' : 'it is'}. A template never loosens anything unless you pass --loosen (then Leeway holds the change until you confirm it with your owner key).`);
    if (plan.overridden.length) out(`\nWARNING: ${plan.overridden.join(', ')} ${plan.overridden.length > 1 ? 'are' : 'is'} NOT in force: the MCP client config env sets a wider value, and a config file cannot narrow it. Until you change it there, this install does not do what the template says.`);
    for (const g of gaps) out(`\nWARNING: ${g.key} is NOT in force for ${g.client} (${g.file}, entry "${g.entry}"): its env sets ${g.value}, ${g.extra?.length ? `with ${g.extra.join(', ')}, which the template's list leaves out` : 'wider than the template\'s'}, and a config file cannot narrow it there. Change it in that file.`);
    if (owner?.held) out(`\nNOTE: ${owner.held} owner change${owner.held > 1 ? 's are' : ' is'} held already (leeway-mcp owner-key changes): the anchored values stay in force whatever this file says.`);
    if (plan.changed) { out(`\n${file ?? 'config.env'}${r.exists ? '' : ' (new file)'}:`); for (const l of lineDiff(r.text ?? '', after).filter((x) => x.trim())) out(`  ${l}`); }
  }
  if (plan.errors.length) { err(`not applied:\n  ${plan.errors.join('\n  ')}`); return 1; }
  const nextSteps = () => {
    if (json) return;
    const comp = doc.companions;
    if (comp.length) {
      out('\nCompanions (not applied by the template; set them up yourself):');
      for (const c of comp) out(`  ${c.kind === 'policy-template' ? `leeway-mcp policy init --template ${c.name}   then set LEEWAY_POLICY_FILE in the MCP client config env` : `leeway-mcp upstream presets show ${c.name}`}\n      ${c.why}`);
    }
    if (doc.not_covered.length) { out('\nNot covered by this template:'); for (const x of doc.not_covered) out(`  - ${x}`); }
  };
  if (dryRun) { if (!json) out('\nDry run: nothing was written.'); nextSteps(); return 0; }
  if (!file) { err('no config file is in use (LEEWAY_CONFIG=none): nothing was written. Put these settings in the MCP client config env yourself, or unset LEEWAY_CONFIG.'); return 1; }
  if (!plan.changed) { if (!json) out('\nYour config file already has these settings (or stricter ones): nothing to write.'); nextSteps(); return 0; }
  // the write: a person at a terminal, or --yes for a plan that only tightens
  if (plan.loosened.length && !io.isTTY) { err(`not written: ${plan.loosened.join(', ')} would be loosened, and loosening needs you at a terminal (it is never done with --yes)`); return 1; }
  if (!io.isTTY && !yesFlag) { err('not written: there is no terminal to confirm on. Run it yourself in a terminal, or pass --yes (only for a template that tightens).'); return 1; }
  if (io.isTTY && !(yesFlag && !plan.loosened.length)) {
    if (plan.loosened.length) {
      const a = String(await io.ask(`This loosens ${plan.loosened.join(', ')}. Leeway will hold it at the next start until you confirm it with your owner key. Type "loosen" to write it, or press Enter to stop: `)).trim().toLowerCase();
      if (a !== 'loosen') { out('Nothing was written.'); return 1; }
    }
    const a = String(await io.ask(`Write this to ${file}? A backup of the current file is kept next to it. [y/n] (n): `)).trim().toLowerCase();
    if (a !== 'y' && a !== 'yes') { out('Nothing was written.'); return 1; }
  }
  let backup = null;
  try { backup = io.writeFile(file, after); } catch (e) { err(`not written: ${e.message}`); return 1; }
  if (!json) {
    out(`\n✓ wrote ${file}${backup ? ` (backup: ${backup})` : ''}`);
    out('Restart your MCP client (or the Leeway server) so it starts with these settings, then check: npx -y leeway-mcp doctor');
    if (plan.loosened.length) out(`At the next start Leeway HOLDS ${plan.loosened.join(', ')} (the stricter value stays in force) until you confirm: ${owner?.probation ? 'with the button in the Telegram owner chat (your owner key is on probation, so owner-key confirm cannot)' : 'npx -y leeway-mcp owner-key changes, then owner-key confirm <id>, in your own terminal'}.`);
    if (plan.known.length) out(`${plan.known.join(' and ')}: the new entries restrict spending from the next start, and Leeway holds the change for you because it adds counterparties (doctor lists it): ${plan.knownStuck ? 'nothing on this install can confirm it, so it stays held while config.env has them' : owner?.probation || owner?.mode !== 'key' ? 'confirm it with the button in the Telegram owner chat' : 'confirm it with npx -y leeway-mcp owner-key changes, then owner-key confirm <id> (or the Telegram owner chat)'}${plan.knownEver ? (plan.knownStuck ? '.' : '; then they count as known to you.') : '. Entries in config.env never count as known to you, confirmed or not: they keep the new-recipient and look-alike checks (the MCP client config env is where an entry can become known).'}`);
    out('config.env is a file the agent may be able to edit: once Leeway has started, a limit raised there is held for your owner key, but the tool profile is not. For an agent with a shell, also put these settings in the MCP client config env, or isolate Leeway (docs/ISOLATION.md).');
    if (io.init) out('Next, in your own terminal: npx -y leeway-mcp setup   (creates the owner key and writes its pin into your MCP client configs; its wizard starts from these values).');
  }
  nextSteps();
  return 0;
}

/** Writes the config file after keeping the current one as <file>.leeway-backup-<time> (mode 600). */
export function writeWithConfigBackup(file, text, { now = Date.now() } = {}) {
  let backup = null;
  if (fs.existsSync(file)) {
    const stem = `${file}.leeway-backup-${new Date(now).toISOString().replace(/[:.]/g, '-')}`;
    for (let i = 0; ; i++) {
      const name = i ? `${stem}-${i}` : stem;
      try { fs.copyFileSync(file, name, fs.constants.COPYFILE_EXCL); backup = name; break; } catch (e) { if (e.code !== 'EEXIST' || i >= 99) throw e; }
    }
    try { fs.chmodSync(backup, 0o600); } catch { /* Windows */ }
  }
  writeConfigFile(file, text);
  return backup;
}

/** The terminal entry point: `leeway-mcp template ...` (index.js) or `leeway-mcp init --template <name>`. */
export async function templateCli(argv, { envBefore, init = false } = {}) {
  const readline = await import('node:readline');
  const ask = (q) => new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    rl.question(q, (a) => { rl.close(); resolve(a); });
  });
  const ownerState = () => ownerStateRead();
  try {
    return await templateMain(argv, {
      out: (s) => console.log(s), err: (s) => console.error(s), env: envBefore ?? process.env, file: configFilePath(envBefore ?? process.env),
      isTTY: Boolean(process.stdin.isTTY && process.stdout.isTTY), ask, ownerState, init, clientEnvs: () => clientEnvs(),
      readFile: (f) => readConfigFile(f), writeFile: (f, t) => writeWithConfigBackup(f, t),
    });
  } finally { process.stdin.pause?.(); process.stdin.unref?.(); }
}
// the owner state as anchored now (read only: a template never anchors or records anything itself); set by index.js,
// which has ownerstate.js loaded (it reads the settings of this process at import)
let ownerStateRead = () => null;
/** index.js: how to read the anchored owner state. */
export function setOwnerStateReader(fn) { ownerStateRead = fn; }
