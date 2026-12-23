// `leeway-mcp scan`: the findings of one config file, one skill file and (with --repo) one env, text or source file.
// Shared by the machine scan (scan.js) and the repository scan (scan-repo.js). No fs, no network: the callers read the
// files and pass the text. A finding never carries a secret value: its kind, file, line and fingerprint only. (The
// gateway presets that name known wallet and payment servers are read from Leeway's own package: presets.js.)
import path from 'node:path';
import { matchPreset } from './presets.js';
import {
  parseJsonc, parseTomlLite, normalizeServers, analyzeServer, analyzeSkillText, scanLine, isPaymentTool, lineOf,
  leewayConfigChecks, leewayOptOutChecks, detectSecretValue, isReference,
} from './scan-core.js';

export const DOCS = 'https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/SCAN.md';
const KEYSTORE_DOCS = 'https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/KEYSTORE.md';
// Leeway's own agent key in its server entry: it can live in the OS keystore instead (docs/KEYSTORE.md)
const AGENT_KEY_FIX = `Delete it from this file and treat it as leaked: move the funds to a new wallet. Keep Leeway's agent key in the OS keystore instead (Windows DPAPI, macOS Keychain, Linux Secret Service): set LEEWAY_AGENT_KEY_STORE=os in this entry and run \`leeway-mcp init-wallet\` (a new key, straight into the keystore) or \`leeway-mcp key import --from-file <file> --delete-source\` (${KEYSTORE_DOCS}).`;
export const FRONT_FIX = 'put Leeway in front (see the end of the report)';
export const FRONT_TEXT = `Put Leeway in front: give the agent Leeway (npx -y leeway-mcp with LEEWAY_PROFILE=payments) instead of a raw key or a payment server. The agent asks Leeway to pay and never handles the key; Leeway puts per-transaction and daily limits, allow-lists and owner approval in front of every spend, and records each one in a hash-chained ledger (run it where the agent's OS user cannot read its files: docs/ISOLATION.md). Then remove the keys from the files above, and the servers the agent should not call directly. How: ${DOCS}#put-leeway-in-front`;

export const SKILL_EXT = new Set(['', '.md', '.markdown', '.txt', '.json', '.jsonc', '.yaml', '.yml', '.toml', '.js', '.mjs', '.cjs', '.ts', '.py', '.sh', '.bash', '.zsh', '.ps1', '.bat', '.cmd', '.env', '.ini', '.cfg', '.conf', '.rb', '.go', '.rs', '.lua']);

const secretTitle = (hit, suffix = '') => (hit.kind === 'public-test-key'
  ? `Public test ${hit.testOf === 'seed-phrase' ? 'seed phrase' : 'key'}${suffix}`
  : hit.severity === 'critical' ? `Plain-text ${hit.kind === 'seed-phrase' ? 'seed phrase' : 'private key'}${suffix}` : `Plain-text secret${suffix}`);
const leakedFix = (hit, tail) => (hit.kind === 'public-test-key'
  ? `Never send real funds to it: anyone can sign with this key. Use it on a local test chain only; for a key that pays, ${FRONT_FIX}.`
  : tail);

const RANK = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };
/**
 * Records a secret finding once per (file, value): the same value again in the same file adds nothing, unless it comes
 * with a higher severity, which then replaces the finding (the same key under PRIVATE_KEY in code and under TOKEN in an
 * env line is reported once per file, at its highest severity). Every value goes into `secrets` for redaction.
 * @param {{secrets: Set<string>, seen: Map<string, object>, add: Function}} ctx
 * @returns {boolean} true when the finding is new
 */
export function recordSecret({ secrets, seen, add }, file, hit, finding) {
  secrets.add(hit.secret);
  const key = `${file}\0${hit.secret}`;
  const prev = seen.get(key);
  if (!prev) { seen.set(key, finding); add(finding); return true; }
  // a higher severity replaces the finding; so does the same severity with a line where the first had none (a name)
  if (RANK[finding.severity] > RANK[prev.severity] || (RANK[finding.severity] === RANK[prev.severity] && prev.line == null && finding.line != null)) { for (const k of Object.keys(prev)) delete prev[k]; Object.assign(prev, finding); }
  return false;
}

