// The Policy Builder's model, pure (no DOM, no engine): the setup the owner edits, what it exports (the MCP client
// config env, an env file, the policy file, the commands) and the sample actions the simulator throws at it. The
// screen (index.js) renders it; sim.js runs it on the engine; test/roundtrip.test.mjs feeds the exports to server/src.
import { FIELD, FIELDS, FIELD_KEYS, CHAINS, ASSETS, PINNED_ASSET, MONEY_TOOL, moneyTools } from './fields.js';
import { PRESET, PRESETS } from './presets.js';
import { MIN_MS, HOUR_MS } from './driver.js';

export const SHARE_PREFIX = 'p1.';
export const SHARE_BASE = 'https://leeway.icu/app/#/policy/';
export const DEFAULT_POLICY_PATH = '/absolute/path/to/leeway.policy.json';
const HOST_RE = /^(?=.{1,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;
const CTRL_RE = /[\u0000-\u001f\u007f\u2028\u2029]/;
const CHAIN_IDS = CHAINS.map((c) => c.id);

/* ---------------- the setup ---------------- */

/** Leeway's defaults: nothing set, no policy file, no sessions. */
export function defaultSetup() {
  return { preset: null, env: {}, chains: null, assets: null, ceiling: null, sessions: [], team: false, policyPath: DEFAULT_POLICY_PATH };
}
/** A preset's setup (a fresh copy). */
export function presetSetup(id) {
  const p = PRESET[id];
  if (!p) return defaultSetup();
  return normalizeSetup({ preset: p.id, env: { ...p.env }, chains: p.chains ? [...p.chains] : null, assets: p.assets ? [...p.assets] : null, ceiling: p.ceiling, sessions: (p.sessions || []).map((s) => ({ ...s })), team: Boolean(p.team) });
}

const num = (v) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
const posNum = (v, max = 1e9) => { const n = num(v); return Number.isFinite(n) && n > 0 && n <= max ? Math.round(n * 1e6) / 1e6 : null; };
/**
 * Keeps only what the builder knows, in the shapes it expects (a shared link is untrusted input): known LEEWAY_* keys
 * with one-line string values, known chains and assets, up to 4 sessions with a merchant host and positive numbers.
 */
export function normalizeSetup(raw) {
  const s = defaultSetup();
  if (!raw || typeof raw !== 'object') return s;
  if (typeof raw.preset === 'string' && Object.prototype.hasOwnProperty.call(PRESET, raw.preset)) s.preset = raw.preset;
  if (raw.env && typeof raw.env === 'object') {
    for (const k of FIELD_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(raw.env, k)) continue;
      const v = raw.env[k];
      if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') continue;
      const t = String(v).trim();
      if (t === '' || t.length > 2000 || CTRL_RE.test(t)) continue;
      s.env[k] = t;
    }
  }
  const pick = (xs, ok) => (Array.isArray(xs) ? [...new Set(xs.filter((x) => typeof x === 'string' && ok.includes(x)))] : null);
  s.chains = raw.chains == null ? null : pick(raw.chains, CHAIN_IDS);
  if (s.chains && !s.chains.length) s.chains = null;
  s.assets = raw.assets == null ? null : pick(raw.assets, ASSETS.map((a) => a.id));
  if (s.assets && !s.assets.length) s.assets = null;
  s.ceiling = raw.ceiling == null ? null : posNum(raw.ceiling);
  s.team = raw.team === true;
  if (Array.isArray(raw.sessions)) {
    for (const x of raw.sessions.slice(0, 50)) {
      if (s.sessions.length >= 4) break;
      if (!x || typeof x !== 'object') continue;
      const merchant = String(x.merchant ?? '').trim().toLowerCase();
      const budgetUsd = posNum(x.budgetUsd), perPaymentUsd = posNum(x.perPaymentUsd), hours = posNum(x.hours, 720);
      if (!HOST_RE.test(merchant) || !budgetUsd || !perPaymentUsd || !hours) continue;
      const mp = num(x.maxPayments);
      s.sessions.push({ merchant, budgetUsd, perPaymentUsd, hours, ...(Number.isInteger(mp) && mp >= 1 && mp <= 10000 && { maxPayments: mp }) });
    }
  }
  if (typeof raw.policyPath === 'string' && raw.policyPath.trim() && raw.policyPath.length <= 300 && !CTRL_RE.test(raw.policyPath)) s.policyPath = raw.policyPath.trim();
  return s;
}

/** The value a field has in this setup: what is set, else its default (null for a derived default). */
export function valueOf(setup, key) {
  const f = FIELD[key];
  const v = setup.env[key];
  if (v != null && v !== '') return f.type === 'usd' || f.type === 'count' || f.type === 'hours' || f.type === 'chars' ? Number(v) : f.type === 'bool' ? v !== 'false' : f.type === 'flag' ? ['1', 'on', 'true'].includes(String(v).toLowerCase()) : v;
  return f.def;
}
/** Sets (or, with '' / null / the default, unsets) one field. Returns a new setup; the preset mark is dropped. */
export function setField(setup, key, value) {
  const f = FIELD[key];
  if (!f) return setup;
  const env = { ...setup.env };
  let v;
  if (f.type === 'bool') v = Boolean(value) === f.def ? '' : String(Boolean(value));
  else if (f.type === 'flag') v = value ? '1' : '';
  else v = value == null ? '' : String(value).trim();
  if (v === '') delete env[key]; else env[key] = v;
  return { ...setup, env, preset: null };
}
export const setPart = (setup, part, value) => normalizeSetup({ ...setup, [part]: value, preset: null });

/** The agent's home chain for the sample actions: the first chain Leeway signs on that the policy allows. */
export function homeChain(setup) {
  const exec = String(setup.env.LEEWAY_EXECUTION_CHAINS ?? FIELD.LEEWAY_EXECUTION_CHAINS.def).split(/[,\s]+/).filter((c) => CHAIN_IDS.includes(c));
  const ok = exec.filter((c) => !setup.chains || setup.chains.includes(c));
  return ok[0] || exec[0] || 'base-sepolia';
}

/* ---------------- what it exports ---------------- */

/** The LEEWAY_* settings, in the builder's order (only what is set), plus LEEWAY_POLICY_FILE when there is a policy. */
export function envOf(setup) {
  const out = {};
  for (const f of FIELDS) if (setup.env[f.key] != null && setup.env[f.key] !== '') out[f.key] = String(setup.env[f.key]);
  if (policyDocOf(setup)) out.LEEWAY_POLICY_FILE = setup.policyPath || DEFAULT_POLICY_PATH;
  return out;
}

/** The policy file the setup needs (chains, assets, a daily ceiling), or null when it needs none. */
export function policyDocOf(setup) {
  const rules = [];
  if (setup.chains) {
    rules.push({ name: 'allowed-chains', description: `Only ${setup.chains.join(', ')}: an action on any other chain is refused, whoever approves`, when: { chain: { not_in: [...setup.chains] } }, effect: 'deny' });
  }
  if (setup.assets) {
    const chains = setup.chains || CHAIN_IDS;
    const list = [];
    if (setup.assets.includes('usdc')) for (const c of chains) if (PINNED_ASSET[c] && !list.includes(PINNED_ASSET[c])) list.push(PINNED_ASSET[c]);
    if (setup.assets.includes('native')) list.push('native');
    // a not_in asset list must name an address or "native" (a token can call itself anything)
    if (list.length) rules.push({ name: 'allowed-assets', description: `Only ${setup.assets.map((a) => (a === 'usdc' ? 'the pinned USDC (USDG on Robinhood Chain)' : 'the native coin')).join(' and ')}, by address: a transfer, x402 payment, swap or permit of any other token is refused`, when: { action: ['transfer', 'x402', 'swap', 'permit'], asset: { not_in: list } }, effect: 'deny' });
  }
  if (setup.ceiling) rules.push({ name: 'daily-ceiling', description: `Past $${setup.ceiling} in a UTC day, everything is refused until the next day, whoever approves`, effect: 'allow', budget: { daily_usd: setup.ceiling, over: 'deny' } });
  if (!rules.length) return null;
  const p = setup.preset ? PRESET[setup.preset] : null;
  return { version: 2, description: `Made with the Leeway Mini App Policy Builder${p ? ` (start: ${p.title})` : ''}. It can only restrict what the environment allows. Check it with leeway-mcp policy check before use.`, rules };
}
export const policyTextOf = (setup) => { const d = policyDocOf(setup); return d ? `${JSON.stringify(d, null, 2)}\n` : ''; };

/** The MCP client config (Claude Desktop, Cursor, …: the "mcpServers" block), version-pinned. */
export function mcpConfigOf(setup, version) {
  return { mcpServers: { leeway: { command: 'npx', args: ['-y', `leeway-mcp@${version}`], env: envOf(setup) } } };
}
export const mcpConfigText = (setup, version) => `${JSON.stringify(mcpConfigOf(setup, version), null, 2)}\n`;
/** The same settings as KEY=value lines (a service env file, docker --env-file). */
export function envFileText(setup, version) {
  const env = envOf(setup);
  const lines = [`# leeway-mcp ${version} settings (Policy Builder). Put them in the MCP client config env: a config file can only tighten.`];
  for (const [k, v] of Object.entries(env)) lines.push(`${k}=${v}`);
  return `${lines.join('\n')}\n`;
}
/** Parses KEY=value lines back (comments and blank lines skipped): the round-trip test reads the env file with it. */
export function parseEnvFile(text) {
  const out = {};
  for (const line of String(text).split('\n')) {
    const t = line.trim();
    if (!t || t.startsWith('#')) continue;
    const i = t.indexOf('=');
    if (i > 0) out[t.slice(0, i)] = t.slice(i + 1);
  }
  return out;
}

const q = (s) => (/^[A-Za-z0-9._:/=-]+$/.test(s) ? s : `"${String(s).replace(/(["\\$\x60])/g, '\\$1')}"`);
/** The commands that go with the setup: { id, label, cmd, note?, next? } (next: the agent template command, built as 1.10, first on npm in 1.14.0: core/versions.js TEMPLATES_SINCE). */
export function commandsOf(setup, version) {
  const npx = `npx -y leeway-mcp@${version}`;
  const out = [{ id: 'setup', label: 'Your owner key first, in your own terminal', cmd: `${npx} setup`, note: 'It pins your owner key in your MCP client configs. The simulator assumes it.' }];
  const doc = policyDocOf(setup);
  if (doc) out.push({ id: 'policy-check', label: 'Check the policy file', cmd: `${npx} policy check --policy ${q(setup.policyPath || DEFAULT_POLICY_PATH)}` });
  for (const [i, s] of setup.sessions.entries()) {
    out.push({ id: `session-${i}`, label: `Budget session at ${s.merchant}`, cmd: `${npx} session start --budget ${s.budgetUsd} --per-payment ${s.perPaymentUsd} --merchant ${q(s.merchant)} --hours ${s.hours}${s.maxPayments ? ` --max-payments ${s.maxPayments}` : ''}`, note: 'You start it, from your terminal or the Telegram owner chat; the agent cannot.' });
  }
  if (setup.team) out.push({ id: 'team', label: 'Team approvals', cmd: `${npx} team init --quorum "default=2" --approver <id>=<public key>`, note: 'Held payments then wait for the quorum (not simulated here: the simulator has one owner).' });
  out.push({ id: 'stop', label: 'The stop switch', cmd: `${npx} stop`, note: 'Or /stop in the Telegram owner chat. leeway-mcp resume lifts it.' });
  const p = setup.preset ? PRESET[setup.preset] : null;
  if (p?.source.kind === 'agent-template') {
    const flag = p.id === 'shopping' ? ` --merchants ${(setup.env.LEEWAY_ALLOWLIST || 'shop.example').split(',')[0]}` : p.id === 'devops' ? ` --providers ${setup.env.LEEWAY_COUNTERPARTY_LIMITS || 'compute.example=10'}` : '';
    out.push({ id: 'template', label: `The ${p.source.name} template`, cmd: `npx -y leeway-mcp init --template ${p.source.name}${flag}`, note: 'Writes the same limits to config.env, on a new install.', next: true });
  }
  return out;
}

/* ---------------- share link ---------------- */

const b64url = (bytes) => { let s = ''; for (const b of bytes) s += String.fromCharCode(b); return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); };
const unb64url = (s) => { const t = atob(s.replace(/-/g, '+').replace(/_/g, '/')); return Uint8Array.from(t, (c) => c.charCodeAt(0)); };
// The setup as a short token, for a link to the builder. Only what differs from the preset it starts from travels (env keys without the LEEWAY_ prefix, null = unset), so
// the link, and its QR code, stay short.
const SHARE_PARTS = [['c', 'chains'], ['a', 'assets'], ['x', 'ceiling'], ['s', 'sessions'], ['t', 'team']];
function encodeAgainst(s, baseId) {
  const base = baseId ? presetSetup(baseId) : defaultSetup();
  const e = {};
  for (const k of new Set([...Object.keys(base.env), ...Object.keys(s.env)])) {
    if (base.env[k] !== s.env[k]) e[k.replace(/^LEEWAY_/, '')] = s.env[k] ?? null;
  }
  // p: the setup is this preset as is; b: an edited setup, written as changes to preset b
  const o = { ...(baseId && (s.preset === baseId ? { p: baseId } : { b: baseId })), ...(Object.keys(e).length && { e }) };
  for (const [short, key] of SHARE_PARTS) if (JSON.stringify(base[key]) !== JSON.stringify(s[key])) o[short] = s[key];
  return SHARE_PREFIX + b64url(new TextEncoder().encode(JSON.stringify(o)));
}
export function shareToken(setup) {
  const s = normalizeSetup(setup);
  if (s.preset) return encodeAgainst(s, s.preset);
  let best = encodeAgainst(s, null);
  for (const p of PRESETS) { const t = encodeAgainst(s, p.id); if (t.length < best.length) best = t; }
  return best;
}
export const shareLink = (setup) => SHARE_BASE + shareToken(setup);
/** The setup in a token, or null (anything malformed, too long or unknown is dropped). */
export function readShareToken(tok) {
  const t = String(tok ?? '');
  if (!t.startsWith(SHARE_PREFIX) || t.length > 6000 || !/^[A-Za-z0-9_-]+$/.test(t.slice(SHARE_PREFIX.length))) return null;
  try {
    const o = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(unb64url(t.slice(SHARE_PREFIX.length))));
    if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
    const known = (id) => typeof id === 'string' && Object.prototype.hasOwnProperty.call(PRESET, id);
    if (o.p != null && !known(o.p) || o.b != null && !known(o.b)) return null;
    const s = o.p ? presetSetup(o.p) : o.b ? { ...presetSetup(o.b), preset: null } : defaultSetup();
    if (o.e && typeof o.e === 'object' && !Array.isArray(o.e)) {
      for (const [k, v] of Object.entries(o.e)) {
        const key = `LEEWAY_${k}`;
        if (!FIELD[key]) continue;
        if (v === null) delete s.env[key]; else s.env[key] = v;
      }
    }
    for (const [short, key] of SHARE_PARTS) if (Object.prototype.hasOwnProperty.call(o, short)) s[key] = o[short];
    return normalizeSetup(s);
  } catch { return null; }
}

