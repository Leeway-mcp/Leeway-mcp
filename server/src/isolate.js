// `leeway-mcp isolate`: one command that moves the Leeway server out of the agent's reach (docs/ISOLATE.md).
//
//   --mode docker (default)  a hardened Docker container (the deploy/docker compose settings), state in a named volume
//   --mode user (Linux)      its own OS user `leeway` under systemd (the deploy/systemd unit), state in /var/lib/leeway
//
// It prints every file (with its sha256), every command and the client change before it runs anything (--dry-run stops
// there and changes nothing), starts the server in HTTP mode with a generated agent token, waits for its /health, and only
// then rewrites one MCP client's entry from stdio to the HTTP URL, after backing the client config up. `isolate --undo`
// puts the old entry back and stops the isolated server (its data stays). The record ~/.leeway-mcp/isolate.json is what
// `doctor` reads for its isolation row (isolateDoctorCheck).
//
// The client config is a file the agent can edit (that is why isolate exists), so nothing from it is trusted (red team
// R1, section C): its entry name must match NAME_RE and is never written into a generated file; from the old entry's env
// only settings that tighten the defaults are carried, and the owner's trust anchors (owner key pin, Telegram bot and
// chat) only when they match the owner state the stdio server anchored, shown in full, and with --carry-owner. What the
// server runs is generated in memory: in docker mode the compose file is piped to `docker compose -f -`, in user mode
// each file is piped to root (`tee`) and its sha256 checked before the service starts; nothing root or Docker uses is
// read back from a folder the agent can write. Every printed line has its control characters removed.
//
// What it never does: print a token in full (only its first 4 characters and length), copy or move a wallet key, touch
// the old ~/.leeway-mcp state, change any other client entry, or enforce isolation for real-money execution (that is an
// owner decision; docs/ISOLATE.md). Every outside effect goes through injected functions (run, fetch, confirm, owner
// state, fs paths), so test/isolate.js and test/redteam-isolate-r1.js check the plan without Docker, systemd or a real
// client config.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { clientLocations } from './scan-core.js';

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const VERSION = (() => { try { return JSON.parse(fs.readFileSync(path.join(PKG_ROOT, 'package.json'), 'utf8')).version; } catch { return '0.0.0'; } })();
export const DEFAULT_PORT = 3333;
export const COMPOSE_PROJECT = 'leeway-isolate';
export const OWNER_KEY_DIR = '/etc/leeway-owner';
const GUIDE = 'docs/ISOLATE.md (https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/ISOLATE.md)';

/** The record `doctor` reads: always in the home state folder, whatever --dir says. */
export const recordFile = (home = os.homedir()) => path.join(home, '.leeway-mcp', 'isolate.json');
export const defaultDir = (home = os.homedir()) => path.join(home, '.leeway-mcp', 'isolate');
/** The owner state the default stdio server anchors (ownerstate.js: <ledger>.owner.jsonl next to ~/.leeway-mcp/ledger.json). */
export const ownerStatePath = (home = os.homedir()) => path.join(home, '.leeway-mcp', 'ledger.owner.jsonl');

/** A token as it may be printed: the first 4 characters and the length, never the rest. */
export const maskToken = (t) => (!t ? '(none)' : `${String(t).slice(0, 4)}… (${String(t).length} chars)`);
export const newToken = (random = crypto.randomBytes) => random(24).toString('hex');
export const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