/** A secret found in a line of raw text (a comment, an env file, a source file): one finding. */
export function lineSecretFinding({ hit, client, file, line, where }) {
  return {
    severity: hit.severity, kind: 'plaintext-secret', secretKind: hit.kind, client, file, line, fingerprint: hit.fingerprint,
    title: secretTitle(hit),
    what: `${hit.label} ${where} (fingerprint ${hit.fingerprint}).`,
    fix: leakedFix(hit, `Delete it and treat it as leaked: move the funds to a new wallet or rotate it; ${FRONT_FIX}.`),
  };
}

/**
 * One MCP client config file.
 * @param {{client: string, kind: string, path: string, scope: string}} c   path: as shown in findings
 * @param {string} text
 * @param {{secrets: Set<string>, seen: Map, add: Function, servers: object[], file: object, repo?: boolean, tick?: Function}} ctx
 *   tick: called once per line (the repository scan stops a file there at its time limit)
 */
export function analyzeConfig(c, text, ctx) {
  const { add, servers, file, repo = false, tick, repoRoot = null } = ctx;
  const covered = new Set();
  let data = null;
  try { data = c.kind === 'codex' ? parseTomlLite(text) : parseJsonc(text); } catch (e) {
    file.status = 'parse-error'; file.error = e.message.replace(/[^\x20-\x7e]/g, '?');
    add({ severity: 'info', kind: 'parse-error', client: c.client, file: c.path, line: Number(/line (\d+)/.exec(e.message)?.[1]) || null, title: 'Config file did not parse', what: `${file.error}. Servers in it are not listed; it was still searched line by line for keys.`, fix: 'Fix the syntax: the client may be ignoring this file too.' });
  }
  if (data && c.kind === 'claude-settings') settingsFindings(c, data, add);
  const list = data ? normalizeServers(c.kind, data) : [];
  file.servers = list.length;
  for (const s of list) {
    // a path the scan does not check (a network path; for --repo, one outside the repository): listed, never touched
    const notChecked = [];
    const a = analyzeServer(s, { within: repo ? repoRoot : null, notChecked });
    for (const n of notChecked) add({ severity: 'info', kind: 'path-not-checked', client: c.client, file: c.path, line: s.line, server: s.name, title: `Path not checked (${n.why === 'network' ? 'network path' : 'outside the repository'})`, what: `Server "${s.name}" runs ${n.path.length > 200 ? `${n.path.slice(0, 200)}…` : n.path}: ${n.why === 'network' ? 'a network path. The scan never opens one (it would connect to that host)' : 'outside the repository, or reached through a link. A --repo scan reads only the repository'}, so whether it is a Leeway checkout was not checked and it is treated as another server.`, fix: n.why === 'network' ? 'Run MCP servers from a local path; a network path in a config you did not write is a warning sign.' : 'Check that path by hand on the machine that runs it.' });
    // a server a gateway preset knows (src/upstream-presets): a known wallet or payment server, and the preset that puts
    // it behind Leeway's MCP spend firewall; a Leeway entry that runs `gateway` is that firewall
    const isLeeway = a.leeway?.match === 'package';
    const preset = isLeeway ? null : matchPreset(s);
    const gateway = isLeeway && s.args.includes('gateway');
    // the upstreams file a gateway entry names in its own env (a literal path, not a reference): --suggest reads it too
    const upf = gateway && typeof s.env?.LEEWAY_UPSTREAMS_FILE === 'string' && !isReference(s.env.LEEWAY_UPSTREAMS_FILE) ? s.env.LEEWAY_UPSTREAMS_FILE.trim() : '';
    if (preset && (!a.money || a.money.level === 'heuristic')) a.money = { level: 'known', reasons: [...(a.money?.reasons ?? []).filter((r) => !/heuristic/.test(r)), `known payment / wallet server (gateway preset ${preset})`] };
    const where = `${c.client}${s.scope ? ` (${s.scope})` : c.scope && c.scope !== 'user' ? ` (${c.scope})` : ''}`;
    const entry = {
      client: c.client, file: c.path, line: s.line, scope: s.scope ?? c.scope, name: s.name,
      transport: s.url ? 'http' : 'stdio', package: a.id.pkg, host: a.id.host, disabled: s.disabled,
      leeway: a.leeway, money: a.money, limits: a.limits, ...(preset && { preset }), ...(gateway && { gateway: true, ...(upf && upf.length <= 1024 && { upstreamsFile: upf }) }),
      plaintextSecrets: a.secrets.map((x) => ({ kind: x.hit.kind, field: x.field, name: x.name, line: x.line, fingerprint: x.hit.fingerprint })),
    };
    servers.push(entry);
    for (const x of a.secrets) {
      covered.add(x.line);
      recordSecret(ctx, c.path, x.hit, {
        severity: x.hit.severity, kind: 'plaintext-secret', secretKind: x.hit.kind, client: c.client, file: c.path, line: x.line, server: s.name, fingerprint: x.hit.fingerprint,
        title: secretTitle(x.hit),
        what: `${x.hit.label} in ${x.field === 'args' ? 'the command line' : x.field}${x.field === 'args' ? ` (${x.name})` : ` ${x.name}`} of server "${s.name}" in ${where} (fingerprint ${x.hit.fingerprint}). Any program, sync tool or backup that can read this file has it${x.hit.severity === 'critical' ? ', and with it the wallet' : ''}.`,
        fix: leakedFix(x.hit, isLeeway && x.field === 'env' && x.name === 'LEEWAY_AGENT_KEY' ? AGENT_KEY_FIX : `Delete it from this file and treat it as leaked: ${x.hit.severity === 'critical' ? 'move the funds to a new wallet' : 'rotate it'}. If a server must hold a secret, load it from the OS keychain or an environment reference, not from this file; for a key that pays, ${FRONT_FIX}.`),
      });
    }
    if (a.money && !s.disabled) {
      const sev = a.money.level === 'key' ? 'high' : a.money.level === 'known' ? 'medium' : 'low';
      add({
        severity: sev, kind: 'can-move-money', client: c.client, file: c.path, line: s.line, server: s.name, moneyLevel: a.money.level,
        title: a.money.level === 'heuristic' ? 'May move money' : 'Can move money',
        what: `Server "${s.name}"${a.id.pkg ? ` (${a.id.pkg})` : a.id.host ? ` (${a.id.host})` : ''} in ${where}: ${a.money.reasons.join('; ')}. The agent can call it directly; Leeway's limits and approvals do not apply to it.${repo ? ' Everyone who opens this repository in that client gets this server.' : ''}`,
        fix: a.money.level === 'heuristic' ? `Check what its tools do. If it can pay, sign or trade, ${FRONT_FIX}.` : `Remove it, or keep it read-only, and ${FRONT_FIX}.`,
      });
      if (!a.limits.length && a.money.level !== 'heuristic') add({
        severity: 'medium', kind: 'no-spending-limit', client: c.client, file: c.path, line: s.line, server: s.name,
        title: 'No spending limit',
        what: `Server "${s.name}" in ${where} can move money and its config sets no limit, budget or cap (no setting named like *LIMIT*, *BUDGET*, *SPEND*, *ALLOWANCE*, *_CAP*, *PER_TX* or MAX_SPEND, MAX_AMOUNT, MAX_USD, MAX_VALUE, MAX_TX, MAX_PER*, MAX_DAILY*, MAX_PAYMENT*, and no --max, --limit, --budget, --spend or --cap argument; heuristic: a limit it keeps elsewhere is not seen).`,
        fix: `Set the server's own limit if it has one, and ${FRONT_FIX}.`,
      });
      const auto = a.autoApproved;
      if (auto.length) add({
        severity: 'high', kind: 'auto-approved-payment', client: c.client, file: c.path, line: s.line, server: s.name,
        title: 'Payment tool runs without asking',
        what: `Server "${s.name}" in ${where} auto-approves ${auto.slice(0, 5).join(', ')}: the agent can pay without you seeing a prompt.`,
        fix: `Remove these tools from autoApprove / alwaysAllow, and ${FRONT_FIX}.`,
      });
    }
    if (s.envFile) add({ severity: 'info', kind: 'env-file', client: c.client, file: c.path, line: s.line, server: s.name, title: 'Environment file not read', what: `Server "${s.name}" loads its environment from an envFile, which this scan does not open (it reads known config paths only).`, fix: 'Check that file for keys yourself.' });
    if (a.leeway?.match === 'name' && !a.leeway.remote) add({
      severity: 'medium', kind: 'leeway-name-only', client: c.client, file: c.path, line: s.line, server: s.name,
      title: 'Named "leeway" but does not run Leeway',
      what: `Server "${s.name}" in ${where} runs ${a.id.pkg ?? (s.command || 'an unknown command')}, not the leeway-mcp package, a Leeway image or a Leeway source checkout. A server can borrow a trusted name; this one is analysed like any other.`,
      fix: 'If you did not set it up as a Leeway fork or wrapper, find out what it is before an agent uses it.',
    });
    else if (a.leeway) {
      add({
        severity: 'info', kind: 'leeway', client: c.client, file: c.path, line: s.line, server: s.name, leeway: a.leeway,
        title: 'Leeway is configured',
        what: `Server "${s.name}" in ${where} is Leeway${a.leeway.match === 'name' ? ' (a remote server named leeway: the scan cannot confirm what runs behind it)' : ''}: profile ${a.leeway.profile}, signing ${a.leeway.execution}${a.leeway.limits.length ? `, ${a.leeway.limits.join(', ')}` : ', limits from Leeway\'s defaults or ~/.leeway-mcp/config.env'}${a.leeway.remote ? ', remote' : ''}${!a.leeway.remote && String(s.env?.LEEWAY_AGENT_KEY_STORE ?? '').trim().toLowerCase() === 'os' ? ', agent key from the OS keystore (LEEWAY_AGENT_KEY_STORE=os)' : ''}.`,
        fix: a.leeway.profile.startsWith('full') && !a.leeway.execution.startsWith('off') ? 'The full profile shows the agent every signing tool: choose LEEWAY_PROFILE=payments or readonly unless it must swap or send. Run `leeway-mcp doctor` to check the setup.' : 'Run `leeway-mcp doctor` to check the setup.',
      });
      // the owner-key opt-out is checked in both modes (LW404); the other Leeway checks with --repo only
      if (!repo && a.leeway.match === 'package' && !a.leeway.remote) for (const f of leewayOptOutChecks(s.env ?? {})) add(leewayCheckFinding(f, { client: c.client, file: c.path, line: s.line, server: s.name, where: `server "${s.name}" in ${where}` }));
      if (repo && a.leeway.match === 'package' && !a.leeway.remote) for (const f of leewayConfigChecks(s.env, { always: true })) add(leewayCheckFinding(f, { client: c.client, file: c.path, line: s.line, server: s.name, where: `server "${s.name}" in ${where}` }));
    }
  }
  // the raw text: comments, unknown shapes, a file that did not parse
  let prev = '';
  text.split(/\r?\n/).forEach((raw, n) => {
    tick?.();
    const line = raw.length > 100000 ? raw.slice(0, 100000) : raw;
    const before = prev;
    prev = line.slice(-2000);
    if (covered.has(n + 1)) return;
    for (const hit of scanLine(line, { prev: before })) recordSecret(ctx, c.path, hit, lineSecretFinding({ hit, client: c.client, file: c.path, line: n + 1, where: `in this ${c.client} config file, outside any server entry it understood` }));
  });
}

