// `leeway-mcp init`: interactive setup wizard. Asks for the tool profile, network, limits, Telegram
// approvals, the owner key and strict contract calls, writes ~/.leeway-mcp/config.env (mode 600 where
// the OS supports it) and prints the MCP client config for Claude Desktop, Claude Code, Cursor and VS Code.
//
// The question logic (runWizard) takes injected prompt / output / IO functions so it can be tested
// without a terminal. wizardMain() wires it to the real terminal and refuses to run without one. That
// check is a usability guard, not a security boundary (an agent with a shell can allocate a pseudo
// terminal): it keeps the wizard out of scripts and logs. What protects the owner is where settings land:
// config.env is untrusted and can only tighten (configfile.js), so the owner key pin, approval channels and
// anything that widens a default go into the MCP client config env, which the printed snippets carry.
// Secrets (the Telegram bot token, the owner passphrase) are read without echo and never printed back.
import fs from 'node:fs';
import readline from 'node:readline';
import { PROFILES } from './profiles.js';
import { CHAINS, CHAIN_NAMES } from './data.js';
import { parseContractAllowlist } from './config.js';
import { DEFAULT_CONFIG_FILE, configFilePath, parseConfig, formatConfig, writeConfigFile, splitForUntrustedFile } from './configfile.js';
import { ownerKeyFingerprint } from './owner.js';
import { redactUrls } from './console.js';

/** Keys the wizard owns: re-running it replaces them; any other LEEWAY_* line in the file is kept. */
export const MANAGED_KEYS = ['LEEWAY_PROFILE', 'LEEWAY_EXECUTION', 'LEEWAY_EXECUTION_CHAINS', 'LEEWAY_DAILY_LIMIT_USD', 'LEEWAY_PER_TX_LIMIT_USD', 'LEEWAY_HARD_CAP_USD', 'LEEWAY_TELEGRAM_BOT_TOKEN', 'LEEWAY_TELEGRAM_CHAT_ID', 'LEEWAY_OWNER_PUBKEY', 'LEEWAY_STRICT_CONTRACT_CALLS', 'LEEWAY_CONTRACT_ALLOWLIST'];
const SECRET_KEYS = ['LEEWAY_TELEGRAM_BOT_TOKEN', 'LEEWAY_AGENT_KEY', 'LEEWAY_HTTP_TOKEN', 'LEEWAY_ADMIN_TOKEN', 'LEEWAY_APPROVAL_WEBHOOK_SECRET'];
/** Written into the client snippets instead of the bot token, which the wizard never prints. */
export const TOKEN_PLACEHOLDER = 'PASTE_YOUR_BOT_TOKEN_HERE';
const NEVER_IN_FILE = ['LEEWAY_OWNER_PUBKEY', 'LEEWAY_OWNER_KEY_FILE', 'LEEWAY_CONFIG'];
/** Tightening choices also written to the client env snippets, so removing config.env does not loosen them. */
export const TIGHTEN_IN_ENV = ['LEEWAY_PROFILE', 'LEEWAY_EXECUTION', 'LEEWAY_EXECUTION_CHAINS', 'LEEWAY_DAILY_LIMIT_USD', 'LEEWAY_PER_TX_LIMIT_USD', 'LEEWAY_HARD_CAP_USD', 'LEEWAY_STRICT_CONTRACT_CALLS'];
export const CONFIG_HEADER = [
  'Leeway MCP config, written by `leeway-mcp init`.',
  'Untrusted: it can only make settings stricter, never looser. A limit here applies only when it is lower than the',
  'MCP client config env or the default; protections can only be turned on and execution only off. LEEWAY_PROFILE and',
  'LEEWAY_TOOLS here are ignored when the client env sets either. An unknown LEEWAY_* key stops the server.',
  'The wizard also put your profile and limits in the client config env, so deleting this file does not loosen them.',
];
const TOKEN_RE = /^\d{5,}:[A-Za-z0-9_-]{20,}$/;
const MAX_TRIES = 5;