/* ------------------------------------------------------------------ untrusted text */
// C0 and C1 controls (ESC included), DEL, zero-width and bidi controls: removed from every printed line, so a name or a
// path from the client config can neither hide text (ESC[8m) nor fake a line
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g;
export const printable = (s) => String(s).replace(CONTROL, '');
/** A value from the client config as it may be printed: quoted, controls and newlines escaped, length capped. */
export const quoted = (s, max = 120) => { const j = JSON.stringify(String(s)).replace(CONTROL, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`); return j.length > max ? `${j.slice(0, max)}…"` : j; };
/** The entry names isolate accepts (picked automatically or given with --name): never anything else. */
export const NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const HAS_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/* ------------------------------------------------------------------ clients */
// The clients whose config file can hold a remote (Streamable HTTP) server: where the user-level file is (clientLocations,
// the same table `scan` uses), under which key the servers sit, what an HTTP entry looks like there, and which file names
// --config may name (a project file of the same client).
export const CLIENTS = {
  'claude-code': { label: 'Claude Code', scan: ['Claude Code', 'claude-json'], key: 'mcpServers', files: [['', '.claude.json'], ['', '.mcp.json']], entry: (url, auth) => ({ type: 'http', url, headers: { Authorization: auth } }) },
  cursor: { label: 'Cursor', scan: ['Cursor', 'mcpServers'], key: 'mcpServers', files: [['.cursor', 'mcp.json']], entry: (url, auth) => ({ url, headers: { Authorization: auth } }) },
  vscode: { label: 'VS Code', scan: ['VS Code', 'vscode-servers'], key: 'servers', files: [['.vscode', 'mcp.json'], ['User', 'mcp.json']], entry: (url, auth) => ({ type: 'http', url, headers: { Authorization: auth } }) },
  windsurf: { label: 'Windsurf', scan: ['Windsurf', 'mcpServers'], key: 'mcpServers', files: [['windsurf', 'mcp_config.json'], ['windsurf-next', 'mcp_config.json']], entry: (url, auth) => ({ serverUrl: url, headers: { Authorization: auth } }) },
  'claude-desktop': {
    label: 'Claude Desktop',
    unsupported: 'Claude Desktop reads only stdio servers from claude_desktop_config.json, so isolate cannot point it at the HTTP URL. '
      + 'Run `leeway-mcp isolate` without --client to start the isolated server, then connect a client that speaks Streamable HTTP '
      + '(--client claude-code, cursor, vscode or windsurf), or run Claude Desktop\'s Leeway in the container with `docker run -i` '
      + '(docs/ISOLATION.md section 1c).',
  },
};
const CLIENT_ALIASES = { claude: 'claude-code', code: 'vscode', 'vs-code': 'vscode', 'claude-desktop-app': 'claude-desktop', desktop: 'claude-desktop' };
export const clientId = (name) => { const n = String(name ?? '').trim().toLowerCase(); return CLIENTS[n] ? n : CLIENT_ALIASES[n] ?? null; };

/** The user-level config files of a client that `scan` knows. */
const knownFiles = (id, { platform, home, env }) => { const [client, kind] = CLIENTS[id].scan; return clientLocations({ platform, home, env }).configs.filter((c) => c.client === client && c.kind === kind && c.scope === 'user').map((c) => path.resolve(c.path)); };
/** The user-level config file of a client: the first that exists of the paths `scan` knows, else the first one. */
export function clientFile(id, { platform = process.platform, home = os.homedir(), env = process.env, exists = fs.existsSync } = {}) {
  const files = knownFiles(id, { platform, home, env });
  return files.find((f) => exists(f)) ?? files[0];
}
/** A file isolate may change for client `id`: one of its known user files, or a file with one of its names (--config). */
export function allowedClientFile(id, file, where) {
  if (!CLIENTS[id] || CLIENTS[id].unsupported || typeof file !== 'string' || HAS_CONTROL.test(file) || !path.isAbsolute(file)) return false;
  const f = path.resolve(file);
  if (knownFiles(id, where).some((k) => k.toLowerCase() === f.toLowerCase())) return true;
  return CLIENTS[id].files.some(([parent, base]) => path.basename(f) === base && (!parent || path.basename(path.dirname(f)) === parent));
}

/** How an entry of the client config is printed: its command and arguments quoted, never raw. */
const entryText = (e) => {
  if (!e || typeof e !== 'object') return 'none';
  if (e.command) return `stdio: ${[e.command, ...(Array.isArray(e.args) ? e.args : [])].map((a) => quoted(a, 80)).join(' ')}`;
  return `http: ${quoted(e.url ?? e.serverUrl ?? '?')}`;
};
const looksLikeLeeway = (e) => !!e && typeof e === 'object' && /leeway-mcp|leeway[\\/]server|src[\\/]index\.js/i.test([e.command, ...(Array.isArray(e.args) ? e.args : [])].join(' '));
const entryUrl = (e) => (e && typeof e === 'object' ? e.url ?? e.serverUrl ?? null : null);

/** Reads a client config as strict JSON. A file with comments is refused rather than rewritten without them. */
function readConfig(file) {
  if (!fs.existsSync(file)) return { exists: false, json: {} };
  const text = fs.readFileSync(file, 'utf8');
  if (!text.trim()) return { exists: true, json: {}, text };
  let json;
  try { json = JSON.parse(text); } catch (e) { throw new Error(`${file} is not plain JSON (${e.message}); isolate does not rewrite a file it cannot read exactly (comments, trailing commas). Edit the entry by hand: ${GUIDE}`); }
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new Error(`${file} does not hold a JSON object`);
  return { exists: true, json, text };
}

/** Replaces a file in one step: a new temp file (random name, created exclusively, so no planted file is followed) + rename. */
function writeAtomic(file, text, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let m = mode;
  try { m = fs.statSync(file).mode & 0o777; } catch { /* new file */ }
  const tmp = `${file}.leeway-${crypto.randomBytes(8).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'wx', m);
  try { fs.writeSync(fd, text); } finally { fs.closeSync(fd); }
  fs.renameSync(tmp, file);
}

/* ------------------------------------------------------------------ what is carried from the old entry (C-2) */
// Only settings that tighten the defaults of a fresh server are carried. Everything else in the old entry's env is listed
// as not carried (its value shown unless it is a secret): the owner sets it by hand in leeway.env if they mean it.
const DEFAULTS = { LEEWAY_DAILY_LIMIT_USD: 50, LEEWAY_PER_TX_LIMIT_USD: 25, LEEWAY_HARD_CAP_USD: 500, LEEWAY_MICRO_ALLOWANCE_USD: 1 };
const TIGHTEN = {
  ...Object.fromEntries(Object.entries(DEFAULTS).map(([k, def]) => [k, (v) => (/^\d+(\.\d+)?$/.test(v) && Number(v) <= def ? null : `not at or below the default ($${def}): a higher limit is a loosening`)])),
  LEEWAY_EXECUTION: (v) => (v === 'off' ? null : 'only "off" is carried (it can only turn signing off)'),
  LEEWAY_PROFILE: (v) => (v === 'readonly' ? null : 'only "readonly" is carried (a wider profile is a loosening)'),
  LEEWAY_STRICT_CONTRACT_CALLS: (v) => (['on', 'true', '1'].includes(v) ? null : 'only "on" is carried'),
  LEEWAY_DENYLIST: () => null,
};
export const ANCHOR_KEYS = ['LEEWAY_OWNER_PUBKEY', 'LEEWAY_TELEGRAM_BOT_TOKEN', 'LEEWAY_TELEGRAM_CHAT_ID'];
const NEVER = {
  LEEWAY_UNKEYED_OWNER: 'never carried: the opt-out lets anything running as the server\'s user approve and grant',
  LEEWAY_REQUIRE_APPROVAL: 'never carried: the default (on) applies',
  LEEWAY_AGENT_KEY: 'a wallet key is never copied: see "Your old wallet" in docs/ISOLATE.md',
};
const PATHS = new Set(['LEEWAY_CONFIG', 'LEEWAY_HTTP_TOKEN', 'LEEWAY_ADMIN_TOKEN', 'LEEWAY_HTTP_HOST', 'LEEWAY_AGENTS', 'LEEWAY_LEDGER', 'LEEWAY_LEDGER_LOG', 'LEEWAY_APPROVALS', 'LEEWAY_GRANTS',
  'LEEWAY_SESSIONS', 'LEEWAY_INTENTS', 'LEEWAY_PROXY_HOST', 'LEEWAY_PROXY_PORT', 'LEEWAY_DECISION_HOST']);
const SECRET_NAME = /(^|_)(TOKEN|SECRET|PASS|PASSWORD|KEY|WEBHOOK|PRIVATE|AUTH)(_|$)/;
const SAFE_VALUE = /^[A-Za-z0-9_@%+=:,./~^-]*$/;
const ENV_KEY = /^LEEWAY_[A-Z0-9_]+$/;
const fpOf = (b64) => sha256(String(b64)).slice(0, 16);

/**
 * Splits the old entry's env into what is carried (tightening settings), the owner's trust anchors that may be carried
 * with --carry-owner (each matching the anchored owner state `st`), and what is not carried, with why.
 * `st`: { file, accepted, held, telegramIdentity(token, chat) } from readOwnerState, or null when there is none.
 */
export function carryEnv(env, st = null) {
  const carried = {}, anchors = {}, skipped = [];
  const src = env && typeof env === 'object' ? env : {};
  // a public key is no secret: shown in full like any other value; tokens, passwords, webhooks and private keys never are
  const drop = (key, why, value = null) => skipped.push({ key, why, value: value == null || (SECRET_NAME.test(key) && !/PUBKEY$/.test(key)) ? null : value });
  for (const [k, v] of Object.entries(src)) {
    if (!ENV_KEY.test(k)) { if (/^LEEWAY_/i.test(k)) drop(quoted(k, 40), 'not a setting name'); continue; }
    const s = String(v ?? '');
    if (NEVER[k]) { drop(k, NEVER[k], s); continue; }
    if (PATHS.has(k) || /_(FILE|DIR|PATH)$/.test(k)) { drop(k, 'a path, token or bind setting of the old server'); continue; }
    if (!SAFE_VALUE.test(s)) { drop(k, 'its value has spaces, quotes or other characters an env file cannot hold as is', s); continue; }
    if (ANCHOR_KEYS.includes(k)) continue; // below
    const t = TIGHTEN[k];
    const why = t ? t(s) : 'isolate carries only settings that tighten the defaults; set it by hand in leeway.env if you mean it';
    if (why) drop(k, why, s); else carried[k] = s;
  }
  // the owner's trust anchors: from the client config (agent-editable) only when they match what the owner anchored
  const pub = src.LEEWAY_OWNER_PUBKEY != null ? String(src.LEEWAY_OWNER_PUBKEY) : null;
  const tok = src.LEEWAY_TELEGRAM_BOT_TOKEN != null ? String(src.LEEWAY_TELEGRAM_BOT_TOKEN) : null;
  const chat = src.LEEWAY_TELEGRAM_CHAT_ID != null ? String(src.LEEWAY_TELEGRAM_CHAT_ID) : null;
  const present = [pub && 'LEEWAY_OWNER_PUBKEY', tok && 'LEEWAY_TELEGRAM_BOT_TOKEN', chat && 'LEEWAY_TELEGRAM_CHAT_ID'].filter(Boolean);
  const noAnchor = (why) => { for (const k of present) drop(k, why, k === 'LEEWAY_TELEGRAM_BOT_TOKEN' ? null : src[k]); };
  if (present.length) {
    if (!st || !st.accepted) noAnchor(`no anchored owner state${st?.file ? ` at ${st.file}` : ''} to check it against: set it by hand in leeway.env`);
    else if (st.held > 0) noAnchor(`the owner state has ${st.held} held change(s) (\`leeway-mcp doctor\`): nothing owner-related is carried until the owner confirms or withdraws them`);
    else {
      const acc = st.accepted;
      if (pub) {
        if (acc.owner?.mode === 'key' && acc.owner.key === pub && SAFE_VALUE.test(pub)) anchors.LEEWAY_OWNER_PUBKEY = pub;
        else drop('LEEWAY_OWNER_PUBKEY', acc.owner?.mode === 'key' ? `not the anchored owner key (anchored: fingerprint ${fpOf(acc.owner.key)}): a held or unconfirmed change` : 'the anchored owner state has no owner key: adding one is an owner change', pub);
      }
      if (tok || chat) {
        if (tok && chat && SAFE_VALUE.test(tok) && SAFE_VALUE.test(chat) && acc.telegram && typeof st.telegramIdentity === 'function' && st.telegramIdentity(tok, chat) === acc.telegram) { anchors.LEEWAY_TELEGRAM_BOT_TOKEN = tok; anchors.LEEWAY_TELEGRAM_CHAT_ID = chat; }
        else { if (tok) drop('LEEWAY_TELEGRAM_BOT_TOKEN', acc.telegram ? 'not the anchored Telegram bot and owner chat' : 'the anchored owner state has no Telegram owner chat'); if (chat) drop('LEEWAY_TELEGRAM_CHAT_ID', acc.telegram ? 'not the anchored Telegram bot and owner chat' : 'the anchored owner state has no Telegram owner chat', chat); }
      }
    }
  }
  return { carried, anchors, skipped };
}
/** How a trust anchor is shown in the plan: in full (the bot token by its bot id; its secret part is never printed). */
const anchorShown = (k, v) => (k === 'LEEWAY_TELEGRAM_BOT_TOKEN' ? `bot ${String(v).split(':')[0]} (the bot of the anchored owner chat; secret part not shown)` : v);

/** The owner state the stdio server anchored, read with ownerstate.js (fold): null when there is none. */
export async function readOwnerState(home = os.homedir()) {
  const file = ownerStatePath(home);
  if (!fs.existsSync(file)) return { file, accepted: null, held: 0 };
  const O = await import('./ownerstate.js');
  const { records } = O.readRecords(file);
  // tgNow null: a change confirmed in Telegram is not counted here (that needs the bot token this process does not have),
  // so the accepted state may be the older one: an anchor then does not match and is not carried (the safe side)
  const f = O.fold(records, { tgNow: null });
  return { file, accepted: f.accepted, held: f.held.size, at: f.anchor?.at ?? null, telegramIdentity: (token, chat) => O.telegramIdentity({ LEEWAY_TELEGRAM_BOT_TOKEN: token, LEEWAY_TELEGRAM_CHAT_ID: chat }) };
}

/* ------------------------------------------------------------------ generated files (from deploy/) */
const q = (s) => JSON.stringify(String(s));
/** The env file: built from a map, every key a LEEWAY_* name and every value a plain token (no free text, C-1). */
export function envLines(map) {
  return Object.entries(map).map(([k, v]) => {
    if (!ENV_KEY.test(k) || !SAFE_VALUE.test(String(v))) throw new Error(`refusing to write ${quoted(k, 40)} into an env file: not a plain setting`);
    return `${k}=${v}`;
  });
}

/** deploy/docker/docker-compose.yml, cut to the server and the owner CLI, with the same hardening. No ${...} anywhere, so
 * nothing is interpolated from the shell or a .env file. `inline`: the settings in the file itself (what is piped to
 * `docker compose -f -`); otherwise env_file: ./leeway.env (the copy on disk, for later commands). */
export function composeText({ image, build = null, port = DEFAULT_PORT, inline = null }) {
  const envBlock = inline
    ? `    environment:\n${Object.entries({ ...inline, LEEWAY_HTTP_HOST: '0.0.0.0', PORT: '3333' }).map(([k, v]) => `      ${k}: ${q(v)}`).join('\n')}\n`
    : `    env_file:\n      - ./leeway.env              # owner settings and tokens; never mounted into an agent\n    environment:\n      LEEWAY_HTTP_HOST: 0.0.0.0   # inside the container; the host publishes 127.0.0.1 only (below)\n      PORT: "3333"\n`;
  const ownerEnv = inline
    ? `    environment:\n${Object.entries({ ...inline, LEEWAY_OWNER_KEY_FILE: '/run/leeway-owner/owner-key.json' }).map(([k, v]) => `      ${k}: ${q(v)}`).join('\n')}\n`
    : '    env_file:\n      - ./leeway.env\n    environment:\n      LEEWAY_OWNER_KEY_FILE: /run/leeway-owner/owner-key.json\n';
  return `# Generated by \`leeway-mcp isolate\` from deploy/docker/docker-compose.yml (Leeway ${VERSION}). Guide: docs/ISOLATE.md
# The Leeway server in HTTP mode, isolated from the agent: read-only root filesystem, no capabilities, uid 65532,
# state only in the named volume, MCP on 127.0.0.1:${port} of this host only.
#   docker compose -p ${COMPOSE_PROJECT} ps | logs leeway | down        (down keeps the volume)
#   docker compose -f <this file> run --rm leeway doctor           (the server's own checks)
#   docker compose -f <this file> run --rm leeway init-wallet      (the isolated server's wallet, in the volume)
#   docker compose -f <this file> --profile owner run --rm owner approvals
# This copy is for those later commands: check it (and leeway.env) before you use them, the agent may be able to edit them.

name: ${COMPOSE_PROJECT}

x-hardening: &hardening
  read_only: true                 # root filesystem is read-only; state only in /data
  cap_drop: [ALL]
  security_opt:
    - no-new-privileges:true
  user: "65532:65532"
  tmpfs:
    - /tmp:rw,noexec,nosuid,nodev,size=16m
  ipc: private

x-limits: &limits
  deploy:
    resources:
      limits:
        cpus: "1.0"
        memory: 512M
        pids: 128
  ulimits:
    nofile: { soft: 4096, hard: 4096 }
  logging:
    driver: json-file
    options: { max-size: "10m", max-file: "3" }

services:
  leeway:
    image: ${q(image)}
${build ? `    build:\n      context: ${q(build)}\n    pull_policy: build\n` : ''}    <<: [*hardening, *limits]
    command: ["http"]
${envBlock}    volumes:
      - leeway-data:/data
    ports:
      - "127.0.0.1:${port}:3333"
    networks: [egress]
    restart: unless-stopped
    stop_grace_period: 10s

  # Owner CLI on demand: docker compose -f <this file> --profile owner run --rm owner <command>
  # The encrypted owner key is mounted read-only from ${OWNER_KEY_DIR} (docs/ISOLATION.md); on Docker Desktop edit the
  # source below to a folder of yours.
  owner:
    image: ${q(image)}
    profiles: ["owner"]
    <<: *hardening
${ownerEnv}    volumes:
      - leeway-data:/data
      - type: bind
        source: ${OWNER_KEY_DIR}
        target: /run/leeway-owner
        read_only: true
    network_mode: none
    healthcheck:
      disable: true
    stdin_open: true
    tty: true

volumes:
  leeway-data:

networks:
  egress: {}
`;
}

const STATE_ENV = ['HOME=/var/lib/leeway', 'LEEWAY_AGENT_KEY_FILE=/var/lib/leeway/agent-key.json', 'LEEWAY_APPROVALS=/var/lib/leeway/approvals.json', 'LEEWAY_LEDGER_LOG=/var/lib/leeway/ledger.jsonl',
  'LEEWAY_LEDGER=/var/lib/leeway/ledger.json', 'LEEWAY_GRANTS=/var/lib/leeway/grants.json', 'LEEWAY_SESSIONS=/var/lib/leeway/sessions.json', 'LEEWAY_INTENTS=/var/lib/leeway/intents.json',
  'LEEWAY_DECISION_SECRET_FILE=/var/lib/leeway/decision-link.key', 'NODE_ENV=production'];
export const OPT_DIR = '/opt/leeway-mcp';
export const ENTRY = `${OPT_DIR}/node_modules/leeway-mcp/src/index.js`;
/** A node binary isolate puts into ExecStart= and the owner script: an absolute path of plain characters (C-7). */
export const NODE_RE = /^\/[A-Za-z0-9._+/-]{1,255}$/;
/** What `npm install` may be given in user mode: a registry name with an optional version, or an absolute .tgz path. */
export const PACKAGE_RE = /^(?:(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[A-Za-z0-9._^~+-]{1,64})?|\/[A-Za-z0-9._+/-]{1,255}\.tgz)$/;
export const IMAGE_RE = /^[A-Za-z0-9][A-Za-z0-9._/:@-]{0,254}$/;

/** deploy/systemd/leeway.service with this install's node, entry point and port. */
export function serviceText({ node, port = DEFAULT_PORT }) {
  if (!NODE_RE.test(node) || !Number.isInteger(port)) throw new Error('refusing to write a unit with this node path or port');
  return `# Generated by \`leeway-mcp isolate --mode user\` from deploy/systemd/leeway.service (Leeway ${VERSION}). Guide: docs/ISOLATE.md
# Leeway MCP over Streamable HTTP as its own OS user \`leeway\`. The agent must run as another user that is not in the
# leeway group, has no sudo and cannot write /etc/leeway, ${OPT_DIR} or this unit.

[Unit]
Description=Leeway MCP server (policy-guarded agent wallet)
Documentation=https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/ISOLATE.md
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=leeway
Group=leeway
EnvironmentFile=/etc/leeway/leeway.env
${STATE_ENV.map((e) => `Environment=${e}`).join('\n')}
StateDirectory=leeway
StateDirectoryMode=0700
WorkingDirectory=/var/lib/leeway
ExecStart=${node} ${ENTRY} http --host 127.0.0.1 --port ${port}
Restart=on-failure
RestartSec=5s
UMask=0077

# --- hardening ---
NoNewPrivileges=yes
ProtectSystem=strict
ReadWritePaths=/var/lib/leeway
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectKernelLogs=yes
ProtectControlGroups=yes
ProtectClock=yes
ProtectHostname=yes
ProtectProc=invisible
ProcSubset=pid
RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX
RestrictNamespaces=yes
RestrictRealtime=yes
RestrictSUIDSGID=yes
LockPersonality=yes
RemoveIPC=yes
CapabilityBoundingSet=
AmbientCapabilities=
SystemCallArchitectures=native
SystemCallFilter=@system-service
SystemCallErrorNumber=EPERM
# MemoryDenyWriteExecute is deliberately NOT set: V8's JIT needs writable+executable memory.

# --- resources ---
MemoryMax=512M
TasksMax=128
LimitNOFILE=4096

[Install]
WantedBy=multi-user.target
`;
}

/** deploy/systemd/leeway-owner with this install's node and entry point. */
export function ownerScriptText({ node }) {
  if (!NODE_RE.test(node)) throw new Error('refusing to write the owner script with this node path');
  return `#!/bin/sh
# Generated by \`leeway-mcp isolate --mode user\` from deploy/systemd/leeway-owner. Owner CLI for the isolated server: runs
# one leeway-mcp command as the leeway user with the service's settings and state. Needs sudo; the agent's user must not.
#   leeway-owner doctor | approvals | approve <id> | init-wallet
set -eu
exec sudo -u leeway -- /bin/sh -c '
  set -eu
  umask 077
  set -a; . /etc/leeway/leeway.env; set +a
  export ${STATE_ENV.join(' \\\n    ')}
  : "\${LEEWAY_OWNER_KEY_FILE:=/etc/leeway/owner-key.json}"; export LEEWAY_OWNER_KEY_FILE
  cd /var/lib/leeway
  exec ${node} ${ENTRY} "$@"
' leeway-owner "$@"
`;
}

export function envFileText({ httpToken, adminToken, carried = {}, anchors = {} }) {
  return [
    `# Generated by \`leeway-mcp isolate\` (Leeway ${VERSION}). Owner settings and secrets of the isolated server: mode 600,`,
    '# keep it where the agent cannot read or write it. KEY=value, no quotes (Docker env-file and systemd EnvironmentFile syntax).',
    '# Agent token: the only secret the agent gets (its client config holds it too).',
    ...envLines({ LEEWAY_HTTP_TOKEN: httpToken }),
    '# Owner token for the dashboard (/dashboard) and the deny endpoint. Never give it to the agent.',
    ...envLines({ LEEWAY_ADMIN_TOKEN: adminToken }),
    ...(Object.keys(carried).length ? ['# carried from the old client entry: settings that tighten the defaults (shown in the plan)', ...envLines(carried)] : []),
    ...(Object.keys(anchors).length ? ['# the owner\'s trust anchors, matching the anchored owner state (shown in full in the plan, --carry-owner)', ...envLines(anchors)] : []),
    '# Other settings (limits above the defaults, Telegram, LEEWAY_OWNER_PUBKEY): see deploy/docker/leeway.env.example',
    '',
  ].join('\n');
}
const agentEnvText = ({ httpToken, url }) => `# Generated by \`leeway-mcp isolate\`: what the agent gets, nothing else.\n${envLines({ LEEWAY_HTTP_TOKEN: httpToken, LEEWAY_MCP_URL: url }).join('\n')}\n`;

/* ------------------------------------------------------------------ helpers */
export function findOnPath(name, { env = process.env, platform = process.platform, exists = fs.existsSync } = {}) {
  const dirs = String(env.PATH ?? env.Path ?? '').split(platform === 'win32' ? ';' : ':').filter(Boolean);
  const exts = platform === 'win32' ? ['', ...String(env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean).map((e) => e.toLowerCase())] : [''];
  for (const d of dirs) for (const e of exts) { const f = path.join(d, name + e); if (exists(f)) return f; }
  return null;
}

const VALUED = new Set(['mode', 'client', 'config', 'name', 'port', 'dir', 'image', 'node', 'package']);
const FLAGS = new Set(['dry-run', 'yes', 'undo', 'force', 'carry-owner', 'build', 'i-know']);
export function parseArgs(argv) {
  const o = { flags: new Set(), values: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) throw new Error(`unexpected argument ${quoted(a, 40)}`);
    const [k, inline] = a.slice(2).split(/=(.*)/s);
    if (VALUED.has(k)) {
      const v = inline ?? argv[++i];
      // a value never starts with "-" (inline or not) and never holds a control character or a newline (C-7)
      if (v == null || v === '' || v.startsWith('-')) throw new Error(`--${k} needs a value (not one starting with "-")`);
      if (HAS_CONTROL.test(v)) throw new Error(`--${k}: the value holds a control character or a newline`);
      o.values[k] = v;
    } else if (FLAGS.has(k) && inline == null) o.flags.add(k);
    else throw new Error(`unknown option ${quoted(`--${k}`, 40)}`);
  }
  return o;
}

