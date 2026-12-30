// Unknown options (1.10; hands-on review 1.9.1, F1): every command rejects an option it does not know with a usage error
// (exit 2) before it does anything. Up to 1.9.1 most commands read only the options they knew and ran without the rest,
// so `grant x 5 2 --pertx 0.5` created a grant without its per-transaction cap and `ledger verify --bogus` passed.
//
// OPTIONS lists, per command, every option it reads: `value` options take the next word, `flag` options stand alone. A
// command whose subcommands read different options lists each subcommand's own set under `subs` (hands-on review 1.10,
// F1: `grant x 5 2 --per-payment 0.5` and `session start ... --ttl 5m` went through because one table served every
// subcommand): `other` is the set for a first word that is no subcommand (`grant <counterparty> ...`), `bare` the
// subcommand that runs without one (`agents` is `agents list`). A command whose module checks its own options (doctor,
// watch, isolate, allowances, template, and the early commands try, replay, scan and new) is 'self';
// test/cli-unknown-options.js runs every command with an unknown option, and checks this table against the options
// index.js reads, so a new option cannot be forgotten here. Node built-ins only (merchant-entry.js loads it first).

const V = (...a) => a;
const join = (...specs) => ({ value: [...new Set(specs.flatMap((s) => s.value ?? []))], flag: [...new Set(specs.flatMap((s) => s.flag ?? []))], ...(specs.some((s) => s.optional) && { optional: [...new Set(specs.flatMap((s) => s.optional ?? []))] }) });
// the options the team helpers of index.js read: --as and --key-file (approverSigners), --server and --local (teamServerArg)
const SIGNERS = { value: V('as', 'key-file') };
const TEAM_VOTE = join(SIGNERS, { value: V('server'), flag: V('local') });
// the distributed-team grants (teamGrantCli, preview): grant|session propose|approve|deny|withdraw|revoke|proposals
const TEAM_GRANT_VOTE = join(TEAM_VOTE, { value: V('server-key') });
const TEAM_GRANT_SUBS = (propose) => ({ propose: join(TEAM_GRANT_VOTE, { value: V('ttl') }, propose), approve: TEAM_GRANT_VOTE, deny: TEAM_GRANT_VOTE, withdraw: TEAM_GRANT_VOTE, revoke: TEAM_GRANT_VOTE, proposals: TEAM_VOTE });
const NONE = {};

