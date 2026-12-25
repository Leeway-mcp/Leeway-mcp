// Unknown options (1.10; hands-on review 1.9.1, F1): every command rejects an option it does not know with a usage error
// (exit 2) before it does anything. Up to 1.9.1 most commands read only the options they knew and ran without the rest,
// so `grant x 5 2 --pertx 0.5` created a grant without its per-transaction cap and `ledger verify --bogus` passed.
//
// OPTIONS lists, per command, every option any of its subcommands reads: `value` options take the next word, `flag`
// options stand alone. A command whose module checks its own options (doctor, watch, isolate, allowances, template, and
// the early commands try, replay, scan and new) is 'self'; test/cli-unknown-options.js runs every command with an
// unknown option, and checks this table against the options index.js reads, so a new option cannot be forgotten here.
// Node built-ins only (merchant-entry.js loads it before anything else).

const V = (...a) => a;
// the options the team helpers of index.js read: --as and --key-file (approverSigners), --server and --local (teamServerArg)
const TEAM_VOTE = { value: V('as', 'key-file', 'server'), flag: V('local') };
// the distributed-team grants (teamGrantCli, preview): grant|session propose|approve|deny|withdraw|revoke|proposals
const TEAM_GRANTS = { value: V('per-tx', 'agent', 'as', 'key-file', 'server', 'server-key', 'ttl', 'budget', 'per-payment', 'merchant', 'hours', 'max-payments', 'template'), flag: V('local') };
const join = (...specs) => ({ value: [...new Set(specs.flatMap((s) => s.value ?? []))], flag: [...new Set(specs.flatMap((s) => s.flag ?? []))] });

export const OPTIONS = Object.freeze({
  'init-wallet': { flag: V('force') },
  key: { value: V('from-file', 'to-file'), flag: V('json', 'delete-source') },
  approvals: TEAM_VOTE,
  approve: TEAM_VOTE,
  deny: TEAM_VOTE,
  grants: {},
  grant: join(TEAM_GRANTS, { value: V('per-tx', 'agent'), flag: [] }),
  'revoke-grant': {},
  session: join(TEAM_GRANTS, { value: V('days', 'hours', 'template', 'merchant', 'budget', 'per-payment', 'max-payments', 'agent'), flag: V('json') }),
  radar: { value: V('days'), flag: V('json') },
  digest: { flag: V('json', 'force') },
  stop: { value: V('for', 'reason'), flag: V('status', 'json') },
  resume: {},
  intent: TEAM_VOTE,
  upstream: { value: V('agents', 'timeout-ms', 'name', 'via', 'command', 'url', 'env-from', 'bearer-env', 'days', 'preset', 'mapping'), flag: V('json', 'replace', 'no-pin', 'require-idempotency-key', 'confirm-unverified', 'trust-read-only-hint', 'deny-unmapped', 'accept-schema', 'stderr'), raw: V('arg') },
  gateway: {},
  'owner-state': { value: V('key-file') },
  'owner-key': { value: V('out', 'key-file'), flag: V('rotate') },
  agents: { value: V('name', 'profile', 'tools', 'daily', 'per-tx', 'hard-cap', 'max-tx-per-hour', 'max-micro-per-hour', 'allowlist', 'chains') },
  ledger: { value: V('out', 'seq', 'chain', 'to', 'approval', 'format', 'since', 'from', 'until', 'sign', 'manifest', 'agent', 'key', 'keys', 'ledger'), flag: V('json', 'force', 'send', 'record', 'mainnet', 'spends', 'allow-rewound', 'allow-broken', 'allow-unpinned'), optional: V('tx') },
  sanctions: { value: V('out', 'from'), flag: V('json', 'allow-older') },
  mandate: { value: V('key', 'ledger', 'agent', 'budget', 'asset', 'period', 'per-payment', 'payee', 'rail', 'chain', 'expires', 'purpose', 'out'), flag: V('json', 'allow-unpinned', 'force') },
  // `verified verify` (verified-verify.js) reads --key, --keys, --ledger, --rpc, --salt, --statement, --wallet and its flags
  verified: { value: V('expires', 'disclose', 'agent', 'publish', 'reason', 'key', 'keys', 'ledger', 'rpc', 'salt', 'statement', 'wallet'), flag: V('json', 'fetch-keys', 'offline') },
  passport: { value: V('days', 'agent', 'out', 'key'), flag: V('json', 'link', 'local'), optional: V('label') },
  'approver-key': { value: V('key-file') },
  approvers: { value: V('public-key', 'name', 'telegram', 'roles') },
  team: join(TEAM_VOTE, { value: V('approver', 'ttl', 'quorum', 'entry', 'key-file', 'server', 'server-key', 'public-key', 'name', 'telegram', 'roles', 'owner-key', 'deny-veto', 'limit'), flag: V('replace', 'rebind', 'json') }),
  setup: { value: V('project') },
  // `init --template <name>` hands the rest to `template apply`, which checks its own options (and the template's prompts)
  init: { value: V('template'), delegate: 'template' },
  'onchain-limits': { value: V('account', 'file', 'spender'), flag: V('force', 'json', 'next', 'offline', 'revoke', 'yes') },
  policy: { value: V('dir', 'limit', 'policy', 'since', 'template'), flag: V('json') },
  version: {},
  'decision-secret': {},
  passkey: { value: V('label', 'reason'), flag: V('unsigned'), optional: V('resign') },
  console: { value: V('reason', 'approve', 'max-usd', 'label'), flag: V('no-qr') },
  decisions: { value: V('host', 'port') },
  'safe-proposals': { flag: V('json') },
  http: { value: V('port', 'host') },
  proxy: { value: V('upstream', 'host', 'port', 'chain') },
  // merchant.js (an early command, merchant-entry.js)
  merchant: { value: V('key', 'domain', 'draft', 'passphrase-env', 'keys', 'expires', 'out', 'from', 'add-issuer', 'rotate-out', 'revoke', 'reason', 'now'), flag: V('json') },
  // these check their own options and exit 2 on an unknown one
  doctor: 'self', watch: 'self', isolate: 'self', allowances: 'self', template: 'self', try: 'self', replay: 'self', scan: 'self', new: 'self',
});
// the other names of a command
const ALIAS = { sessions: 'session', intents: 'intent', mandates: 'mandate', firewall: 'proxy' };
export const specFor = (cmd) => OPTIONS[ALIAS[cmd] ?? cmd];