export const USAGE = 'usage: leeway-mcp isolate [--mode docker|user] [--client claude-code|cursor|vscode|windsurf] [--config <file>] [--name <entry>] [--port 3333] [--dir <dir>] [--image <ref>|--build [--i-know]] [--package <npm spec>] [--node <path>] [--carry-owner] [--force] [--dry-run] [--yes]\n       leeway-mcp isolate --undo [--dry-run] [--yes] [--force]';

const defaultRun = (cmd, args, { capture = false, input = null, timeout = 0 } = {}) => {
  const r = spawnSync(cmd, args, { stdio: [input != null ? 'pipe' : capture ? 'ignore' : 'inherit', capture ? 'pipe' : 'inherit', capture ? 'pipe' : 'inherit'], input: input ?? undefined, encoding: 'utf8', windowsHide: true, ...(timeout && { timeout }) });
  return { status: r.error ? null : r.status, error: r.error ? r.error.code || r.error.message : null, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};
const defaultConfirm = async (question) => {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return null;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try { return (await new Promise((ok) => rl.question(question, ok))).trim().toLowerCase() === 'yes'; } finally { rl.close(); }
};
const getJson = async (fetchImpl, url, timeoutMs) => {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try { const r = await fetchImpl(url, { signal: ctl.signal }); return r.ok ? await r.json() : null; } catch { return null; } finally { clearTimeout(t); }
};
const postStatus = async (fetchImpl, url, token, timeoutMs) => {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const r = await fetchImpl(url, { method: 'POST', signal: ctl.signal, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) });
    try { await r.body?.cancel?.(); } catch { /* nothing to read */ }
    return r.status;
  } catch { return null; } finally { clearTimeout(t); }
};