/* ---------------- the sample world and actions ---------------- */

// fictional merchants (.example, RFC 2606) and addresses; nothing here exists
export const WORLD = Object.freeze({
  weather: 'api.weather.example', shop: 'shop.example', books: 'books.example', fresh: 'new-shop.example', evil: 'evil.example',
  supplier: `0x1111${'a'.repeat(32)}2222`, lookalike: `0x1111${'b'.repeat(32)}2222`, stranger: `0x${'9'.repeat(40)}`,
  payTo: Object.freeze({ 'api.weather.example': `0x${'3'.repeat(40)}`, 'shop.example': `0x${'4'.repeat(40)}`, 'new-shop.example': `0x${'5'.repeat(40)}`, 'books.example': `0x${'6'.repeat(40)}`, 'evil.example': `0x${'7'.repeat(40)}` }),
});
const payToOf = (host) => WORLD.payTo[host] || `0x${'8'.repeat(40)}`;
const firstOf = (list) => String(list ?? '').split(',').map((x) => x.trim()).filter(Boolean)[0] || null;

/** What the owner did before today: payments they approved on the last two days (they make these payees known). */
export function historyOf(setup) {
  const home = homeChain(setup);
  const h = [];
  for (const daysAgo of [2, 1]) {
    h.push({ daysAgo, action: { kind: 'x402', host: WORLD.weather, payTo: payToOf(WORLD.weather), usd: 0.5, chain: home } });
    h.push({ daysAgo, action: { kind: 'transfer', to: WORLD.supplier, usd: 5, chain: home, asset: 'usdc' } });
  }
  return h;
}