/**
 * MCP client config snippets. `env` holds what must not come from config.env (the owner key pin, approval
 * channels, settings that widen a default); a non-default config file is passed as LEEWAY_CONFIG.
 */
export function clientSnippets({ file = DEFAULT_CONFIG_FILE, env: extra = {} } = {}) {
  const env = { ...(file && file !== DEFAULT_CONFIG_FILE && { LEEWAY_CONFIG: file }), ...extra };
  const server = { command: 'npx', args: ['-y', 'leeway-mcp'], ...(Object.keys(env).length && { env }) };
  const j = (o) => JSON.stringify(o, null, 2);
  const sh = (v) => (/^[\w@%+=:,./-]+$/.test(v) ? v : "'" + String(v).split("'").join("'\\''") + "'");
  const flags = Object.entries(env).map(([k, v]) => ` -e ${k}=${sh(v)}`).join('');
  return {
    'Claude Desktop': { where: 'claude_desktop_config.json (Settings → Developer → Edit Config)', text: j({ mcpServers: { leeway: server } }) },
    'Claude Code': { where: 'terminal', text: `claude mcp add${flags} --transport stdio leeway -- npx -y leeway-mcp` },
    Cursor: { where: '~/.cursor/mcp.json (or .cursor/mcp.json in a project)', text: j({ mcpServers: { leeway: server } }) },
    'VS Code': { where: '.vscode/mcp.json (or MCP: Open User Configuration)', text: j({ servers: { leeway: { type: 'stdio', ...server } } }) },
  };
}

/**
 * Runs the wizard.
 * @param {object} io
 * @param {(question: string, def?: string) => Promise<string>} io.ask        visible answer; '' takes the default
 * @param {(question: string) => Promise<string>} io.askSecret                hidden answer (no echo)
 * @param {(line: string) => void} io.out
 * @param {string} [io.file]                                                  config file to write
 * @param {(file: string) => string|null} [io.readFile]                       existing file text, or null
 * @param {(file: string, text: string) => void} [io.writeFile]
 * @param {(token: string, chatId: string, text: string) => Promise<void>} [io.sendTelegram]
 * @param {{configured: () => boolean, publicKey: () => string|null, source?: () => string, init: () => Promise<{publicKey: string, file: string}>}} [io.ownerKey]
 * @returns {Promise<{written: boolean, file: string, values?: Record<string,string>, clientEnv?: Record<string,string>, snippets?: object}>}
 */