/** The io every function takes; each field can be replaced (tests inject all of them). */
export function defaultIo(over = {}) {
  const io = {
    out: (s) => console.log(s), err: (s) => console.error(s), run: defaultRun, fetch: globalThis.fetch, confirm: defaultConfirm,
    sleep: (ms) => new Promise((ok) => setTimeout(ok, ms)), platform: process.platform, env: process.env, home: os.homedir(),
    uid: typeof process.getuid === 'function' ? process.getuid() : null, exists: fs.existsSync, execPath: process.execPath,
    random: crypto.randomBytes, now: () => new Date(), healthTries: 60, ownerState: (home) => readOwnerState(home),
    writable: (p) => { try { fs.accessSync(p, fs.constants.W_OK); return true; } catch { return false; } }, ...over,
  };
  // every printed line without control characters (C-1), whatever it was built from
  const o = io.out, e = io.err;
  io.out = (s) => o(printable(s));
  io.err = (s) => e(printable(s));
  return io;
}

/* ------------------------------------------------------------------ the plan */
/**
 * Everything isolate would do, without doing any of it: the files, the commands, the client change. `{ error, code }` when
 * it cannot be done here (Docker missing, not Linux for --mode user, a client that cannot hold an HTTP entry, ...).
 */
export async function planIsolate(args, io) {
  const mode = args.values.mode ?? 'docker';
  if (!['docker', 'user'].includes(mode)) return { error: `--mode must be docker or user, not ${quoted(mode, 30)}`, code: 2 };
  const port = Number(args.values.port ?? DEFAULT_PORT);
  if (!/^\d{1,5}$/.test(String(args.values.port ?? DEFAULT_PORT)) || port < 1 || port > 65535) return { error: `--port must be a port number, not ${quoted(args.values.port, 30)}`, code: 2 };
  const dir = path.resolve(args.values.dir ?? defaultDir(io.home));
  const url = `http://127.0.0.1:${port}/mcp`;
  let rec;
  try { rec = readRecord(io.home); } catch (e) { return { error: `${e.message}: run \`leeway-mcp isolate --undo\`, or delete the file if you removed the setup by hand`, code: 1 }; }
  if (rec && rec.status !== 'undone') return { error: `Leeway is already isolated (${quoted(rec.mode, 20)}, ${quoted(rec.url, 60)}; record ${recordFile(io.home)}). Run \`leeway-mcp isolate --undo\` first to set it up again.`, code: 1 };
  if (args.values.name != null && !NAME_RE.test(args.values.name)) return { error: `--name ${quoted(args.values.name, 80)} is not an entry name isolate uses: letters, digits, ".", "_" and "-", up to 64`, code: 2 };

  // the client entry: read and checked now, so a dry run already says what would change
  let client = null;
  if (args.values.client) {
    const id = clientId(args.values.client);
    if (!id) return { error: `unknown client ${quoted(args.values.client, 40)}: use one of ${Object.keys(CLIENTS).filter((c) => !CLIENTS[c].unsupported).join(', ')}`, code: 2 };
    if (CLIENTS[id].unsupported) return { error: CLIENTS[id].unsupported, code: 2 };
    const where = { platform: io.platform, home: io.home, env: io.env };
    const file = path.resolve(args.values.config ?? clientFile(id, { ...where, exists: io.exists }));
    if (!allowedClientFile(id, file, where)) return { error: `--config ${quoted(file, 120)} is not a ${CLIENTS[id].label} config file isolate knows (${CLIENTS[id].files.map(([p, b]) => (p ? `${p}/${b}` : b)).join(', ')})`, code: 2 };
    let cfg;
    try { cfg = readConfig(file); } catch (e) { return { error: e.message, code: 1 }; }
    const servers = cfg.json[CLIENTS[id].key];
    if (servers != null && (typeof servers !== 'object' || Array.isArray(servers))) return { error: `${file}: "${CLIENTS[id].key}" is not an object; isolate does not rewrite it`, code: 1 };
    const names = Object.keys(servers ?? {});
    const name = args.values.name ?? (names.includes('leeway') ? 'leeway' : names.find((n) => looksLikeLeeway(servers[n])) ?? 'leeway');
    if (!NAME_RE.test(name)) return { error: `${file}: the Leeway entry is named ${quoted(name, 80)}, which is not a name isolate uses (letters, digits, ".", "_" and "-", up to 64). Rename it in the file, or pick another entry with --name. Nothing was changed.`, code: 1 };
    const previous = servers?.[name] ?? null;
    if (previous && (typeof previous !== 'object' || Array.isArray(previous))) return { error: `${file}: entry "${name}" is not an object`, code: 1 };
    if (previous && !previous.command && entryUrl(previous)) return { error: `${file}: entry "${name}" already connects over HTTP (${quoted(entryUrl(previous))}); nothing to move. Use --name to pick another entry.`, code: 1 };
    client = { id, label: CLIENTS[id].label, file, key: CLIENTS[id].key, name, fileExisted: cfg.exists, previous };
  }
  let st = null;
  if (client?.previous?.env && Object.keys(client.previous.env).some((k) => ANCHOR_KEYS.includes(k))) {
    try { st = await io.ownerState(io.home); } catch (e) { st = { file: ownerStatePath(io.home), accepted: null, held: 0, error: e.message }; }
  }
  const { carried, anchors, skipped } = carryEnv(client?.previous?.env, st);
  const carryOwner = args.flags.has('carry-owner') && Object.keys(anchors).length > 0;

  const httpToken = newToken(io.random), adminToken = newToken(io.random);
  const settings = { LEEWAY_HTTP_TOKEN: httpToken, LEEWAY_ADMIN_TOKEN: adminToken, ...carried, ...(carryOwner ? anchors : {}) };
  const envText = envFileText({ httpToken, adminToken, carried, anchors: carryOwner ? anchors : {} });
  const files = [], checks = [], steps = [], notes = [];
  const sudo = mode === 'user' && io.uid !== 0;
  const cmd = (c, a, why, extra = {}) => ({ cmd: sudo && extra.root ? 'sudo' : c, args: sudo && extra.root ? [c, ...a] : a, why, ...extra });
  let launch = null;
  let dockerMissing = null;

  if (mode === 'docker') {
    const docker = findOnPath('docker', { env: io.env, platform: io.platform, exists: io.exists });
    const install = [
      io.platform === 'win32' || io.platform === 'darwin'
        ? '  Install Docker Desktop (https://docs.docker.com/desktop/), start it, open a new terminal and run this again.'
        : '  Install Docker Engine with the Compose plugin (https://docs.docker.com/engine/install/), or use --mode user (systemd).',
      '  Or run Leeway on another machine, or as another OS user: docs/ISOLATION.md.',
      `  Until then Leeway keeps working as before (stdio, as your user): nothing about it changed. Guide: ${GUIDE}`,
    ];
    // --dry-run prints the plan without Docker too (hands-on review 1.9.0 pre-final, P4-3): an owner deciding whether to
    // install Docker sees what isolate would do; every other run refuses here
    if (!docker && !args.flags.has('dry-run')) return { code: 1, error: ['Docker was not found on this PATH, so `isolate --mode docker` cannot run here. Nothing was changed.', ...install].join('\n') };
    if (!docker) dockerMissing = ['NOTE: Docker was not found on this PATH. This is the plan isolate would run once it is installed; without --dry-run it refuses until then.', ...install];
    if (args.values.image && args.flags.has('build')) return { error: '--image and --build exclude each other', code: 2 };
    if (args.values.image && !IMAGE_RE.test(args.values.image)) return { error: `--image ${quoted(args.values.image, 80)} is not an image reference`, code: 2 };
    let build = null;
    if (args.flags.has('build')) {
      if (!io.exists(path.join(PKG_ROOT, 'Dockerfile'))) return { error: `--build needs a checkout with server/Dockerfile; ${PKG_ROOT} has none (an npm install). Use the published image (the default) or --image.`, code: 1 };
      // C-6: a checkout this user can write is a checkout the agent can write: its code would run in the container
      if (io.writable(PKG_ROOT) && !args.flags.has('i-know')) return { error: `--build would build the image from ${PKG_ROOT}, which this user (and so an agent running as this user) can write: the container would run whatever code is there. Use the published, attested image (the default) or --image, or pass --i-know after checking the checkout.`, code: 1 };
      build = PKG_ROOT.split(path.sep).join('/');
    }
    const image = args.values.image ?? (build ? `leeway-mcp:${VERSION}-local` : `ghcr.io/leeway-mcp/leeway-mcp:${VERSION}`);
    const compose = path.join(dir, 'docker-compose.yml');
    launch = composeText({ image, build, port, inline: settings });
    files.push({ path: compose, text: composeText({ image, build, port }), mode: 0o644, what: `a copy for later commands (logs, doctor, owner CLI); the server is started from the same file with the settings inline, piped from memory (sha256 ${sha256(launch)})` });
    checks.push(cmd('docker', ['version', '--format', '{{.Server.Version}}'], 'Docker is installed and its daemon answers'));
    checks.push(cmd('docker', ['compose', 'version'], 'the Compose plugin is there'));
    steps.push(cmd('docker', ['compose', '-p', COMPOSE_PROJECT, '-f', '-', 'up', '-d', ...(build ? ['--build'] : []), 'leeway'], `${build ? `build the image from ${build} and start` : `pull ${image} and start`} the server container from the compose file in memory (hardened as deploy/docker: read-only root, no capabilities, uid 65532, MCP on 127.0.0.1:${port}); nothing is read back from ${dir}`, { input: launch, sha: sha256(launch) }));
    if (!build) notes.push(`Before the image is pulled, you can verify it: gh attestation verify oci://${image} --owner Leeway-mcp (or pass --image with an image you built: docker build -t leeway-mcp server/).`);
    else notes.push(`--build: the image is built from ${build}; whoever can write that folder chooses the code the container runs.`);
    notes.push('Docker is the boundary only if the agent cannot use Docker. On Docker Desktop your own user can run `docker`, so an agent with a shell as your user can too: this protects against agents without a shell or in their own container. For a shell agent, run it as another user or in a container without the Docker socket.');
    notes.push(`${path.join(dir, 'leeway.env')} holds the owner settings and the admin token, in your home folder: an agent with file tools as your user can read it. Keep the folder out of its reach (--dir), or delete leeway.env after the first start (the container keeps its settings until you recreate it). It is deleted if the start fails.`);
    files.push({ path: path.join(dir, 'leeway.env'), text: envText, mode: 0o600, secret: true, what: 'owner settings and tokens (the same values as the started container), for later commands' });
  } else {
    if (io.platform !== 'linux') return { code: 1, error: `--mode user needs Linux with systemd; this is ${io.platform}. Nothing was changed. Use --mode docker (Docker Desktop), or on macOS a second user with launchd (docs/ISOLATION.md section 3). Guide: ${GUIDE}` };
    if (!io.exists('/run/systemd/system')) return { code: 1, error: '--mode user needs systemd (no /run/systemd/system here). Nothing was changed. Use --mode docker, or set up the user by hand (docs/ISOLATION.md section 2).' };
    if (sudo && !findOnPath('sudo', { env: io.env, platform: io.platform, exists: io.exists })) return { code: 1, error: '--mode user installs a system service and needs root: run it as root or install sudo. Nothing was changed.' };
    if (io.exists('/etc/systemd/system/leeway.service') && !args.flags.has('force')) return { code: 1, error: '/etc/systemd/system/leeway.service already exists (a setup from deploy/systemd?). isolate does not replace it; pass --force to overwrite the unit and /etc/leeway/leeway.env.' };
    if (args.flags.has('build') || args.values.image) return { code: 2, error: '--build and --image are for --mode docker' };
    const P = path.posix; // Linux paths, also when the plan is checked on another OS (tests)
    const node = args.values.node ?? io.execPath;
    if (!NODE_RE.test(node) || P.normalize(node) !== node) return { code: 2, error: `--node ${quoted(node, 120)} is not an absolute path of plain characters (letters, digits, "._+-/")` };
    if (!io.exists(node)) return { code: 1, error: `--node ${quoted(node, 120)} does not exist` };
    const rel = P.relative(io.home, node);
    if (!rel.startsWith('..') && !P.isAbsolute(rel)) return { code: 1, error: `node ${quoted(node, 120)} is inside your home folder (nvm or similar): the agent could replace it, and the leeway user cannot read it. Install Node.js system-wide and pass --node /usr/bin/node. Nothing was changed.` };
    const pkg = args.values.package ?? `leeway-mcp@${VERSION}`;
    if (!PACKAGE_RE.test(pkg)) return { code: 2, error: `--package ${quoted(pkg, 120)} is not a package name (name@version) or an absolute .tgz path` };
    const unit = serviceText({ node, port }), owner = ownerScriptText({ node });
    steps.push(cmd('useradd', ['--system', '--home-dir', '/var/lib/leeway', '--shell', '/usr/sbin/nologin', 'leeway'], 'the OS user leeway (skipped when it exists)', { root: true, skipIf: { cmd: 'id', args: ['-u', 'leeway'] } }));
    steps.push(cmd('install', ['-d', '-m', '755', '-o', 'root', '-g', 'root', OPT_DIR], 'the code folder, owned by root', { root: true }));
    steps.push(cmd('npm', ['install', '--prefix', OPT_DIR, '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', pkg], `${pkg} into ${OPT_DIR}, read-only to leeway and to you`, { root: true }));
    steps.push(cmd('install', ['-d', '-m', '750', '-o', 'root', '-g', 'leeway', '/etc/leeway'], 'the settings folder: root-owned, readable by the leeway group', { root: true }));
    // C-3: every file root installs is piped from this process's memory into a file root created, then its sha256 is
    // checked: nothing is copied from a folder the agent can write, and the admin token never exists in the home folder
    const put = (dest, text, m, o, g, what) => {
      const sha = sha256(text);
      files.push({ path: dest, text, mode: m, root: true, sha, what, ...(dest === '/etc/leeway/leeway.env' && { secret: true }) });
      steps.push(cmd('install', ['-m', m.toString(8), '-o', o, '-g', g, '/dev/null', dest], `create ${dest} empty, ${o}:${g} mode ${m.toString(8)}`, { root: true, ...(dest === '/etc/leeway/leeway.env' && { secretDest: dest }) }));
      steps.push(cmd('tee', [dest], `write ${what} into it, piped from memory`, { root: true, input: text, capture: true, sha }));
      steps.push(cmd('sha256sum', [dest], `check it is exactly what was planned (sha256 ${sha})`, { root: true, capture: true, verify: { dest, sha } }));
    };
    put('/etc/leeway/leeway.env', envText, 0o640, 'root', 'leeway', 'the owner settings and tokens');
    put('/etc/systemd/system/leeway.service', unit, 0o644, 'root', 'root', `the unit (deploy/systemd: user leeway, the same hardening, ${node} ${ENTRY} http on 127.0.0.1:${port})`);
    put('/usr/local/bin/leeway-owner', owner, 0o755, 'root', 'root', 'the owner CLI wrapper (deploy/systemd/leeway-owner)');
    steps.push(cmd('systemctl', ['daemon-reload'], 'load the unit', { root: true }));
    steps.push(cmd('systemctl', ['enable', '--now', 'leeway'], 'start the server now and at every boot', { root: true }));
    notes.push('The unit, the owner wrapper and leeway.env are piped to root from memory and checked by sha256; none of them is written to your home folder. The admin token lives only in /etc/leeway/leeway.env (root:leeway, 640); if a later step fails, that file is removed.');
    notes.push('The OS user is the boundary only if the agent runs as another user without sudo and outside the leeway group. If the agent runs as your user and your user has sudo, it can become leeway: docs/ISOLATE.md.');
  }
  files.push({ path: path.join(dir, 'agent.env'), text: agentEnvText({ httpToken, url }), mode: 0o600, secret: true, what: `what an agent gets: LEEWAY_HTTP_TOKEN=${maskToken(httpToken)}, LEEWAY_MCP_URL=${url}` });
  if (client?.id === 'claude-code') notes.push('Claude Code rewrites ~/.claude.json while it runs: quit every Claude Code session before you confirm, or the change can be lost.');
  notes.push('The isolated server has its own state (new ledger, no wallet yet). Your old ~/.leeway-mcp folder and any agent key in it are not touched and stay readable by the agent: see "Your old wallet" in docs/ISOLATE.md.');
  return { mode, port, dir, url, files, checks, steps, notes, client, carried, anchors, carryOwner, skipped, ownerState: st, httpToken, adminToken, launch, ...(dockerMissing && { dockerMissing }),
    serverDoctor: mode === 'docker' ? `docker compose -f ${path.join(dir, 'docker-compose.yml')} run --rm leeway doctor` : 'leeway-owner doctor' };
}

