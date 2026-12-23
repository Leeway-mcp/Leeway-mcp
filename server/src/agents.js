// Multi-agent mode: one Leeway server guards a team of agents. Each agent has its own identity (an id, a display
// name and a bearer token, of which only the SHA-256 is stored), its own tool profile and its own limits (daily,
// per transaction, hard cap, velocity, allowlist, chains), under the shared global (treasury) limits.
//
//   LEEWAY_AGENTS='{"agents":[...]}'     the registry inline, in the MCP client / service env
//   LEEWAY_AGENTS_FILE=/path/agents.json the registry in a JSON file (written by `leeway-mcp agents add`)
//
// Both are env-only: the config file (configfile.js) can neither set them nor point at another registry. The file
// gets the same safety checks as the config file (no symlink, regular file, at most 64 KB; on POSIX owned by this
// user or root and not writable by group or others). Without either, Leeway runs in single-agent mode as before.
//
// Every per-agent value is clamped by the global setting: an agent's daily, per-tx and hard-cap limits and its
// velocity limits are min(agent, global), its tools are its profile ∩ the server's active tools, its chains
// ∩ LEEWAY_EXECUTION_CHAINS, its allowlist ∩ LEEWAY_ALLOWLIST (when that is set). So the registry can only
// narrow what the global settings allow, and a config file that tightens a global limit tightens every agent.
//
// With an owner key (owner.js), each registry entry must carry the owner's signature over all its fields
// (`agents add|rotate|disable` sign it after the passphrase prompt): an entry added or edited without the key is
// refused. Without an owner key (1.3.0, owner.js ownerProofRequired) no entry can carry that signature, so none counts:
// anything running as the server's OS user, including an agent, could have written or widened it (raised its own cap,
// added a `full` agent). Every agent is then refused (status `unsigned`; a stdio server in multi-agent mode does not
// start), never given wider limits, unless the server itself runs with LEEWAY_UNKEYED_OWNER=agent-can-approve (read
// once at start, environment only). An opt-out set on one CLI command changes nothing for the server.
// Disabling an agent and rotating its token are also written to the hash-chained ledger, so restoring an older copy of
// the file does not bring a disabled agent or an old token back.
//
// HTTP: each request authenticates as one agent (Authorization: Bearer <agent token>); the token's SHA-256 is
// compared in constant time against every registered hash, disabled ones included, and the decision is made only
// after the loop. stdio: the process is one agent, LEEWAY_AGENT_ID (required in multi-agent mode).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { configErrors, counterpartyEntryError, normCounterparty } from './config.js';
import { readConfigFile, writeConfigFile, MAX_CONFIG_BYTES } from './configfile.js';
import { ownerKeyConfigured, ownerProofRequired, requireOwnerKey, proofFor, verifyProof, UNKEYED_ENV, UNKEYED_VALUE } from './owner.js';
import { resolveTools, activeTools, PROFILES, toolFlagEnv } from './profiles.js';
import { policy, setAgentResolver, recordAgentEvent, agentRevocations, ledgerRewind } from './policy.js';
import { execution } from './wallet.js';
import { CHAINS } from './data.js';

const env = process.env;
export const DEFAULT_AGENTS_FILE = path.join(os.homedir(), '.leeway-mcp', 'agents.json');
export const AGENT_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const HASH_RE = /^[0-9a-f]{64}$/;
const CTRL = /[\u0000-\u001f\u007f\u2028\u2029]/;
const LIMITS = ['dailyLimitUsd', 'perTxLimitUsd', 'hardCapUsd', 'maxTxPerHour', 'maxMicroPerHour'];
const KNOWN = new Set(['id', 'name', 'tokenHash', 'profile', 'tools', ...LIMITS, 'allowlist', 'chains', 'disabled', 'createdAt', 'updatedAt', 'proof']);
export const TOKEN_BYTES = 32;
// fields that would give one agent its own signer (refused with their own message; every agent signs through the server's one signer)
const SIGNER_FIELD = /signer|wallet|privy|turnkey|safe|cdp/i;