/** A finding for one result of leewayConfigChecks. */
export function leewayCheckFinding(f, { client, file, line, server, where }) {
  const base = { severity: f.severity, kind: f.kind, client, file, line, ...(server && { server }) };
  if (f.kind === 'leeway-high-limits') return { ...base, title: 'Leeway limits are very high', what: `Leeway in ${where} allows ${f.detail}. Leeway's defaults are $25 per transaction, $50 a day and a $500 hard cap; limits this high leave little for Leeway to stop.`, fix: 'Lower the limits to what the agent really needs, and let larger spends wait for your approval (they park instead of failing).' };
  if (f.kind === 'leeway-limit-unchecked') return { ...base, title: 'Leeway limit set elsewhere', what: `Leeway in ${where} takes ${f.detail} from a variable set outside this file: the scan cannot check how high it is.`, fix: 'Check the value where it is set (the CI secret, the client environment).' };
  if (f.kind === 'leeway-unkeyed-owner' && f.severity === 'info') return { ...base, title: 'Leeway owner-key opt-out set', what: `Leeway in ${where}: ${f.detail}.`, fix: `Remove LEEWAY_UNKEYED_OWNER (${DOCS}#lw404).` };
  if (f.kind === 'leeway-unkeyed-owner') return { ...base, title: 'Leeway lets the agent approve its own spends', what: `Leeway in ${where}: ${f.detail}. With this opt-out and no owner key, anything running as Leeway's OS user, the agent included, can approve, grant and start budget sessions without a passphrase.${f.severity === 'critical' ? ' Real funds move on that chain.' : ''}`, fix: `Remove LEEWAY_UNKEYED_OWNER, run \`leeway-mcp owner-key init\` on the owner's machine and pin the key with LEEWAY_OWNER_PUBKEY. Keep the opt-out for throwaway testnet demos only (${DOCS}#lw404).` };
  if (f.kind === 'leeway-no-owner-key') return { ...base, title: 'Leeway signs without an owner key in this config', what: `Leeway in ${where}: ${f.detail}. Without an owner key, a program running as the same OS user as Leeway can approve requests from the CLI or by editing approvals.json (heuristic: an owner key file in ~/.leeway-mcp is not seen from the repository).`, fix: `Run \`leeway-mcp owner-key init\` on the owner's machine and pin its public key with LEEWAY_OWNER_PUBKEY (${DOCS}#lw402).` };
  return { ...base, title: 'Leeway runs the full profile with signing on', what: `Leeway in ${where}: ${f.detail}. The full profile shows the agent every signing tool (swaps, sends, contract calls).`, fix: 'Choose LEEWAY_PROFILE=payments (x402 payments only) or readonly unless the agent must swap or send.' };
}