const showCmd = (c) => [c.cmd, ...c.args].map((a) => (/^[\w@%+=:,./\\{}-]+$/.test(a) ? a : JSON.stringify(a))).join(' ');

export function planLines(p, { dryRun }) {
  const L = [];
  L.push(`leeway-mcp isolate: ${p.mode === 'docker' ? 'the server in a Docker container' : 'the server as its own OS user (systemd)'}${dryRun ? ' (dry run: nothing is changed)' : ''}`);
  if (p.dockerMissing) L.push('', ...p.dockerMissing);
  L.push('', p.mode === 'docker' ? `Files it writes in ${p.dir} (mode 600 for the env files where the OS supports it):` : `Files it writes (root's, piped from memory; only agent.env goes to ${p.dir}):`);
  for (const f of p.files) L.push(`  ${(f.root ? f.path : path.basename(f.path)).padEnd(19)} ${f.what}\n${' '.repeat(22)}sha256 ${f.sha ?? sha256(f.text)}`);
  L.push('', 'Settings of the isolated server:');
  L.push(`  LEEWAY_HTTP_TOKEN=${maskToken(p.httpToken)} (new agent token), LEEWAY_ADMIN_TOKEN=${maskToken(p.adminToken)} (new owner token)`);
  for (const [k, v] of Object.entries(p.carried)) L.push(`  ${k}=${v}   (carried from the old entry: tightens the default)`);
  if (Object.keys(p.anchors).length) {
    L.push('', `Owner trust anchors in the old entry that match the owner state the stdio server anchored${p.ownerState?.at ? ` (${String(p.ownerState.at).slice(0, 16).replace('T', ' ')} UTC` : ' ('}${p.ownerState?.file ? `, ${p.ownerState.file})` : ')'}:`);
    for (const [k, v] of Object.entries(p.anchors)) L.push(`  ${k}=${anchorShown(k, v)}`);
    L.push(p.carryOwner ? '  carried (--carry-owner): check that these are yours.' : '  NOT carried: check them, then rerun with --carry-owner to carry them, or set them by hand in leeway.env.');
  }
  L.push('', 'Commands it runs, in order:');
  let n = 0;
  for (const c of [...p.checks, ...p.steps]) L.push(`  ${String(++n).padStart(2)}. ${showCmd(c)}${c.input != null ? '   (input from memory)' : ''}${c.skipIf ? `   (unless \`${c.skipIf.cmd} ${c.skipIf.args.join(' ')}\` succeeds)` : ''}\n      ${c.why}`);
  L.push(`  then it waits for ${new URL('/health', p.url)} to answer as leeway-mcp, and checks that it takes the agent token and refuses a wrong one (as doctor does); nothing below happens if it does not.`);
  L.push('', 'Client config:');
  if (p.client) {
    const c = p.client;
    L.push(`  ${c.label}: ${c.file}`);
    L.push(`  entry ${quoted(c.name, 70)}: ${c.previous ? entryText(c.previous) : 'none yet (it is added)'}  ->  http: ${p.url} with "Authorization: Bearer ${maskToken(p.httpToken)}"`);
    L.push(`  ${c.fileExisted ? `backed up first to ${path.join(p.dir, 'backups')}; ` : ''}\`leeway-mcp isolate --undo\` puts the old entry back. No other entry changes.`);
  } else L.push('  none (no --client): connect your client to the URL with the token in agent.env (printed at the end), or rerun with --client.');
  if (p.skipped.length) { L.push('', 'Not carried into leeway.env (set by hand after checking, if you mean it):'); for (const s of p.skipped) L.push(`  ${s.key}${s.value != null ? `=${quoted(s.value, 80)}` : ''}: ${s.why}`); }
  L.push('', 'Good to know:');
  for (const s of p.notes) L.push(`  - ${s}`);
  return L;
}