// the closest known option, for "did you mean" (edit distance at most 2, or a prefix match)
function closest(name, known) {
  let best = null, bestD = 3;
  for (const k of known) {
    if (k.startsWith(name) || name.startsWith(k)) { if (Math.abs(k.length - name.length) < bestD) { best = k; bestD = Math.abs(k.length - name.length); } continue; }
    const d = dist(name, k);
    if (d < bestD) { best = k; bestD = d; }
  }
  return best;
}
function dist(a, b) {
  if (Math.abs(a.length - b.length) > 2) return 9;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
const shown = (s) => String(s).replace(/[^\x20-\x7e]/g, '?').slice(0, 60);

/**
 * The first option in `args` (the words after the command) that `cmd` does not know, as a message, or null. A value option
 * takes the next word unless that word is an option itself (`--agent --pertx 0.5` is an unknown --pertx, not an agent
 * named "--pertx"); a raw option (`upstream add --arg <a>`) takes the next word whatever it is; an optional-value option
 * takes it only when it is not an option. `--name=value` is not a form any command reads: it is unknown, with the hint.
 * Words that are not options (subcommands, ids, amounts, a lone `-`) are left to the command. Commands not in the table
 * ('self', help, stdio) are not checked here.
 */
export function unknownOption(cmd, args) {
  const spec = specFor(cmd);
  if (!spec || spec === 'self') return null;
  // `init --template <name> ...` runs `template apply`, which knows the template's own prompt options and checks them
  if (spec.delegate && args.includes(`--${spec.delegate}`)) return null;
  const value = new Set(spec.value ?? []), flag = new Set(spec.flag ?? []), raw = new Set(spec.raw ?? []), optional = new Set(spec.optional ?? []);
  const known = [...value, ...flag, ...raw, ...optional];
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (!/^--?[A-Za-z]/.test(a)) continue;
    const name = a.startsWith('--') ? a.slice(2) : null;
    if (name !== null && raw.has(name)) { i++; continue; }
    if (name !== null && (value.has(name) || optional.has(name))) { if (args[i + 1] != null && !String(args[i + 1]).startsWith('--')) i++; continue; }
    if (name !== null && flag.has(name)) continue;
    const eq = name?.indexOf('=') ?? -1;
    const base = eq > 0 ? name.slice(0, eq) : name ?? a.replace(/^-+/, '');
    const hint = eq > 0 && known.includes(base) ? ` (write --${shown(base)} <value>, without "=")` : (() => { const c = closest(base, known); return c ? ` (did you mean --${c}?)` : ''; })();
    return `${cmd}: unknown option ${shown(a)}${hint}; nothing was done`;
  }
  return null;
}