/** SHA-256 (hex) of an agent token: the only form the registry stores. */
export const hashToken = (t) => crypto.createHash('sha256').update(String(t ?? '')).digest('hex');
/** A new agent token: 32 random bytes, base64url, prefixed so it is recognisable in a leak scan. */
export const newToken = () => `lwa_${crypto.randomBytes(TOKEN_BYTES).toString('base64url')}`;

/** Where the registry comes from: { kind: 'inline'|'file'|null, file?, error? }. Environment only. */
export function registrySource(e = env) {
  const inline = String(e.LEEWAY_AGENTS ?? '').trim(), file = String(e.LEEWAY_AGENTS_FILE ?? '').trim();
  if (inline && file) return { kind: null, error: 'set either LEEWAY_AGENTS (inline JSON) or LEEWAY_AGENTS_FILE (a path), not both' };
  if (inline) return { kind: 'inline', text: inline };
  if (file) return { kind: 'file', file: path.resolve(file) };
  return { kind: null };
}

// What the owner signs for an entry: every stored field except the signature itself.
const agentPayload = (e) => { const { proof, ...rest } = e; return { t: 'leeway-agent', v: 1, ...rest }; };
// An entry counts with a valid owner signature; an unsigned one only when no proof is required (no owner key and the
// server started with the opt-out). Without an owner key and without the opt-out nothing can be signed: every entry is
// unsigned and refused (fail closed: the agent gets nothing, never the global limits instead of its own).
const signedOk = (e) => !ownerProofRequired() || (e.proof?.via === 'owner' && verifyProof(agentPayload(e), e.proof));
/** True when registry entries cannot count because there is no owner key and no opt-out (1.3.0). */
export const registryNeedsOwnerKey = () => !ownerKeyConfigured() && ownerProofRequired();
/** The one-line instruction for an install whose registry entries cannot count (no owner key, no opt-out). */
export const REGISTRY_NO_KEY_HINT = `multi-agent mode needs an owner key: without one, agents.json entries are not signed and anything running as this OS user (including an agent) could have added or widened them, so every agent is refused. Run \`leeway-mcp owner-key init\` in your own terminal, restart the server, check \`leeway-mcp agents list\` and run \`leeway-mcp agents rotate <id>\` for each agent (signs its entry; the agent gets a new token); or set ${UNKEYED_ENV}=${UNKEYED_VALUE} in the server environment to accept the risk`;

/**
 * Parses and validates registry JSON ({"agents":[...]} or a bare array). Strict: an unknown field, a bad id, a
 * duplicate id or token hash, an unknown profile, tool or chain, a negative or non-numeric limit is an error.
 * @returns {{agents: object[], errors: string[]}} agents as stored (the signature covers them as they are)
 */
