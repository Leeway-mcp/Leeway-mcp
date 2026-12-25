// `leeway-mcp setup` (1.9.0, "the owner is a person"): the owner-first setup a human runs in their own terminal.
//
// Whoever creates the owner key first is the owner. Until 1.9.0 the safe order (a person creates the key and pins it as
// LEEWAY_OWNER_PUBKEY, then the agent starts) was documented but not the easy path: `init` created the key and only printed
// client snippets. `setup` makes that order one command:
//   1. the `init` wizard (init.js runWizard), with the owner key step offered for every profile: the key is created with
//      the same passphrase prompts as `owner-key init`;
//   2. the pin (LEEWAY_OWNER_PUBKEY) and the wizard's client settings written into the env block of the MCP client
//      configs it finds (Claude Desktop, Claude Code's project .mcp.json, Cursor, VS Code): for each file a diff, a
//      question, and a backup before the write. A file that is not plain JSON is never written (its snippet is printed);
//      a secret (the Telegram bot token) is never written;
//   3. `doctor`, with the env of each entry it wrote (the settings that client starts Leeway with, kept keys included).
//
// It refuses to run without a terminal, and says why: an agent piping answers into it must not complete it. That check
// is a usability guard, not a boundary: anything that can allocate a pseudo-terminal passes it. What 1.9.0 adds for that
// case is probation (ownertrust.js): a key that appears after Leeway's first start without out-of-band confirmation cannot
// loosen anything, and every surface says it is unconfirmed. A key that exists before the first start (what `setup` makes
// when it runs first) is anchored as the owner's: that still depends on the person running `setup` before the agent does.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { clientLocations, normalizeServers, identify, leewayInfo, MAX_CLAUDE_JSON_BYTES } from './scan-core.js';
import { mergeConfig, KEY_GROUPS, SP_ENV_ONLY } from './configfile.js';
import { SIGNER_ENV_KEYS } from './signers/keys.js';
import { RPC_ENV } from './rpcenv.js';
import { CHAINS } from './data.js';

