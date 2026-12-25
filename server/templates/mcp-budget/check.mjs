// `npm run check`: reads the three client configs and budget.json, checks them, and prints the owner's next commands.
// It changes nothing, starts nothing and opens no network connection. Node built-ins only.
//
//   .mcp.json           Claude Code (project scope)
//   .cursor/mcp.json    Cursor (project)
//   .vscode/mcp.json    VS Code (workspace)
//   budget.json         the budget session you start yourself, as the owner
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
/** Testnets Leeway knows. Any other chain name counts as a mainnet: this project never sets one. */
export const TESTNETS = Object.freeze(['base-sepolia', 'sepolia', 'polygon-amoy', 'elysium-testnet']);
/** The client configs: file in the project (and its name inside the leeway-mcp package), and where the servers live. */
export const CLIENTS = Object.freeze([
  { client: 'Claude Code', file: '.mcp.json', shipped: '_mcp.json', key: 'mcpServers' },
  { client: 'Cursor', file: '.cursor/mcp.json', shipped: '_cursor/mcp.json', key: 'mcpServers' },
  { client: 'VS Code', file: '.vscode/mcp.json', shipped: '_vscode/mcp.json', key: 'servers' },
]);
/** Keys a client reads as "run this tool without asking": none may appear in a shipped config. */
const AUTO_APPROVE_RE = /auto.?approve|always.?allow|^trust$|^allow$|permissions/i;
/** Settings that would carry a secret: never in a config file that sits in a repository. */
const SECRET_KEY_RE = /KEY|TOKEN|SECRET|PASSPHRASE|PASSWORD|WEBHOOK|SMTP|MNEMONIC|SEED/i;
/** Public, and meant for the client config: the owner key `owner-key init` prints, pinned so a swapped key file is refused. */
const PUBLIC_OK = new Set(['LEEWAY_OWNER_PUBKEY']);
/** Settings that would let the agent approve its own spends: refused with what they mean (checked before the secret names). */
const OWNER_REFUSED = Object.freeze({
  LEEWAY_UNKEYED_OWNER: 'LEEWAY_UNKEYED_OWNER is never set here: it lets anything running as your OS user, including the agent, approve, grant and start sessions without an owner key',
  LEEWAY_OWNER_KEY_FILE: 'LEEWAY_OWNER_KEY_FILE is never set here: whoever edits this config could point Leeway at a key file of their own; the owner key lives in ~/.leeway-mcp, pinned by LEEWAY_OWNER_PUBKEY',
});
/** Upper bounds for the limits (Leeway's own defaults: $50 a day, $25 per payment, $500 hard cap, $1 without approval). */
export const MAX_LIMITS = Object.freeze({ LEEWAY_DAILY_LIMIT_USD: 50, LEEWAY_PER_TX_LIMIT_USD: 25, LEEWAY_HARD_CAP_USD: 500, LEEWAY_MICRO_ALLOWANCE_USD: 1 });
const HOST_RE = /^(?=.{1,253}$)(?!-)[a-z0-9-]{1,63}(?<!-)(\.(?!-)[a-z0-9-]{1,63}(?<!-))+$/;

const readJson = (dir, c) => {
  for (const rel of [c.file, c.shipped]) {
    const p = path.join(dir, ...rel.split('/'));
    if (fs.existsSync(p)) return { rel, value: JSON.parse(fs.readFileSync(p, 'utf8')) };
  }
  throw new Error(`${c.file} is missing`);
};
const keysDeep = (v, out = []) => { if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) { out.push(k); keysDeep(x, out); } return out; };
const num = (v) => (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v) ? Number(v) : typeof v === 'number' ? v : NaN);