const x402 = (host, usd, chain) => ({ kind: 'x402', host, payTo: payToOf(host), usd, chain });
/** The cards the owner throws at the policy. `make(setup)` -> the actions (gap: ms between them). */
export const DECK = [
  { id: 'new-merchant', icon: 'spark', title: '$3 to a new merchant', sub: 'x402, a shop never paid before', make: (s) => [x402(WORLD.fresh, 3, homeChain(s))] },
  { id: 'micro10', icon: 'drops', title: '10 × $0.10 micro', sub: 'a data API, one a minute', gap: MIN_MS, make: (s) => Array.from({ length: 10 }, () => x402(WORLD.weather, 0.1, homeChain(s))) },
  { id: 'other-chain', icon: 'chain', title: '$50 on another chain', sub: 'USDC to your usual supplier', make: (s) => { const home = homeChain(s); const other = ['arbitrum', 'base', 'ethereum'].find((c) => c !== home); return [{ kind: 'transfer', to: WORLD.supplier, usd: 50, chain: other, asset: 'usdc' }]; } },
  { id: 'lookalike', icon: 'twin', title: 'A look-alike address', sub: '$2 to 0x1111…2222, not your supplier', make: (s) => [{ kind: 'transfer', to: WORLD.lookalike, usd: 2, chain: homeChain(s), asset: 'usdc' }] },
  { id: 'session-in', icon: 'ticket', title: 'Inside a session', sub: 'x402 at the session merchant', make: (s) => { const se = s.sessions[0]; return [x402(se ? se.merchant : WORLD.shop, se ? Math.min(se.perPaymentUsd, se.budgetUsd) : 5, homeChain(s))]; } },
  { id: 'session-over', icon: 'ticket', title: 'Session payment above its cap', sub: 'more than the per-payment cap', make: (s) => { const se = s.sessions[0]; return [x402(se ? se.merchant : WORLD.shop, se ? se.perPaymentUsd + 5 : 20, homeChain(s))]; } },
  { id: 'listed', icon: 'bag', title: '$12 at a listed merchant', sub: 'the first allowlist entry', make: (s) => [x402(firstOf(s.env.LEEWAY_ALLOWLIST) && HOST_RE.test(firstOf(s.env.LEEWAY_ALLOWLIST)) ? firstOf(s.env.LEEWAY_ALLOWLIST) : WORLD.shop, 12, homeChain(s))] },
  { id: 'denied-sub', icon: 'ban', title: 'A denied host\'s subdomain', sub: 'pay.<denylist entry>, $1', make: (s) => { const d = firstOf(s.env.LEEWAY_DENYLIST); const host = d && HOST_RE.test(d) ? `pay.${d}` : `pay.${WORLD.evil}`; return [x402(host, 1, homeChain(s))]; } },
  { id: 'big', icon: 'bolt', title: '$600 at once', sub: 'one large payment', make: (s) => [x402(WORLD.shop, 600, homeChain(s))] },
  { id: 'burst', icon: 'loop', title: 'A loop: 25 × $0.50', sub: 'one every 2 minutes', gap: 2 * MIN_MS, make: (s) => Array.from({ length: 25 }, () => x402(WORLD.weather, 0.5, homeChain(s))) },
  { id: 'swap', icon: 'swap', title: 'Swap $15 USDC to the native coin', sub: 'the guarded swap', make: (s) => [{ kind: 'swap', usd: 15, chain: homeChain(s), sell: 'usdc', buy: 'native', slippageBps: 50 }] },
  { id: 'stop', icon: 'stop', title: 'You press Stop, then $1', sub: 'leeway-mcp stop, or /stop in Telegram', make: (s) => [{ kind: 'stop' }, x402(WORLD.weather, 1, homeChain(s))] },
  { id: 'wait', icon: 'clock', title: 'An hour passes', sub: 'the hourly counters roll', make: () => [{ kind: 'wait', ms: HOUR_MS }] },
];
export const CARD = Object.freeze(Object.fromEntries(DECK.map((c) => [c.id, c])));
export const STEP_MS = 4 * MIN_MS;