export function parseRegistry(text, where = 'LEEWAY_AGENTS') {
  const errors = [];
  if (Buffer.byteLength(String(text ?? '')) > MAX_CONFIG_BYTES) return { agents: [], errors: [`${where} is larger than 64 KB`] };
  let d;
  try { d = JSON.parse(String(text).replace(/^\uFEFF/, '')); } catch (e) { return { agents: [], errors: [`${where} is not valid JSON (${e.message})`] }; }
  const list = Array.isArray(d) ? d : d && typeof d === 'object' && Array.isArray(d.agents) ? d.agents : null;
  if (!list) return { agents: [], errors: [`${where} must be {"agents": [...]} or a JSON array`] };
  const ids = new Set(), hashes = new Set(), agents = [];
  list.forEach((a, i) => {
    const at = `${where} agent #${i + 1}${a && typeof a.id === 'string' ? ` (${a.id})` : ''}`;
    const bad = (m) => errors.push(`${at}: ${m}`);
    if (!a || typeof a !== 'object' || Array.isArray(a)) return bad('must be an object');
    const n0 = errors.length;
    // one signer per server (LEEWAY_SIGNER, docs/SIGNERS.md): an entry cannot name its own signer, wallet, Safe or provider
    for (const k of Object.keys(a)) if (!KNOWN.has(k)) bad(SIGNER_FIELD.test(k) ? `"${k}": per-agent signer settings are not supported, one signer per server (LEEWAY_SIGNER in the server environment, docs/SIGNERS.md)` : `unknown field "${k}"`);
    if (typeof a.id !== 'string' || !AGENT_ID_RE.test(a.id)) bad('id must be 1-32 characters: a-z, 0-9, "-" or "_", starting with a letter or digit');
    else if (ids.has(a.id)) bad('duplicate id'); else ids.add(a.id);
    if (a.name != null && (typeof a.name !== 'string' || !a.name.trim() || a.name.length > 64 || CTRL.test(a.name))) bad('name must be 1-64 printable characters');
    if (typeof a.tokenHash !== 'string' || !HASH_RE.test(a.tokenHash)) bad('tokenHash must be the SHA-256 of the token in lower-case hex (64 characters)');
    else if (hashes.has(a.tokenHash)) bad('two agents share one token hash'); else hashes.add(a.tokenHash);
    if (a.profile != null && (typeof a.profile !== 'string' || !Object.hasOwn(PROFILES, a.profile))) bad(`profile must be one of ${Object.keys(PROFILES).join(', ')}`);
    if (a.tools != null) {
      if (!Array.isArray(a.tools) || !a.tools.length || a.tools.some((t) => typeof t !== 'string')) bad('tools must be a non-empty array of tool names');
      // with the server's tool flags: a tool that exists only behind a flag (stop_spending, list_mandates, the on-chain limit
      // tools, x402_mcp_pay) may be listed when that flag is on, and is an error when it is off
      else { const r = resolveTools({ ...toolFlagEnv(), LEEWAY_TOOLS: a.tools.join(',') }); for (const x of r.errors) bad(x.replace(/^LEEWAY_TOOLS/, 'tools')); }
    }
    if (a.profile != null && a.tools != null) bad('give a profile or a tools list, not both');
    for (const k of LIMITS) if (a[k] != null && !(typeof a[k] === 'number' && Number.isFinite(a[k]) && a[k] >= 0)) bad(`${k} must be a number from 0`);
    if (a.allowlist != null) {
      if (!Array.isArray(a.allowlist) || a.allowlist.some((x) => typeof x !== 'string')) bad('allowlist must be an array of merchant hosts or 0x addresses');
      else for (const x of a.allowlist) { const why = counterpartyEntryError(x); if (why) bad(`allowlist entry "${x}" is invalid: ${why}`); }
    }
    if (a.chains != null) {
      if (!Array.isArray(a.chains) || a.chains.some((x) => typeof x !== 'string')) bad('chains must be an array of chain names');
      else for (const c of a.chains) if (!CHAINS[c]) bad(`unknown chain "${c}"`);
    }
    if (a.disabled != null && typeof a.disabled !== 'boolean') bad('disabled must be true or false');
    if (a.proof != null && (typeof a.proof !== 'object' || typeof a.proof.sig !== 'string')) bad('proof must be {via, sig}');
    if (errors.length === n0) agents.push(a);
  });
  return { agents, errors };
}

/**
 * An entry's effective settings: every value clamped by the global one (see the header).
 * @returns {{id, name, profile, tools: string[], chains: string[], limits: {dailyLimitUsd, perTxLimitUsd, hardCapUsd, maxTxPerHour, maxMicroPerHour, allowlist: string[]|null, chains: string[]}}}
 */
