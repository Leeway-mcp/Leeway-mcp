// `leeway-mcp init`: interactive setup wizard. Asks for the tool profile, network, limits, Telegram
// approvals, the owner key, a budget session ("approve once", the default path when the agent can pay) and strict contract calls, writes ~/.leeway-mcp/config.env (mode 600 where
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
import { domainToUnicode } from 'node:url';
import { PROFILES } from './profiles.js';
import { CHAINS, CHAIN_NAMES } from './data.js';
import { parseContractAllowlist } from './config.js';
import { DEFAULT_CONFIG_FILE, configFilePath, parseConfig, formatConfig, writeConfigFile, splitForUntrustedFile } from './configfile.js';
import { ownerKeyFingerprint } from './owner.js';
import { redactUrls, isolationSignals, notIsolatedLines } from './console.js';
import { normSessionMerchant } from './hosts.js';

/** Keys the wizard owns: re-running it replaces them; any other LEEWAY_* line in the file is kept. */
export const MANAGED_KEYS = ['LEEWAY_PROFILE', 'LEEWAY_EXECUTION', 'LEEWAY_EXECUTION_CHAINS', 'LEEWAY_DAILY_LIMIT_USD', 'LEEWAY_PER_TX_LIMIT_USD', 'LEEWAY_HARD_CAP_USD', 'LEEWAY_TELEGRAM_BOT_TOKEN', 'LEEWAY_TELEGRAM_CHAT_ID', 'LEEWAY_OWNER_PUBKEY', 'LEEWAY_STRICT_CONTRACT_CALLS', 'LEEWAY_CONTRACT_ALLOWLIST'];
const SECRET_KEYS = ['LEEWAY_TELEGRAM_BOT_TOKEN', 'LEEWAY_AGENT_KEY', 'LEEWAY_HTTP_TOKEN', 'LEEWAY_ADMIN_TOKEN', 'LEEWAY_APPROVAL_WEBHOOK_SECRET'];
/** Written into the client snippets instead of the bot token, which the wizard never prints. */
export const TOKEN_PLACEHOLDER = 'PASTE_YOUR_BOT_TOKEN_HERE';
/** What `init` asks the owner to type to enable signing on a mainnet with no isolation seen (notIsolatedLines). */
export const NOT_ISOLATED_ACK = 'not isolated';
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
 * @param {boolean} [io.interactive]                                         true only on a terminal (wizardMain): a session may then be started
 * @param {(terms: object) => Promise<object>} [io.startSession]             starts the session (policy.js createSession), after the owner confirms
 * @param {() => boolean} [io.ownerProofRequired]                            owner.js ownerProofRequired (default: true): without an owner key the start is then not offered
 * @param {{sessionMaxHours: number, maxUsd: number, grantMaxUsdSetting?: string|null}} [io.limits]  the running server's session limits and its LEEWAY_GRANT_MAX_USD setting, for the session questions
 * @param {(token: string, chatId: string, text: string) => Promise<void>} [io.sendTelegram]
 * @param {{configured: () => boolean, publicKey: () => string|null, source?: () => string, init: () => Promise<{publicKey: string, file: string}>}} [io.ownerKey]
 * @param {boolean} [io.ownerKeyAlways]                                      `setup`: offer the owner key for every profile, readonly too
 * @param {boolean} [io.fromSetup]                                           `setup` runs the wizard (it writes the client configs itself)
 * @returns {Promise<{written: boolean, file: string, values?: Record<string,string>, clientEnv?: Record<string,string>, snippets?: object}>}
 */