/* ------------------------------------------------------------------ record */
export function readRecord(home = os.homedir()) {
  const f = recordFile(home);
  if (!fs.existsSync(f)) return null;
  const r = JSON.parse(fs.readFileSync(f, 'utf8'));
  if (!r || typeof r !== 'object' || r.v !== 1) throw new Error(`${f} is not an isolate record`);
  return r;
}
const writeRecord = (home, r) => writeAtomic(recordFile(home), `${JSON.stringify(r, null, 2)}\n`, 0o600);
const BACKUP_RE = /^(claude-code|cursor|vscode|windsurf)-[0-9TZ-]{10,40}\.json$/;

/**
 * Checks what the record may name (C-5): the URL is http://127.0.0.1:<port>/mcp, the folder an absolute path, the client
 * file one isolate may change for that client, the key that client's, the entry name a NAME_RE name and the backup a file
 * isolate names inside <dir>/backups. The record is a file of this user: this bounds what a forged one can make undo or
 * doctor touch, it does not make it trustworthy.
 */
export function recordProblem(rec, io) {
  if (!rec || typeof rec !== 'object') return 'not an object';
  if (!['docker', 'user'].includes(rec.mode)) return 'an unknown mode';
  if (typeof rec.url !== 'string' || !/^http:\/\/127\.0\.0\.1:\d{1,5}\/mcp$/.test(rec.url)) return 'a URL that is not http://127.0.0.1:<port>/mcp';
  if (typeof rec.dir !== 'string' || HAS_CONTROL.test(rec.dir) || !path.isAbsolute(rec.dir)) return 'a folder that is not an absolute path';
  const c = rec.client;
  if (c != null) {
    if (typeof c !== 'object' || !CLIENTS[c.id] || CLIENTS[c.id].unsupported) return 'an unknown client';
    if (c.key !== CLIENTS[c.id].key) return `a config key that is not ${CLIENTS[c.id].label}'s`;
    if (typeof c.name !== 'string' || !NAME_RE.test(c.name)) return 'an entry name isolate does not use';
    if (!allowedClientFile(c.id, c.file, { platform: io.platform, home: io.home, env: io.env })) return `a client file that is not a ${CLIENTS[c.id].label} config file`;
    if (c.backup != null && (typeof c.backup !== 'string' || path.resolve(path.dirname(c.backup)) !== path.resolve(rec.dir, 'backups') || !BACKUP_RE.test(path.basename(c.backup)))) return 'a backup outside <dir>/backups';
    if (c.backup != null && !/^[0-9a-f]{64}$/.test(String(c.backupSha ?? ''))) return 'a backup without its sha256';
  }
  return null;
}

/* ------------------------------------------------------------------ apply */
async function waitHealthy(url, io) {
  const h = String(new URL('/health', url));
  for (let i = 0; i < io.healthTries; i++) {
    const j = await getJson(io.fetch, h, 3000);
    if (j && j.name === 'leeway-mcp') return j;
    await io.sleep(1000);
  }
  return null;
}

function rewriteClient(p, io, stamp) {
  const c = p.client;
  const cfg = readConfig(c.file); // read again: the file may have changed since the plan
  let backup = null, backupSha = null;
  if (cfg.exists) {
    backup = path.join(p.dir, 'backups', `${c.id}-${stamp}.json`);
    fs.mkdirSync(path.dirname(backup), { recursive: true, mode: 0o700 });
    writeAtomic(backup, cfg.text ?? '', 0o600);
    backupSha = sha256(cfg.text ?? '');
  }
  const json = cfg.json;
  json[c.key] = json[c.key] && typeof json[c.key] === 'object' && !Array.isArray(json[c.key]) ? json[c.key] : {};
  const prev = json[c.key][c.name] ?? null;
  json[c.key][c.name] = CLIENTS[c.id].entry(p.url, `Bearer ${p.httpToken}`);
  writeAtomic(c.file, `${JSON.stringify(json, null, 2)}\n`);
  return { backup, backupSha, previousSha: prev ? sha256(JSON.stringify(prev)) : null };
}

/** The steps that clean up after a failed start: the admin token never stays behind. */
function cleanupSecrets(p, io, installedEnv) {
  if (p.mode === 'docker') {
    const f = path.join(p.dir, 'leeway.env');
    try { fs.rmSync(f, { force: true }); io.err(`  ${f} (the admin token) was deleted.`); } catch (e) { io.err(`  could not delete ${f} (${e.message}): delete it by hand, it holds the admin token.`); }
  } else if (installedEnv) {
    const c = p.steps.find((s) => s.secretDest);
    const rm = { cmd: c.cmd === 'sudo' ? 'sudo' : 'rm', args: c.cmd === 'sudo' ? ['rm', '-f', c.secretDest] : ['-f', c.secretDest] };
    const r = io.run(rm.cmd, rm.args, { capture: true });
    io.err(r.status === 0 ? `  ${c.secretDest} (the admin token) was removed.` : `  could not remove ${c.secretDest}: remove it by hand (sudo rm -f ${c.secretDest}), it holds the admin token.`);
  }
}

