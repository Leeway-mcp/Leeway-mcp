// `leeway-mcp init`: interactive setup wizard. Asks for the tool profile, network, limits, Telegram
// approvals, the owner key and strict contract calls, writes ~/.leeway-mcp/config.env (mode 600 where
// the OS supports it) and prints the MCP client config for Claude Desktop, Claude Code, Cursor and VS Code.
//
// The question logic (runWizard) takes injected prompt / output / IO functions so it can be tested
// without a terminal. wizardMain() wires it to the real terminal and refuses to run without one: a
// script or an agent's shell tool must not be able to configure the owner's wallet.
// Secrets (the Telegram bot token, the owner passphrase) are read without echo and never printed back.
import fs from 'node:fs';
import readline from 'node:readline';
import { PROFILES } from './profiles.js';
import { CHAINS, CHAIN_NAMES } from './data.js';
import { DEFAULT_CONFIG_FILE, configFilePath, parseConfig, formatConfig, writeConfigFile } from './configfile.js';

/** Keys the wizard owns: re-running it replaces them; any other LEEWAY_* line in the file is kept. */
export const MANAGED_KEYS = ['LEEWAY_PROFILE', 'LEEWAY_EXECUTION', 'LEEWAY_EXECUTION_CHAINS', 'LEEWAY_DAILY_LIMIT_USD', 'LEEWAY_PER_TX_LIMIT_USD', 'LEEWAY_HARD_CAP_USD', 'LEEWAY_TELEGRAM_BOT_TOKEN', 'LEEWAY_TELEGRAM_CHAT_ID', 'LEEWAY_OWNER_PUBKEY', 'LEEWAY_STRICT_CONTRACT_CALLS', 'LEEWAY_CONTRACT_ALLOWLIST'];
const SECRET_KEYS = ['LEEWAY_TELEGRAM_BOT_TOKEN', 'LEEWAY_AGENT_KEY', 'LEEWAY_HTTP_TOKEN', 'LEEWAY_ADMIN_TOKEN', 'LEEWAY_APPROVAL_WEBHOOK_SECRET'];
const TOKEN_RE = /^\d{5,}:[A-Za-z0-9_-]{20,}$/;
const ALLOW_RE = /^(?:([a-z0-9-]+):)?(0x[0-9a-f]{40})$/;
const MAX_TRIES = 5;