export async function runWizard(io) {
  const { ask, askSecret, file = DEFAULT_CONFIG_FILE, readFile = readIfExists, writeFile = writeConfigFile, sendTelegram = sendTelegramMessage, ownerKey, isolation = () => isolationSignals() } = io;
  const secrets = new Set();
  const scrub = (s) => [...secrets].reduce((a, x) => a.split(x).join('[hidden]'), String(s));
  const out = (s = '') => io.out(scrub(s)); // nothing the wizard prints can contain a secret it read

  // the owner key file this run created (step 5): an abort after it must not say "nothing was written" (hands-on review
  // 1.9.0 pre-final, P2-1)
  let created = null;
  const retry = async (fn) => {
    for (let i = 0; i < MAX_TRIES; i++) { const r = await fn(); if (r.ok) return r.value; out(`  ${r.why}`); }
    throw new Error(created ? abortAfterKeyText(created, Boolean(io.fromSetup)) : 'too many invalid answers, nothing was written');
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
  out('\n1/7 Tool profile: which tools the agent sees.');
  out(`  readonly  ${PROFILES.readonly.length} tools: prices, risk scans, simulation, policy checks, stocks. Cannot spend. Recommended to start.`);
  out(`  payments  ${PROFILES.payments.length} tools: readonly + x402_pay, wallet and approval / grant status.`);
  out(`  full      ${PROFILES.full.length} tools: everything, including send_transaction, execute_swap and revoke_allowance.`);
  const curProfile = Object.hasOwn(PROFILES, String(existing.LEEWAY_PROFILE || '').toLowerCase()) ? existing.LEEWAY_PROFILE.toLowerCase() : 'readonly';
  v.LEEWAY_PROFILE = await choose('Profile', Object.keys(PROFILES), curProfile);
  const canSpend = v.LEEWAY_PROFILE !== 'readonly';

  // 2. network
  out('\n2/7 Network: where the agent may sign.');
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
      // real spend: steer to isolation, and make running as this OS user an explicit acknowledgement (AGENT_PROOF.md)
      out('  WARNING: set up this way, Leeway runs as your OS user. An agent with a shell or file tools as your user can read');
      out('  the agent wallet key and sign without Leeway, or rewrite Leeway\'s files. An owner key stops forged approvals but');
      out('  does not bound total spend against such an agent: only isolation does. For an agent with a shell, answer no here');
      out('  and run Leeway in the Docker-isolated mode or as a separate OS user (docs/AGENT_PROOF.md, docs/ISOLATION.md).');
      // no container and no separate OS user seen: a loud banner, and only the typed words enable signing (not Enter, not y)
      const iso = isolation();
      const banner = notIsolatedLines({ chains, iso });
      let enable;
      if (banner) {
        out('');
        for (const l of banner) out(`  ${l}`);
        const a = String(await ask(`Type "${NOT_ISOLATED_ACK}" to enable signing on ${chains.join(', ')} with Leeway running as your OS user, or press Enter to stay on testnet: `, '')).trim().toLowerCase();
        enable = a === NOT_ISOLATED_ACK;
        if (!enable) out(`  Not enabled: signing stays on testnet (base-sepolia).${a ? ` (You typed "${a.slice(0, 40)}", not "${NOT_ISOLATED_ACK}".)` : ''}`);
      } else {
        out(`  Isolation signal: ${iso.container ? `container ${iso.container}` : `separate OS user (uid ${iso.separateUser.uid})`}. That isolates Leeway only while the agent cannot reach the Docker daemon, root or this user (docs/AGENT_PROOF.md).`);
        enable = await yes(`Enable signing on ${chains.join(', ')} (the agent cannot reach this container or user)?`, false);
      }
      v.LEEWAY_EXECUTION_CHAINS = enable ? chains.join(',') : 'base-sepolia';
    }
  }

  // 3. limits
  out('\n3/7 Spending limits (USD).');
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
  out('\n4/7 Telegram approvals: Approve / Deny buttons on your phone.');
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
  out('\n5/7 Owner key: approvals and grants count only when signed by you, not by any process on this machine.');
  // `setup` (1.9.0, setup.js) creates the owner key whatever the profile: whoever creates it first is the owner, and a
  // readonly install that is widened later must not leave that race to the agent
  const keyStep = canSpend || Boolean(io.ownerKeyAlways);
  if (keyStep) out('  Without one, anything running as your OS user, including the agent, could approve and grant, so Leeway refuses approve, grant and session start (Telegram buttons still work). Create it yourself, before the agent gets a shell here.');
  if (!keyStep) out('  readonly: skipped.');
  else if (ownerKey?.configured()) {
    const pk = ownerKey.publicKey();
    out(`  An owner key is configured, read from ${ownerKey.source ? ownerKey.source() : 'the owner key file'}.`);
    out(`  Fingerprint (SHA-256 of the public key): ${ownerKeyFingerprint(pk)}`);
    out('  Compare it with `leeway-mcp owner-key show`, run yourself in your own terminal. If it differs, the key file was replaced: do not pin it.');
    // the default (P2-1): yes when no other key is pinned anywhere setup can see (an unpinned key is the state 1.9.0 exists
    // to prevent), no when the environment or a client config pins another key
    const pinDef = typeof ownerKey.pinDefault === 'function' ? Boolean(ownerKey.pinDefault(pk)) : false;
    if (await yes('Does it match? Pin it in the client config (LEEWAY_OWNER_PUBKEY)?', pinDef)) pin = pk;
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
      created = k.file;
      out(`  ✓ owner key created: ${k.file}`);
      // not "pinned" yet: nothing is written until the end (and setup asks for each client config) (P2-1)
      out(`  Fingerprint (SHA-256 of the public key): ${ownerKeyFingerprint(k.publicKey)}. ${io.fromSetup ? 'It is NOT pinned yet: setup offers to write its pin (LEEWAY_OWNER_PUBKEY) into each client config at the end.' : 'It is NOT pinned yet: put LEEWAY_OWNER_PUBKEY (below) in your MCP client config env.'}`);
    } catch (e) { out(`  ✕ owner key not created: ${e.message}. Run \`leeway-mcp owner-key init\` later.`); }
  }

  // 6. approve once: a budget session for the x402 merchants the agent pays (the default path for payments and full)
  // the session must fit the limits the server will run with after this wizard (red team AR-5): LEEWAY_GRANT_MAX_USD
  // when the file or the environment sets it, else the NEW daily budget (its default), and the NEW hard cap; never above
  // what the running process allows either (it is the one that starts the session now)
  const grantSetting = Number(existing.LEEWAY_GRANT_MAX_USD ?? io.limits?.grantMaxUsdSetting);
  const grantMax = Number.isFinite(grantSetting) && grantSetting > 0 ? grantSetting : daily;
  const session = canSpend ? await askSession({ ask, out, choose, yes, money, retry, daily, hard, grantMax, limits: io.limits }) : null;
  if (!canSpend) out('\n6/7 Budget session: readonly, nothing to pay, skipped.');

  // 7. strict contract calls (only send_transaction can make arbitrary calls: full profile)
  out('\n7/7 Strict contract calls: calldata to a contract you have not allowlisted always needs your approval.');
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
  if (keyStep && !pin && !ownerKey?.configured()) out('No owner key yet: anything running as your OS user, including the agent, can approve and grant. Leeway refuses approve, grant and session start until you create one in your own terminal: `npx -y leeway-mcp setup` (or `npx -y leeway-mcp owner-key init`).');
  if (!io.fromSetup) out('To have these settings written into your MCP client configs for you (a diff and a question per file, a backup of each): run `npx -y leeway-mcp setup` yourself, in your own terminal.');
  out('Then check everything with `npx -y leeway-mcp doctor`.');
  if (canSpend) out('Create the agent wallet with `npx -y leeway-mcp init-wallet` and fund it with a small amount (testnet first).');
  const started = session ? await startSessionStep({ session, out, yes, io, signed: Boolean(pin) || Boolean(ownerKey?.configured?.()) }) : null;
  out('\nMore, when you need it (environment settings, docs/): a policy file of named rules (LEEWAY_POLICY_FILE, docs/POLICY.md), spend radar alerts (docs/RADAR.md), Slack, Discord or email approvals with decision links (docs/APPROVAL_CHANNELS.md), several agents with their own budgets (docs/MULTI_AGENT.md), team approvals with a quorum (docs/TEAM_APPROVALS.md), other signers such as a Safe, Privy or Turnkey (docs/SIGNERS.md), the JSON-RPC firewall (docs/FIREWALL.md) and Leeway Verified statements (docs/VERIFIED.md).');
  return { written: true, file, values: fileValues, clientEnv, snippets, ...(created && { ownerKeyCreated: created }), ...(session && { session: { terms: session, command: sessionCommand(session), started } }) };
}