export async function applyIsolate(p, io) {
  const stamp = io.now().toISOString().replace(/[:.]/g, '-');
  for (const c of p.checks) {
    const r = io.run(c.cmd, c.args, { capture: true });
    if (r.status !== 0) {
      const docker = c.cmd === 'docker';
      io.err(`isolate: \`${showCmd(c)}\` failed${r.error ? ` (${r.error})` : ''}${r.stderr ? `: ${r.stderr.trim().split('\n')[0]}` : ''}. Nothing was changed.`);
      if (docker && c.args[0] === 'version') io.err('  Docker is installed but its daemon did not answer: start Docker Desktop (Windows, macOS) or the docker service (Linux), then run this again.');
      if (docker && c.args[0] === 'compose') io.err('  The Docker Compose plugin is missing: update Docker Desktop, or install docker-compose-plugin (Linux).');
      return 1;
    }
  }
  fs.mkdirSync(p.dir, { recursive: true, mode: 0o700 });
  for (const f of p.files) if (!f.root) writeAtomic(f.path, f.text, f.mode);
  const rec = { v: 1, status: 'starting', mode: p.mode, url: p.url, port: p.port, dir: p.dir, createdAt: io.now().toISOString(), tokenHint: maskToken(p.httpToken), serverDoctor: p.serverDoctor, client: null };
  writeRecord(io.home, rec);
  let n = 0, installedEnv = false;
  const fail = (msg) => { io.err(msg); io.err('  The client config was not changed. To stop what already started and clear the record: leeway-mcp isolate --undo'); cleanupSecrets(p, io, installedEnv); return 1; };
  for (const c of p.steps) {
    n++;
    if (c.skipIf && io.run(c.skipIf.cmd, c.skipIf.args, { capture: true }).status === 0) { io.out(`  ${n}. skipped (${c.skipIf.cmd} ${c.skipIf.args.join(' ')} succeeded): ${c.why}`); continue; }
    io.out(`  ${n}. ${showCmd(c)}${c.input != null ? '   (input from memory)' : ''}`);
    // the content piped in is the content planned: checked once more right before it leaves this process
    if (c.input != null && sha256(c.input) !== c.sha) return fail(`isolate: step ${n}: the content to send changed since the plan; stopped.`);
    const r = io.run(c.cmd, c.args, { capture: !!c.capture || !!c.verify, ...(c.input != null && { input: c.input }) });
    if (r.status !== 0) return fail(`isolate: step ${n} failed${r.error ? ` (${r.error})` : ` with exit code ${r.status}`}: ${showCmd(c)}`);
    if (c.secretDest) installedEnv = true;
    if (c.verify) {
      const got = String(r.stdout ?? '').trim().split(/\s+/)[0];
      if (got !== c.verify.sha) return fail(`isolate: step ${n}: ${c.verify.dest} is not what was planned (sha256 ${got || 'unreadable'}, expected ${c.verify.sha}); stopped before the service starts.`);
    }
  }
  io.out(`  waiting for ${new URL('/health', p.url)} ...`);
  const h = await waitHealthy(p.url, io);
  if (!h) {
    io.err(`isolate: the server did not answer at ${new URL('/health', p.url)}. The client config was not changed.`);
    io.err(p.mode === 'docker' ? `  See why: docker compose -p ${COMPOSE_PROJECT} logs leeway` : '  See why: journalctl -u leeway');
    io.err('  Then fix it and start it again, or undo: leeway-mcp isolate --undo');
    cleanupSecrets(p, io, installedEnv);
    return 1;
  }
  // what answers there takes the agent token and refuses a wrong one, as doctor checks it (isolateDoctorCheck), before
  // the client config is rewritten (red-team 3 of 1.9.0, I-1): a /health answer alone is whatever holds the port, and the
  // client would send it the agent token. The wrong token is derived from the right one and a fresh random value, so it
  // is never the agent token
  const right = await postStatus(io.fetch, p.url, p.httpToken, 3000);
  const wrong = await postStatus(io.fetch, p.url, sha256(`not-the-agent-token\n${p.httpToken}\n${io.random(24).toString('hex')}`).slice(0, 48), 3000);
  if (right == null || right === 401 || right >= 500 || wrong !== 401) {
    io.err(`isolate: something answers /health as leeway-mcp at ${p.url}, but it does not check the agent token as Leeway does (the agent token: ${right ?? 'no answer'}, a wrong one: ${wrong ?? 'no answer'}; Leeway answers 401 to the wrong one). Another program may hold port ${p.port}. The client config was not changed.`);
    io.err(p.mode === 'docker' ? `  See what runs: docker compose -p ${COMPOSE_PROJECT} ps, and what else listens on port ${p.port}` : `  See what runs: systemctl status leeway, and what else listens on port ${p.port}`);
    io.err('  Then fix it and run this again, or undo: leeway-mcp isolate --undo');
    cleanupSecrets(p, io, installedEnv);
    return 1;
  }
  if (p.client) {
    let b;
    try { b = rewriteClient(p, io, stamp); } catch (e) {
      io.err(`isolate: the server runs at ${p.url}, but the ${p.client.label} config could not be changed: ${e.message}`);
      writeRecord(io.home, { ...rec, status: 'active' });
      return 1;
    }
    rec.client = { id: p.client.id, label: p.client.label, file: p.client.file, key: p.client.key, name: p.client.name, existed: !!p.client.previous, fileExisted: p.client.fileExisted, backup: b.backup, backupSha: b.backupSha, previousSha: b.previousSha };
  }
  rec.status = 'active';
  rec.version = typeof h.version === 'string' && /^[\w.+-]{1,32}$/.test(h.version) ? h.version : null;
  writeRecord(io.home, rec);
  io.out('');
  io.out(`Done: Leeway ${rec.version ?? ''} answers at ${p.url} (${p.mode === 'docker' ? `container, project ${COMPOSE_PROJECT}` : 'OS user leeway, unit leeway.service'}).`);
  if (rec.client) io.out(`${rec.client.label} now connects over HTTP (entry "${rec.client.name}" in ${rec.client.file}). Restart ${rec.client.label} to pick it up.`);
  else io.out(`Connect your client to ${p.url} with "Authorization: Bearer <LEEWAY_HTTP_TOKEN from ${path.join(p.dir, 'agent.env')}>", for example:\n  claude mcp add --transport http leeway ${p.url} --header "Authorization: Bearer $(grep ^LEEWAY_HTTP_TOKEN= ${path.join(p.dir, 'agent.env').split(path.sep).join('/')} | cut -d= -f2)"`);
  io.out('Next:');
  io.out(`  ${p.mode === 'docker' ? `docker compose -f ${path.join(p.dir, 'docker-compose.yml')} run --rm leeway init-wallet` : 'leeway-owner init-wallet'}   (the isolated server's own wallet)`);
  io.out(`  ${p.serverDoctor}   (the server's own checks)`);
  io.out('  leeway-mcp doctor   (the isolation row reads this setup)');
  io.out('  leeway-mcp isolate --undo   (back to stdio; the isolated server\'s data is kept)');
  return 0;
}

/* ------------------------------------------------------------------ undo */
export function planUndo(args, io) {
  let rec;
  try { rec = readRecord(io.home); } catch (e) { return { error: e.message, code: 1 }; }
  if (!rec || rec.status === 'undone') return { error: `nothing to undo: no isolate record at ${recordFile(io.home)}`, code: 1 };
  const bad = recordProblem(rec, io);
  if (bad) return { error: `the record ${recordFile(io.home)} names ${bad}: isolate did not write that, so --undo does not act on it. Check the file; if you removed the setup by hand, delete it.`, code: 1 };
  const steps = [];
  // the project name, not a compose file path from the record: `down` finds the containers by their project label
  if (rec.mode === 'docker') steps.push({ cmd: 'docker', args: ['compose', '-p', COMPOSE_PROJECT, 'down'], why: `stop and remove the server container (the volume ${COMPOSE_PROJECT}_leeway-data with its state is kept)` });
  else steps.push({ cmd: io.uid === 0 ? 'systemctl' : 'sudo', args: io.uid === 0 ? ['disable', '--now', 'leeway'] : ['systemctl', 'disable', '--now', 'leeway'], why: 'stop the service and keep it from starting at boot (the user, /var/lib/leeway and /etc/leeway are kept)' });
  let client = null;
  if (rec.client) {
    const c = rec.client;
    let cur = null, problem = null;
    try { cur = readConfig(c.file).json?.[c.key]?.[c.name] ?? null; } catch (e) { problem = e.message; }
    let previous = null;
    if (c.backup && !problem) {
      try {
        const text = fs.readFileSync(c.backup, 'utf8');
        if (sha256(text) !== c.backupSha) problem = `the backup ${c.backup} changed since isolate wrote it (sha256 differs)`;
        else previous = JSON.parse(text || '{}')?.[c.key]?.[c.name] ?? null;
      } catch (e) { problem = `the backup ${c.backup} cannot be read: ${e.message}`; }
    }
    if (!problem && previous != null && (typeof previous !== 'object' || Array.isArray(previous))) problem = 'the backed-up entry is not an object';
    if (!problem && (previous ? sha256(JSON.stringify(previous)) : null) !== (c.previousSha ?? null)) problem = 'the backed-up entry is not the one isolate replaced';
    if (!problem && cur && entryUrl(cur) !== rec.url && !args.flags.has('force')) problem = `entry "${c.name}" no longer points at ${rec.url} (${entryText(cur)}): it changed since isolate; pass --force to put the old entry back anyway`;
    client = { ...c, previous, current: cur, problem };
  }
  return { rec, steps, client };
}

function undoLines(u, { dryRun, home }) {
  const L = [`leeway-mcp isolate --undo${dryRun ? ' (dry run: nothing is changed)' : ''}`, ''];
  if (u.client) {
    if (u.client.problem) L.push(`Client config: left as it is: ${u.client.problem}`);
    else L.push(`Client config: ${u.client.label} ${u.client.file}\n  entry "${u.client.name}": http ${u.rec.url}  ->  ${u.client.previous ? entryText(u.client.previous) : 'removed (isolate added it)'}${u.client.backup ? ` (from ${u.client.backup})` : ''}\n  only this entry changes.`);
  } else L.push('Client config: none was changed by isolate.');
  L.push('', 'Commands it runs:');
  u.steps.forEach((c, i) => L.push(`  ${i + 1}. ${showCmd(c)}\n      ${c.why}`));
  L.push('', `Then ${recordFile(home)} is renamed, so doctor no longer reads this setup. The generated folder ${u.rec.dir} and the backups stay.`);
  return L;
}