export function effectiveAgent(a) {
  const flags = toolFlagEnv(); // the server's tool flags (red team R1 B-1): a registry agent's profile has the same flag-gated tools
  const own = a.tools ? resolveTools({ ...flags, LEEWAY_TOOLS: a.tools.join(',') }) : resolveTools({ ...flags, LEEWAY_PROFILE: a.profile ?? 'readonly' });
  const tools = own.errors.length ? [] : own.tools.filter((t) => activeTools.tools.includes(t));
  const min = (k, g) => (a[k] == null ? g : Math.min(Number(a[k]), g));
  const glob = { dailyLimitUsd: policy.dailyLimitUsd, perTxLimitUsd: policy.perTxLimitUsd, hardCapUsd: policy.hardCapUsd, maxTxPerHour: policy.maxTxPerHour, maxMicroPerHour: policy.maxMicroPerHour };
  const own2 = a.allowlist ? [...new Set(a.allowlist.map(normCounterparty))] : null;
  const allowlist = own2 ? (policy.allowlist.length ? own2.filter((x) => policy.allowlist.includes(x)) : own2) : null;
  const chains = (a.chains ?? execution.chains).filter((c) => execution.chains.includes(c));
  const limits = { ...Object.fromEntries(LIMITS.map((k) => [k, min(k, glob[k])])), allowlist, chains };
  return { id: a.id, name: a.name ?? a.id, profile: a.tools ? 'custom' : a.profile ?? 'readonly', tools, chains, limits };
}

/* ---------------- loading (cached; a file is re-read when it changes) ---------------- */
let cache = null; // { key, agents, errors, source }
function load() {
  const src = registrySource();
  if (!src.kind) return { enabled: false, agents: [], errors: src.error ? [src.error] : [], source: src };
  if (src.kind === 'inline') {
    if (cache?.key === `inline:${src.text}`) return cache;
    const r = parseRegistry(src.text, 'LEEWAY_AGENTS');
    return (cache = { key: `inline:${src.text}`, enabled: true, agents: r.agents, errors: r.errors, source: src, signed: new Map(r.agents.map((a) => [a.id, signedOk(a)])) });
  }
  let st = null;
  try { st = fs.lstatSync(src.file); } catch { /* reported below */ }
  const key = st ? `file:${src.file}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.mode}` : `file:${src.file}:missing`;
  if (cache?.key === key) return cache;
  const f = readConfigFile(src.file); // the config file's checks: no symlink, regular file, owner, mode, size
  const errors = [...f.errors];
  if (!f.exists) errors.push(`${src.file} (LEEWAY_AGENTS_FILE) does not exist: run \`leeway-mcp agents add <id>\``);
  const r = !errors.length && f.text != null ? parseRegistry(f.text, src.file) : { agents: [], errors: [] };
  errors.push(...r.errors);
  // a registry with any error is not used at all: no agent authenticates (fail closed, never a partial team)
  const agents = errors.length ? [] : r.agents;
  return (cache = { key, enabled: true, agents, errors, source: src, signed: new Map(agents.map((a) => [a.id, signedOk(a)])) });
}
/** Whether multi-agent mode is on (LEEWAY_AGENTS or LEEWAY_AGENTS_FILE is set). */
export const agentsEnabled = () => registrySource().kind != null;
/** Registry errors right now (a file can change while the server runs). */
export const registryErrors = () => load().errors;

// A rewound ledger (truncated or rebuilt) may have lost an agent_disabled or token revocation entry: then no agent
// authenticates until the owner checks it. A file whose entries carry owner signatures was written by the CLI,
// which records every change in the ledger: such a file next to an empty ledger means the ledger was emptied.
function ledgerSuspect(reg, rv) {
  if (ledgerRewind().rewound) return 'the spend ledger went backwards';
  if (reg.source.kind === 'file' && !rv.entries && reg.agents.some((a) => a.proof)) return 'the agent registry was written by `leeway-mcp agents`, but the spend ledger is empty';
  return null;
}

/** Status of a stored entry: active | disabled | revoked (token rotated away) | unsigned (no valid owner signature, while one is required). */
function statusOf(a, reg, rv) {
  if (a.disabled || rv.disabled.has(a.id)) return 'disabled';
  if (rv.revoked.has(a.tokenHash)) return 'revoked';
  if (!reg.signed.get(a.id)) return 'unsigned';
  return 'active';
}