export const OPTIONS = Object.freeze({
  'init-wallet': { flag: V('force') },
  key: { bare: 'status', subs: { status: { flag: V('json') }, import: { value: V('from-file'), flag: V('delete-source') }, export: { value: V('to-file') }, remove: NONE } },
  approvals: TEAM_VOTE,
  approve: TEAM_VOTE,
  deny: TEAM_VOTE,
  grants: {},
  // `grant <counterparty> <usd> <hours>` (the owner's grant; --as and --key-file in team mode) and the team subcommands.
  // A session's --per-payment on a grant is refused with "did you mean --per-tx?" (see: below)
  grant: { other: join(SIGNERS, { value: V('per-tx', 'agent') }), otherName: '<counterparty> <usd> <hours>', subs: TEAM_GRANT_SUBS({ value: V('per-tx', 'agent') }), see: { 'per-payment': ['per-tx', 'a budget session option (session start)'] }, concepts: { days: 'a grant runs for <hours>, its third word: 3 days is 72', hours: 'a grant runs for <hours>, its third word, not an option' } },
  'revoke-grant': {},
  session: {
    bare: 'list',
    subs: {
      list: NONE, end: NONE, templates: NONE,
      start: join(SIGNERS, { value: V('template', 'merchant', 'budget', 'per-payment', 'hours', 'max-payments', 'agent') }),
      suggest: { value: V('days', 'hours'), flag: V('json') },
      ...TEAM_GRANT_SUBS({ value: V('budget', 'per-payment', 'merchant', 'hours', 'max-payments', 'template', 'agent') }),
    },
    see: { 'per-tx': ['per-payment', 'a grant option (grant <counterparty> <usd> <hours>)'], days: ['hours', 'not an option of session start: a session runs for --hours, 3 days is 72'] },
  },
  radar: { value: V('days'), flag: V('json') },
  digest: { subs: { preview: { flag: V('json') }, 'send-now': { flag: V('json', 'force') } } },
  // `stop` (not `stop --status`) never refuses on an option: it records the stop and warns (index.js; review 1.10, F3)
  stop: { value: V('for', 'reason'), flag: V('status', 'json', 'reduce-only') },
  resume: { flag: V('reduce-only') },
  intent: { bare: 'list', subs: { list: NONE, show: NONE, end: NONE, approve: TEAM_VOTE, deny: TEAM_VOTE } },
  upstream: { value: V('agents', 'timeout-ms', 'name', 'via', 'command', 'url', 'env-from', 'bearer-env', 'days', 'preset', 'mapping'), flag: V('json', 'replace', 'no-pin', 'require-idempotency-key', 'confirm-unverified', 'trust-read-only-hint', 'deny-unmapped', 'accept-schema', 'stderr'), raw: V('arg') },
  gateway: {},
  lock: { bare: 'list', subs: { list: { flag: V('json') }, add: { value: V('until', 'key-file') }, extend: { value: V('until', 'key-file') } } },
  'owner-state': { subs: { reset: NONE, cancel: NONE, 'accept-reset': { value: V('key-file') }, 'acknowledge-setup': { value: V('key-file') }, 'acknowledge-older': { value: V('key-file') } } },
  'owner-key': { subs: { init: { value: V('out'), flag: V('rotate') }, show: NONE, changes: NONE, confirm: { value: V('key-file') } } },
  agents: { bare: 'list', subs: { list: NONE, rotate: NONE, disable: NONE, add: { value: V('name', 'profile', 'tools', 'daily', 'per-tx', 'hard-cap', 'max-tx-per-hour', 'max-micro-per-hour', 'allowlist', 'chains') } } },
  ledger: {
    subs: {
      'acknowledge-rewind': NONE,
      verify: { flag: V('json') },
      rotate: { flag: V('json') },
      join: { value: V('out'), flag: V('force', 'json') },
      anchor: { value: V('seq', 'chain', 'to', 'approval'), flag: V('json', 'record', 'send', 'mainnet'), optional: V('tx') },
      export: { value: V('format', 'since', 'from', 'until', 'to', 'sign', 'out', 'manifest', 'agent'), flag: V('spends', 'allow-rewound', 'allow-broken', 'force') },
      'verify-export': { value: V('manifest', 'key', 'keys', 'ledger'), flag: V('allow-unpinned', 'json') },
    },
  },
  sanctions: { bare: 'status', subs: { status: { flag: V('json') }, check: NONE, update: { value: V('out', 'from'), flag: V('allow-older') } } },
  mandate: {
    bare: 'list',
    subs: {
      list: { flag: V('json') }, show: { flag: V('json') }, revoke: NONE,
      issue: { value: V('agent', 'budget', 'asset', 'period', 'per-payment', 'payee', 'rail', 'chain', 'expires', 'purpose', 'out'), flag: V('force') },
      verify: { value: V('key', 'ledger'), flag: V('json', 'allow-unpinned') },
    },
  },
  // `verified verify` (verified-verify.js) reads --key, --keys, --ledger, --rpc, --salt, --statement, --wallet and its flags
  verified: {
    bare: 'show',
    subs: {
      verify: { value: V('key', 'keys', 'ledger', 'rpc', 'salt', 'statement', 'wallet'), flag: V('json', 'fetch-keys', 'offline') },
      issue: { value: V('expires', 'disclose', 'agent') },
      attest: { value: V('expires', 'disclose', 'agent'), flag: V('json') },
      issuer: { value: V('publish', 'reason'), flag: V('json') },
      keys: { value: V('publish'), flag: V('json') },
      show: { value: V('agent'), flag: V('json') },
    },
  },
  passport: { bare: 'show', subs: { issue: { value: V('days', 'agent', 'out'), optional: V('label') }, show: { value: V('agent'), flag: V('json', 'link') }, verify: { value: V('key'), flag: V('json', 'local') } } },
  'approver-key': { value: V('key-file') },
  approvers: { bare: 'list', subs: { list: NONE, disable: NONE, add: { value: V('public-key', 'name', 'telegram', 'roles') } } },
  team: join(TEAM_VOTE, { value: V('approver', 'ttl', 'quorum', 'entry', 'key-file', 'server', 'server-key', 'public-key', 'name', 'telegram', 'roles', 'owner-key', 'deny-veto', 'limit'), flag: V('replace', 'rebind', 'json') }),
  setup: { value: V('project') },
  // `init --template <name>` hands the rest to `template apply`, which checks its own options (and the template's prompts)
  init: { value: V('template'), delegate: 'template' },
  'onchain-limits': { value: V('account', 'file', 'spender'), flag: V('force', 'json', 'next', 'offline', 'revoke', 'yes') },
  policy: { value: V('dir', 'limit', 'policy', 'since', 'template'), flag: V('json') },
  version: {},
  'decision-secret': {},
  passkey: { bare: 'list', subs: { list: NONE, add: { value: V('label') }, revoke: { value: V('reason'), flag: V('unsigned'), optional: V('resign') } } },
  console: { subs: { list: NONE, status: NONE, run: NONE, revoke: { value: V('reason') }, pair: { value: V('approve', 'max-usd', 'label'), flag: V('no-qr') } } },
  decisions: { value: V('host', 'port') },
  'safe-proposals': { flag: V('json') },
  http: { value: V('port', 'host') },
  proxy: { value: V('upstream', 'host', 'port', 'chain') },
  'signer-rpc': { value: V('upstream', 'host', 'port', 'chain'), flag: V('health') },
  // merchant.js (an early command, merchant-entry.js)
  merchant: { value: V('key', 'domain', 'draft', 'passphrase-env', 'keys', 'expires', 'out', 'from', 'add-issuer', 'rotate-out', 'revoke', 'reason', 'now'), flag: V('json') },
  // these check their own options and exit 2 on an unknown one
  doctor: 'self', watch: 'self', isolate: 'self', allowances: 'self', template: 'self', try: 'self', replay: 'self', scan: 'self', new: 'self',
});
// The value options a command reads every occurrence of (index.js `opts()`, merchant.js `all()`; `--arg` is raw), so
// they may be given more than once (docs: TEAM_APPROVALS.md `--as alice --as bob`, examples/mandates `--payee`, `--rail`).
// Any other value option given twice is a usage error (re-review 1.10, R1: `grant x 10 2 --per-tx 9 --per-tx 0.5` kept
// the first value without a word). '*': every command that reads it (`--as`: one prompt per approver)
export const REPEATABLE = Object.freeze({
  '*': Object.freeze(['as']),
  session: Object.freeze(['merchant']),
  upstream: Object.freeze(['agents', 'env-from']),
  mandate: Object.freeze(['chain', 'payee', 'rail']),
  team: Object.freeze(['approver']),
  merchant: Object.freeze(['add-issuer', 'revoke', 'rotate-out']),
});
export const repeatable = (cmd, name) => REPEATABLE['*'].includes(name) || (REPEATABLE[ALIAS[cmd] ?? cmd] ?? []).includes(name);
// the other names of a command, and the subcommand an alias always runs (`sessions` is `session list`)
const ALIAS = { sessions: 'session', intents: 'intent', mandates: 'mandate', firewall: 'proxy' };
const ALIAS_SUB = { sessions: 'list', intents: 'list', mandates: 'list' };
export const specFor = (cmd) => OPTIONS[ALIAS[cmd] ?? cmd];
const NAMES = ['value', 'flag', 'raw', 'optional'];
const parts = (s) => (s && s !== 'self' ? [s, ...(s.other ? [s.other] : []), ...Object.values(s.subs ?? {})] : []);
// every option `cmd` reads in any of its subcommands (the test checks this against the code)
export function allOptions(cmd) {
  const s = specFor(cmd);
  if (!s || s === 'self') return null;
  return new Set(parts(s).flatMap((p) => NAMES.flatMap((n) => p[n] ?? [])));
}
// the set of options that applies to these words, and its name for the messages (`grant propose`, `grant <counterparty>
// <usd> <hours>`); the first word picks the subcommand, as in index.js (`const sub = argv[1] || 'list'`)
function scopeFor(cmd, spec, args) {
  if (!spec.subs) return { spec, where: null };
  const first = args[0] != null ? String(args[0]) : null;
  const word = first != null && !first.startsWith('-') ? first : null;
  const name = ALIAS[cmd] ?? cmd;
  const sub = ALIAS_SUB[cmd] ?? (word ?? spec.bare ?? null);
  if (sub != null && Object.hasOwn(spec.subs, sub)) return { spec: spec.subs[sub], where: `${name} ${sub}` };
  if (spec.other) return { spec: spec.other, where: `${name} ${spec.otherName}` };
  // an unknown subcommand (or none, where the command needs one): the command answers with its usage; every option of
  // the command is accepted here so that answer is the one the owner sees
  return { spec: Object.fromEntries(NAMES.map((n) => [n, [...new Set(parts(spec).flatMap((p) => p[n] ?? []))]])), where: null };
}
// the other subcommands of the command that read this option (for "it is an option of grant propose")
function siblingsWith(cmd, spec, opt, where) {
  if (!spec.subs) return [];
  const name = ALIAS[cmd] ?? cmd;
  const out = Object.entries(spec.subs).filter(([s, p]) => `${name} ${s}` !== where && NAMES.some((n) => (p[n] ?? []).includes(opt))).map(([s]) => `${name} ${s}`);
  if (spec.other && where !== `${name} ${spec.otherName}` && NAMES.some((n) => (spec.other[n] ?? []).includes(opt))) out.unshift(`${name} ${spec.otherName}`);
  return out;
}