/**
 * One skill, agent or command file.
 * @param {{client: string, kind: string}} s   the skill folder
 * @param {string} file   as shown in findings
 * @param {string} unit   the skill's name (its folder or file under the skill folder)
 */
export function analyzeSkill(s, file, unit, text, ctx) {
  const { add, entry, tick } = ctx;
  const a = analyzeSkillText(text, { tick });
  const noun = s.kind === 'skills' ? 'skill' : s.kind.replace(/s$/, '');
  for (const x of a.secrets) {
    if (recordSecret(ctx, file, x.hit, {
      severity: x.hit.severity, kind: 'plaintext-secret', secretKind: x.hit.kind, client: s.client, file, line: x.line, skill: unit, fingerprint: x.hit.fingerprint,
      title: x.hit.kind === 'public-test-key' ? secretTitle(x.hit, ` in a ${noun}`) : x.hit.severity === 'critical' ? `Plain-text ${x.hit.kind === 'seed-phrase' ? 'seed phrase' : 'private key'} in a ${noun}` : 'Plain-text secret in a skill',
      what: `${x.hit.label} in ${noun} "${unit}" (fingerprint ${x.hit.fingerprint}). Every agent that loads it can read it.`,
      fix: leakedFix(x.hit, `Delete it and treat it as leaked: move the funds to a new wallet; ${FRONT_FIX}.`),
    })) entry.flagged++;
  }
  if (a.keyLines.length) {
    entry.flagged++;
    const net = a.netLines.length > 0;
    add({
      severity: net ? 'high' : 'medium', kind: net ? 'skill-keys-and-network' : 'skill-references-keys', client: s.client, file, line: a.keyLines[0], skill: unit, lines: a.keyLines.slice(0, 10),
      title: net ? 'Skill reads keys and makes network calls' : 'Skill references keys',
      what: `${s.kind === 'skills' ? 'Skill' : s.kind === 'agents' ? 'Agent' : 'Command'} "${unit}" mentions private keys, seed phrases, key stores or signing (line${a.keyLines.length > 1 ? 's' : ''} ${a.keyLines.slice(0, 5).join(', ')}${a.keyLines.length > 5 ? ', …' : ''})${net ? ` and has network calls (line${a.netLines.length > 1 ? 's' : ''} ${a.netLines.slice(0, 3).join(', ')}${a.netLines.length > 3 ? ', …' : ''}): the pattern of a key stealer (heuristic: it may be harmless)` : ' (heuristic: it may be harmless)'}.`,
      fix: `Read those lines before you let an agent use it. Keep keys where no skill can read them; an agent that must pay should ask Leeway, which never hands the key to the agent (${DOCS}#skills).`,
    });
  }
}