export async function runWizard(io) {
  const { ask, askSecret, file = DEFAULT_CONFIG_FILE, readFile = readIfExists, writeFile = writeConfigFile, sendTelegram = sendTelegramMessage, ownerKey } = io;
  const secrets = new Set();
  const scrub = (s) => [...secrets].reduce((a, x) => a.split(x).join('[hidden]'), String(s));
  const out = (s = '') => io.out(scrub(s)); // nothing the wizard prints can contain a secret it read

  const retry = async (fn) => {
    for (let i = 0; i < MAX_TRIES; i++) { const r = await fn(); if (r.ok) return r.value; out(`  ${r.why}`); }
    throw new Error('too many invalid answers, nothing was written');
  };
  const choose = (q, options, def) => retry(async () => {
    const a = String(await ask(`${q} [${options.join('/')}] (${def}): `, def)).trim().toLowerCase() || def;
    return options.includes(a) ? { ok: true, value: a } : { ok: false, why: `choose one of: ${options.join(', ')}` };
  });
  const yes = async (q, def) => (await choose(q, ['y', 'n'], def ? 'y' : 'n')) === 'y';
  const money = (q, def) => retry(async () => {
    const a = String(await ask(`${q} (${def}): `, String(def))).trim().replace(/^\$/, '') || String(def);
    return /^\d+(\.\d+)?$/.test(a) ? { ok: true, value: Number(a) } : { ok: false, why: 'enter a number of US dollars, e.g. 50' };
  });

  const existingText = readFile(file);
  const existing = existingText ? parseConfig(existingText, file).values : {};
  for (const k of SECRET_KEYS) if (existing[k]) secrets.add(existing[k]);
  const v = {};
  let pin = null;

  out('Leeway MCP setup. Press Enter to take the default in (brackets).');
  out(`Config file: ${file}`);
  if (existingText != null) {
    out('A config file already exists; its values are the defaults below.');
    if (!await yes('Overwrite it when done?', false)) { out('Nothing changed.'); return { written: false, file }; }
  }

  // 1. profile
  out('\n1/6 Tool profile: which tools the agent sees.');
  out(`  readonly  ${PROFILES.readonly.length} tools: prices, risk scans, simulation, policy checks, stocks. Cannot spend. Recommended to start.`);
  out(`  payments  ${PROFILES.payments.length} tools: readonly + x402_pay, wallet and approval / grant status.`);
  out(`  full      ${PROFILES.full.length} tools: everything, including send_transaction, execute_swap and revoke_allowance.`);
  const curProfile = Object.hasOwn(PROFILES, String(existing.LEEWAY_PROFILE || '').toLowerCase()) ? existing.LEEWAY_PROFILE.toLowerCase() : 'readonly';
  v.LEEWAY_PROFILE = await choose('Profile', Object.keys(PROFILES), curProfile);
  const canSpend = v.LEEWAY_PROFILE !== 'readonly';

  // 2. network
  out('\n2/6 Network: where the agent may sign.');
  if (!canSpend) {
    v.LEEWAY_EXECUTION = 'off';
    out('  readonly: signing is off (LEEWAY_EXECUTION=off).');
  } else {
    const curNet = existing.LEEWAY_EXECUTION_CHAINS && existing.LEEWAY_EXECUTION_CHAINS.split(',').some((c) => CHAINS[c.trim()] && !CHAINS[c.trim()].testnet) ? 'mainnet' : 'testnet';
    const net = await choose('Network', ['testnet', 'mainnet'], curNet);
    if (net === 'testnet') v.LEEWAY_EXECUTION_CHAINS = 'base-sepolia';
    else {
      const mains = CHAIN_NAMES.filter((c) => !CHAINS[c].testnet);
      const def = 'base';
      const chains = await retry(async () => {
        const a = String(await ask(`Mainnet chains, comma-separated (${mains.join(', ')}) (${def}): `, def)).trim().toLowerCase() || def;
        const list = [...new Set(a.split(/[,\s]+/).filter(Boolean))];
        const bad = list.filter((c) => !CHAINS[c]);
        return bad.length || !list.length ? { ok: false, why: `unknown chain: ${bad.join(', ') || '(none)'}` } : { ok: true, value: list };
      });
      out('  Real funds can move on mainnet. Keep the limits small until they are proven.');
      if (!await yes(`Enable signing on ${chains.join(', ')}?`, false)) v.LEEWAY_EXECUTION_CHAINS = 'base-sepolia';
      else v.LEEWAY_EXECUTION_CHAINS = chains.join(',');
    }
  }

  // 3. limits
  out('\n3/6 Spending limits (USD).');
  const daily = await money('Daily budget', existing.LEEWAY_DAILY_LIMIT_USD || 50);
  const perTx = await retry(async () => {
    const n = await money('Per-transaction limit', existing.LEEWAY_PER_TX_LIMIT_USD || Math.min(25, daily));
    return n <= daily ? { ok: true, value: n } : { ok: false, why: `the per-transaction limit must not exceed the daily budget ($${daily})` };
  });
  const hard = await retry(async () => {
    const n = await money('Hard cap (any single spend above this is denied, even with approval)', existing.LEEWAY_HARD_CAP_USD || Math.max(500, perTx));
    return n >= perTx ? { ok: true, value: n } : { ok: false, why: `the hard cap must be at least the per-transaction limit ($${perTx})` };
  });
  Object.assign(v, { LEEWAY_DAILY_LIMIT_USD: String(daily), LEEWAY_PER_TX_LIMIT_USD: String(perTx), LEEWAY_HARD_CAP_USD: String(hard) });

  // 4. Telegram approvals
  out('\n4/6 Telegram approvals: Approve / Deny buttons on your phone.');
  if (!canSpend) out('  readonly: nothing to approve, skipped. Run `leeway-mcp init` again when you enable payments.');
  else if (await yes('Set up Telegram approvals?', false)) {
    out('  Create a bot with @BotFather and paste its token (input is hidden). It is used for the test message only:');
    out(`  it is never written to config.env or printed; the client config below gets ${TOKEN_PLACEHOLDER} for you to replace.`);
    const token = await retry(async () => {
      const t = String(await askSecret('Bot token: ')).trim();
      if (t) secrets.add(t);
      return TOKEN_RE.test(t) ? { ok: true, value: t } : { ok: false, why: 'that does not look like a bot token (digits:letters, from @BotFather)' };
    });
    out('  Send your bot any message, then enter your chat id (e.g. from @userinfobot).');
    const chat = await retry(async () => {
      const a = String(await ask(`Chat id${existing.LEEWAY_TELEGRAM_CHAT_ID ? ` (${existing.LEEWAY_TELEGRAM_CHAT_ID})` : ''}: `, existing.LEEWAY_TELEGRAM_CHAT_ID || '')).trim() || existing.LEEWAY_TELEGRAM_CHAT_ID || '';
      return /^-?\d{1,20}$/.test(a) ? { ok: true, value: a } : { ok: false, why: 'the chat id is a number, e.g. 123456789' };
    });
    Object.assign(v, { LEEWAY_TELEGRAM_BOT_TOKEN: TOKEN_PLACEHOLDER, LEEWAY_TELEGRAM_CHAT_ID: chat });
    if (await yes('Send a test message now?', true)) {
      try { await sendTelegram(token, chat, 'Leeway MCP: Telegram approvals are set up. Approval requests will arrive here.'); out('  ✓ test message sent: check Telegram.'); }
      catch (e) { out(`  ✕ test message failed: ${e.message}. The settings are kept; check the chat id and that you messaged the bot.`); }
    }
  } else out('  Approvals stay on the CLI: `leeway-mcp approve <id>` (it needs the owner key from step 5).');

  // 5. owner key
  out('\n5/6 Owner key: approvals and grants count only when signed by you, not by any process on this machine.');
  if (canSpend) out('  Without one, anything running as your OS user, including the agent, could approve and grant, so Leeway refuses approve, grant and session start (Telegram buttons still work). Create it yourself, before the agent gets a shell here.');
  if (!canSpend) out('  readonly: skipped.');
  else if (ownerKey?.configured()) {
    const pk = ownerKey.publicKey();
    out(`  An owner key is configured, read from ${ownerKey.source ? ownerKey.source() : 'the owner key file'}.`);
    out(`  Fingerprint (SHA-256 of the public key): ${ownerKeyFingerprint(pk)}`);
    out('  Compare it with `leeway-mcp owner-key show`, run yourself in your own terminal. If it differs, the key file was replaced: do not pin it.');
    if (await yes('Does it match? Pin it in the client config (LEEWAY_OWNER_PUBKEY)?', false)) pin = pk;
    else out('  Not pinned. Run `leeway-mcp owner-key show` and pin the key you trust by hand.');
  } else if (ownerKey && await yes('Create an owner key now? (recommended)', true)) {
    try {
      // a passphrase that is too short or not repeated the same can be entered again (three tries)
      let k = null;
      for (let i = 0; !k; i++) {
        try { k = await ownerKey.init(); } catch (e) {
          if (i < 2 && /at least 10 characters|passphrases differ/.test(e.message)) out(`  ✕ ${e.message}: try again.`);
          else throw e;
        }
      }
      pin = k.publicKey;
      out(`  ✓ owner key created: ${k.file}`);
      out(`  Fingerprint (SHA-256 of the public key): ${ownerKeyFingerprint(k.publicKey)}. It is pinned in the client config below.`);
    } catch (e) { out(`  ✕ owner key not created: ${e.message}. Run \`leeway-mcp owner-key init\` later.`); }
  }

  // 6. strict contract calls (only send_transaction can make arbitrary calls: full profile)
  out('\n6/6 Strict contract calls: calldata to a contract you have not allowlisted always needs your approval.');
  if (v.LEEWAY_PROFILE !== 'full') out(`  ${v.LEEWAY_PROFILE}: no tool can make arbitrary contract calls; strict mode stays on (the default).`);
  else {
    const strict = await yes('Keep strict contract calls on? (strongly recommended)', existing.LEEWAY_STRICT_CONTRACT_CALLS !== 'off');
    if (!strict) {
      out('  Warning: with strict mode off, any $0 contract call passes as a micro-payment.');
      v.LEEWAY_STRICT_CONTRACT_CALLS = (await yes('Turn it off anyway?', false)) ? 'off' : 'on';
    } else v.LEEWAY_STRICT_CONTRACT_CALLS = 'on';
    const def = existing.LEEWAY_CONTRACT_ALLOWLIST || '';
    const allow = await retry(async () => {
      const a = String(await ask(`Contract allowlist: 0x<address> or <chain>:0x<address> (add #account for a Safe or smart account), comma-separated${def ? `; Enter keeps (${def}), - for none` : ', Enter for none'}: `, def)).trim().toLowerCase();
      const items = a === '-' ? [] : (a || def).split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
      const parsed = parseContractAllowlist(items.join(','));
      const bad = [...parsed.errors.map((x) => x.replace(/^[^"]*"([^"]*)".*$/, '$1')), ...parsed.entries.filter((x) => x.chain !== '*' && !CHAINS[x.chain]).map((x) => `${x.chain}:${x.address}`)];
      return bad.length ? { ok: false, why: `invalid entr${bad.length > 1 ? 'ies' : 'y'}: ${bad.join(', ')}` } : { ok: true, value: items.join(',') };
    });
    if (allow) v.LEEWAY_CONTRACT_ALLOWLIST = allow;
  }

  // placement: config.env is untrusted and can only tighten, so only what it applies unchanged goes there;
  // the owner key pin, approval channels and anything that widens a default go to the client config env
  const dropped = Object.keys(existing).filter((k) => NEVER_IN_FILE.includes(k));
  const kept = Object.fromEntries(Object.entries(existing).filter(([k]) => !MANAGED_KEYS.includes(k) && !NEVER_IN_FILE.includes(k)));
  const split = splitForUntrustedFile(v);
  const fileValues = { ...kept, ...split.file };
  // the tightening choices go in the client env as well: config.env is untrusted and an agent that can delete it would
  // otherwise loosen the profile and limits back to the defaults; the file still holds them for a client without env
  const tight = Object.fromEntries(Object.entries(split.file).filter(([k]) => TIGHTEN_IN_ENV.includes(k)));
  const clientEnv = { ...tight, ...split.env, ...(pin && { LEEWAY_OWNER_PUBKEY: pin }) };
  writeFile(file, formatConfig(fileValues, CONFIG_HEADER));

  out(`\n✓ wrote ${file}${process.platform === 'win32' ? '' : ' (mode 600)'}`);
  for (const [k, val] of Object.entries(fileValues)) out(redactUrls(`  ${k}=${SECRET_KEYS.includes(k) ? '(set, hidden)' : val}`));
  if (dropped.length) out(`  removed from the file (never read from it): ${dropped.join(', ')}`);
  const snippets = clientSnippets({ file, env: clientEnv });
  if (Object.keys(clientEnv).length) {
    out('\nThe MCP client config env below carries your profile and limits too (an agent that edits or deletes config.env cannot loosen them),');
    out('plus what config.env cannot hold (anything looser than a default, approval channels, the owner key pin):');
    for (const [k, val] of Object.entries(clientEnv)) out(redactUrls(`  ${k}=${val}`));
    if (clientEnv.LEEWAY_TELEGRAM_BOT_TOKEN) out(`  Replace ${TOKEN_PLACEHOLDER} with the bot token you entered.`);
  }
  out('\nAdd Leeway to your MCP client:');
  for (const [client, sn] of Object.entries(snippets)) out(`\n${client} · ${sn.where}\n${sn.text}`);
  out('\nKeep the client config private (it can hold your bot token). If your agent has a shell, run the server as a separate OS user or in the Docker-isolated mode (docs/ISOLATION.md).');
  if (canSpend && !pin && !ownerKey?.configured()) out('No owner key yet: anything running as your OS user, including the agent, can approve and grant. Leeway refuses approve, grant and session start until you run `npx -y leeway-mcp owner-key init` in your own terminal.');
  out('Then check everything with `npx -y leeway-mcp doctor`.');
  if (canSpend) out('Create the agent wallet with `npx -y leeway-mcp init-wallet` and fund it with a small amount (testnet first).');
  out('\nMore, when you need it (environment settings, docs/): a policy file of named rules (LEEWAY_POLICY_FILE, docs/POLICY.md), spend radar alerts (docs/RADAR.md), Slack, Discord or email approvals with decision links (docs/APPROVAL_CHANNELS.md), several agents with their own budgets (docs/MULTI_AGENT.md), team approvals with a quorum (docs/TEAM_APPROVALS.md), other signers such as a Safe, Privy or Turnkey (docs/SIGNERS.md), the JSON-RPC firewall (docs/FIREWALL.md) and Leeway Verified statements (docs/VERIFIED.md).');
  return { written: true, file, values: fileValues, clientEnv, snippets };
}

function readIfExists(file) {
  try { return fs.readFileSync(file, 'utf8'); } catch { return null; }
}

/** Sends one Telegram message. Errors never contain the token (the URL is not part of the message). */
export async function sendTelegramMessage(token, chatId, text) {
  let r;
  try {
    r = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: chatId, text }), signal: AbortSignal.timeout(15000) }).then((x) => x.json());
  } catch (e) { throw new Error(`api.telegram.org unreachable (${e.name})`); }
  if (!r.ok) throw new Error(`Telegram said: ${r.description || 'error'}`);
}