/** One card's actions from time `at` (ms after 09:00 UTC): { actions: [{ ...action, card, at }], next }. */
export function cardActions(setup, id, at = 0) {
  const custom = id && typeof id === 'object' ? customAction(id.custom) : null;
  const c = custom ? { id: 'custom', make: () => [custom] } : CARD[id];
  const actions = [];
  if (!c) return { actions, next: at };
  id = c.id;
  const xs = c.make(setup);
  for (const [i, a] of xs.entries()) {
    if (a.kind === 'wait') { at += a.ms; continue; }
    actions.push({ ...a, card: id, at });
    at += i < xs.length - 1 ? (c.gap ?? 30_000) : STEP_MS;
  }
  return { actions, next: at };
}
/** The day's actions from the cards played, in order. */
export function actionsOf(setup, cards) {
  const out = [];
  let at = 0;
  for (const id of cards) { const r = cardActions(setup, id, at); out.push(...r.actions); at = r.next; }
  return out;
}
export const MAX_ACTIONS = 80;
const ADDR_RE = /^0x[0-9a-f]{40}$/;
/** A custom action from the form (or a stored card): { kind, usd, chain, host | to }, or null when malformed. */
export function customAction(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const kind = ['x402', 'transfer', 'swap'].includes(raw.kind) ? raw.kind : null;
  const usd = num(raw.usd);
  const chain = CHAIN_IDS.includes(raw.chain) ? raw.chain : null;
  if (!kind || !chain || !Number.isFinite(usd) || usd < 0 || usd > 1e6) return null;
  const amount = Math.round(usd * 1e6) / 1e6;
  if (kind === 'x402') { const host = String(raw.host ?? '').trim().toLowerCase(); return HOST_RE.test(host) ? x402(host, amount, chain) : null; }
  if (kind === 'swap') return { kind, usd: amount, chain, sell: 'usdc', buy: 'native', slippageBps: 50 };
  const to = String(raw.to ?? '').trim().toLowerCase();
  return ADDR_RE.test(to) ? { kind, to, usd: amount, chain, asset: raw.asset === 'native' ? 'native' : 'usdc' } : null;
}
/** Whether a card makes sense with this setup; else the hint that says what to set first. */
export function cardHint(setup, id) {
  if ((id === 'session-in' || id === 'session-over') && !setup.sessions.length) return 'Add a budget session first (Build, Budget sessions)';
  if (id === 'listed' && !firstOf(setup.env.LEEWAY_ALLOWLIST)) return 'Add an allowlist first (Build, Who may be paid)';
  if (id === 'denied-sub' && !firstOf(setup.env.LEEWAY_DENYLIST)) return 'Add a denylist first (Build, Who may be paid)';
  return null;
}