/** Every problem with the project in `dir` (empty: fine), the server entry the three clients share, and the budget. */
export function checkProject(dir = HERE) {
  const problems = [];
  const entries = [];
  for (const c of CLIENTS) {
    let cfg;
    try { cfg = readJson(dir, c); } catch (e) { problems.push(`${c.client}: ${e.message}`); continue; }
    const servers = cfg.value?.[c.key];
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) { problems.push(`${c.client} (${cfg.rel}): no "${c.key}" object`); continue; }
    if (JSON.stringify(Object.keys(servers)) !== '["leeway"]') problems.push(`${c.client} (${cfg.rel}): exactly one server, "leeway" (found ${Object.keys(servers).join(', ') || 'none'})`);
    const s = servers.leeway ?? {};
    const want = c.key === 'servers' ? ['type', 'command', 'args', 'env'] : ['command', 'args', 'env'];
    if (JSON.stringify(Object.keys(s)) !== JSON.stringify(want)) problems.push(`${c.client} (${cfg.rel}): the entry has exactly ${want.join(', ')}`);
    if (c.key === 'servers' && s.type !== 'stdio') problems.push(`${c.client} (${cfg.rel}): type is "stdio"`);
    const auto = keysDeep(cfg.value).filter((k) => AUTO_APPROVE_RE.test(k));
    if (auto.length) problems.push(`${c.client} (${cfg.rel}): no auto-approval setting may ship (found ${auto.join(', ')})`);
    // native Windows: Claude Code runs an npx server as `cmd /c npx ...`; compared as the plain npx entry
    const winCmd = s.command === 'cmd' && Array.isArray(s.args) && s.args[0] === '/c';
    entries.push({ client: c.client, rel: cfg.rel, entry: { command: winCmd ? s.args[1] : s.command, args: winCmd ? s.args.slice(2) : s.args, env: s.env } });
  }
  const first = entries[0]?.entry;
  for (const e of entries.slice(1)) if (JSON.stringify(e.entry) !== JSON.stringify(first)) problems.push(`${e.client} (${e.rel}) differs from ${entries[0].client}: the three clients must start the same Leeway`);
  if (first) {
    if (first.command !== 'npx' || JSON.stringify(first.args) !== '["-y","leeway-mcp"]') problems.push('the server entry runs `npx -y leeway-mcp`');
    const env = first.env ?? {};
    if (Object.values(env).some((v) => typeof v !== 'string')) problems.push('every env value is a string');
    for (const k of Object.keys(env)) if (Object.hasOwn(OWNER_REFUSED, k.toUpperCase())) problems.push(OWNER_REFUSED[k.toUpperCase()]);
    const secret = Object.keys(env).filter((k) => SECRET_KEY_RE.test(k) && !PUBLIC_OK.has(k) && !Object.hasOwn(OWNER_REFUSED, k.toUpperCase()));
    if (secret.length) problems.push(`no secret in a config file (found ${secret.join(', ')}): keys and tokens stay in ~/.leeway-mcp or your shell`);
    if (!['payments', 'readonly'].includes(env.LEEWAY_PROFILE)) problems.push('LEEWAY_PROFILE is payments (or readonly)');
    const chains = String(env.LEEWAY_EXECUTION_CHAINS ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    if (!chains.length || chains.some((x) => !TESTNETS.includes(x))) problems.push(`LEEWAY_EXECUTION_CHAINS names testnets only (${TESTNETS.join(', ')}); found "${env.LEEWAY_EXECUTION_CHAINS ?? ''}"`);
    if (env.LEEWAY_REQUIRE_APPROVAL !== 'true') problems.push('LEEWAY_REQUIRE_APPROVAL stays "true"');
    for (const [k, max] of Object.entries(MAX_LIMITS)) if (!Number.isFinite(num(env[k]))) problems.push(`${k} is a number`); else if (num(env[k]) > max) problems.push(`${k} is at most ${max} (found ${env[k]}): a starter stays within Leeway's defaults`);
    if (num(env.LEEWAY_MICRO_ALLOWANCE_USD) > num(env.LEEWAY_PER_TX_LIMIT_USD)) problems.push('LEEWAY_MICRO_ALLOWANCE_USD is at most LEEWAY_PER_TX_LIMIT_USD');
  }
  const env = first?.env ?? {};
  let budget = null;
  try { budget = JSON.parse(fs.readFileSync(path.join(dir, 'budget.json'), 'utf8')); } catch (e) { problems.push(`budget.json: ${e.message}`); }
  if (budget) {
    const m = budget.merchants;
    if (!Array.isArray(m) || !m.length || m.length > 10 || m.some((h) => typeof h !== 'string' || !HOST_RE.test(h))) problems.push('budget.json: "merchants" is a list of 1 to 10 exact host names (lower case, no scheme, no port, no wildcard)');
    const total = num(budget.budget_usd), per = num(budget.per_payment_usd);
    if (!(total > 0) || !(per > 0) || per > total) problems.push('budget.json: budget_usd and per_payment_usd are positive, per payment at most the budget');
    if (total > num(env.LEEWAY_DAILY_LIMIT_USD)) problems.push('budget.json: budget_usd is at most LEEWAY_DAILY_LIMIT_USD (else the session covers nothing)');
    if (per > num(env.LEEWAY_PER_TX_LIMIT_USD) || per > num(env.LEEWAY_HARD_CAP_USD)) problems.push('budget.json: per_payment_usd is at most LEEWAY_PER_TX_LIMIT_USD and LEEWAY_HARD_CAP_USD');
    if (!Number.isInteger(budget.max_payments) || budget.max_payments < 1 || budget.max_payments > 100) problems.push('budget.json: max_payments is a whole number from 1 to 100');
    if (!Number.isInteger(budget.hours) || budget.hours < 1 || budget.hours > 24) problems.push('budget.json: hours is a whole number from 1 to 24');
  }
  return { problems, entry: first ?? null, budget };
}

/** The owner's `session start` command for budget.json. */
export const sessionCommand = (b) => `npx leeway-mcp session start ${b.merchants.map((h) => `--merchant ${h}`).join(' ')} --budget ${b.budget_usd} --per-payment ${b.per_payment_usd} --max-payments ${b.max_payments} --hours ${b.hours}`;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { problems, entry, budget } = checkProject();
  if (problems.length) {
    console.error(`mcp-budget: ${problems.length} problem(s):\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    process.exit(1);
  }
  const e = entry.env;
  console.log(`ok: Claude Code, Cursor and VS Code start the same Leeway (npx -y leeway-mcp)
  profile ${e.LEEWAY_PROFILE}, signing on ${e.LEEWAY_EXECUTION_CHAINS} only (testnet)
  limits: $${e.LEEWAY_DAILY_LIMIT_USD} a day, $${e.LEEWAY_PER_TX_LIMIT_USD} per payment, $${e.LEEWAY_HARD_CAP_USD} hard cap, $${e.LEEWAY_MICRO_ALLOWANCE_USD} without approval
  no auto-approval, no key or token in any config

As the owner, in your own terminal (never from the agent's):
  1. npx leeway-mcp owner-key init        approvals and sessions need your passphrase; add the printed
                                          LEEWAY_OWNER_PUBKEY to the env of all three configs (it protects
                                          only while the agent cannot edit them: README, "Who can edit")
  2. npx leeway-mcp init-wallet           a new testnet key in ~/.leeway-mcp (fund it from a Base Sepolia faucet)
  3. ${sessionCommand(budget)}
Then open this folder in Claude Code, Cursor or VS Code and enable the "leeway" server.`);
}