/**
 * The error a wizard abort gives once step 5 created the owner key file `file` (P2-1): the key exists, nothing else was
 * written and nothing pins it, and what to do next.
 */
export const abortAfterKeyText = (file, fromSetup = false) => `too many invalid answers. The owner key WAS created (${file}), but nothing else was written and it is NOT pinned in any client config. Next: run \`npx -y leeway-mcp setup\` again in your own terminal: it offers this key (compare the fingerprint, answer y to pin it) and writes the pin into your client configs${fromSetup ? '' : '; or add LEEWAY_OWNER_PUBKEY (\`leeway-mcp owner-key show\`) to the env block of your MCP client config yourself'}`;

/** Narrow defaults for the session the wizard proposes: small, short and counted. */
export const SESSION_DEFAULTS = { budgetUsd: 1, perPaymentUsd: 0.1, maxPayments: 10, hours: 8 };

/**
 * Step 6: the budget session ("approve once"). Asks for the merchant hosts, the session budget, the per-payment cap, the
 * maximum number of payments and the expiry, and returns the terms (or null when the owner skips it). Nothing is started
 * here: runWizard starts it at the end (startSessionStep), only on a terminal and only after the owner confirms.
 */
async function askSession({ ask, out, yes, money, retry, daily, hard, grantMax = daily, limits = {} }) {
  const maxHours = Number(limits.sessionMaxHours) > 0 ? Number(limits.sessionMaxHours) : 24;
  const maxUsd = Math.min(Number(limits.maxUsd) > 0 ? Number(limits.maxUsd) : Infinity, grantMax, hard);
  out('\n6/7 Approve once: a budget session for the x402 merchants your agent pays (recommended).');
  out('  Instead of approving every payment, you approve one session: a total, a cap per payment, a number of payments,');
  out('  an expiry and the exact merchant hosts. It never covers what the policy denies, a look-alike or new recipient, a');
  out('  payment without a price, a velocity limit or any other host; those still come to you.');
  if (!await yes('Set up a budget session?', true)) {
    out('  Skipped: every x402 payment above the micro-allowance asks you. Later, `leeway-mcp session suggest` proposes one from');
    out('  the payments you approved, and `leeway-mcp session start` starts one.');
    return null;
  }
  const merchants = await retry(async () => {
    const a = String(await ask('Merchant hosts, comma-separated (exact host names, e.g. api.example.com), or Enter to skip: ', '')).trim();
    // Enter skips the session (P2-1: an Enter-through wizard ended on "too many invalid answers" after the key existed)
    if (!a) return { ok: true, value: [] };
    const list = [];
    for (const raw of [...new Set(a.split(/[,\s]+/).filter(Boolean))]) {
      let m;
      try { m = normSessionMerchant(raw); } catch (e) { return { ok: false, why: `"${raw}" is not a host name a session can name: ${String(e.message).replace(/^invalid session merchant "[^"]*": /, '')} (no scheme, path or credentials; *.example.com for subdomains)` }; }
      list.push({ raw, m });
    }
    if (list.length > 20) return { ok: false, why: 'a session covers at most 20 hosts' };
    return { ok: true, value: list };
  });
  // the Unicode form of a stored merchant (keeps a "*." prefix and a port); control and bidi characters shown as "?"
  const unicodeHost = (m) => {
    const wild = m.startsWith('*.') ? '*.' : '';
    const [, host, port = ''] = /^(.*?)(:\d+)?$/.exec(wild ? m.slice(2) : m);
    const u = domainToUnicode(host) || host;
    return `${wild}${u}${port}`.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '?');
  };
  const kept = [];
  for (const { raw, m } of merchants) {
    // the spelling the session stores is what it matches: say so when it differs from what was typed
    const idn = /(^|\.)xn--/.test(m);
    // an internationalised name: the punycode the session stores, next to the Unicode form it stands for (P3-6)
    const shown = idn ? `${m} (${unicodeHost(m)})` : m;
    if (m !== raw) out(`  ${raw} is stored as ${m}${idn ? ` (punycode for ${unicodeHost(m)}: an internationalised name can imitate another one)` : ''}.`);
    else if (idn) out(`  ${m} is punycode for ${unicodeHost(m)}: an internationalised name can imitate another one.`);
    if (idn && !await yes(`Is ${shown} the merchant you mean?`, false)) { out(`  ${m} left out.`); continue; }
    if (m.startsWith('*.') && !await yes(`${m} covers every subdomain of ${m.slice(2)}. Keep it? (an exact host is narrower)`, false)) { out(`  ${m} left out.`); continue; }
    // an IP address or a local name is rarely a merchant (and http works only on loopback, with LEEWAY_SESSION_HTTP_LOOPBACK)
    const local = localHostKind(m);
    if (local && !await yes(`${m} is ${local}, not a public merchant host name. Keep it?`, false)) { out(`  ${m} left out.`); continue; }
    if (!kept.includes(m)) kept.push(m);
  }
  if (!merchants.length) { out('  No host: no session. Later, `leeway-mcp session suggest` proposes one from the payments you approved, and `leeway-mcp session start` starts one.'); return null; }
  if (!kept.length) { out('  No host left: no session.'); return null; }
  const budgetUsd = await retry(async () => {
    const n = await money('Session budget, in total', Math.min(SESSION_DEFAULTS.budgetUsd, daily, maxUsd));
    return n > 0 && n <= maxUsd ? { ok: true, value: n } : { ok: false, why: `the session budget must be above 0 and at most $${maxUsd} (the hard cap and LEEWAY_GRANT_MAX_USD)` };
  });
  const perPaymentUsd = await retry(async () => {
    const n = await money('Cap per payment', Math.min(SESSION_DEFAULTS.perPaymentUsd, budgetUsd));
    return n > 0 && n <= budgetUsd ? { ok: true, value: n } : { ok: false, why: `the cap per payment must be above 0 and at most the session budget ($${budgetUsd})` };
  });
  const maxPayments = await retry(async () => {
    const a = String(await ask(`Maximum number of payments (${SESSION_DEFAULTS.maxPayments}): `, String(SESSION_DEFAULTS.maxPayments))).trim() || String(SESSION_DEFAULTS.maxPayments);
    return /^\d+$/.test(a) && Number(a) >= 1 && Number(a) <= 100000 ? { ok: true, value: Number(a) } : { ok: false, why: 'enter a whole number of payments, e.g. 10' };
  });
  const hours = await retry(async () => {
    const def = Math.min(SESSION_DEFAULTS.hours, maxHours);
    const a = String(await ask(`Expires after how many hours (${def}): `, String(def))).trim() || String(def);
    return /^\d+(\.\d+)?$/.test(a) && Number(a) > 0 && Number(a) <= maxHours ? { ok: true, value: Number(a) } : { ok: false, why: `enter hours above 0 and at most ${maxHours} (LEEWAY_SESSION_MAX_HOURS)` };
  });
  return { merchants: kept, budgetUsd, perPaymentUsd, maxPayments, hours };
}