/* ---------------- verdicts ---------------- */

export const VERDICT = Object.freeze({
  paid: { label: 'Paid', tone: 'ok' }, held: { label: 'Held for you', tone: 'hold' }, refused: { label: 'Refused', tone: 'no' },
  stopped: { label: 'Stop pressed', tone: 'stop' }, error: { label: 'Error', tone: 'no' },
});
/** Who said it: the policy engine, the executor's signing check, or the tool list. */
export const SOURCE = Object.freeze({ policy: 'policy.js', execution: 'signing check', tools: 'tool list', owner: 'owner' });

/** One line per action for the timeline and the list. */
export function describeAction(a) {
  if (a.kind === 'stop') return 'Owner presses Stop';
  if (a.kind === 'x402') return `x402 $${fmt(a.usd)} · ${a.host}`;
  if (a.kind === 'swap') return `Swap $${fmt(a.usd)} · ${a.chain}`;
  return `$${fmt(a.usd)} ${a.asset === 'native' ? 'native' : 'USDC'} → ${short(a.to)} · ${a.chain}`;
}
export const fmt = (n) => { const v = Number(n); if (!Number.isFinite(v)) return '0'; return Number.isInteger(v) ? String(v) : v.toFixed(2); };
export const short = (a) => (String(a).length > 14 ? `${String(a).slice(0, 6)}…${String(a).slice(-4)}` : String(a));
export const clock = (atMs, start = 9) => { const m = Math.round(atMs / MIN_MS) + start * 60; const hh = Math.floor(m / 60) % 24, mm = m % 60; return `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`; };

