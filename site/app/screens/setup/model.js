// Setup wizard model: what `npx -y leeway-mcp setup` asks, what to answer, and what it writes. Pure and browser-safe.
//
// The truth is server/src on main (8708a58c, leeway-mcp 1.9.0), not this file. Every list, prompt, default and output
// below is a copy of it, and test/model.test.mjs proves each one against the real code:
//   - CLIENTS: setup.js SETUP_CLIENTS and the paths of setupTargets() (scan-core.js clientLocations);
//   - PROFILES: profiles.js PROFILES (tool counts); MAINNETS: data.js CHAINS without testnets;
//   - answers(): the questions of init.js runWizard, in order, as `setup` runs it (ownerKeyAlways). The test answers the
//     real wizard with them and checks every question it asks against the prompt here;
//   - clientEnv(): runWizard's clientEnv (the client env setup writes), placement by configfile.js splitForUntrustedFile;
//   - configFile() / claudeAdd(): setup.js planConfigEdit (the file setup writes for a new client config) and init.js
//     clientSnippets (the `claude mcp add` line), byte for byte;
//   - sessionCommand(): init.js sessionCommand.
// TEMPLATES_110 are the limits of the agent templates (server/src/agent-templates/*.json; built as 1.10, first on npm in
// 1.14.0), labelled with core/versions.js TEMPLATES_SINCE wherever they show; only their three limits are used here
// (setup asks for those).

import { TEMPLATES_SINCE } from '../../core/versions.js';

export const NPX = 'npx -y leeway-mcp';
export const SETUP_CMD = `${NPX} setup`;
export const DOCTOR_CMD = `${NPX} doctor`;
export const OWNER_KEY_CMD = `${NPX} owner-key init`;
export const OWNER_KEY_SHOW_CMD = `${NPX} owner-key show`;
/** setup.js: "whoever creates the owner key first is the owner". One sentence for the owner key step. */
export const OWNER_KEY_WHY = 'Whoever creates the owner key first is the owner, so create it yourself, in your own terminal, before an AI agent gets a shell on that machine.';

/**
 * The four clients `setup` writes (setup.js SETUP_CLIENTS), with the config files setupTargets() names. `kind` is the
 * config shape: mcpServers JSON, or VS Code's `servers`. Paths: ~ is your home folder, %APPDATA% and %USERPROFILE% are
 * Windows', <project> is the folder you run setup in (it takes `--project <dir>` for another one).
 */
export const CLIENTS = Object.freeze([
  { id: 'claude-desktop', name: 'Claude Desktop', kind: 'mcpServers', icon: 'spark',
    user: { darwin: '~/Library/Application Support/Claude/claude_desktop_config.json', win32: '%APPDATA%\\Claude\\claude_desktop_config.json', linux: '~/.config/Claude/claude_desktop_config.json' }, project: null },
  { id: 'claude-code', name: 'Claude Code', kind: 'mcpServers', icon: 'console',
    user: null, project: '.mcp.json' },
  { id: 'cursor', name: 'Cursor', kind: 'mcpServers', icon: 'ext',
    user: { darwin: '~/.cursor/mcp.json', win32: '%USERPROFILE%\\.cursor\\mcp.json', linux: '~/.cursor/mcp.json' }, project: '.cursor/mcp.json' },
  { id: 'vscode', name: 'VS Code', kind: 'vscode-servers', icon: 'more',
    user: { darwin: '~/Library/Application Support/Code/User/mcp.json', win32: '%APPDATA%\\Code\\User\\mcp.json', linux: '~/.config/Code/User/mcp.json' }, project: '.vscode/mcp.json' },
].map(Object.freeze));
export const PLATFORMS = Object.freeze([['darwin', 'macOS'], ['win32', 'Windows'], ['linux', 'Linux']]);
export const clientById = (id) => CLIENTS.find((c) => c.id === id) ?? null;

/** profiles.js PROFILES, with the tool count of each (checked by the test). */
export const PROFILES = Object.freeze([
  { id: 'readonly', title: 'Read-only', tools: 26, can: 'Market data, risk scans, simulation and policy checks. It cannot spend.', tag: 'Start here' },
  { id: 'payments', title: 'Payments', tools: 32, can: 'Read-only, plus x402_pay, the wallet and the approval status tools.', tag: 'Pays APIs' },
  { id: 'full', title: 'Full', tools: 36, can: 'Every tool, including send_transaction, execute_swap and revoke_allowance.', tag: 'Everything' },
].map(Object.freeze));
export const profileById = (id) => PROFILES.find((p) => p.id === id) ?? null;
/** data.js CHAINS that are not testnets, in data.js order (checked by the test). */
export const MAINNETS = Object.freeze(['ethereum', 'base', 'arbitrum', 'optimism', 'polygon', 'bsc', 'avalanche', 'robinhood', 'gnosis', 'celo', 'mode', 'hyperevm', 'elysium']);
export const TESTNET = 'base-sepolia';