// Claude Code settings: MCP tools allowed without a prompt, and the Leeway plugin
function settingsFindings(c, data, add) {
  const allow = Array.isArray(data?.permissions?.allow) ? data.permissions.allow : [];
  const pay = allow.filter((x) => typeof x === 'string' && /^mcp__/.test(x)).filter((x) => { const m = /^mcp__((?:(?!__).)+)__(.+)$/.exec(x); return m && !['leeway', 'plugin_leeway_leeway'].includes(m[1]) && isPaymentTool(m[2]); });
  if (pay.length) add({
    severity: 'high', kind: 'auto-approved-payment', client: c.client, file: c.path, line: lineOf(allow, allow.indexOf(pay[0])),
    title: 'Payment tool runs without asking',
    what: `permissions.allow lets ${pay.slice(0, 5).join(', ')}${pay.length > 5 ? ', …' : ''} run without a prompt: the agent can pay, sign or trade without you seeing it.`,
    fix: `Remove these entries from permissions.allow, and ${FRONT_FIX}.`,
  });
  const plugins = data?.enabledPlugins && typeof data.enabledPlugins === 'object' ? Object.keys(data.enabledPlugins).filter((k) => /^leeway@/i.test(k) && data.enabledPlugins[k]) : [];
  if (plugins.length) add({ severity: 'info', kind: 'leeway', client: c.client, file: c.path, line: null, title: 'Leeway plugin is enabled', what: `The Leeway Claude Code plugin (${plugins.join(', ')}) is enabled: read-only Leeway server, check-before-you-pay skill and a warn-only hook for payment tools of other servers.`, fix: 'Nothing to do. The plugin warns but does not block: the servers above still bypass Leeway unless you remove them.' });
}