/** Why host `m` (normSessionMerchant output) is not a public merchant name: an IP address, a private or local name; or null. */
export function localHostKind(m) {
  const h = String(m).replace(/^\*\./, '').replace(/:\d+$/, '');
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(h)) {
    const [a, b] = h.split('.').map(Number);
    const priv = a === 10 || a === 127 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254) || a === 0;
    return priv ? 'a private or loopback IP address' : 'an IP address';
  }
  if (h === 'localhost' || h.endsWith('.localhost')) return 'a loopback name';
  if (!h.includes('.')) return 'a single-label (local network) name';
  if (/\.(local|internal|lan|home|corp|intranet|localdomain)$/.test(h)) return 'a local network name';
  return null;
}

/** The `leeway-mcp session start` command for the wizard's session terms (what the owner runs later, or now). */
export function sessionCommand(t) {
  return `npx -y leeway-mcp session start ${t.merchants.map((m) => `--merchant ${m}`).join(' ')} --budget ${t.budgetUsd} --per-payment ${t.perPaymentUsd} --max-payments ${t.maxPayments} --hours ${t.hours}`;
}
const sessionSummary = (t) => `x402 payments to ${t.merchants.join(', ')}: $${t.budgetUsd} in total, at most $${t.perPaymentUsd} per payment, at most ${t.maxPayments} payments, for ${t.hours}h`;