/** MCP client config snippets. The settings live in the config file, so the snippets carry none. */
export function clientSnippets({ file = DEFAULT_CONFIG_FILE } = {}) {
  const env = file && file !== DEFAULT_CONFIG_FILE ? { LEEWAY_CONFIG: file } : undefined;
  const server = { command: 'npx', args: ['-y', 'leeway-mcp'], ...(env && { env }) };
  const j = (o) => JSON.stringify(o, null, 2);
  return {
    'Claude Desktop': { where: 'claude_desktop_config.json (Settings → Developer → Edit Config)', text: j({ mcpServers: { leeway: server } }) },
    'Claude Code': { where: 'terminal', text: `claude mcp add${env ? ` -e LEEWAY_CONFIG=${JSON.stringify(file)}` : ''} --transport stdio leeway -- npx -y leeway-mcp` },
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
 * @param {{configured: () => boolean, publicKey: () => string|null, init: () => Promise<{publicKey: string, file: string}>}} [io.ownerKey]
 * @returns {Promise<{written: boolean, file: string, values?: Record<string,string>, snippets?: object}>}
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
  if (existing.LEEWAY_TELEGRAM_BOT_TOKEN) secrets.add(existing.LEEWAY_TELEGRAM_BOT_TOKEN);
  const v = {};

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
  const curProfile = PROFILES[String(existing.LEEWAY_PROFILE || '').toLowerCase()] ? existing.LEEWAY_PROFILE.toLowerCase() : 'readonly';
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
  else if (await yes('Set up Telegram approvals?', Boolean(existing.LEEWAY_TELEGRAM_BOT_TOKEN))) {
    let token = null;
    if (existing.LEEWAY_TELEGRAM_BOT_TOKEN && await yes('Keep the bot token already in the config file?', true)) token = existing.LEEWAY_TELEGRAM_BOT_TOKEN;
    if (!token) {
      out('  Create a bot with @BotFather and paste its token (input is hidden).');
      token = await retry(async () => {
        const t = String(await askSecret('Bot token: ')).trim();
        if (t) secrets.add(t);
        return TOKEN_RE.test(t) ? { ok: true, value: t } : { ok: false, why: 'that does not look like a bot token (digits:letters, from @BotFather)' };
      });
    }
    out('  Send your bot any message, then enter your chat id (e.g. from @userinfobot).');
    const chat = await retry(async () => {
      const a = String(await ask(`Chat id${existing.LEEWAY_TELEGRAM_CHAT_ID ? ` (${existing.LEEWAY_TELEGRAM_CHAT_ID})` : ''}: `, existing.LEEWAY_TELEGRAM_CHAT_ID || '')).trim() || existing.LEEWAY_TELEGRAM_CHAT_ID || '';
      return /^-?\d{1,20}$/.test(a) ? { ok: true, value: a } : { ok: false, why: 'the chat id is a number, e.g. 123456789' };
    });
    Object.assign(v, { LEEWAY_TELEGRAM_BOT_TOKEN: token, LEEWAY_TELEGRAM_CHAT_ID: chat });
    if (await yes('Send a test message now?', true)) {
      try { await sendTelegram(token, chat, 'Leeway MCP: Telegram approvals are set up. Approval requests will arrive here.'); out('  ✓ test message sent: check Telegram.'); }
      catch (e) { out(`  ✕ test message failed: ${e.message}. The settings are kept; check the chat id and that you messaged the bot.`); }
    }
  } else out('  Approvals stay on the CLI: `leeway-mcp approve <id>`.');

  // 5. owner key
  out('\n5/6 Owner key: approvals and grants count only when signed by you, not by any process on this machine.');
  if (!canSpend) out('  readonly: skipped.');
  else if (ownerKey?.configured()) {
    const pk = ownerKey.publicKey();
    out(`  An owner key exists (${pk.slice(0, 16)}…).`);
    if (await yes('Pin it in the config (LEEWAY_OWNER_PUBKEY) so a swapped key file is not trusted?', true)) v.LEEWAY_OWNER_PUBKEY = pk;
  } else if (ownerKey && await yes('Create an owner key now? (recommended)', true)) {
    try {
      const k = await ownerKey.init();
      v.LEEWAY_OWNER_PUBKEY = k.publicKey;
      out(`  ✓ owner key created: ${k.file} (pinned in the config).`);
    } catch (e) { out(`  ✕ owner key not created: ${e.message}. Run \`leeway-mcp owner-key init\` later.`); }
  } else if (existing.LEEWAY_OWNER_PUBKEY) v.LEEWAY_OWNER_PUBKEY = existing.LEEWAY_OWNER_PUBKEY;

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
      const a = String(await ask(`Contract allowlist: 0x<address> or <chain>:0x<address>, comma-separated${def ? `; Enter keeps (${def}), - for none` : ', Enter for none'}: `, def)).trim().toLowerCase();
      const items = a === '-' ? [] : (a || def).split(/[,\s]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
      const bad = items.filter((s) => { const m = ALLOW_RE.exec(s); return !m || (m[1] && !CHAINS[m[1]]); });
      return bad.length ? { ok: false, why: `invalid entr${bad.length > 1 ? 'ies' : 'y'}: ${bad.join(', ')}` } : { ok: true, value: items.join(',') };
    });
    if (allow) v.LEEWAY_CONTRACT_ALLOWLIST = allow;
  }

  // write: keep unmanaged lines of an existing file, replace the managed ones
  const merged = Object.fromEntries(Object.entries(existing).filter(([k]) => !MANAGED_KEYS.includes(k)));
  Object.assign(merged, v);
  writeFile(file, formatConfig(merged, ['Leeway MCP config, written by `leeway-mcp init`. Environment variables override these values.', 'Keep this file private: it can hold your Telegram bot token.']));

  out(`\n✓ wrote ${file}${process.platform === 'win32' ? '' : ' (mode 600)'}`);
  for (const [k, val] of Object.entries(merged)) out(`  ${k}=${SECRET_KEYS.includes(k) ? '(set, hidden)' : val}`);
  const snippets = clientSnippets({ file });
  out('\nAdd Leeway to your MCP client (the settings are read from the config file):');
  for (const [client, s] of Object.entries(snippets)) out(`\n${client} · ${s.where}\n${s.text}`);
  if (merged.LEEWAY_OWNER_PUBKEY) out(`\nStronger: also pin the owner key in the client config env (the environment beats the file): LEEWAY_OWNER_PUBKEY=${merged.LEEWAY_OWNER_PUBKEY}`);
  out('The config file is as sensitive as the key files: whoever can edit it can change your limits. If your agent has a shell, run the server as a separate OS user.');
  out('\nThen check everything with `npx -y leeway-mcp doctor`.');
  if (canSpend) out('Create the agent wallet with `npx -y leeway-mcp init-wallet` and fund it with a small amount (testnet first).');
  return { written: true, file, values: merged, snippets };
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
      'and pass settings as environment variables in your MCP client config instead.',
    ].join('\n'));
    return 1;
  }
  const { promptPassphrase, initOwnerKeyInteractive, ownerKeyConfigured, ownerPublicKeyB64 } = await import('./owner.js');
  const ask = (q) => new Promise((resolve) => {
    const rl = readline.createInterface({ input: stdin, output: stdout, terminal: true });
    rl.question(q, (a) => { rl.close(); resolve(a); });
  });
  try {
    await runWizard({
      ask, askSecret: (q) => promptPassphrase(q), out: (s) => stdout.write(`${s}\n`),
      file: configFilePath() || DEFAULT_CONFIG_FILE,
      ownerKey: { configured: ownerKeyConfigured, publicKey: ownerPublicKeyB64, init: () => initOwnerKeyInteractive() },
    });
    return 0;
  } catch (e) { console.error(e.message); return 1; }
}