/** The wizard's own defaults (init.js step 3; configfile.js NUM: the defaults Leeway runs with). */
export const DEFAULT_LIMITS = Object.freeze({ daily: 50, perTx: 25, hard: 500 });
/** The three limits of each agent template (server/src/agent-templates/<name>.json; checked by the test). */
export const TEMPLATES_110 = Object.freeze([
  { id: 'read-only', title: 'Read-only agent', daily: 0, perTx: 0, hard: 0, companion: 'read-only-research' },
  { id: 'research-agent', title: 'Research agent', daily: 3, perTx: 0.5, hard: 2, companion: 'x402-api-consumer' },
  { id: 'devops-agent', title: 'DevOps agent', daily: 25, perTx: 10, hard: 50, companion: 'x402-api-consumer' },
  { id: 'shopping-agent', title: 'Shopping agent', daily: 40, perTx: 20, hard: 100, companion: null },
  { id: 'trading-bot', title: 'Trading bot', daily: 50, perTx: 20, hard: 200, companion: 'dex-trader' },
].map(Object.freeze));
export const LIMIT_PRESETS = Object.freeze([
  Object.freeze({ id: 'defaults', title: 'Leeway defaults', ...DEFAULT_LIMITS, since: null }),
  ...TEMPLATES_110.map((t) => Object.freeze({ id: t.id, title: t.title, daily: t.daily, perTx: t.perTx, hard: t.hard, since: TEMPLATES_SINCE })),
]);

/** The session defaults of init.js SESSION_DEFAULTS. */
export const SESSION_DEFAULTS = Object.freeze({ budgetUsd: 1, perPaymentUsd: 0.1, maxPayments: 10, hours: 8 });
// LEEWAY_SESSION_MAX_HOURS and min(LEEWAY_GRANT_MAX_USD, LEEWAY_HARD_CAP_USD) of a terminal with Leeway's defaults
// (policy.js): what the running process allows when setup starts the session
const SHELL_SESSION_MAX_HOURS = 24;
const SHELL_MAX_USD = 50;

const MONEY = /^\d+(\.\d+)?$/;
const CHAT_RE = /^-?\d{1,20}$/;
/** An owner public key as `owner-key show` prints it: Ed25519, base64 SPKI (scan-core.js isOwnerPubkey). */
export const PUBKEY_RE = /^MCowBQYDK2VwAyEA[A-Za-z0-9+/]{43}=$/;
// an exact public host name the session question takes without a follow-up question: ASCII, two labels or more, a
// letter-led top label (no IP), no port, no wildcard, not a local network name (init.js localHostKind)
const HOST_RE = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const LOCAL_RE = /(^|\.)(localhost|local|internal|lan|home|corp|intranet|localdomain)$/;

/** A plain number of dollars as the wizard reads and writes it ("0.5", "50"). */
export const num = (x) => String(Number(x));
const isMoney = (x) => MONEY.test(String(x ?? '').trim());

/** Merchant hosts typed into the app -> {hosts, bad} (lower case, de-duplicated, at most 20). */
export function parseHosts(text) {
  const list = [...new Set(String(text ?? '').toLowerCase().split(/[,\s]+/).filter(Boolean))];
  const bad = list.filter((h) => !HOST_RE.test(h) || LOCAL_RE.test(h));
  return { hosts: list.filter((h) => !bad.includes(h)).slice(0, 20), bad, tooMany: list.length > 20 };
}

/** The choices the screen collects, with every default filled in. */
export function defaults() {
  return {
    client: 'claude-desktop', platform: 'darwin', profile: 'readonly',
    network: 'testnet', chains: ['base'], isolated: false,
    preset: 'defaults', daily: DEFAULT_LIMITS.daily, perTx: DEFAULT_LIMITS.perTx, hard: DEFAULT_LIMITS.hard,
    telegram: false, chatId: '',
    session: false, merchants: '', budget: SESSION_DEFAULTS.budgetUsd, perPayment: SESSION_DEFAULTS.perPaymentUsd, maxPayments: SESSION_DEFAULTS.maxPayments, hours: SESSION_DEFAULTS.hours,
    hasKey: false, pubkey: '',
  };
}