async function applyUndo(u, io) {
  let code = 0;
  if (u.client && !u.client.problem) {
    const c = u.client;
    const cfg = readConfig(c.file);
    const servers = cfg.json[c.key] && typeof cfg.json[c.key] === 'object' && !Array.isArray(cfg.json[c.key]) ? cfg.json[c.key] : (cfg.json[c.key] = {});
    if (c.previous) servers[c.name] = c.previous; else delete servers[c.name];
    writeAtomic(c.file, `${JSON.stringify(cfg.json, null, 2)}\n`);
    io.out(`  ${c.label}: entry "${c.name}" ${c.previous ? 'restored' : 'removed'} in ${c.file}`);
  } else if (u.client?.problem) code = 1;
  for (const c of u.steps) {
    io.out(`  ${showCmd(c)}`);
    const r = io.run(c.cmd, c.args, { capture: false });
    if (r.status !== 0) { io.err(`isolate --undo: \`${showCmd(c)}\` failed${r.error ? ` (${r.error})` : ''}: stop the server by hand (docs/ISOLATE.md).`); code = 1; }
  }
  const stamp = io.now().toISOString().replace(/[:.]/g, '-');
  fs.renameSync(recordFile(io.home), path.join(path.dirname(recordFile(io.home)), `isolate.undone-${stamp}.json`));
  io.out(code ? 'Undo finished with problems (above).' : 'Undone. Restart your MCP client to pick up the stdio entry.');
  return code;
}

/* ------------------------------------------------------------------ entry */
// exit codes (docs/EXIT_CODES.md): 0 done (or a dry run), 1 refused or failed here (no Docker, no systemd, node in the home
// folder; nothing changed unless the message says so), 2 a usage error (an unknown option or client, a malformed value)
export async function isolateMain(argv, over = {}) {
  const io = defaultIo(over);
  let args;
  try { args = parseArgs(argv); } catch (e) { io.err(`isolate: ${e.message}\n${USAGE}`); return 2; }
  const dryRun = args.flags.has('dry-run');
  if (args.flags.has('undo')) {
    const u = planUndo(args, io);
    if (u.error) { io.err(`isolate --undo: ${u.error}`); return u.code; }
    for (const l of undoLines(u, { dryRun, home: io.home })) io.out(l);
    if (dryRun) return 0;
    if (!args.flags.has('yes')) {
      const ok = await io.confirm('Type yes to undo: ');
      if (ok !== true) { io.err(ok === null ? 'isolate --undo: no terminal to confirm on; rerun with --yes after reading the plan above. Nothing was changed.' : 'isolate --undo: not confirmed. Nothing was changed.'); return 1; }
    }
    return applyUndo(u, io);
  }
  const p = await planIsolate(args, io);
  if (p.error) { io.err(`isolate: ${p.error}`); return p.code; }
  for (const l of planLines(p, { dryRun })) io.out(l);
  if (dryRun) { io.out(''); io.out('Dry run: no file written, no command run, no client config changed.'); return 0; }
  if (!args.flags.has('yes')) {
    const ok = await io.confirm('\nType yes to go ahead: ');
    if (ok !== true) { io.err(ok === null ? 'isolate: no terminal to confirm on; rerun with --yes after reading the plan above (or --dry-run). Nothing was changed.' : 'isolate: not confirmed. Nothing was changed.'); return 1; }
  }
  return applyIsolate(p, io);
}

/* ------------------------------------------------------------------ doctor */
const defaultDoctorRun = (cmd, args) => defaultRun(cmd, args, { capture: true, timeout: 8000 });
/** Is the isolated server running where the record says? `docker ps` for the compose project, or the unit as user leeway. */
function runtimeCheck(rec, { run, env, platform, exists }) {
  if (rec.mode === 'docker') {
    if (!findOnPath('docker', { env, platform, exists })) return { ok: false, why: 'docker is not on this PATH, so doctor cannot see the container' };
    const r = run('docker', ['ps', '--filter', `label=com.docker.compose.project=${COMPOSE_PROJECT}`, '--filter', 'label=com.docker.compose.service=leeway', '--filter', 'status=running', '--format', '{{.ID}}']);
    return r.status === 0 && String(r.stdout ?? '').trim() ? { ok: true } : { ok: false, why: `no running container of project ${COMPOSE_PROJECT}` };
  }
  if (platform !== 'linux') return { ok: false, why: 'a user-mode record on a system that is not Linux' };
  const a = run('systemctl', ['is-active', 'leeway']);
  if (a.status !== 0 || String(a.stdout ?? '').trim() !== 'active') return { ok: false, why: 'leeway.service is not active' };
  const u = run('systemctl', ['show', '-p', 'User', '--value', 'leeway']);
  return String(u.stdout ?? '').trim() === 'leeway' ? { ok: true } : { ok: false, why: 'leeway.service does not run as the user leeway' };
}

/**
 * The isolation row's view of an `isolate` setup, for a doctor that runs outside it (as your user, where it sees no
 * container and no separate user): null without a record; otherwise `{ ok, detail, fix }`. Green only when (C-4) the
 * record is one isolate could have written (recordProblem), the server answers /health as leeway-mcp, it takes the agent
 * token and refuses a wrong one (a stand-in that answers anything is not it), the container or unit is running as
 * recorded (`docker ps` / `systemctl`), and the client entry isolate wrote still points at it. Still signals: whoever can
 * use Docker or sudo can fake them, and doctor cannot see whether the agent can.
 */
export async function isolateDoctorCheck({ home = os.homedir(), fetchImpl = globalThis.fetch, timeoutMs = 3000, run = defaultDoctorRun, env = process.env, platform = process.platform, exists = fs.existsSync, random = crypto.randomBytes } = {}) {
  let rec;
  try { rec = readRecord(home); } catch (e) { return { ok: false, detail: `the isolate record cannot be read: ${e.message}`, fix: `run \`leeway-mcp isolate --undo\`, or delete ${recordFile(home)} if you removed the setup by hand` }; }
  if (!rec || rec.status === 'undone') return null;
  const bad = recordProblem(rec, { platform, home, env });
  if (bad) return { ok: false, detail: `the isolate record ${recordFile(home)} names ${bad}: not a record isolate writes`, fix: `if you did not edit it, something running as your user did; run \`leeway-mcp isolate --undo\` or delete the file, then \`leeway-mcp isolate\` again. See ${GUIDE}` };
  const how = rec.mode === 'docker' ? 'Docker container' : 'OS user leeway (systemd)';
  const fix = `start the isolated server (${rec.mode === 'docker' ? `docker compose -f ${path.join(rec.dir, 'docker-compose.yml')} up -d leeway` : 'sudo systemctl start leeway'}) and check it with ${rec.mode === 'docker' ? `\`docker compose -f ${path.join(rec.dir, 'docker-compose.yml')} run --rm leeway doctor\`` : '`leeway-owner doctor`'}; or go back with \`leeway-mcp isolate --undo\`. See ${GUIDE}`;
  if (rec.status !== 'active') return { ok: false, detail: `leeway-mcp isolate (${how}) did not finish`, fix };
  const health = String(new URL('/health', rec.url));
  const h = await getJson(fetchImpl, health, timeoutMs);
  if (!h || h.name !== 'leeway-mcp') return { ok: false, detail: `leeway-mcp isolate (${how}): nothing answers as leeway-mcp at ${health}`, fix };
  // the agent token: from the client entry isolate wrote, else from agent.env
  let cur = null, why = null, token = null;
  if (rec.client) {
    try { cur = readConfig(rec.client.file).json?.[rec.client.key]?.[rec.client.name] ?? null; } catch (e) { why = e.message; }
    if (why || !cur || cur.command || entryUrl(cur) !== rec.url) return { ok: false, detail: `leeway-mcp isolate (${how}): the server answers, but the ${rec.client.label} entry "${rec.client.name}" ${why ? 'cannot be read' : cur ? `is ${entryText(cur)}, not ${rec.url}` : 'is gone'}`, fix: `point it back at ${rec.url} (\`leeway-mcp isolate --undo\` then \`leeway-mcp isolate --client ${rec.client.id}\`), or remove the stdio entry` };
    token = String(cur.headers?.Authorization ?? cur.headers?.authorization ?? '').replace(/^Bearer\s+/i, '') || null;
  } else {
    try { token = (fs.readFileSync(path.join(rec.dir, 'agent.env'), 'utf8').match(/^LEEWAY_HTTP_TOKEN=([0-9a-f]{16,128})$/m) ?? [])[1] ?? null; } catch { token = null; }
  }
  if (!token) return { ok: false, detail: `leeway-mcp isolate (${how}): no agent token to check the server with`, fix };
  const right = await postStatus(fetchImpl, rec.url, token, timeoutMs);
  const wrong = await postStatus(fetchImpl, rec.url, random(24).toString('hex'), timeoutMs);
  if (right == null || right === 401 || right >= 500 || wrong !== 401) return { ok: false, detail: `leeway-mcp isolate (${how}): the server at ${rec.url} does not check the agent token as Leeway does (agent token: ${right ?? 'no answer'}, a wrong one: ${wrong ?? 'no answer'}, expected 401 for the wrong one)`, fix };
  const rt = runtimeCheck(rec, { run, env, platform, exists });
  if (!rt.ok) return { ok: false, detail: `leeway-mcp isolate (${how}): the server answers at ${rec.url}, but ${rt.why}: doctor cannot confirm it is the isolated one`, fix };
  const version = typeof h.version === 'string' && /^[\w.+-]{1,32}$/.test(h.version) ? h.version : '?';
  return { ok: true, detail: `leeway-mcp isolate: ${how} running, Leeway ${version} answers at ${rec.url} and checks the agent token${rec.client ? ` · ${rec.client.label} connects over HTTP` : ''} · isolated only if the agent cannot ${rec.mode === 'docker' ? 'use Docker' : 'sudo or act as leeway'} (signals, not proof)` };
}