/** The agent as the rest of the server sees it (tools.js, execute.js): never the token hash or signature. */
function agentView(a, status) {
  const e = effectiveAgent(a);
  return { id: e.id, bindId: e.id, name: e.name, profile: e.profile, tools: e.tools, chains: e.chains, limits: e.limits, status };
}

/** The active agent with this id, or null (unknown, disabled, revoked, unsigned, or a broken registry). */
export function getAgent(id) {
  const reg = load();
  if (!reg.enabled || reg.errors.length) return null;
  const a = reg.agents.find((x) => x.id === String(id));
  if (!a) return null;
  const rv = agentRevocations();
  if (ledgerSuspect(reg, rv)) return null;
  const st = statusOf(a, reg, rv);
  return st === 'active' ? agentView(a, st) : null;
}

/**
 * The limits an active agent's registry entry sets itself, before the global clamp (null = follows the global value),
 * and its own allowlist. Leeway Verified (verified.js) clamps them by the global limits of the trusted environment.
 */
export function agentOwnLimits(id) {
  if (!getAgent(id)) return null;
  const a = load().agents.find((x) => x.id === String(id));
  return { ...Object.fromEntries(LIMITS.map((k) => [k, a[k] ?? null])), allowlist: a.allowlist ?? null };
}

let compares = 0;
/** Test hook: how many constant-time hash comparisons authenticate() has made. */
export const authCompareCount = () => compares;

/**
 * Authenticates an HTTP request's bearer token. The presented token is hashed and compared in constant time with
 * EVERY registered hash (disabled and revoked ones included); the status is looked up only after the loop, and
 * the same work is done for a wrong, a disabled and a right token.
 * @returns {{ok: true, agent: object} | {ok: false, error: string}}
 */
export function authenticate(token) {
  const reg = load();
  const h = Buffer.from(hashToken(token), 'hex');
  const rv = agentRevocations();
  let hit = -1;
  for (let i = 0; i < reg.agents.length; i++) {
    const eq = crypto.timingSafeEqual(h, Buffer.from(reg.agents[i].tokenHash, 'hex'));
    compares++;
    hit = eq && hit < 0 ? i : hit; // no early exit
  }
  const statuses = reg.agents.map((a) => statusOf(a, reg, rv)); // for every entry, whichever matched
  const suspect = ledgerSuspect(reg, rv);
  if (!reg.enabled || reg.errors.length || suspect || hit < 0 || statuses[hit] !== 'active') return { ok: false, error: 'Unauthorized' };
  return { ok: true, agent: agentView(reg.agents[hit], 'active') };
}

/** The agent of a single-agent process (stdio, or HTTP without a registry): LEEWAY_AGENT_ID as a ledger label. */
export function singleAgent() {
  const id = String(env.LEEWAY_AGENT_ID ?? '').trim() || null;
  return { id, bindId: null, name: id, profile: activeTools.profile, tools: activeTools.tools, chains: null, limits: null, status: 'active' };
}

/**
 * The agent the stdio transport runs as. Multi-agent mode: LEEWAY_AGENT_ID must name an active registered agent,
 * otherwise this throws (the server refuses to start). Single-agent mode: singleAgent().
 */
export function stdioAgent() {
  if (!agentsEnabled()) return singleAgent();
  const errs = registryErrors();
  if (errs.length) throw new Error(`the agent registry is invalid:\n  ${errs.join('\n  ')}`);
  const id = String(env.LEEWAY_AGENT_ID ?? '').trim();
  if (!id) throw new Error('multi-agent mode (LEEWAY_AGENTS / LEEWAY_AGENTS_FILE): set LEEWAY_AGENT_ID to the agent this stdio server runs as');
  const a = getAgent(id);
  if (!a && registryNeedsOwnerKey() && load().agents.some((x) => x.id === id)) throw new Error(`LEEWAY_AGENT_ID=${id} refused: ${REGISTRY_NO_KEY_HINT}`);
  if (!a) throw new Error(`LEEWAY_AGENT_ID=${id} is not an active registered agent (unknown, disabled, token revoked, or unsigned: no valid owner signature)`);
  return a;
}