// whether an option exists on a sibling subcommand (then that is the hint, not a concept)
const sibOnly = (cmd, spec, opt, where) => siblingsWith(cmd, spec, opt, where).length > 0;
// the closest known option, for "did you mean": a prefix match (an abbreviation, `-f` for --for; a known option inside
// a longer word only from 3 characters), or an edit distance of at most 1 for a name of up to 4 characters and 2 for a
// longer one (re-review 1.10, R9: `--days` on a grant suggested --as, 2 edits away from a 4-letter word)
function closest(name, known) {
  let best = null, bestD = 3;
  const limit = name.length <= 4 ? 1 : 2;
  for (const k of known) {
    if (k.startsWith(name) || (k.length >= 3 && name.startsWith(k))) { if (Math.abs(k.length - name.length) < bestD) { best = k; bestD = Math.abs(k.length - name.length); } continue; }
    const d = dist(name, k);
    if (d <= limit && d < bestD) { best = k; bestD = d; }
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
 * The first option in `args` (the words after the command) that `cmd` does not take, as a message, or null. The options
 * that count are those of the subcommand the words run (`grant propose`, `session start`; OPTIONS `subs`): an option of
 * another subcommand is unknown here, and the message names the subcommand it belongs to. A value option needs a value:
 * at the end of the words, before a word that starts with `--`, or with an empty value it is a usage error (hands-on
 * review 1.10, F2: `grant x 5 2 --per-tx` created the grant without a cap); a negative number (`-5`) is a value. A raw
 * option (`upstream add --arg <a>`) takes the next word whatever it is; an optional-value option takes it only when it
 * is not an option. `--name=value` is not a form any command reads: it is unknown, with the hint. Words that are not
 * options (subcommands, ids, amounts, a lone `-`) are left to the command. Commands not in the table ('self', help,
 * stdio) are not checked here. `tail` ends the message ("nothing was done"; `stop` says the stop is recorded anyway).
 */
export function unknownOption(cmd, args, { tail = 'nothing was done', repeats = true } = {}) {
  const top = specFor(cmd);
  if (!top || top === 'self') return null;
  // `init --template <name> ...` runs `template apply`, which knows the template's own prompt options and checks them
  if (top.delegate && args.includes(`--${top.delegate}`)) return null;
  const { spec, where } = scopeFor(cmd, top, args);
  const value = new Set(spec.value ?? []), flag = new Set(spec.flag ?? []), raw = new Set(spec.raw ?? []), optional = new Set(spec.optional ?? []);
  const known = [...value, ...flag, ...raw, ...optional];
  const here = where ? ` for ${where}` : '';
  const given = new Map();
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (!/^--?[A-Za-z]/.test(a)) continue;
    const name = a.startsWith('--') ? a.slice(2) : null;
    if (name !== null && raw.has(name)) { i++; continue; }
    if (name !== null && value.has(name)) {
      const next = args[i + 1] == null ? null : String(args[i + 1]);
      if (next == null || next.startsWith('--') || next.trim() === '') return `${cmd}: ${shown(a)} needs a value${next == null ? '' : next.trim() === '' ? ' (it is empty)' : ` (the next word, ${shown(next)}, is an option)`}; ${tail}`;
      // a single-value option given twice: which one was meant is not known (re-review 1.10, R1)
      if (repeats && given.has(name) && !repeatable(cmd, name)) return `${cmd}: ${shown(a)} given twice (${given.get(name) === next ? `${shown(next).slice(0, 24)} both times` : `${shown(given.get(name)).slice(0, 24)} and ${shown(next).slice(0, 24)}`}): give it once; ${tail}`;
      if (!given.has(name)) given.set(name, next);
      i++;
      continue;
    }
    if (name !== null && optional.has(name)) { if (args[i + 1] != null && !String(args[i + 1]).startsWith('--')) i++; continue; }
    if (name !== null && flag.has(name)) continue;
    const eq = name?.indexOf('=') ?? -1;
    const base = eq > 0 ? name.slice(0, eq) : name ?? a.replace(/^-+/, '');
    const sib = siblingsWith(cmd, top, base, where);
    const see = top.see?.[base] && known.includes(top.see[base][0]) ? top.see[base] : null;
    // a word the owner may mean that is no option here (re-review 1.10, R9: `grant ... --days 3`)
    const concept = top.concepts?.[base] && !sibOnly(cmd, top, base, where) ? top.concepts[base] : null;
    const hint = eq > 0 && known.includes(base) ? ` (write --${shown(base)} <value>, without "=")`
      : see ? ` (did you mean --${see[0]}? --${shown(base)} is ${see[1]})`
        : concept ? ` (${concept})`
        : sib.length ? ` (it is an option of ${sib.join(', ')}${(() => { const c = closest(base, known); return c && c !== base ? `; did you mean --${c}?` : ''; })()})`
          : (() => { const c = closest(base, known); return c ? ` (did you mean --${c}?)` : ''; })();
    return `${cmd}: unknown option ${shown(a)}${here}${hint}; ${tail}`;
  }
  return null;
}