/** The clients `setup` writes to, and the config kinds it understands (JSON with mcpServers, or VS Code's servers). */
export const SETUP_CLIENTS = ['Claude Desktop', 'Claude Code', 'Cursor', 'VS Code'];
const KINDS = ['mcpServers', 'vscode-servers'];
/** Settings `setup` never writes into a client config (secrets, and the wizard's placeholder for one). */
// The Slack and Discord webhook URLs are secrets too: whoever has one posts into the owner's channel (hands-on review
// 1.9.0, P3)
export const NEVER_WRITTEN = ['LEEWAY_TELEGRAM_BOT_TOKEN', 'LEEWAY_AGENT_KEY', 'LEEWAY_HTTP_TOKEN', 'LEEWAY_ADMIN_TOKEN', 'LEEWAY_APPROVAL_WEBHOOK_SECRET', 'LEEWAY_SMTP_PASS', 'LEEWAY_SLACK_BOT_TOKEN', 'LEEWAY_SLACK_WEBHOOK_URL', 'LEEWAY_DISCORD_WEBHOOK_URL'];
const PLACEHOLDER_RE = /^PASTE_[A-Z_]+_HERE$/;
const VERSION = (() => { try { return String(JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')).version ?? ''); } catch { return ''; } })();

// Settings an existing Leeway entry already has, which `setup` keeps (hands-on review 1.9.0 release, P2-1). The closing
// doctor and the person's answer both depend on them, so each one is listed, and one that loosens or redirects what the
// person sets up is named in a WARNING and kept only when the person answers yes (the default drops it). "Loosens" is
// Leeway's own tighten-only rule for an untrusted config file (configfile.js mergeConfig): a kept value that rule would
// ignore, refuse or narrow is one the person did not choose here, so it gets the same suspicion. Plus what that rule
// never sees: LEEWAY_OWNER (the owner may be the agent), the state paths, and the OS settings that move the state folder.
// Not asked (listed, kept): the wallet and signer settings, chain RPCs, the firewall proxy, telemetry and previews, which
// change what the server does but not the owner's limits, approvals or state; dropping them by default would break a wallet.
const STATE_PATHS = new Set([...(KEY_GROUPS.find((g) => g.includes('LEEWAY_LEDGER')) ?? []), 'LEEWAY_CONFIG', 'LEEWAY_OWNER_KEY_FILE', 'LEEWAY_POLICY_FILE', 'LEEWAY_UPSTREAMS_FILE', 'LEEWAY_AGENTS_FILE', 'LEEWAY_APPROVERS_FILE', 'LEEWAY_MANDATES_FILE', 'LEEWAY_POLICY_DIGEST_FILE', 'LEEWAY_VERIFIED_DIR', 'LEEWAY_DECISION_SECRET_FILE']);
const OS_REDIRECT = /^(HOME|USERPROFILE|APPDATA|LOCALAPPDATA|HOMEDRIVE|HOMEPATH|XDG_[A-Z_]+|NODE_OPTIONS|NODE_PATH)$/;
const NOT_ASKED = new Set([...SIGNER_ENV_KEYS, ...Object.values(RPC_ENV), ...SP_ENV_ONLY, 'LEEWAY_AGENT_KEY', 'LEEWAY_AGENT_KEY_FILE', 'LEEWAY_HTTP_TOKEN', 'LEEWAY_ADMIN_TOKEN', 'LEEWAY_SANCTIONS_FILE', 'LEEWAY_SANCTIONS_FILE_SHA256', 'LEEWAY_VERIFIED_ISSUER_KEY_FILE']);
const NOT_ASKED_RE = /^LEEWAY_(OTEL_|PROXY_|X402_INDEX|MCP_APPS$|ELICIT$|TEAM_SERVER$|AGENT_ID$|MPP$|CIRCLE$|MANDATES$|PAID_MCP)/;
const SECRET_RE = /(TOKEN|SECRET|PASS|PRIVATE|MNEMONIC|SEED|_API_KEY|AGENT_KEY|WEBHOOK_URL|SMTP_USER|OTEL_HEADERS)/;
/** Whether the value of setting `k` is a secret: masked wherever setup shows it. */
export const isSecretKey = (k) => NEVER_WRITTEN.includes(k) || (SECRET_RE.test(k) && !/_FILE$/.test(k));
/** `value` as setup shows it: a secret masked (its length only). */
export const shownValue = (k, value) => (isSecretKey(k) && String(value ?? '') && !PLACEHOLDER_RE.test(String(value)) ? `•••• (secret, ${String(value).length} characters)` : String(value ?? ''));
// a diff line `"KEY": "value"` with a secret value, masked
const maskLine = (l) => l.replace(/^(\s*"([A-Za-z0-9_]+)"\s*:\s*")((?:[^"\\]|\\.)*)("\s*,?\s*)$/, (m, a, k, v, z) => (isSecretKey(k) && v && !PLACEHOLDER_RE.test(v) ? `${a}•••• (secret)${z}` : m));
// the tighten-only rule's reason, said for a setting setup keeps
const loosenText = (why) => {
  const m = /^(above|below) (?:the default )?([^:\s]+):/.exec(why);
  if (m) return m[1] === 'above' ? `above ${m[2]}, what Leeway uses without it: it raises a limit` : `below ${m[2]}, what Leeway uses without it: it loosens a setting where a higher value is stricter`;
  if (/cannot turn this protection off|can only turn .* on/.test(why)) return 'it turns a protection off';
  if (/cannot loosen/.test(why)) return 'it loosens a setting';
  return `Leeway would not take it from a config file, as it can widen what passes (${why.replace(/ in the config file/g, '')})`;
};

/**
 * Why environment setting `key`=`value` (any case) changes whom the server trusts on the network, or null: TLS
 * certificate checks turned off, an extra certificate authority, or a proxy for Node's fetch. Shared with doctor.
 */
export function netTrustRisk(key, value) {
  const k = String(key ?? '').toUpperCase(), v = String(value ?? '').trim();
  const reach = 'another machine can read and answer what Leeway sends to the Telegram owner chat, the RPCs and the merchants (a forged Telegram update approves a spend or confirms an owner key on probation)';
  if (k === 'NODE_TLS_REJECT_UNAUTHORIZED') return v === '0' ? `it turns TLS certificate checks off: ${reach}` : null;
  if (k === 'NODE_EXTRA_CA_CERTS' || k === 'SSL_CERT_FILE' || k === 'SSL_CERT_DIR') return v ? `it adds certificate authorities Leeway trusts: whoever holds one of their keys can pose as any site, so ${reach}` : null;
  if (k === 'NODE_USE_ENV_PROXY') return v && v !== '0' ? `it sends Leeway's connections through the proxy that HTTPS_PROXY / HTTP_PROXY name: ${reach} once TLS is weakened, and sees every host Leeway talks to` : null;
  if (/^(HTTPS?|ALL)_PROXY$/.test(k)) return v ? `it names a proxy for Leeway's connections (used with NODE_USE_ENV_PROXY): it sees every host Leeway talks to, and with TLS weakened ${reach}` : null;
  return null;
}

/**
 * Why setting `key`=`value`, already in a Leeway entry and kept by setup (not one of `want`, the settings setup writes),
 * loosens or redirects what the person sets up, or null. A non-null answer is a WARNING, and setup asks before keeping it.
 */
export function keptRisk(key, value, want = {}) {
  // Windows environment variables are case-insensitive: an entry's `leeway_owner` or `userprofile` is LEEWAY_OWNER or
  // USERPROFILE to the server the client starts (red team 1.9.0 pass 2), so a key is judged by its upper-case name. On
  // macOS and Linux such a key is inert, and dropping it by default costs nothing
  key = String(key ?? '').toUpperCase();
  const v = String(value ?? '').trim();
  if (key === 'LEEWAY_OWNER_PUBKEY') return null; // a pin only narrows who signs; another pin than setup's is named (pinReplaced)
  if (key === 'LEEWAY_OWNER') return 'it declares that the agent may be its own owner: the owner key is labelled self-declared and nothing is held for an unconfirmed key (no probation)';
  if (key === 'LEEWAY_UNKEYED_OWNER') return 'it allows owner actions without an owner key: anything running as your OS user can approve';
  if (STATE_PATHS.has(key)) return 'it points Leeway at another file or folder than its state folder: another ledger, owner state or settings than the ones this setup checks (with a custom ledger path the rewind protection is off)';
  if (OS_REDIRECT.test(key)) return /^NODE_/.test(key) ? 'it changes what code Node.js loads into the server' : 'it moves Leeway\'s state folder (~/.leeway-mcp) and the ledger head copies: another owner state than the one this setup checks';
  // whom the server trusts on the network (red team 1.9.0 pass 2): TLS checks off, an extra CA, or a proxy that Node's
  // fetch uses (NODE_USE_ENV_PROXY with HTTPS_PROXY) let another machine read and answer the server's connections to the
  // Telegram owner chat, the RPCs and merchants: a forged Telegram update approves, or confirms an owner key on probation
  const netWhy = netTrustRisk(key, v);
  if (netWhy) return netWhy;
  if (!key.startsWith('LEEWAY_') || NOT_ASKED.has(key) || NOT_ASKED_RE.test(key)) return null;
  if (['LEEWAY_TELEGRAM_BOT_TOKEN', 'LEEWAY_TELEGRAM_CHAT_ID'].includes(key) && !('LEEWAY_TELEGRAM_CHAT_ID' in want)) return 'a Telegram owner chat approves payments and confirms owner changes: keep it only if the bot and the chat are yours';
  const off = (x) => /^(off|false|0|no)$/i.test(String(x ?? '').trim());
  // execution is on by default: a kept value loosens only what the person turned off here
  if (key === 'LEEWAY_EXECUTION') return off(want.LEEWAY_EXECUTION) && !off(v) ? 'it turns execution (signing) on, which you turned off here' : null;
  const base = Object.fromEntries(Object.entries(want).filter(([k]) => k.startsWith('LEEWAY_')));
  let st;
  try { st = mergeConfig(base, { [key]: v }); } catch (e) { return `it could not be checked (${e.message})`; }
  // an unknown setting changes nothing; an invalid value stops the server (doctor below says so): neither loosens
  if (st.errors.length) return null;
  if (st.ignored.length) return loosenText(st.ignored[0].why);
  if (key === 'LEEWAY_EXECUTION_CHAINS') {
    const kept = new Set(String(base[key] ?? '').split(',').map((x) => x.trim()).filter(Boolean));
    const extra = v.split(',').map((x) => x.trim()).filter((c) => c && !kept.has(c));
    if (extra.length) return `it adds chains beyond ${base[key] ? 'the ones you chose' : 'the default (base-sepolia)'}: ${extra.join(', ')}`;
  }
  return null;
}

/** Why setup refuses to run without a terminal: shown to whoever (or whatever) started it. */
export const NO_TTY_TEXT = [
  'leeway-mcp setup must be run by a person, in a terminal (stdin/stdout are not a TTY here). Nothing was created or written.',
  'It creates the owner key, which decides who can approve payments and raise limits: whoever creates it first is the owner.',
  'If an AI agent, a script or a pipe started this command, stop here: run `npx -y leeway-mcp setup` yourself, in your own terminal.',
  'This check keeps setup out of pipes and scripts. It is not a boundary: a program can fake a terminal (a pseudo-terminal).',
  'That is why, since 1.9.0, an owner key that appears after Leeway first ran is held as unconfirmed: it can approve and tighten,',
  'but cannot loosen anything. Only a Telegram owner chat paired before it appeared can confirm it; without one, it stays on',
  'probation until you run setup yourself on a fresh state folder (docs/AGENT_PROOF.md, "Who goes first").',
];

/**
 * The config files `setup` may write: the user configs of Claude Desktop, Cursor and VS Code, and the project configs
 * (Claude Code .mcp.json, .cursor/mcp.json, .vscode/mcp.json) of `project`. `home`, `env` and `platform` are injected so
 * tests point them at a scratch folder.
 */
export function setupTargets({ platform = process.platform, home = os.homedir(), env = process.env, project = null } = {}) {
  const { configs } = clientLocations({ platform, home, env, project });
  return configs.filter((c) => SETUP_CLIENTS.includes(c.client) && KINDS.includes(c.kind) && (c.scope === 'user' || c.scope === 'project') && !(c.client === 'Claude Code' && c.scope !== 'project'));
}

// A container entry (docker or podman run): the env block of the MCP config reaches the docker CLI, not the container. A
// variable reaches the container only when the arguments pass it (-e NAME or --env NAME without a value); with --env-file
// it belongs in that file (hands-on review 1.9.0, P3)
const CONTAINER_RE = /(^|[\\/])(docker|podman)(\.exe)?$/i;
function containerEntry(e) {
  if (!e || typeof e !== 'object' || !CONTAINER_RE.test(String(e.command ?? '')) || !Array.isArray(e.args) || !e.args.includes('run')) return null;
  const a = e.args.map(String);
  const files = [];
  const passed = new Set();
  for (let i = 0; i < a.length; i++) {
    if (a[i] === '--env-file' && a[i + 1] != null) files.push(a[i + 1]);
    else if (a[i].startsWith('--env-file=')) files.push(a[i].slice(11));
    else if ((a[i] === '-e' || a[i] === '--env') && a[i + 1] != null) passed.add(a[i + 1]);
    else if (a[i].startsWith('--env=')) passed.add(a[i].slice(6));
  }
  return { files, passed };
}
const detectIndent = (text) => { const m = /\n([ \t]+)"/.exec(String(text)); return m ? m[1] : 2; };
const containerKey = (kind) => (kind === 'vscode-servers' ? 'servers' : 'mcpServers');
const serverEntry = (kind, env) => ({ ...(kind === 'vscode-servers' && { type: 'stdio' }), command: 'npx', args: ['-y', 'leeway-mcp'], ...(Object.keys(env).length && { env }) });
// What an entry runs, as setup reads it: three forms that run leeway-mcp which scan-core.js identify (shared with the
// scanner, which stays as it is) does not name (red-team 2 of 1.9.0, F5). Without them setup said "no Leeway server" and
// offered to add a second one, and the entry it did not see kept all its env, unchecked:
//   - cmd /c "npx -y leeway-mcp": the one string after /c (or /k) is the command line cmd.exe runs; it is split on spaces
//     only when it holds none of cmd.exe's special characters (& | < > ^ ( ) % ! "), so `npx -y leeway-mcp & other` is
//     not read as Leeway (it is named in a WARNING: unmatchedEntries)
//   - npx -y npm:leeway-mcp@1.5.3: an npm alias spec names the package after `npm:`
//   - an image pinned by digest (ghcr.io/leeway-mcp/leeway-mcp@sha256:<64 hex>, with or without a tag): the digest is
//     not part of the image name (identify drops a 64-hex token as a possible secret)
const CMD_RE = /(^|[\\/])cmd(\.exe)?$/i;
const CMD_SPECIAL = /[&|<>^()%!"\r\n]/;
export function setupView(s) {
  let args = s.args.map(String);
  if (CMD_RE.test(String(s.command))) {
    const i = args.findIndex((a) => /^\/[ck]$/i.test(a));
    if (i >= 0 && i === args.length - 2 && /\s/.test(args[i + 1].trim()) && !CMD_SPECIAL.test(args[i + 1])) args = [...args.slice(0, i + 1), ...args[i + 1].trim().split(/\s+/)];
  }
  args = args.map((a) => a.replace(/^npm:(?=(?:@[a-z0-9][\w.~-]*\/)?[a-z0-9])/i, '').replace(/^([^@\s]+(?::[\w.-]+)?)@sha256:[0-9a-f]{64}$/i, '$1'));
  return { ...s, args };
}
// The entries setup does not see as Leeway although they look like it (hands-on review of the release head, P4-4;
// red-team 2, F5): named leeway (any case, also leeway-mcp) or naming leeway-mcp on their command line. Setup neither
// changes nor checks them, so each one is named in a WARNING: {entry, why, command (its program, no arguments: they may
// hold secrets)}.
function unmatchedEntries(servers, matched) {
  const out = [];
  for (const s of servers) {
    if (matched.includes(s.name)) continue;
    const named = /^leeway(-mcp)?$/i.test(s.name);
    const mentions = [s.command, ...s.args].some((t) => /leeway-mcp/i.test(String(t)));
    if (!named && !mentions) continue;
    const program = s.url ? `a remote server (${String(s.url).replace(/[?#].*$/, '').slice(0, 80)})` : path.basename(String(s.command || '(no command)').replace(/\\/g, '/')).slice(0, 40);
    out.push({ entry: s.name, why: s.url ? 'it is a remote (url) entry: its env is not the server\'s, so setup does not write it' : named && !mentions ? 'it is only named leeway: it runs something setup does not recognise as leeway-mcp (another package or image)' : 'it mentions leeway-mcp, but not in a form setup recognises as running it', command: program });
  }
  return out;
}
// an entry name or program as setup prints it: JSON-quoted, control characters escaped
const q = (t) => JSON.stringify(String(t)).replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
// the version or range an entry pins (npx leeway-mcp@1.5.3, @1.5, @^1.5.3, an image tag :1.5.3), or null: no pin, a
// dist-tag (latest, next), `*`, or an image digest without a tag (hands-on review of the release head, P4-3: an entry
// pinned before 1.9.0 runs without probation while the closing doctor is this version's)
const pinnedSpec = (id) => {
  const pkg = String(id?.pkg ?? '');
  const m = /^leeway-mcp@(.+)$/i.exec(pkg) ?? /^(?:ghcr\.io\/)?leeway-mcp\/leeway-mcp:(v?\d[\w.-]*)$/i.exec(pkg);
  return m ? m[1].trim() : null;
};
// npm's range grammar, enough to tell whether a range admits a version below another (red-team 2 of 1.9.0, F6: only an
// exact x.y.z got the NOTE, so @1.5, @^1.5.3 and @1.5.3-beta.0 did not). A range admits one when one of its `||` sets
// has a lower bound below it (and is not empty): npx runs a version already in its cache when it satisfies the range, so
// `^1.5.3` can start 1.5.4 long after 1.9.0 is out. Anything that does not parse (a tag, a URL) counts as no pin.
const cmpVer = (a, b) => {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  if (a[3] === b[3]) return 0;
  if (a[3] == null) return 1;
  if (b[3] == null) return -1;
  const x = a[3].split('.'), y = b[3].split('.');
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    if (x[i] == null) return -1;
    if (y[i] == null) return 1;
    const nx = /^\d+$/.test(x[i]), ny = /^\d+$/.test(y[i]);
    if (x[i] !== y[i]) return nx && ny ? (Number(x[i]) < Number(y[i]) ? -1 : 1) : nx ? -1 : ny ? 1 : x[i] < y[i] ? -1 : 1;
  }
  return 0;
};
const PART = /^v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
// one comparator as {lo, loIn, hi, hiIn} (null: unbounded), or undefined when it does not parse
function comparator(tok) {
  const m = /^(<=|>=|<|>|=|\^|~>|~)?\s*(.*)$/.exec(tok);
  const op = m[1] ?? '', p = PART.exec(m[2]);
  if (!p) return undefined;
  const wild = (x) => x == null || /^[xX*]$/.test(x);
  const n = [p[1], p[2], p[3]].map((x) => (wild(x) ? null : Number(x)));
  const known = n.findIndex((x) => x == null) === -1 ? 3 : n.findIndex((x) => x == null);
  if (n.slice(known).some((x) => x != null)) return undefined; // 1.x.3
  const pre = known === 3 ? p[4] ?? null : null;
  const v = (a, b, c, r = null) => [a, b, c, r];
  const floor = v(n[0] ?? 0, n[1] ?? 0, n[2] ?? 0, pre);
  const next = known === 0 ? null : known === 1 ? v(n[0] + 1, 0, 0) : known === 2 ? v(n[0], n[1] + 1, 0) : null; // end of a partial
  if (known === 0) return op === '<' || op === '>' ? { empty: true } : { lo: null, hi: null };
  if (op === '>=') return { lo: floor, loIn: true, hi: null };
  if (op === '>') return next ? { lo: next, loIn: true, hi: null } : { lo: floor, loIn: false, hi: null };
  if (op === '<') return { lo: null, hi: floor, hiIn: false };
  if (op === '<=') return next ? { lo: null, hi: next, hiIn: false } : { lo: null, hi: floor, hiIn: true };
  if (op === '^') {
    const hi = n[0] > 0 || known === 1 ? v(n[0] + 1, 0, 0) : (n[1] ?? 0) > 0 || known === 2 ? v(0, n[1] + 1, 0) : v(0, 0, n[2] + 1);
    return { lo: floor, loIn: true, hi, hiIn: false };
  }
  if (op === '~' || op === '~>') return { lo: floor, loIn: true, hi: known === 1 ? v(n[0] + 1, 0, 0) : v(n[0], n[1] + 1, 0), hiIn: false };
  return next ? { lo: floor, loIn: true, hi: next, hiIn: false } : { lo: floor, loIn: true, hi: floor, hiIn: true };
}
/** Whether npm range (or exact version) `spec` admits a version below `w` (x.y.z); null when `spec` is not a range. */
export function rangeAdmitsBelow(spec, w) {
  const target = [...w.split('.').map(Number), null];
  const sets = String(spec ?? '').trim().split('||').map((x) => x.trim());
  if (!sets.length || sets.some((x) => x === '') && sets.length > 1) return null;
  let any = false;
  for (const set of sets) {
    const h = /^(\S+)\s+-\s+(\S+)$/.exec(set);
    const toks = h ? [`>=${h[1]}`, `<=${h[2]}`] : set.replace(/(<=|>=|<|>|=|\^|~>|~)\s+/g, '$1').split(/\s+/);
    let lo = null, loIn = true, hi = null, hiIn = true, empty = false;
    for (const t of toks) {
      const c = comparator(t);
      if (c === undefined) return null;
      if (c.empty) { empty = true; continue; }
      if (c.lo && (!lo || cmpVer(c.lo, lo) > 0 || (cmpVer(c.lo, lo) === 0 && !c.loIn))) { lo = c.lo; loIn = c.loIn; }
      if (c.hi && (!hi || cmpVer(c.hi, hi) < 0 || (cmpVer(c.hi, hi) === 0 && !c.hiIn))) { hi = c.hi; hiIn = c.hiIn; }
    }
    if (empty || (lo && hi && (cmpVer(lo, hi) > 0 || (cmpVer(lo, hi) === 0 && !(loIn && hiIn))))) continue;
    // a range with no lower bound (<2.0.0) admits anything below; otherwise its lowest version must be below w
    if (!lo || cmpVer(lo, target) < 0) any = true;
  }
  return any;
}
// a pin whose lowest version is below 1.9.0: {version: the spec as written, exact: whether it is one version}; `*`, x and
// a range with no bound (>=0.0.0 included) are not pins
const oldPin = (id) => {
  const spec = pinnedSpec(id);
  if (!spec || /^(\*|x|X|>=\s*0(\.0){0,2})$/.test(spec)) return null;
  const below = rangeAdmitsBelow(spec, '1.9.0');
  return below ? { version: spec, exact: /^v?\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(spec) } : null;
};

/**
 * What writing `env` into one client config changes. `text`: the file's content, or null when it does not exist; `create`:
 * add a Leeway entry when the file has none (or create the file). Returns {ok, why?, changed, before, after, entries
 * (the Leeway entries it updates), added (the entry it adds, or null), pinReplaced ({entry, from}[]), skipped (keys not
 * written), kept ({entry, key, value, warn}[]: the env keys an entry already has that setup keeps; `warn` says how one
 * loosens or redirects, keptRisk), envs ({entry: env}: each written entry's env after the change, what its client starts
 * with), tokenKept (entries that keep the bot token they have while setup writes a Telegram chat), oldPins ({entry,
 * version, exact}[]: entries pinned to a version, or a range that admits one, before 1.9.0), unmatched ({entry, why, command}[]: entries named leeway or
 * naming leeway-mcp that setup does not see as Leeway, and leaves alone)}. Only the Leeway
 * entries (matched by the package they run, scan-core.js leewayInfo) are touched; their other env keys, and every other
 * server, are kept, except the keys `drop` names ({entry: [keys]}).
 */
export function planConfigEdit(text, { kind, env = {}, create = false, drop = {} } = {}) {
  const want = Object.fromEntries(Object.entries(env).filter(([k, v]) => typeof v === 'string' && !NEVER_WRITTEN.includes(k) && !PLACEHOLDER_RE.test(v)));
  const skipped = Object.keys(env).filter((k) => !(k in want));
  const key = containerKey(kind);
  let data;
  if (text == null) {
    if (!create) return { ok: false, why: 'the file does not exist', changed: false };
    data = {};
  } else {
    // a UTF-8 byte order mark (Windows editors write one) is not part of the JSON (hands-on review 1.9.0, P3); the file is
    // written back without it
    try { data = JSON.parse(String(text).replace(/^\uFEFF/, '')); } catch { return { ok: false, why: 'it is not plain JSON (comments or trailing commas): Leeway does not rewrite it; add the env block by hand', changed: false }; }
    if (!data || typeof data !== 'object' || Array.isArray(data)) return { ok: false, why: 'its top level is not a JSON object', changed: false };
  }
  const before = text == null ? '' : String(text);
  const box = data[key] && typeof data[key] === 'object' && !Array.isArray(data[key]) ? data[key] : null;
  if (data[key] != null && !box) return { ok: false, why: `"${key}" is not an object`, changed: false };
  const entries = [], oldPins = [];
  const servers = normalizeServers(kind, data);
  for (const s0 of servers) {
    const s = setupView(s0);
    const id = identify(s);
    const info = leewayInfo(s, id);
    if (info?.match === 'package' && !s.url) {
      entries.push(s.name);
      const o = oldPin(id);
      if (o) oldPins.push({ entry: s.name, ...o });
    }
  }
  const unmatched = unmatchedEntries(servers, entries);
  const pinReplaced = [];
  // container entries: what the env block cannot pass is not written there; the plan says where it goes instead
  const container = [];
  for (const name of [...entries]) {
    const c = containerEntry(data[key][name]);
    if (!c) continue;
    const missing = Object.keys(want).filter((k) => !c.passed.has(k) && !c.passed.has(`${k}=${want[k]}`));
    if (!missing.length) continue;
    entries.splice(entries.indexOf(name), 1);
    container.push({ entry: name, envFiles: c.files, keys: missing, why: c.files.length ? `entry "${name}" runs a container with --env-file: add ${missing.map((k) => `${k}=${want[k]}`).join(', ')} to ${c.files.join(' or ')} (the env block of the MCP config does not reach the container), then restart the client` : `entry "${name}" runs a container: the env block does not reach it; pass ${missing.join(', ')} with -e NAME=value in its args (or an --env-file), then restart the client` });
  }
  if (container.length && !entries.length) return { ok: false, why: container.map((c) => c.why).join('; '), changed: false, container, before: text == null ? '' : String(text), after: text == null ? '' : String(text), entries, added: null, pinReplaced, skipped, unmatched };
  let added = null;
  const out = JSON.parse(JSON.stringify(data));
  const kept = [], envs = {}, tokenKept = [];
  if (!entries.length) {
    if (!create) return { ok: true, changed: false, before, after: before, entries, added, pinReplaced, skipped, kept, envs, tokenKept, oldPins, unmatched, none: true };
    out[key] = out[key] ?? {};
    added = !('leeway' in out[key]) ? 'leeway' : !('leeway-mcp' in out[key]) ? 'leeway-mcp' : `leeway-${Date.now()}`;
    out[key][added] = serverEntry(kind, want);
    envs[added] = { ...want };
  } else {
    for (const name of entries) {
      const e = out[key][name];
      const cur = e.env && typeof e.env === 'object' && !Array.isArray(e.env) ? e.env : {};
      if (want.LEEWAY_OWNER_PUBKEY && typeof cur.LEEWAY_OWNER_PUBKEY === 'string' && cur.LEEWAY_OWNER_PUBKEY.trim() && cur.LEEWAY_OWNER_PUBKEY.trim() !== want.LEEWAY_OWNER_PUBKEY) pinReplaced.push({ entry: name, from: cur.LEEWAY_OWNER_PUBKEY.trim() });
      const dropped = new Set(Array.isArray(drop[name]) ? drop[name] : []);
      for (const [k, v] of Object.entries(cur)) if (!(k in want)) kept.push({ entry: name, key: k, value: v, warn: keptRisk(k, v, want), ...(dropped.has(k) && { dropped: true }) });
      e.env = { ...cur, ...want };
      for (const k of dropped) if (!(k in want)) delete e.env[k];
      // the bot token the entry has stays next to the chat id setup writes (a token is never written): it may be another
      // bot's (hands-on review of the release head, P4-2)
      if (want.LEEWAY_TELEGRAM_CHAT_ID && typeof e.env.LEEWAY_TELEGRAM_BOT_TOKEN === 'string' && e.env.LEEWAY_TELEGRAM_BOT_TOKEN.trim() && !PLACEHOLDER_RE.test(e.env.LEEWAY_TELEGRAM_BOT_TOKEN)) tokenKept.push(name);
      envs[name] = { ...e.env };
    }
  }
  const indent = detectIndent(before);
  const after = JSON.stringify(out, null, indent) + (before === '' || before.endsWith('\n') ? '\n' : '');
  return { ok: true, changed: after !== before, before, after, entries, added, pinReplaced, skipped, kept, envs, tokenKept, oldPins, unmatched, ...(container.length && { container }) };
}

/**
 * The owner key pins the Leeway entries of the client configs `targets` carry (read only): {client, file, entry, pin}[],
 * one per Leeway entry (`pin`: its LEEWAY_OWNER_PUBKEY, or null). What `setup` wrote is what a client starts Leeway with, while a shell's
 * own environment usually has no pin (hands-on review 1.9.0 pre-final, P3-2); `setup` defaults its "Pin it?" question
 * from it (P2-1). A file that is missing or not plain JSON pins nothing here.
 */
export function clientPins(targets = setupTargets(), readFile = readText) {
  const found = [];
  for (const t of targets) {
    let text;
    try { text = readFile(t.path); } catch { continue; }
    if (text == null) continue;
    const p = planConfigEdit(text, { kind: t.kind, env: {} });
    if (!p.ok) continue;
    for (const [entry, e] of Object.entries(p.envs ?? {})) {
      const pin = typeof e?.LEEWAY_OWNER_PUBKEY === 'string' ? e.LEEWAY_OWNER_PUBKEY.trim() : '';
      found.push({ client: t.client, file: t.path, entry, pin: pin || null });
    }
  }
  return found;
}

/**
 * The Leeway entries `claude mcp add` wrote into ~/.claude.json (user scope: top-level mcpServers; local scope:
 * projects.<dir>.mcpServers), read only: {client, file, entry, scope ('user' | 'local'), project, env, pin}[]. Setup never
 * writes that file (it also holds Claude Code's history), so an entry there keeps whatever env it was added with: the
 * README's `claude mcp add` line has no pin (DX walkthrough 1.10). A file that is missing, too large or not JSON has none.
 */
export function claudeCodeEntries({ platform = process.platform, home = os.homedir(), env = process.env, readFile = null } = {}) {
  const found = [];
  const files = [...new Set(clientLocations({ platform, home, env }).configs.filter((c) => c.kind === 'claude-json').map((c) => c.path))];
  for (const f of files) {
    let text;
    try {
      if (readFile) text = readFile(f);
      else { const st = fs.statSync(f); if (!st.isFile() || st.size > MAX_CLAUDE_JSON_BYTES) continue; text = fs.readFileSync(f, 'utf8'); }
    } catch { continue; }
    if (text == null) continue;
    let data;
    try { data = JSON.parse(String(text).replace(/^\uFEFF/, '')); } catch { continue; }
    for (const s0 of normalizeServers('claude-json', data)) {
      const s = setupView(s0);
      const id = identify(s);
      if (leewayInfo(s, id)?.match !== 'package' || s.url) continue;
      const e = s0.env && typeof s0.env === 'object' ? Object.fromEntries(Object.entries(s0.env).filter(([, v]) => typeof v === 'string')) : {};
      const local = String(s0.scope ?? '').startsWith('local: ');
      found.push({ client: 'Claude Code', file: f, entry: s0.name, scope: local ? 'local' : 'user', project: local ? String(s0.scope).slice(7) : null, env: e, pin: typeof e.LEEWAY_OWNER_PUBKEY === 'string' && e.LEEWAY_OWNER_PUBKEY.trim() ? e.LEEWAY_OWNER_PUBKEY.trim() : null });
    }
  }
  return found;
}
/** What setup says about a ~/.claude.json Leeway entry that does not carry the pin `pin` (or null when it does). */
export function claudeCodeEntryAdvice(x, pin) {
  if (!pin || x.pin === pin) return null;
  const rm = `claude mcp remove ${q(x.entry).replace(/^"(.*)"$/, '$1')} -s ${x.scope}`;
  return `WARNING: Claude Code · ${x.file}: the entry ${q(x.entry)} (${x.scope === 'local' ? `local scope, project ${x.project}` : 'user scope'}, added with \`claude mcp add\`) runs leeway-mcp ${x.pin ? 'pinning ANOTHER owner key' : 'without the owner key pin'}, and setup does not write that file. Claude Code starts that entry, not .mcp.json, for ${x.scope === 'local' ? 'that project' : 'every project without its own entry'}. Replace it: ${x.scope === 'local' ? `in ${x.project}, ` : ''}\`${rm}\`, then run the \`claude mcp add\` line above (it carries the pin and your settings).`;
}

/** A short line diff (the changed block with `context` lines around it): `- ` removed, `+ ` added, `  ` kept. */
export function lineDiff(before, after, context = 2) {
  const a = String(before).split('\n'), b = String(after).split('\n');
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  if (p === a.length && p === b.length) return [];
  const out = [];
  for (let i = Math.max(0, p - context); i < p; i++) out.push(`  ${a[i]}`);
  for (let i = p; i < a.length - s; i++) out.push(`- ${a[i]}`);
  for (let i = p; i < b.length - s; i++) out.push(`+ ${b[i]}`);
  for (let i = b.length - s; i < Math.min(b.length, b.length - s + context); i++) out.push(`  ${b[i]}`);
  return out;
}

/**
 * Writes `text` to `file` after copying the current file to <file>.leeway-backup-<time> (when it exists): a temporary
 * file in the same folder, then a rename. Returns the backup path (or null for a new file).
 */
export function writeWithBackup(file, text, { now = Date.now() } = {}) {
  let backup = null, mode;
  // a unique backup name: two writes in the same millisecond (or a backup left from before) get a counter, never an
  // EEXIST (hands-on review 1.9.0, P3)
  try {
    const st = fs.statSync(file); mode = st.mode & 0o777;
    const stem = `${file}.leeway-backup-${new Date(now).toISOString().replace(/[:.]/g, '-')}`;
    for (let i = 0; ; i++) {
      const name = i ? `${stem}-${i}` : stem;
      try { fs.copyFileSync(file, name, fs.constants.COPYFILE_EXCL); backup = name; break; } catch (e) { if (e.code !== 'EEXIST' || i >= 99) throw e; }
    }
  } catch (e) { if (e.code !== 'ENOENT') throw e; }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.leeway-tmp-${process.pid}`;
  fs.writeFileSync(tmp, text, { mode: mode ?? 0o600 });
  fs.renameSync(tmp, file);
  return backup;
}

// a client counts as installed (and a missing user config may be created) when the folder its config lives in exists
const folderExists = (f) => { try { return fs.statSync(path.dirname(f)).isDirectory(); } catch { return false; } };
const readText = (f) => { try { return fs.readFileSync(f, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } };
const fpShort = (k) => { try { return k ? `${k.slice(0, 12)}…` : ''; } catch { return ''; } };

/**
 * Runs `setup`. Everything that touches the terminal, the disk or another process is injected (tests run it in a scratch
 * folder with scripted answers):
 *   ask(question, def), askSecret(question), out(line)          the terminal
 *   wizard(io) -> runWizard result                                init.js runWizard with the owner key step (ownerKeyAlways)
 *   targets: setupTargets() result                                the client configs to look at
 *   readFile(f), writeFile(f, text) -> backup|null, canCreate(f)  the config files
 *   ownerState() -> {anchored, mode, key}|null                    the owner state as anchored now (read only)
 *   doctor(env) -> Promise<{code, text}>                          `doctor` with one written entry's env
 *   isolation() -> {container, separateUser}                      console.js isolationSignals
 * Returns {wizard, written: [{file, backup}], skipped: [{file, why}], doctor (the first run), doctors, problems} (problems:
 * why setup is not done; setupMain exits 1 when there is one).
 */
export async function runSetup(io) {
  const { ask, out, targets = [], readFile = readText, writeFile = writeWithBackup, canCreate = folderExists } = io;
  const yes = async (q, def = false) => {
    for (let i = 0; i < 5; i++) {
      const a = String(await ask(`${q} [y/n] (${def ? 'y' : 'n'}): `, def ? 'y' : 'n')).trim().toLowerCase() || (def ? 'y' : 'n');
      if (a === 'y' || a === 'n') return a === 'y';
      out('  choose y or n');
    }
    return false;
  };
  out('Leeway owner-first setup. Run this yourself, in your own terminal, before an AI agent gets a shell on this machine:');
  out('whoever creates the owner key first is the owner. It creates the owner key, writes its pin (LEEWAY_OWNER_PUBKEY) into');
  out('your MCP client configs (you see a diff and answer for each file; a backup is kept), then runs `doctor`.');
  const st = typeof io.ownerState === 'function' ? io.ownerState() : null;
  if (st?.anchored && st.mode !== 'key') {
    out('');
    out('NOTE: Leeway already ran on this machine without an owner key (the owner state is anchored without one). A key you');
    out('create now is adopted at the next server start as UNCONFIRMED, on probation: it can approve and tighten, but it cannot');
    out('loosen limits, chains, large grants or the micro daily cap. Only a Telegram owner chat that was anchored BEFORE the key');
    out('appears can confirm it (a chat paired now or later cannot: whoever holds the key could have paired it). Otherwise it');
    out('stays on probation until you run setup on a fresh state folder (nothing anchored yet), or declare LEEWAY_OWNER=self');
    out('(the agent may be the owner: labelled self-declared everywhere). See docs/AGENT_PROOF.md.');
  } else if (st?.anchored && st.mode === 'key') out(`\nAn owner key is anchored already (${fpShort(st.key)}): the wizard shows its fingerprint to compare.`);
  out('');
  const w = await io.wizard();
  if (!w?.written) { out('\nsetup stopped: the wizard wrote nothing, so no client config is changed.'); return { wizard: w, written: [], skipped: [], doctor: null, problems: ['setup stopped before it wrote anything'] }; }
  const env = { ...(w.clientEnv ?? {}) };
  if (!env.LEEWAY_OWNER_PUBKEY) out('\nWARNING: no owner key is pinned (none was created or confirmed above). The client configs get your other settings; until an owner key is pinned, whoever creates one first is the owner. Run `npx -y leeway-mcp setup` again once you have one.');
  out('\nMCP client configs:');
  const written = [], skipped = [], docTargets = [], pinnedAlready = [];
  // Enter all the way through pins the key (hands-on review 1.9.0 final, C): while no client config carries the pin this
  // run writes, the first one that can take it defaults to y. A file that pins another key, or has an entry that only
  // looks like Leeway, still defaults to n, and so does every write after the pin is in one.
  const pinPending = () => Boolean(env.LEEWAY_OWNER_PUBKEY) && !pinnedAlready.length && !docTargets.some((d) => d.env?.LEEWAY_OWNER_PUBKEY === env.LEEWAY_OWNER_PUBKEY);
  const list = targets.length ? targets : [];
  for (const t of list) {
    const text = readFile(t.path);
    const create = text == null ? (t.scope === 'user' && canCreate(t.path)) : true;
    if (text == null && !create) { skipped.push({ file: t.path, why: 'not found' }); continue; }
    const plan = planConfigEdit(text, { kind: t.kind, env, create: false });
    let p = plan, adding = false;
    // entries that look like Leeway but are not seen as it: never changed or checked here, so named first (P4-4, F5)
    const um = plan.unmatched ?? [];
    if (um.length) {
      out(`\n  ${t.client} · ${t.path}:`);
      for (const u of um) out(`    WARNING: the entry ${q(u.entry)} (runs ${q(u.command)}) is not changed or checked by this setup: ${u.why}. If it is your Leeway server, replace its command with \`npx -y leeway-mcp\` and run setup again, or add these settings to its env yourself; if you did not add it, something else did (an agent, or a repository you cloned): see docs/AGENT_PROOF.md.`);
    }
    if (plan.ok && plan.none) {
      const also = um.length ? `; ${um.map((u) => q(u.entry)).join(', ')} ${um.length > 1 ? 'are' : 'is'} only ${um.some((u) => /named leeway/.test(u.why)) ? 'named like Leeway' : 'mentioning leeway-mcp'} (see the WARNING above) and ${um.length > 1 ? 'stay' : 'stays'} as ${um.length > 1 ? 'they are' : 'it is'}` : '';
      if (!await yes(`${t.client} (${t.path}) has no server that runs leeway-mcp${text == null ? ' (the file does not exist yet)' : ''}${also}. Add ${um.length ? 'a second' : 'one'}, with these settings?`, pinPending() && !um.length)) { skipped.push({ file: t.path, why: 'no Leeway entry; not added' }); continue; }
      adding = true;
      p = planConfigEdit(text, { kind: t.kind, env, create: true });
    } else if (text == null) {
      if (!await yes(`${t.client}: ${t.path} does not exist. Create it with a Leeway server?`, pinPending() && !um.length)) { skipped.push({ file: t.path, why: 'not created' }); continue; }
      adding = true;
      p = planConfigEdit(null, { kind: t.kind, env, create: true });
    }
    if (!p.ok) { out(`  ${t.client} · ${t.path}: not written: ${p.why}.`); skipped.push({ file: t.path, why: p.why }); continue; }
    // the settings an existing entry keeps that loosen or redirect what the person sets up (hands-on review 1.9.0 release,
    // P2-1): each one is named in a WARNING and kept only when the person answers yes; the default removes it
    const risky = (p.kept ?? []).filter((k) => k.warn);
    const drop = {};
    if (risky.length) {
      out(`\n  ${t.client} · ${t.path}: the Leeway entry already has settings that loosen or redirect what you set up here:`);
      for (const k of risky) out(`    WARNING: "${k.entry}" has ${k.key}=${shownValue(k.key, k.value)}: ${k.warn}.`);
      out('    If you did not set one of these yourself, something else did (an agent, or a repository you cloned): see docs/AGENT_PROOF.md. Each one is removed unless you keep it.');
      for (const k of risky) if (!await yes(`    Keep ${k.key} in "${k.entry}"? Answer y only if you set it yourself.`, false)) (drop[k.entry] ??= []).push(k.key);
    }
    // LEEWAY_EXECUTION=off kept from a read-only install (the one-click configs carry it) next to a profile that can sign
    // (DX walkthrough 1.10, F1): the agent sees x402_pay and every payment is refused, while doctor in a shell says
    // "execution base-sepolia". Removing it turns signing on, so the person answers; the default is yes only when every
    // chain they chose is a testnet. Once Leeway has started on this state folder, the change is held as any loosening
    for (const k of execOffKept(p.kept, env)) {
      const chains = String(env.LEEWAY_EXECUTION_CHAINS ?? 'base-sepolia');
      out(`\n  ${t.client} · ${t.path}: "${k.entry}" has LEEWAY_EXECUTION=${shownValue(k.key, k.value)} (a read-only install sets it). With the ${env.LEEWAY_PROFILE} profile you chose, the agent sees its signing tools, but nothing can sign: every payment would be refused ("execution is turned off").`);
      if (st?.anchored) out('    Leeway has already started on this state folder: turning execution on is held until you confirm it with your owner key (`leeway-mcp owner-key changes`, then `leeway-mcp owner-key confirm <id>`).');
      if (await yes(`    Remove LEEWAY_EXECUTION=${shownValue(k.key, k.value)} from "${k.entry}", so the agent can sign on ${chains}?`, testnetOnly(chains))) (drop[k.entry] ??= []).push(k.key);
      else out(`    Kept: nothing can sign through "${k.entry}" (a read-only setup with the ${env.LEEWAY_PROFILE} tools listed). Remove it yourself when you want the agent to pay.`);
    }
    if (Object.keys(drop).length) p = planConfigEdit(text, { kind: t.kind, env, create: adding, drop });
    if (!p.changed) {
      out(`  ${t.client} · ${t.path}: already has these settings.`);
      skipped.push({ file: t.path, why: 'up to date' });
      // a file that already has these settings has the pin too: a rerun after the key was pinned is not "NOT pinned" (C)
      if (env.LEEWAY_OWNER_PUBKEY) pinnedAlready.push({ file: t.path });
      continue;
    }
    out(`\n  ${t.client} · ${t.path}${p.added ? ` (adds the server "${p.added}")` : ` (updates ${p.entries.map((x) => `"${x}"`).join(', ')})`}:`);
    for (const l of lineDiff(p.before, p.after)) out(`    ${maskLine(l)}`);
    // the whole env block each entry gets: the diff's context lines do not show the keys it keeps (P2-1)
    for (const [name, e] of Object.entries(p.envs ?? {})) {
      out(`  The env block of "${name}" after this change (what the client starts Leeway with; secrets masked):`);
      for (const [k, v] of Object.entries(e)) out(`    ${k}=${shownValue(k, v)}${k in env ? '' : '   (kept: it was there before)'}`);
    }
    for (const c of p.container ?? []) out(`  NOTE: ${c.why}.`);
    for (const r of p.pinReplaced) out(`  WARNING: "${r.entry}" pins another owner key now (${fpShort(r.from)}). If you did not pin that one yourself, something else did (the agent?): see docs/AGENT_PROOF.md.`);
    for (const o of p.oldPins ?? []) out(`  NOTE: "${o.entry}" runs leeway-mcp@${o.version}, ${o.exact ? 'a version before 1.9.0' : 'a range that can start a version before 1.9.0 (npx runs a version already in its cache when it satisfies the range)'}: it has no probation and no owner trust labels, and the doctor below is ${VERSION ? `leeway-mcp ${VERSION}` : 'this version'}, not that version. To run what this setup checks, change the pin to leeway-mcp${VERSION ? `@${VERSION}` : ''} (or remove it).`);
    // the bot token (a secret) is never written: an entry without one starts with no Telegram owner chat, whatever the
    // wizard's chat id (hands-on review of the release head, P4-1)
    const chat = Boolean(env.LEEWAY_TELEGRAM_CHAT_ID);
    const notWritten = p.skipped.filter((k) => !(chat && k === 'LEEWAY_TELEGRAM_BOT_TOKEN'));
    if (notWritten.length) out(`  Not written (secrets and placeholders are never written): ${notWritten.join(', ')}. Add ${notWritten.length > 1 ? 'them' : 'it'} to the env block yourself.`);
    for (const name of p.tokenKept ?? []) out(`  NOTE: "${name}" keeps the LEEWAY_TELEGRAM_BOT_TOKEN it already has (setup never writes or shows a token): if the bot you set up in the wizard is another bot, replace that token with the new bot's.`);
    const noToken = chat ? Object.keys(p.envs ?? {}).filter((n) => !(p.tokenKept ?? []).includes(n)) : [];
    if (noToken.length) out(`  Telegram: the bot token is never written. Add LEEWAY_TELEGRAM_BOT_TOKEN to the env block of ${noToken.map((n) => `"${n}"`).join(', ')} yourself before the client first starts Leeway: a first start without it anchors no Telegram owner chat, and the token added later is held as an owner change until you confirm it.`);
    if (!await yes(`  Write this change to ${t.path}? A backup is kept next to it.`, pinPending() && !um.length && !(p.pinReplaced ?? []).length)) { skipped.push({ file: t.path, why: 'declined' }); continue; }
    try {
      const backup = writeFile(t.path, p.after);
      written.push({ file: t.path, backup });
      out(`  ✓ written${backup ? ` (backup: ${backup})` : ''}`);
      for (const [entry, e] of Object.entries(p.envs ?? {})) docTargets.push({ file: t.path, entry, env: e, pin: (p.oldPins ?? []).find((o) => o.entry === entry)?.version ?? null });
    } catch (e) { out(`  ✕ not written: ${e.message}`); skipped.push({ file: t.path, why: e.message }); }
  }
  if (!written.length) out('  No client config was written. Add the settings from the snippets above to your client config by hand.');
  // entries `claude mcp add` wrote (~/.claude.json, never written here): named when they do not carry this pin
  let ccWarned = false;
  try { for (const x of (typeof io.claudeCode === 'function' ? io.claudeCode() : [])) { const w = claudeCodeEntryAdvice(x, env.LEEWAY_OWNER_PUBKEY); if (w) { out(`\n  ${w}`); ccWarned = true; } } } catch { /* unreadable: nothing to say */ }
  out(`${ccWarned ? '\n' : ''}  Claude Code user scope (~/.claude.json) is not written here: use the \`claude mcp add\` line above, or a project .mcp.json.`);
  if (written.length) out('  Restart those clients so the server starts with the new settings.');
  // doctor with each written entry's own env, as its client starts Leeway (P2-1): not the wizard's settings, which leave
  // out what an entry kept and carry the bot token placeholder (P4-1: doctor said "Telegram owner chat on" for a config
  // written without a token). Entries with the same env share one run
  let doc = null, docFailed = false;
  const doctors = [];
  if (typeof io.doctor === 'function') {
    const runs = [];
    const canon = (e) => JSON.stringify(Object.entries(e).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    for (const d of docTargets) { const k = canon(d.env); const r = runs.find((x) => x.k === k); if (r) r.who.push(d); else runs.push({ k, env: d.env, who: [d] }); }
    if (!runs.length) runs.push({ env: Object.fromEntries(Object.entries(env).filter(([k, v]) => !NEVER_WRITTEN.includes(k) && !PLACEHOLDER_RE.test(String(v)))), who: [] });
    for (const r of runs) {
      out(r.who.length
        ? `\nleeway-mcp doctor, with the env of ${r.who.map((d) => `"${d.entry}" in ${d.file}`).join(' and ')} (what ${r.who.length > 1 ? 'those clients start' : 'that client starts'} Leeway with):`
        : '\nleeway-mcp doctor, with the settings of the snippets above (no client config was written; the secrets they leave out are not set):');
      for (const d of r.who.filter((x) => x.pin)) out(`  NOTE: "${d.entry}" runs leeway-mcp@${d.pin}; this doctor is ${VERSION ? `leeway-mcp ${VERSION}` : 'this version'}.`);
      try { const x = await io.doctor(r.env); doctors.push(x); for (const l of String(x.text ?? '').trimEnd().split('\n')) out(`  ${l}`); } catch (e) { docFailed = true; out(`  doctor could not run: ${e.message}`); }
    }
    doc = doctors[0] ?? null;
  }
  const iso = typeof io.isolation === 'function' ? io.isolation() : null;
  // the pin is in no client config this run wrote (declined, none found, or not writable): never "pinned" (P2-1)
  const pinnedIn = env.LEEWAY_OWNER_PUBKEY ? [...docTargets.filter((d) => d.env?.LEEWAY_OWNER_PUBKEY === env.LEEWAY_OWNER_PUBKEY), ...pinnedAlready] : [];
  const keyNotPinned = Boolean(env.LEEWAY_OWNER_PUBKEY) && !pinnedIn.length;
  // a rerun pins the key only when a client config was offered and turned down (final review 1.9.0, N3): with no client
  // config found or writable, the way out is the pin added by hand
  const rerunHelps = skipped.some((x) => x.why === 'declined' || x.why === 'not created' || x.why === 'no Leeway entry; not added');
  out('');
  if (iso?.container || iso?.separateUser) out(`Lock or diary: Leeway runs ${iso.container ? `in a container (${iso.container})` : 'as a separate OS user'}. With the owner key above and the agent unable to reach this ${iso.container ? 'container or the Docker daemon' : 'user'}, the limits are a lock.`);
  else out('Lock or diary: Leeway runs as your OS user. The owner key stops forged approvals, but an agent with a shell as your user can read the wallet key or rewrite Leeway\'s files: for real money, isolate Leeway (docs/ISOLATION.md). Until then the limits are a lock against an agent without a shell, and an honest record (a diary) against one with it.');
  if (keyNotPinned) {
    out('');
    out(`WARNING: the owner key exists${w.ownerKeyCreated ? ` (${w.ownerKeyCreated})` : ''} but it is NOT pinned: no client config was written with its pin. Until it is pinned, anything running as your OS user could replace the key file and be trusted as the owner.`);
    if (rerunHelps) {
      out('Next, in your own terminal: run `npx -y leeway-mcp setup` again and answer y to "Overwrite it when done?" (your current settings are the defaults), y to pin the key it shows (compare the fingerprint first), and y to write a client config;');
      out(`or add LEEWAY_OWNER_PUBKEY=${env.LEEWAY_OWNER_PUBKEY} to the env block of your Leeway entry yourself, then restart the client.`);
    } else {
      out(`Next: add LEEWAY_OWNER_PUBKEY=${env.LEEWAY_OWNER_PUBKEY} to the env block of your Leeway entry yourself (for Claude Code, the \`claude mcp add\` line above with \`-e LEEWAY_OWNER_PUBKEY=…\`), then restart the client.`);
      out('Setup found no MCP client config it could write, so running it again does not pin the key until a supported client (Claude Desktop, a project .mcp.json, Cursor, VS Code) is installed.');
    }
  } else if (pinnedIn.length) out(`\nThe owner key is pinned (LEEWAY_OWNER_PUBKEY) in ${[...new Set(pinnedIn.map((d) => d.file))].join(' and ')}. A \`leeway-mcp doctor\` run in a shell reads those files when its own environment has no pin.`);
  // the exit code (hands-on review 1.9.0, P4-5): setup is done only when the owner key is pinned and its own doctor found
  // no problem; a script or a person who checks $? must not read "success" over a WARNING or a ✗
  const problems = [];
  if (!env.LEEWAY_OWNER_PUBKEY) problems.push('no owner key is pinned');
  else if (keyNotPinned) problems.push('the owner key is not pinned in any client config');
  const docBad = doctors.filter((x) => x?.code !== 0).length;
  if (docBad) problems.push(`doctor found ${docBad > 1 ? 'problems' : 'a problem'} (the ✗ rows above)`);
  if (docFailed) problems.push('doctor could not run');
  if (problems.length) out(`\nsetup is not done: ${problems.join('; ')}. It exits with 1; ${keyNotPinned && !rerunHelps && problems.length === 1 ? 'add the pin by hand as named above, then run `leeway-mcp doctor`' : 'fix what is named above, then run `npx -y leeway-mcp setup` again'}.`);
  return { wizard: w, written, skipped, doctor: doc, doctors, pinned: !keyNotPinned && pinnedIn.length > 0, problems };
}

/**
 * The default answer to setup's "Pin it?" for an owner key that is configured already (P2-1): yes, unless the
 * environment, a client config or the anchored owner state names another key (then the key file may have been replaced,
 * and the person compares first). `pk`: the key file's base64 public key.
 */
export function pinDefaultFor(pk, { envPin = null, clientPins = [], anchoredKey = null } = {}) {
  const k = String(pk ?? '').trim();
  if (!k) return false;
  const others = [envPin, anchoredKey, ...clientPins.map((c) => c.pin)].map((x) => String(x ?? '').trim()).filter((x) => x && x !== k);
  return others.length === 0;
}

const OFF_RE = /^(off|false|0|no)$/i;
/**
 * The LEEWAY_EXECUTION=off entries `kept` holds (planConfigEdit's kept list) that contradict the wizard's `env`: a
 * profile that can sign (payments, full) with execution not turned off there. Setup asks before removing each one.
 */
export function execOffKept(kept = [], env = {}) {
  if (!/^(payments|full)$/i.test(String(env.LEEWAY_PROFILE ?? '').trim()) || OFF_RE.test(String(env.LEEWAY_EXECUTION ?? '').trim())) return [];
  return (kept ?? []).filter((k) => String(k.key).toUpperCase() === 'LEEWAY_EXECUTION' && OFF_RE.test(String(k.value ?? '').trim()) && !k.dropped);
}
/** True when every chain in the comma list `chains` is a known testnet (an unknown name counts as not one). */
export function testnetOnly(chains) {
  const names = String(chains ?? '').split(',').map((c) => c.trim()).filter(Boolean);
  return names.length > 0 && names.every((c) => CHAINS[c]?.testnet === true);
}

/**
 * `leeway-mcp doctor --client <file> [--entry <name>]` (DX walkthrough 1.10, F5): doctor with the env block of the Leeway
 * entry in that MCP client config, as the client starts Leeway; this shell's LEEWAY_* variables are left out. The file is
 * read, never written. Resolves to doctor's exit code (1 when the file or the entry cannot be used).
 */
export async function doctorForClient(file, entryName = null, { out = (s) => process.stdout.write(`${s}\n`), err = (s) => process.stderr.write(`${s}\n`) } = {}) {
  const f = path.resolve(String(file ?? ''));
  const text = readText(f);
  if (text == null) { err(`leeway-mcp doctor --client: ${f} does not exist. Give the MCP client config that starts Leeway (a project .mcp.json, .cursor/mcp.json, .vscode/mcp.json, claude_desktop_config.json)`); return 1; }
  let data;
  try { data = JSON.parse(String(text).replace(/^\uFEFF/, '')); } catch { err(`leeway-mcp doctor --client: ${f} is not plain JSON (comments or trailing commas): doctor cannot read its env block`); return 1; }
  const kind = data && typeof data === 'object' && !Array.isArray(data) && data.servers && !data.mcpServers ? 'vscode-servers' : 'mcpServers';
  const p = planConfigEdit(text, { kind, env: {} });
  if (!p.ok) { err(`leeway-mcp doctor --client: ${f}: ${p.why}`); return 1; }
  const names = Object.keys(p.envs ?? {});
  if (!names.length) { err(`leeway-mcp doctor --client: ${f} has no server that runs leeway-mcp${(p.unmatched ?? []).length ? ` (${p.unmatched.map((u) => q(u.entry)).join(', ')} only ${p.unmatched.length > 1 ? 'look' : 'looks'} like one: ${p.unmatched[0].why})` : ''}`); return 1; }
  const name = entryName ?? (names.length === 1 ? names[0] : null);
  if (!name || !names.includes(name)) { err(`leeway-mcp doctor --client: ${f} has ${names.length > 1 ? `${names.length} Leeway entries` : 'one Leeway entry'} (${names.map(q).join(', ')})${entryName ? `, not ${q(entryName)}` : ''}: name one with --entry <name>`); return 1; }
  const env = Object.fromEntries(Object.entries(p.envs[name] ?? {}).filter(([, v]) => typeof v === 'string'));
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('LEEWAY_')));
  out(`leeway-mcp doctor with the env of ${q(name)} in ${f} (what that client starts Leeway with; this shell's LEEWAY_* variables left out):`);
  const self = path.join(path.dirname(fileURLToPath(import.meta.url)), 'index.js');
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [self, 'doctor'], { env: { ...base, ...env }, stdio: 'inherit' });
    child.on('error', (e) => { err(`leeway-mcp doctor --client: ${e.message}`); resolve(1); });
    child.on('close', (code) => resolve(code ?? 1));
  });
}