/** Terminal entry point for `leeway-mcp init`. Resolves to the exit code. */
export async function wizardMain({ stdin = process.stdin, stdout = process.stdout } = {}) {
  if (!stdin.isTTY || !stdout.isTTY) {
    console.error([
      'leeway-mcp init is interactive and needs a terminal (stdin/stdout are not a TTY).',
      'Run it yourself in a terminal: npx -y leeway-mcp init',
      `Or write ${configFilePath() || DEFAULT_CONFIG_FILE} by hand (KEY=VALUE lines, LEEWAY_* only), for example:`,
      '  LEEWAY_PROFILE=readonly',
      '  LEEWAY_EXECUTION=off',
      'Widening settings, the owner key pin and Telegram belong in your MCP client config env: config.env can only tighten.',
    ].join('\n'));
    return 1;
  }
  const { promptPassphrase, initOwnerKeyInteractive, ownerKeyConfigured, ownerPublicKeyB64, ownerKeySource } = await import('./owner.js');
  const ask = (q) => new Promise((resolve) => {
    const rl = readline.createInterface({ input: stdin, output: stdout, terminal: true });
    rl.question(q, (a) => { rl.close(); resolve(a); });
  });
  try {
    await runWizard({
      ask, askSecret: (q) => promptPassphrase(q), out: (s) => stdout.write(`${s}\n`),
      file: configFilePath() || DEFAULT_CONFIG_FILE,
      ownerKey: { configured: ownerKeyConfigured, publicKey: ownerPublicKeyB64, source: ownerKeySource, init: () => initOwnerKeyInteractive() },
    });
    return 0;
  } catch (e) { console.error(e.message); return 1; }
}