export const canSpend = (c) => c.profile !== 'readonly';
const mainnetOn = (c) => canSpend(c) && c.network === 'mainnet' && c.chains.length > 0;
/** The chains signing is on for, as the wizard writes LEEWAY_EXECUTION_CHAINS. */
export const chainsOf = (c) => (mainnetOn(c) ? MAINNETS.filter((m) => c.chains.includes(m)).join(',') : TESTNET);
const sessionMax = (c) => Math.min(SHELL_MAX_USD, Number(c.daily), Number(c.hard));

/** What is wrong with the choices, per field ({} when nothing). Same rules as the wizard's own retries. */
export function problems(c) {
  const p = {};
  if (!clientById(c.client)) p.client = 'Choose a client.';
  if (!profileById(c.profile)) p.profile = 'Choose a profile.';
  for (const k of ['daily', 'perTx', 'hard']) if (!isMoney(c[k])) p[k] = 'A number of US dollars, like 50.';
  if (!p.daily && !p.perTx && Number(c.perTx) > Number(c.daily)) p.perTx = `At most the daily budget ($${num(c.daily)}).`;
  if (!p.perTx && !p.hard && Number(c.hard) < Number(c.perTx)) p.hard = `At least the per-transaction limit ($${num(c.perTx)}).`;
  if (canSpend(c) && c.network === 'mainnet' && !c.chains.length) p.chains = 'Pick at least one chain, or stay on testnet.';
  if (canSpend(c) && c.telegram && !CHAT_RE.test(String(c.chatId).trim())) p.chatId = 'Your chat id is a number, like 123456789.';
  if (String(c.pubkey ?? '').trim() && !PUBKEY_RE.test(String(c.pubkey).trim())) p.pubkey = 'Paste the "public key" line of owner-key show: 60 characters, starting MCowBQ.';
  if (canSpend(c) && c.session) {
    const { hosts, bad, tooMany } = parseHosts(c.merchants);
    const max = sessionMax(c);
    if (!hosts.length && !bad.length) p.merchants = 'Name at least one merchant host, like api.example.com.';
    else if (bad.length) p.merchants = `Not a public host name here: ${bad.slice(0, 3).join(', ')}. Wildcards, ports, IPs and local names: type them in the terminal.`;
    else if (tooMany) p.merchants = 'A session covers at most 20 hosts.';
    if (!(max > 0)) p.budget = 'A session needs a daily budget and a hard cap above $0.';
    else if (!isMoney(c.budget) || !(Number(c.budget) > 0) || Number(c.budget) > max) p.budget = `Above $0 and at most $${num(max)}.`;
    if (!p.budget && (!isMoney(c.perPayment) || !(Number(c.perPayment) > 0) || Number(c.perPayment) > Number(c.budget))) p.perPayment = `Above $0 and at most the session budget ($${num(c.budget)}).`;
    if (!/^\d+$/.test(String(c.maxPayments)) || Number(c.maxPayments) < 1 || Number(c.maxPayments) > 100000) p.maxPayments = 'A whole number of payments, like 10.';
    if (!isMoney(c.hours) || !(Number(c.hours) > 0) || Number(c.hours) > SHELL_SESSION_MAX_HOURS) p.hours = `Above 0 and at most ${SHELL_SESSION_MAX_HOURS} hours.`;
  }
  return p;
}

// configfile.js splitForUntrustedFile: a setting goes to config.env when the untrusted file can hold it unchanged
// (it only tightens a default), otherwise to the client env. Leeway's defaults: the limits of DEFAULT_LIMITS, signing on
// base-sepolia only, strict contract calls on. A Telegram chat or bot token never comes from the file.
function fileTakes(k, v) {
  if (k === 'LEEWAY_PROFILE') return true;
  if (k === 'LEEWAY_EXECUTION') return v === 'off';
  if (k === 'LEEWAY_EXECUTION_CHAINS') return v.split(',').every((x) => x === TESTNET);
  if (k === 'LEEWAY_DAILY_LIMIT_USD') return Number(v) <= DEFAULT_LIMITS.daily;
  if (k === 'LEEWAY_PER_TX_LIMIT_USD') return Number(v) <= DEFAULT_LIMITS.perTx;
  if (k === 'LEEWAY_HARD_CAP_USD') return Number(v) <= DEFAULT_LIMITS.hard;
  if (k === 'LEEWAY_STRICT_CONTRACT_CALLS') return v === 'on';
  return false;
}
const TIGHTEN_IN_ENV = new Set(['LEEWAY_PROFILE', 'LEEWAY_EXECUTION', 'LEEWAY_EXECUTION_CHAINS', 'LEEWAY_DAILY_LIMIT_USD', 'LEEWAY_PER_TX_LIMIT_USD', 'LEEWAY_HARD_CAP_USD', 'LEEWAY_STRICT_CONTRACT_CALLS']);
/** init.js TOKEN_PLACEHOLDER: the snippets carry it instead of the bot token, which nothing here ever sees. */
export const TOKEN_PLACEHOLDER = 'PASTE_YOUR_BOT_TOKEN_HERE';
/** setup.js NEVER_WRITTEN, the part the wizard can produce: setup never writes the bot token into a client config. */
const NEVER_WRITTEN = new Set(['LEEWAY_TELEGRAM_BOT_TOKEN']);