/** True when `token` (e.g. LEEWAY_ADMIN_TOKEN) is also a registered agent token: never allowed. */
export const tokenIsAgentToken = (token) => load().agents.some((a) => a.tokenHash === hashToken(token));

/** Every registered agent with its status and effective settings (owner views: CLI list, dashboard, doctor). */
export function listAgents() {
  const reg = load();
  const rv = agentRevocations();
  const suspect = ledgerSuspect(reg, rv);
  return reg.agents.map((a) => {
    const st = statusOf(a, reg, rv);
    return { ...agentView(a, suspect && st === 'active' ? 'refused' : st), ...(suspect && { refusedBecause: suspect }), createdAt: a.createdAt ?? null, updatedAt: a.updatedAt ?? null, signed: Boolean(a.proof) };
  });
}

// The policy engine resolves agent ids through this registry (policy.js does not import this module).
setAgentResolver((id) => getAgent(id), { enabled: agentsEnabled });

// Start-up validation: an invalid registry or LEEWAY_AGENT_ID refuses to start the server (index.js).
{
  const src = registrySource();
  if (src.error) configErrors.push(src.error);
  if (src.kind) for (const e of load().errors) configErrors.push(e);
  const id = String(env.LEEWAY_AGENT_ID ?? '').trim();
  if (id && !AGENT_ID_RE.test(id)) configErrors.push(`LEEWAY_AGENT_ID="${id}" is invalid: 1-32 characters, a-z, 0-9, "-" or "_"`);
}

/* ---------------- owner CLI: leeway-mcp agents add | list | rotate | disable ---------------- */
function writableFile() {
  const src = registrySource();
  if (src.error) throw new Error(src.error);
  if (src.kind === 'inline') throw new Error('the registry is inline (LEEWAY_AGENTS): edit it in the client / service env, or move it to a file with LEEWAY_AGENTS_FILE');
  return src.kind === 'file' ? src.file : DEFAULT_AGENTS_FILE;
}
function readForWrite(file) {
  const f = readConfigFile(file);
  if (f.errors.length) throw new Error(f.errors.join('; '));
  if (!f.exists || f.text == null) return [];
  const r = parseRegistry(f.text, file);
  if (r.errors.length) throw new Error(`the registry has errors, fix them first:\n  ${r.errors.join('\n  ')}`);
  return r.agents;
}
function save(file, agents) {
  const text = JSON.stringify({ agents }, null, 2) + '\n';
  if (Buffer.byteLength(text) > MAX_CONFIG_BYTES) throw new Error('the registry would be larger than 64 KB');
  writeConfigFile(file, text);
  cache = null;
}
// With an owner key, every change is signed (the CLI unlocks the key from a terminal first)
function sign(a, signer) {
  const { proof, ...rest } = a;
  const p = proofFor(signer && typeof signer === 'object' ? signer : null, agentPayload(rest));
  if (ownerKeyConfigured() && !p) throw new Error('an owner key is configured: agent changes must be signed with it (run `leeway-mcp agents ...` in a terminal and enter the owner passphrase)');
  return p ? { ...rest, proof: p } : rest;
}
const num = (v, name) => {
  if (v == null || v === '') return undefined;
  const n = Number(v);
  if (!/^[+]?(\d+(\.\d*)?|\.\d+)$/.test(String(v).trim()) || !Number.isFinite(n)) throw new Error(`--${name} must be a number from 0`);
  return n;
};
const csv = (v) => (v == null || v === '' ? undefined : String(v).split(',').map((s) => s.trim()).filter(Boolean));

/**
 * Owner-only: register an agent. Prints nothing; returns the token ONCE (only its SHA-256 is stored).
 * opts: { name, profile, tools, daily, perTx, hardCap, maxTxPerHour, maxMicroPerHour, allowlist, chains }
 */