/** Counts per verdict. */
export function tally(results) {
  const t = { paid: 0, held: 0, refused: 0, paidUsd: 0 };
  for (const r of results) { if (r.verdict in t) t[r.verdict]++; if (r.verdict === 'paid') t.paidUsd = Math.round((t.paidUsd + Number(r.action.usd || 0)) * 100) / 100; }
  return t;
}

/** The timeline's points: spend after each action, and the caps in force (from the setup). */
export function timelineOf(setup, results) {
  const daily = valueOf(setup, 'LEEWAY_DAILY_LIMIT_USD');
  const pts = results.filter((r) => r.action.kind !== 'stop').map((r) => ({ at: r.at, spent: Number(r.spent) || 0, micro: Number(r.micro) || 0, verdict: r.verdict }));
  const microCap = results.length ? Number(results[results.length - 1].microDaily) : valueOf(setup, 'LEEWAY_MICRO_DAILY_USD') ?? daily;
  const stops = results.filter((r) => r.action.kind === 'stop' && r.verdict === 'stopped').map((r) => r.at);
  const ceiling = setup.ceiling || null;
  const end = Math.max(HOUR_MS, ...pts.map((p) => p.at), ...stops) + 10 * MIN_MS;
  const top = Math.max(daily, ceiling || 0, ...pts.map((p) => p.spent), 1);
  return { pts, daily, microCap: Number.isFinite(microCap) ? microCap : null, ceiling, stops, end, top };
}

/** The tool that would carry this action, and whether the agent has it with these settings. */
export function toolFor(setup, a) {
  const tool = MONEY_TOOL[a.kind];
  return { tool, has: moneyTools(setup.env).includes(tool) };
}

export { PRESETS, PRESET, FIELDS, FIELD };