/** The wizard's settings, in its order (runWizard `v`). */
function wizardValues(c) {
  const v = [['LEEWAY_PROFILE', c.profile]];
  if (!canSpend(c)) v.push(['LEEWAY_EXECUTION', 'off']);
  else v.push(['LEEWAY_EXECUTION_CHAINS', chainsOf(c)]);
  v.push(['LEEWAY_DAILY_LIMIT_USD', num(c.daily)], ['LEEWAY_PER_TX_LIMIT_USD', num(c.perTx)], ['LEEWAY_HARD_CAP_USD', num(c.hard)]);
  if (canSpend(c) && c.telegram) v.push(['LEEWAY_TELEGRAM_BOT_TOKEN', TOKEN_PLACEHOLDER], ['LEEWAY_TELEGRAM_CHAT_ID', String(c.chatId).trim()]);
  if (c.profile === 'full') v.push(['LEEWAY_STRICT_CONTRACT_CALLS', 'on']);
  return v;
}

/**
 * runWizard's clientEnv for these choices: the tightening settings config.env takes (they go in the client env too),
 * then what config.env cannot hold, then the owner key pin when one is pasted.
 */
export function clientEnv(c) {
  const v = wizardValues(c);
  const tight = v.filter(([k, x]) => fileTakes(k, x) && TIGHTEN_IN_ENV.has(k));
  const envOnly = v.filter(([k, x]) => !fileTakes(k, x));
  const pin = String(c.pubkey ?? '').trim();
  return Object.fromEntries([...tight, ...envOnly, ...(PUBKEY_RE.test(pin) ? [['LEEWAY_OWNER_PUBKEY', pin]] : [])]);
}
/** The settings init writes to ~/.leeway-mcp/config.env (the untrusted file): the ones it can hold unchanged. */
export function configEnvFile(c) {
  return Object.fromEntries(wizardValues(c).filter(([k, x]) => fileTakes(k, x)));
}

/** setup.js planConfigEdit for a client config that does not exist yet: the file setup writes (env without secrets). */
export function configFile(kindOrClient, env) {
  const kind = typeof kindOrClient === 'string' ? kindOrClient : kindOrClient.kind;
  const want = Object.fromEntries(Object.entries(env).filter(([k, v]) => typeof v === 'string' && !NEVER_WRITTEN.has(k) && !/^PASTE_[A-Z_]+_HERE$/.test(v)));
  const entry = { ...(kind === 'vscode-servers' && { type: 'stdio' }), command: 'npx', args: ['-y', 'leeway-mcp'], ...(Object.keys(want).length && { env: want }) };
  return `${JSON.stringify({ [kind === 'vscode-servers' ? 'servers' : 'mcpServers']: { leeway: entry } }, null, 2)}\n`;
}
/** The keys configFile leaves out (setup.js "Not written (secrets and placeholders are never written)"). */
export const notWritten = (env) => Object.keys(env).filter((k) => NEVER_WRITTEN.has(k) || /^PASTE_[A-Z_]+_HERE$/.test(String(env[k])));

// init.js clientSnippets: a value goes into the shell line as it is when it is plain, otherwise single-quoted
const sh = (v) => (/^[\w@%+=:,./-]+$/.test(v) ? v : `'${String(v).split("'").join("'\\''")}'`);
/** init.js clientSnippets['Claude Code']: the `claude mcp add` line (user scope; setup does not write ~/.claude.json). */
export function claudeAdd(env) {
  return `claude mcp add${Object.entries(env).map(([k, v]) => ` -e ${k}=${sh(v)}`).join('')} --transport stdio leeway -- npx -y leeway-mcp`;
}