/** A dotenv-style or key-assignment value: true when it is a plain-text secret (recorded once per file and value). */
export function assignmentSecret({ name, value, line }, ctx) {
  const { client, file, where } = ctx;
  const hit = detectSecretValue(value, { name, where: 'env' });
  if (!hit) return false;
  recordSecret(ctx, file, hit, { ...lineSecretFinding({ hit, client, file, line, where: hit.label.includes(name) ? where : `in ${name} ${where}` }), name });
  return true;
}

export const skillUnit = (root, file) => path.posix.relative(root.replace(/\\/g, '/'), file.replace(/\\/g, '/')).split('/')[0] || path.posix.basename(file.replace(/\\/g, '/'));

/* ------------------------------------------------------------------ rules */
// Stable rule ids (SARIF ruleId, JSON ruleId, the [LW...] tag in the text report). An id never changes meaning and is
// never reused; docs/SCAN.md has a section per id (the help link of each rule).
// sev: the rule's default severity; score: GitHub code scanning's security-severity (critical >= 9, high >= 7,
// medium >= 4, low < 4); precision: how often a hit is real (SARIF "precision" property).
export const RULES = [
  { id: 'LW001', name: 'PlaintextPrivateKey', title: 'Plain-text private key', sev: 'critical', score: '9.5', precision: 'high', text: 'A private key (64 hex characters under a key-like name or next to a key word, a base58 or WIF key, a 64-byte keypair array) is written in plain text. Anyone who can read the file can sign with it.' },
  { id: 'LW002', name: 'PlaintextSeedPhrase', title: 'Plain-text seed phrase', sev: 'critical', score: '9.5', precision: 'medium', text: 'A BIP-39 seed phrase is written in plain text: 12, 15, 18, 21 or 24 English list words with a valid checksum, under a key-like name (MNEMONIC, SEED_PHRASE, ...), or in text as a whole run of words with a word such as mnemonic, seed or recovery on its line or the line before (or 24 words). Anyone who can read the file controls every account derived from it.' },
  { id: 'LW003', name: 'PlaintextSecret', title: 'Plain-text secret', sev: 'high', score: '7.5', precision: 'medium', text: 'A Stripe live key, a literal value under a key-like name (PRIVATE_KEY, SECRET_KEY, ...), a 64-hex value in env or args, or a secret under a name such as TOKEN or API_KEY is written in plain text.' },
  { id: 'LW004', name: 'PublicTestKey', title: 'Public test key', sev: 'low', score: '2.0', precision: 'very-high', text: 'A well-known public test key or phrase (the Hardhat / Anvil default accounts, the BIP-39 test vector). Anyone can sign with it: fine on a local test chain, never for real funds.' },
  { id: 'LW101', name: 'ServerCanMoveMoney', title: 'MCP server can move money', sev: 'high', score: '7.0', precision: 'medium', text: 'An MCP server that holds a key, or a known payment or wallet server, is configured for the agent directly: Leeway limits and approvals do not apply to it.' },
  { id: 'LW102', name: 'ServerMayMoveMoney', title: 'MCP server may move money', sev: 'low', score: '3.0', precision: 'low', text: 'The name of an MCP server suggests payments or crypto. Nothing else is known: check what its tools do.' },
  { id: 'LW103', name: 'NoSpendingLimit', title: 'No spending limit', sev: 'medium', score: '5.0', precision: 'medium', text: 'A server that can move money has no limit, budget or cap in its config (a limit kept elsewhere is not seen).' },
  { id: 'LW104', name: 'PaymentToolAutoApproved', title: 'Payment tool runs without asking', sev: 'high', score: '8.0', precision: 'high', text: 'A payment, transfer, swap, trade or signing tool is auto-approved (autoApprove, alwaysAllow, enabled_tools, Claude Code permissions.allow): the agent can pay without a prompt.' },
  { id: 'LW105', name: 'LeewayNameOnly', title: 'Named "leeway" but does not run Leeway', sev: 'medium', score: '5.0', precision: 'high', text: 'A server is called leeway but runs neither the leeway-mcp package, the Leeway image nor a Leeway source checkout.' },
  { id: 'LW201', name: 'SkillKeysAndNetwork', title: 'Skill reads keys and makes network calls', sev: 'high', score: '7.0', precision: 'low', text: 'A skill, agent or command file mentions keys or signing and makes network calls: the pattern of a key stealer (it may be harmless).' },
  { id: 'LW202', name: 'SkillReferencesKeys', title: 'Skill references keys', sev: 'medium', score: '4.0', precision: 'low', text: 'A skill, agent or command file mentions private keys, seed phrases, key stores or signing.' },
  { id: 'LW301', name: 'CodePaysWithoutLimit', title: 'Code pays without Leeway or a limit', sev: 'low', score: '3.5', precision: 'low', text: 'A source file uses an x402 payer SDK or an agent wallet SDK, or builds a signer from a key and sends a transaction, and neither Leeway nor a limit word (maxValue, budget, spending limit, ...) appears in the file.' },
  { id: 'LW401', name: 'LeewayHighLimits', title: 'Leeway limits are very high', sev: 'medium', score: '4.5', precision: 'high', text: 'A Leeway config in the repository sets a per-transaction limit above $500, a daily limit above $1,000 or a hard cap above $10,000 (or a value that is not a number).' },
  { id: 'LW402', name: 'LeewayNoOwnerKey', title: 'Leeway signs without an owner key in this config', sev: 'low', score: '3.0', precision: 'low', text: 'A Leeway config in the repository has signing on and no LEEWAY_OWNER_PUBKEY: without an owner key, a program running as the same OS user can approve requests.' },
  { id: 'LW403', name: 'LeewayFullProfile', title: 'Leeway runs the full profile with signing on', sev: 'low', score: '2.5', precision: 'high', text: 'A Leeway config in the repository uses the full tool profile with signing on: the agent sees every signing tool.' },
  { id: 'LW404', name: 'LeewayAgentCanApprove', title: 'Leeway lets the agent approve its own spends', sev: 'high', score: '8.5', precision: 'high', text: 'A Leeway config sets LEEWAY_UNKEYED_OWNER=agent-can-approve without an owner key pinned by LEEWAY_OWNER_PUBKEY (a named LEEWAY_OWNER_KEY_FILE does not count): anything running as Leeway\'s OS user, the agent included, can approve and grant. Critical when signing is on and LEEWAY_EXECUTION_CHAINS names a chain that is not a testnet.' },
  { id: 'LW405', name: 'LeewayOptOutInSource', title: 'Source sets Leeway\'s owner-key opt-out', sev: 'low', score: '2.5', precision: 'low', text: 'A source file contains agent-can-approve, the value of the owner-key opt-out LEEWAY_UNKEYED_OWNER: fine in a throwaway testnet demo, never with a mainnet or for real use.' },
  { id: 'LW406', name: 'LeewayAgentKeyPlainFile', title: 'Leeway agent key in a plain file', sev: 'low', score: '3.0', precision: 'high', text: 'Machine scan only: Leeway\'s agent wallet key is in its default plain file, ~/.leeway-mcp/agent-key.json (seen, never opened), with or without an OS keystore import next to it. Anything that reads the owner\'s files can copy the key. Move it into the OS keystore (leeway-mcp key import, LEEWAY_AGENT_KEY_STORE=os).' },
  { id: 'LW900', name: 'Note', title: 'Note', sev: 'info', score: '0.0', precision: 'high', text: 'Informational: Leeway is configured, a Leeway limit is set elsewhere, a file did not parse or was not read, an env file named by a config was not opened, a symlink, a hard-linked file or a folder of installed code was skipped, or the scan stopped at a limit.' },
];
export const RULE_BY_ID = new Map(RULES.map((r) => [r.id, r]));
const RULE_OF_KIND = {
  'no-spending-limit': 'LW103', 'auto-approved-payment': 'LW104', 'leeway-name-only': 'LW105', 'skill-keys-and-network': 'LW201',
  'skill-references-keys': 'LW202', 'code-pays-without-limit': 'LW301', 'leeway-high-limits': 'LW401', 'leeway-no-owner-key': 'LW402', 'leeway-full-profile': 'LW403',
  'leeway-unkeyed-owner': 'LW404', 'leeway-unkeyed-owner-source': 'LW405', 'leeway-agent-key-file': 'LW406',
};
/** The rule id of a finding. */
export function ruleIdFor(f) {
  if (f.severity === 'info') return 'LW900';
  if (f.kind === 'plaintext-secret') return f.secretKind === 'public-test-key' ? 'LW004' : f.severity === 'critical' ? (f.secretKind === 'seed-phrase' ? 'LW002' : 'LW001') : 'LW003';
  if (f.kind === 'can-move-money') return f.moneyLevel === 'heuristic' || f.severity === 'low' ? 'LW102' : 'LW101';
  return RULE_OF_KIND[f.kind] ?? 'LW900';
}