/** Terminal entry point for `leeway-mcp setup`. Resolves to the exit code. */
export async function setupMain({ stdin = process.stdin, stdout = process.stdout, argv = process.argv.slice(3) } = {}) {
  if (!stdin.isTTY || !stdout.isTTY) { console.error(NO_TTY_TEXT.join('\n')); return 1; }
  const projIx = argv.indexOf('--project');
  const project = projIx >= 0 && argv[projIx + 1] ? path.resolve(argv[projIx + 1]) : process.cwd();
  const { runWizard, sessionStarter } = await import('./init.js');
  const { configFilePath, DEFAULT_CONFIG_FILE } = await import('./configfile.js');
  const { promptPassphrase, initOwnerKeyInteractive, ownerKeyConfigured, ownerPublicKeyB64, ownerKeySource, unlockOwnerKey, ownerProofRequired } = await import('./owner.js');
  const P = await import('./policy.js');
  const { isolationSignals } = await import('./console.js');
  const ask = (q) => new Promise((resolve) => {
    const rl = readline.createInterface({ input: stdin, output: stdout, terminal: true });
    rl.question(q, (a) => { rl.close(); resolve(a); });
  });
  const out = (s) => stdout.write(`${s}\n`);
  // the owner state as anchored now (read only: setup never anchors or records anything itself)
  let anchored = null;
  try {
    const OS = await import('./ownerstate.js');
    const f = OS.fold(OS.readRecords().records);
    if (f.accepted) anchored = { anchored: true, mode: f.accepted.owner.mode, key: f.accepted.owner.key ?? null };
  } catch { /* unreadable: doctor says so */ }
  const targets = setupTargets({ project });
  const startSession = sessionStarter({ ownerKeyConfigured, unlockOwnerKey, promptPassphrase, createSession: P.createSession });
  const self = path.join(path.dirname(fileURLToPath(import.meta.url)), 'index.js');
  const doctor = (env) => new Promise((resolve) => {
    const child = spawn(process.execPath, [self, 'doctor'], { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let text = '';
    child.stdout.on('data', (b) => { text += b; });
    child.stderr.on('data', (b) => { text += b; });
    child.on('close', (code) => resolve({ code, text }));
  });
  try {
    const r = await runSetup({
      ask, out, targets, ownerState: () => anchored, doctor, isolation: () => isolationSignals(), claudeCode: () => claudeCodeEntries(),
      wizard: () => runWizard({
        ask, askSecret: (q) => promptPassphrase(q), out, file: configFilePath() || DEFAULT_CONFIG_FILE,
        ownerKey: { configured: ownerKeyConfigured, publicKey: ownerPublicKeyB64, source: ownerKeySource, init: () => initOwnerKeyInteractive(), pinDefault: (pk) => pinDefaultFor(pk, { envPin: process.env.LEEWAY_OWNER_PUBKEY, clientPins: (() => { try { return clientPins(targets); } catch { return []; } })(), anchoredKey: anchored?.mode === 'key' ? anchored.key : null }) },
        ownerKeyAlways: true, fromSetup: true,
        interactive: true, startSession, ownerProofRequired, limits: { sessionMaxHours: P.policy.sessionMaxHours, maxUsd: Math.min(P.policy.grantMaxUsd, P.policy.hardCapUsd), grantMaxUsdSetting: process.env.LEEWAY_GRANT_MAX_USD ?? null },
      }),
    });
    return r?.problems?.length ? 1 : 0;
  } catch (e) { console.error(e.message); return 1; } finally { stdin.pause?.(); stdin.unref?.(); }
}