/** The session terms the answers give (init.js askSession), or null without a session. */
export function sessionTerms(c) {
  if (!canSpend(c) || !c.session) return null;
  const { hosts } = parseHosts(c.merchants);
  if (!hosts.length) return null;
  return { merchants: hosts, budgetUsd: Number(c.budget), perPaymentUsd: Number(c.perPayment), maxPayments: Number(c.maxPayments), hours: Number(c.hours) };
}
/** init.js sessionCommand: `leeway-mcp session start` for those terms. */
export function sessionCommand(t) {
  return `${NPX} session start ${t.merchants.map((m) => `--merchant ${m}`).join(' ')} --budget ${t.budgetUsd} --per-payment ${t.perPaymentUsd} --max-payments ${t.maxPayments} --hours ${t.hours}`;
}

/** The command to run: setup in the project folder for Claude Code (its project .mcp.json), plain setup otherwise. */
export function setupCommand(c) {
  return c.client === 'claude-code' ? `cd <your project> && ${SETUP_CMD}` : SETUP_CMD;
}
/** Where setup writes for this client: the user file for the platform, and the project file (or null). */
export function configPaths(c) {
  const cl = clientById(c.client);
  if (!cl) return { user: null, project: null };
  return { user: cl.user ? cl.user[c.platform] ?? cl.user.darwin : null, project: cl.project ? `<project>/${cl.project}` : null };
}

/**
 * The questions setup asks (init.js runWizard with setup's owner key step), in order, with the answer for these choices.
 * Each item: {q: the start of the question as the terminal prints it, a: what to type ('' = Enter, the default),
 * say: a short label, secret: true for an answer only you type (never in this app)}.
 */
export function answers(c) {
  const out = [];
  const ask = (q, a, say, extra = {}) => out.push({ q, a: String(a), say, ...extra });
  const spend = canSpend(c);
  ask('Profile [readonly/payments/full]', c.profile, 'Tool profile');
  if (spend) {
    ask('Network [testnet/mainnet]', c.network === 'mainnet' && c.chains.length ? 'mainnet' : 'testnet', 'Network');
    if (mainnetOn(c)) {
      ask('Mainnet chains, comma-separated', chainsOf(c), 'Mainnet chains');
      if (c.isolated) ask('Enable signing on', 'y', 'Signing (isolated Leeway)', { note: 'Asked only when setup sees a container or a separate OS user.' });
      else ask('Type "not isolated" to enable signing on', 'not isolated', 'Signing as your OS user', { note: 'Asked when setup sees no container and no separate OS user.' });
    }
  }
  ask('Daily budget', num(c.daily), 'Daily budget');
  ask('Per-transaction limit', num(c.perTx), 'Per transaction');
  ask('Hard cap (any single spend above this is denied, even with approval)', num(c.hard), 'Hard cap');
  if (spend) {
    ask('Set up Telegram approvals? [y/n]', c.telegram ? 'y' : 'n', 'Telegram approvals');
    if (c.telegram) {
      ask('Bot token:', 'your bot token from @BotFather', 'Bot token', { secret: true, note: 'Hidden as you type. It never goes into a file; add it to the client env yourself.' });
      ask('Chat id', String(c.chatId).trim(), 'Chat id');
      ask('Send a test message now? [y/n]', 'y', 'Test message');
    }
  }
  if (c.hasKey) ask('Does it match? Pin it in the client config (LEEWAY_OWNER_PUBKEY)? [y/n]', 'y', 'Pin your owner key', { note: `Only if the fingerprint matches ${OWNER_KEY_SHOW_CMD}, run by you.` });
  else {
    ask('Create an owner key now? (recommended) [y/n]', 'y', 'Owner key');
    ask('New owner passphrase (10+ chars):', 'your passphrase, twice', 'Passphrase', { secret: true, note: 'Hidden as you type. Only you know it: it signs approvals.' });
  }
  const t = sessionTerms(c);
  if (spend) {
    ask('Set up a budget session? [y/n]', t ? 'y' : 'n', 'Approve once');
    if (t) {
      ask('Merchant hosts, comma-separated', t.merchants.join(','), 'Merchant hosts');
      ask('Session budget, in total', num(t.budgetUsd), 'Session budget');
      ask('Cap per payment', num(t.perPaymentUsd), 'Cap per payment');
      ask('Maximum number of payments', String(t.maxPayments), 'Payments');
      ask('Expires after how many hours', num(t.hours), 'Hours');
    }
  }
  if (c.profile === 'full') {
    ask('Keep strict contract calls on? (strongly recommended) [y/n]', 'y', 'Strict contract calls');
    ask('Contract allowlist:', '', 'Contract allowlist', { note: 'Enter for none. Every call to another contract asks you.' });
  }
  if (t) ask('Start this session now? [y/n]', 'y', 'Start the session', { note: 'It asks your passphrase to sign it.' });
  return out;
}