export function addAgent(id, opts = {}, { signer = null, now = Date.now() } = {}) {
  requireOwnerKey('agents add'); // no owner key and no opt-out: refused before anything is written (the CLI gate says it first)
  const file = writableFile();
  const agents = readForWrite(file);
  const key = String(id ?? '').trim();
  if (!AGENT_ID_RE.test(key)) throw new Error('agent id must be 1-32 characters: a-z, 0-9, "-" or "_", starting with a letter or digit');
  if (agents.some((a) => a.id === key)) throw new Error(`agent ${key} already exists (rotate its token with \`leeway-mcp agents rotate ${key}\`)`);
  if (agentRevocations().disabled.has(key)) throw new Error(`agent id ${key} was disabled before: pick another id`);
  const token = newToken();
  const at = new Date(now).toISOString();
  const entry = Object.fromEntries(Object.entries({
    id: key, name: opts.name ? String(opts.name).trim() : key, tokenHash: hashToken(token),
    profile: opts.tools ? undefined : opts.profile ?? 'readonly', tools: csv(opts.tools),
    dailyLimitUsd: num(opts.daily, 'daily'), perTxLimitUsd: num(opts.perTx, 'per-tx'), hardCapUsd: num(opts.hardCap, 'hard-cap'),
    maxTxPerHour: num(opts.maxTxPerHour, 'max-tx-per-hour'), maxMicroPerHour: num(opts.maxMicroPerHour, 'max-micro-per-hour'),
    allowlist: csv(opts.allowlist)?.map(normCounterparty), chains: csv(opts.chains)?.map((c) => c.toLowerCase()),
    createdAt: at, updatedAt: at,
  }).filter(([, v]) => v !== undefined));
  const check = parseRegistry(JSON.stringify({ agents: [...agents, entry] }), 'new agent');
  if (check.errors.length) throw new Error(check.errors.join('\n'));
  const signed = sign(entry, signer);
  recordAgentEvent('agent_added', { agentId: key, tokenHash: entry.tokenHash, now });
  save(file, [...agents, signed]);
  return { agent: effectiveAgent(signed), token, file };
}

/** Owner-only: new token for an agent; the old one is revoked in the ledger at once. Returns the new token ONCE. */
export function rotateAgent(id, { signer = null, now = Date.now() } = {}) {
  requireOwnerKey('agents rotate');
  const file = writableFile();
  const agents = readForWrite(file);
  const i = agents.findIndex((a) => a.id === String(id));
  if (i < 0) throw new Error(`no agent ${id}`);
  if (agents[i].disabled || agentRevocations().disabled.has(agents[i].id)) throw new Error(`agent ${id} is disabled: add a new agent instead`);
  const token = newToken();
  const old = agents[i].tokenHash;
  const next = sign({ ...agents[i], tokenHash: hashToken(token), updatedAt: new Date(now).toISOString() }, signer);
  recordAgentEvent('agent_token_revoked', { agentId: agents[i].id, tokenHash: old, now });
  agents[i] = next;
  save(file, agents);
  return { agent: effectiveAgent(next), token, file };
}

/** Owner-only: disable an agent for good (recorded in the ledger; its token stops working at once). */
export function disableAgent(id, { signer = null, now = Date.now() } = {}) {
  const file = writableFile();
  const agents = readForWrite(file);
  const i = agents.findIndex((a) => a.id === String(id));
  if (i < 0) throw new Error(`no agent ${id}`);
  if (agents[i].disabled && agentRevocations().disabled.has(agents[i].id)) throw new Error(`agent ${id} is already disabled`);
  const next = sign({ ...agents[i], disabled: true, updatedAt: new Date(now).toISOString() }, signer);
  recordAgentEvent('agent_disabled', { agentId: agents[i].id, now });
  agents[i] = next;
  save(file, agents);
  return { agent: effectiveAgent(next), file };
}