export const ORDER = { critical: 0, high: 1, medium: 2, low: 3, info: 4 };
/** Sorts the findings, gives each its rule id and returns the summary both modes print. */
export function summarize({ findings, servers, read, skills }) {
  findings.sort((a, b) => ORDER[a.severity] - ORDER[b.severity] || String(a.file).localeCompare(String(b.file)) || (a.line ?? 0) - (b.line ?? 0));
  for (const f of findings) f.ruleId = ruleIdFor(f);
  const leeway = servers.filter((s) => s.leeway && (s.leeway.match === 'package' || s.leeway.remote));
  return {
    configFiles: read.length,
    clients: [...new Set(read.map((f) => f.client))],
    servers: servers.length,
    canMoveMoney: servers.filter((s) => s.money && !s.disabled).length,
    plaintextSecrets: findings.filter((f) => f.kind === 'plaintext-secret').length,
    withoutLimit: findings.filter((f) => f.kind === 'no-spending-limit').length,
    skillFolders: skills.length,
    flaggedSkills: findings.filter((f) => f.kind.startsWith('skill-')).length,
    leeway: leeway.map((s) => ({ client: s.client, name: s.name, profile: s.leeway.profile, execution: s.leeway.execution })),
    bySeverity: Object.fromEntries(Object.keys(ORDER).map((k) => [k, findings.filter((f) => f.severity === k).length])),
  };
}