/**
 * The end of the wizard: start the session the owner described, or print the command. It starts only when the wizard
 * runs on a terminal (io.interactive, set by wizardMain from isTTY) and io.startSession exists, and only after the owner
 * confirms the summary. The session itself is created by policy.js createSession (owner key: signed with the passphrase;
 * team mode: refused there), so it is recorded in the ledger like any session. Returns the started session or null.
 */
async function startSessionStep({ session, out, yes, io, signed }) {
  const cmd = sessionCommand(session);
  out(`\nBudget session: ${sessionSummary(session)}.`);
  if (!io.interactive || typeof io.startSession !== 'function') {
    out('  Not started: starting a session needs you at a terminal. Run this yourself in your own terminal:');
    out(`  ${cmd}`);
    return null;
  }
  // 1.3.0 owner-key rule (owner.js ownerProofRequired): without an owner key nothing can sign the session and createSession
  // would refuse it, so the start is not offered at all; the wizard prints the two commands to run instead
  const proofRequired = typeof io.ownerProofRequired === 'function' ? io.ownerProofRequired() : true;
  if (!signed && proofRequired) {
    out('  Not started: Leeway refuses `session start` without an owner key. Create one first, then start the session, both in your own terminal:');
    out('  npx -y leeway-mcp owner-key init');
    out(`  ${cmd}`);
    return null;
  }
  if (!signed) out('  No owner key (LEEWAY_UNKEYED_OWNER=agent-can-approve): any program running as your OS user could also start a session. Create one with `leeway-mcp owner-key init` (step 5).');
  if (!await yes('Start this session now?', true)) { out(`  Not started. Later: ${cmd}`); return null; }
  try {
    const s = await io.startSession(session);
    out(`  ✓ session ${s.id} started: ${s.left ?? ''}, until ${String(s.expiresAt).slice(0, 16).replace('T', ' ')} UTC. Recorded in the ledger; \`leeway-mcp session list\` shows it, \`leeway-mcp session end ${s.id}\` ends it.`);
    return { id: s.id, left: s.left ?? null, expiresAt: s.expiresAt };
  } catch (e) {
    out(`  ✕ session not started: ${e.message}. Run it yourself later: ${cmd}`);
    return null;
  }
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

/**
 * How the wizard starts the session the owner described, on the owner's terminal: policy.js createSession checks every
 * limit again and records it in the ledger; with an owner key the passphrase is asked now (never stored) and signs it.
 */
export function sessionStarter({ ownerKeyConfigured, unlockOwnerKey, promptPassphrase, createSession }) {
  return async (t) => {
    const signer = ownerKeyConfigured() ? unlockOwnerKey(await promptPassphrase('Owner passphrase (signs this session): ')) : null;
    return createSession({ merchants: t.merchants, budgetUsd: t.budgetUsd, perPaymentUsd: t.perPaymentUsd, maxPayments: t.maxPayments, hours: t.hours, createdVia: 'init', signer });
  };
}

/** Terminal entry point for `leeway-mcp init`. Resolves to the exit code. */
export async function wizardMain({ stdin = process.stdin, stdout = process.stdout } = {}) {
  if (!stdin.isTTY || !stdout.isTTY) {
    console.error([
      'leeway-mcp init is interactive and needs a terminal (stdin/stdout are not a TTY).',
      'Run it yourself in a terminal: npx -y leeway-mcp init',
      'Or start from a template for your kind of agent (it shows the change and only tightens): npx -y leeway-mcp init --template read-only',
      '  (the templates: npx -y leeway-mcp template list; docs/TEMPLATES.md)',
      `Or write ${configFilePath() || DEFAULT_CONFIG_FILE} by hand (KEY=VALUE lines, LEEWAY_* only), for example:`,
      '  LEEWAY_PROFILE=readonly',
      '  LEEWAY_EXECUTION=off',
      'Widening settings, the owner key pin and Telegram belong in your MCP client config env: config.env can only tighten.',
    ].join('\n'));
    return 1;
  }
  const { promptPassphrase, initOwnerKeyInteractive, ownerKeyConfigured, ownerPublicKeyB64, ownerKeySource, unlockOwnerKey, ownerProofRequired } = await import('./owner.js');
  const P = await import('./policy.js');
  const startSession = sessionStarter({ ownerKeyConfigured, unlockOwnerKey, promptPassphrase, createSession: P.createSession });
  const ask = (q) => new Promise((resolve) => {
    const rl = readline.createInterface({ input: stdin, output: stdout, terminal: true });
    rl.question(q, (a) => { rl.close(); resolve(a); });
  });
  try {
    await runWizard({
      ask, askSecret: (q) => promptPassphrase(q), out: (s) => stdout.write(`${s}\n`),
      file: configFilePath() || DEFAULT_CONFIG_FILE,
      ownerKey: { configured: ownerKeyConfigured, publicKey: ownerPublicKeyB64, source: ownerKeySource, init: () => initOwnerKeyInteractive() },
      interactive: true, startSession, ownerProofRequired, limits: { sessionMaxHours: P.policy.sessionMaxHours, maxUsd: Math.min(P.policy.grantMaxUsd, P.policy.hardCapUsd), grantMaxUsdSetting: process.env.LEEWAY_GRANT_MAX_USD ?? null },
    });
    return 0;
  } catch (e) { console.error(e.message); return 1; }
}
