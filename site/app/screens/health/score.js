// The health scorecard: the eight things that decide whether Leeway protects you, read from your own `doctor` output
// (doctor.js) and, when the Owner Console is paired, from the state your Leeway last sent it (bridge.js). Pure.
//
// Honesty rules, from docs/AGENT_PROOF.md and setup.js:
//   - "isolated" only when doctor's isolation row is a ✓. Doctor cannot see which user the agent runs as; without a
//     container or separate-user signal the row says so, and so does this card ("same OS user").
//   - the stop drill is something only you know you did: it is shown as your own note, never as a doctor finding.
//   - nothing is guessed: an item doctor did not print stays "not checked" and does not count in the score.
import { rowsOf, worst, fixCommands, limitsOf } from './doctor.js';

export const CMD = Object.freeze({
  setup: 'npx -y leeway-mcp setup',
  ownerKey: 'npx -y leeway-mcp owner-key init',
  isolate: 'npx -y leeway-mcp isolate',
  verify: 'npx -y leeway-mcp ledger verify',
  drill: 'npx -y leeway-mcp stop --for 1m --reason drill',
  status: 'npx -y leeway-mcp stop --status',
  latest: 'npx -y leeway-mcp@latest doctor',
  doctor: 'npx -y leeway-mcp doctor',
});
export const DOCS = 'https://github.com/Leeway-mcp/Leeway-mcp/blob/main/docs/';
const VALUE = { ok: 1, warn: 0.5, todo: 0, bad: 0 };

/** The items, in the order the card shows them: what each is and why it matters (plain words, no row names). */
export const ITEMS = Object.freeze([
  { id: 'owner-key', title: 'Owner key', weight: 3, what: 'The key that signs your approvals, grants and budget sessions.', why: 'Without it, anything running as your OS user, the agent included, can approve and grant.' },
  { id: 'pin', title: 'Owner key pin', weight: 2, what: 'LEEWAY_OWNER_PUBKEY in your MCP client config: the server then trusts that one key.', why: 'Unpinned, anything running as your OS user could swap the key file and be trusted as the owner.' },
  { id: 'approvals', title: 'Approvals channel', weight: 2, what: 'Where a held payment reaches you: Telegram, Slack, Discord or email.', why: 'Leeway holds a spend above your limits until you decide. Without a channel it waits in a terminal on that machine.' },
  { id: 'isolation', title: 'Isolation', weight: 3, what: 'Whether Leeway runs where your agent cannot reach it: Docker, or its own OS user.', why: 'As your own OS user, an agent with a shell can read the wallet key or rewrite Leeway\'s files. Only isolation bounds total spend.' },
  { id: 'limits', title: 'Limits', weight: 2, what: 'The daily budget, the per-transaction limit, the hard cap and where signing is on.', why: 'They decide what passes without you, what waits for you, and what is refused even with your approval.' },
  { id: 'stop', title: 'Stop switch', weight: 1, what: 'One command freezes every spend at once; only you can lift it.', why: 'Try it once, so you know it works before you need it.' },
  { id: 'ledger', title: 'Ledger', weight: 2, what: 'The hash-chained record of every decision Leeway made.', why: 'An edited or cut-back ledger means the record, and the limits counted from it, cannot be trusted.' },
  { id: 'version', title: 'Version', weight: 1, what: 'The leeway-mcp that ran doctor, against the latest release on npm.', why: 'Fixes ship in releases. npx can keep running an old copy from its cache.' },
].map(Object.freeze));

const item = (id) => ITEMS.find((x) => x.id === id);
const mk = (id, status, say, extra = {}) => ({ ...item(id), status, say, detail: null, fix: null, cmds: [], source: 'doctor', ...extra });
const firstFix = (rows) => rows.find((r) => r.fix)?.fix ?? null;
const cmdsFrom = (rows, ...more) => [...new Set([...rows.flatMap((r) => fixCommands(r.fix)), ...more])];
const money = (n) => (n == null ? '?' : `$${Number(n).toLocaleString('en-US', { maximumFractionDigits: 2 })}`);
/** Version strings compared as x.y.z: -1, 0, 1, or null. */
export function cmpVersion(a, b) {
  const p = (v) => /^(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? ''))?.slice(1).map(Number);
  const x = p(a), y = p(b);
  if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}

function ownerKey(doc, con) {
  const rs = rowsOf(doc, 'owner key');
  const trust = rowsOf(doc, 'owner trust');
  if (!rs.length) {
    if (con?.trust?.probation) return mk('owner-key', 'warn', 'On probation: it can approve and tighten, not loosen.', { source: 'console', cmds: [CMD.setup] });
    return mk('owner-key', 'unknown', 'Not checked yet.');
  }
  const none = rs.find((r) => /^NONE\b/.test(r.detail));
  if (none) return mk('owner-key', none.status === 'bad' ? 'bad' : 'todo', none.status === 'bad' ? 'None, and the opt-out lets anything approve on a mainnet.' : 'None yet. Create it yourself, before the agent gets a shell.', { detail: none.detail, fix: none.fix, cmds: cmdsFrom([none], CMD.setup) });
  const broken = rs.find((r) => r.status === 'bad');
  if (broken) return mk('owner-key', 'bad', 'Doctor found a problem with it.', { detail: broken.detail, fix: broken.fix, cmds: cmdsFrom([broken]) });
  const t = trust.find((r) => r.status !== 'ok') ?? (con?.trust?.probation ? { status: 'warn', detail: 'on probation (Owner Console)', fix: null } : null);
  if (t) return mk('owner-key', 'warn', /probation|unconfirmed/i.test(t.detail) ? 'On probation: it can approve and tighten, not loosen.' : 'There, but doctor has a doubt about who made it.', { detail: t.detail, fix: t.fix, cmds: cmdsFrom([t]) });
  return mk('owner-key', 'ok', trust.length ? 'There, and confirmed.' : 'There.', { detail: (trust[0] ?? rs[0]).detail });
}

function pin(doc) {
  const rs = rowsOf(doc, 'owner key');
  const pinRows = rowsOf(doc, 'owner key pin');
  const badPin = pinRows.find((r) => r.status !== 'ok');
  if (badPin) return mk('pin', badPin.status === 'bad' ? 'bad' : 'warn', 'The pin and the key in force differ.', { detail: badPin.detail, fix: badPin.fix, cmds: cmdsFrom([badPin]) });
  if (!rs.length) return mk('pin', 'unknown', 'Not checked yet.');
  if (rs.some((r) => /^NONE\b/.test(r.detail))) return mk('pin', 'todo', 'Needs an owner key first. setup creates the key and pins it.', { cmds: [CMD.setup] });
  const pinned = rs.find((r) => r.status === 'ok' && /pinned by LEEWAY_OWNER_PUBKEY|^pinned \(LEEWAY_OWNER_PUBKEY\) in/.test(r.detail));
  const partly = rs.find((r) => /^pinned in .*but not in/.test(r.detail));
  const unpinned = rs.find((r) => /not pinned/.test(r.detail));
  const other = rs.find((r) => r.status === 'bad' && /is not the key your MCP client config pins/.test(r.detail));
  if (other) return mk('pin', 'bad', 'Your client config pins another key than the key file.', { detail: other.detail, fix: other.fix, cmds: cmdsFrom([other]) });
  if (partly) return mk('pin', 'warn', 'Pinned in some client configs, not all.', { detail: partly.detail, fix: partly.fix, cmds: cmdsFrom([partly], CMD.setup) });
  if (unpinned) return mk('pin', 'todo', 'Not pinned yet.', { detail: unpinned.detail, fix: unpinned.fix, cmds: cmdsFrom([unpinned], CMD.setup) });
  if (pinned) return mk('pin', 'ok', 'Pinned.', { detail: pinned.detail });
  return mk('pin', 'unknown', 'Doctor did not say.');
}

const CHANNELS = ['telegram', 'slack', 'discord', 'email', 'decision links', 'approval card decision page (preview)', 'chat-client approvals (preview)'];
function approvals(doc) {
  const cli = rowsOf(doc, 'approval channel');
  const rows = CHANNELS.flatMap((l) => rowsOf(doc, l));
  if (!cli.length && !rows.length) return mk('approvals', doc ? 'unknown' : 'unknown', 'Not checked yet.');
  const bad = rows.find((r) => r.status === 'bad');
  if (bad) return mk('approvals', 'bad', `${bad.label === 'telegram' ? 'Telegram' : bad.label} is set up only halfway.`, { detail: bad.detail, fix: bad.fix, cmds: cmdsFrom([bad]) });
  const good = rows.filter((r) => r.status === 'ok');
  if (good.length && !cli.length) return mk('approvals', rows.some((r) => r.status === 'warn') ? 'warn' : 'ok', `On: ${[...new Set(good.map((r) => (r.label === 'telegram' ? 'Telegram' : r.label.replace(/ \(preview\)$/, '')))) ].join(', ')}.`, { detail: good[0].detail, fix: firstFix(rows.filter((r) => r.status === 'warn')) });
  const c = cli[0] ?? rows[0];
  // nothing can spend while signing is off (read-only): there is nothing to approve yet, so nothing is missing
  const exec = rowsOf(doc, 'execution')[0], prof = rowsOf(doc, 'tool profile')[0];
  if (!good.length && ((exec && /^off\b/.test(exec.detail)) || (prof && /^readonly\b/.test(prof.detail)))) {
    return mk('approvals', 'ok', 'Not needed yet: signing is off, so nothing can spend. Set one up before you switch to Payments.', { detail: c.detail, cmds: [CMD.setup] });
  }
  return mk('approvals', 'todo', /needs an owner key/.test(c.detail) ? 'Terminal only, and that needs an owner key first.' : 'Terminal only: `leeway-mcp approve` on that machine.', { detail: c.detail, fix: c.fix, cmds: [CMD.setup] });
}

function isolation(doc) {
  const rs = rowsOf(doc, 'isolation');
  const sock = rowsOf(doc, 'docker socket').find((r) => r.status !== 'ok');
  if (!rs.length) return mk('isolation', 'unknown', 'Not checked yet.');
  const r = rs[0];
  if (sock) return mk('isolation', 'warn', 'In a container, but the Docker socket is mounted into it.', { detail: sock.detail, fix: sock.fix, cmds: [CMD.isolate] });
  if (r.status === 'ok') return mk('isolation', 'ok', /^container/.test(r.detail) ? 'In a container. That holds while the agent cannot reach the Docker daemon.' : /separate OS user/.test(r.detail) ? 'As its own OS user.' : 'Isolated, as doctor reports.', { detail: r.detail });
  if (/^container/.test(r.detail)) return mk('isolation', 'warn', 'In a container, not hardened yet.', { detail: r.detail, fix: r.fix, cmds: cmdsFrom([r]) });
  if (/no container or separate-user signal/.test(r.detail)) return mk('isolation', 'todo', 'Same OS user as your agent, as far as doctor can tell. The limits stop an agent without a shell; against one with a shell they are an honest record, not a lock.', { detail: r.detail, fix: r.fix, cmds: [CMD.isolate] });
  return mk('isolation', r.status === 'bad' ? 'bad' : 'warn', 'Not isolated yet.', { detail: r.detail, fix: r.fix, cmds: cmdsFrom([r], CMD.isolate) });
}

function limits(doc, con, defaults) {
  const pl = rowsOf(doc, 'policy limits')[0];
  const related = ['per-tx limit', 'velocity limits', 'execution', 'contract calls', 'settings', 'tool profile', 'execution chains'].flatMap((l) => rowsOf(doc, l));
  const today = con?.today;
  if (!pl && !today) return mk('limits', 'unknown', 'Not checked yet.');
  const L = pl ? limitsOf(pl.detail) : { daily: today.daily_limit_usd, perTx: today.per_tx_limit_usd, hard: null };
  const bad = [pl, ...related].filter(Boolean).find((r) => r.status === 'bad');
  if (bad) return mk('limits', 'bad', 'A setting is invalid: the server refuses to start.', { detail: bad.detail, fix: bad.fix, cmds: cmdsFrom([bad]) });
  const issues = [pl, ...related].filter((r) => r && r.status === 'warn');
  const line = `${money(L.daily)} a day · ${money(L.perTx)} per transaction${L.hard != null ? ` · ${money(L.hard)} hard cap` : ''}.`;
  if (!pl && today && today.per_tx_limit_usd > today.daily_limit_usd) return mk('limits', 'warn', `${line} The per-transaction limit is above the daily budget.`, { source: 'console' });
  if (issues.length) {
    const main = issues.find((r) => r.label === 'execution' && /MAINNET/.test(r.detail)) ?? issues[0];
    const say = main.label === 'execution' ? `${line} Signing on a mainnet: real funds move.` : main.label === 'per-tx limit' ? `${line} The per-transaction limit is above the daily budget.` : main.label === 'contract calls' ? `${line} Strict contract calls are off.` : `${line} Doctor has a note.`;
    return mk('limits', 'warn', say, { detail: main.detail, fix: main.fix, cmds: cmdsFrom(issues) });
  }
  const dflt = defaults && L.daily === defaults.daily && L.perTx === defaults.perTx && L.hard === defaults.hard;
  return mk('limits', 'ok', dflt ? `${line} Leeway's defaults: fine to start, then set your own.` : line, { detail: pl?.detail ?? null, source: pl ? 'doctor' : 'console' });
}

function stop(doc, con, drill) {
  const r = rowsOf(doc, 'stop switch')[0];
  if (r && /UNVERIFIED RESUME/.test(r.detail)) return mk('stop', 'bad', 'A resume this machine does not accept: other Leeway processes may be paying.', { detail: r.detail, fix: r.fix, cmds: cmdsFrom([r]) });
  if (r) return mk('stop', 'warn', 'Stopped now: every spend is refused.', { detail: r.detail, fix: r.fix, cmds: [CMD.status] });
  if (con?.stop) return mk('stop', 'warn', 'Stopped now: every spend is refused (Owner Console).', { source: 'console', cmds: [CMD.status] });
  if (!doc && !con && !drill?.at) return mk('stop', 'unknown', 'Not checked yet.', { cmds: [CMD.drill, CMD.status], source: 'you' });
  if (drill?.at) return mk('stop', 'ok', `You ran the drill${drill.at ? ` on ${new Date(drill.at).toISOString().slice(0, 10)}` : ''}. Your own note, kept on this phone.`, { source: 'you' });
  return mk('stop', 'todo', 'Not tried yet. The drill stops spending for one minute, then lifts itself.', { cmds: [CMD.drill, CMD.status], source: 'you' });
}

function ledger(doc, con) {
  const rows = ['ledger', 'ledger head', 'spend journal', 'reservations file', 'ledger head copy'].flatMap((l) => rowsOf(doc, l));
  const main = rowsOf(doc, 'ledger')[0];
  if (!rows.length) {
    if (con?.ledger) return con.ledger.ok ? mk('ledger', 'ok', `Chain intact${Number.isSafeInteger(con.ledger.entries) ? ` · ${con.ledger.entries} entries` : ''} (Owner Console).`, { source: 'console' }) : mk('ledger', 'bad', 'Your Leeway reports the ledger does not verify (Owner Console).', { source: 'console', cmds: [CMD.verify] });
    return mk('ledger', 'unknown', 'Not checked yet.');
  }
  const bad = rows.find((r) => r.status === 'bad');
  if (bad) return mk('ledger', 'bad', bad.label === 'ledger' ? 'Broken: an entry was edited, removed or reordered.' : bad.label === 'ledger head' ? 'It went backwards: cut back or replaced.' : 'Doctor found a problem next to it.', { detail: bad.detail, fix: bad.fix, cmds: cmdsFrom([bad], CMD.verify) });
  const w = rows.find((r) => r.status === 'warn');
  const n = /· (\d+) entries ·/.exec(main?.detail ?? '')?.[1];
  if (w) return mk('ledger', 'warn', 'Intact, with a note.', { detail: w.detail, fix: w.fix, cmds: cmdsFrom([w]) });
  return mk('ledger', 'ok', `Chain intact${n ? ` · ${n} entries` : ''}.`, { detail: main?.detail ?? null });
}

function version(doc, latest) {
  const v = doc?.version ?? null;
  if (!v) return mk('version', 'unknown', doc ? 'The output has no version line.' : 'Not checked yet.');
  if (!latest) return mk('version', 'unknown', `v${v} ran doctor. The latest release could not be read right now.`, { detail: null });
  const c = cmpVersion(v, latest);
  if (c === null) return mk('version', 'unknown', `v${v} ran doctor.`);
  if (c < 0) return mk('version', 'warn', `v${v} ran doctor; v${latest} is out.`, { cmds: [CMD.latest] });
  return mk('version', 'ok', c === 0 ? `v${v}, the latest release.` : `v${v}, newer than the latest release (v${latest}).`);
}

/**
 * The scorecard. doc: parseDoctor result or null; con: the console health summary (bridge.js) or null; drill: {at} or
 * null; latest: the homepage release version or null; defaults: {daily, perTx, hard} (Leeway's defaults).
 * -> {items, score (0-100, or null when nothing is checked), checked, total, grade, flagged (doctor's other ✗ and ! rows)}
 */
export function scorecard({ doc = null, con = null, drill = null, latest = null, defaults = null } = {}) {
  const d = doc?.ok ? doc : null;
  const items = [ownerKey(d, con), pin(d), approvals(d), isolation(d), limits(d, con, defaults), stop(d, con, drill), ledger(d, con), version(d, latest)];
  const known = items.filter((x) => x.status !== 'unknown');
  const den = known.reduce((s, x) => s + x.weight, 0);
  const score = den ? Math.round((100 * known.reduce((s, x) => s + x.weight * VALUE[x.status], 0)) / den) : null;
  const grade = score == null ? 'Not checked yet' : score >= 90 ? 'Well set up' : score >= 70 ? 'Good, a few steps left' : score >= 40 ? 'Partly set up' : 'Not protected yet';
  // the rest of what doctor flagged, problems first, with its own fix lines
  const used = new Set(['owner key', 'owner trust', 'owner key pin', 'approval channel', ...CHANNELS, 'isolation', 'docker socket', 'policy limits', 'per-tx limit', 'velocity limits', 'execution', 'contract calls', 'settings', 'tool profile', 'execution chains', 'stop switch', 'ledger', 'ledger head', 'spend journal', 'reservations file', 'ledger head copy']);
  const flagged = (d?.rows ?? []).filter((r) => r.status !== 'ok' && !used.has(r.label)).sort((a, b) => (a.status === b.status ? 0 : a.status === 'bad' ? -1 : 1)).map((r) => ({ ...r, cmds: fixCommands(r.fix) }));
  return { items, score, checked: known.length, total: items.length, grade, flagged, counts: d?.counts ?? null, version: d?.version ?? null };
}
/** The order to fix things in: problems first, then the heaviest of what is left (a warning before a to-do at equal weight). */
const RANK = { bad: 0, warn: 1, todo: 2 };
export const urgent = (items) => items.filter((x) => x.status in RANK).sort((a, b) => (a.status === 'bad') !== (b.status === 'bad') ? (a.status === 'bad' ? -1 : 1) : b.weight - a.weight || RANK[a.status] - RANK[b.status]);
/** The worst state of doctor's own summary: 'bad' when it printed a problem, 'warn' for warnings only, else 'ok'. */
export const overall = (doc) => (!doc?.ok ? null : doc.rows.some((r) => r.status === 'bad') ? 'bad' : doc.rows.some((r) => r.status === 'warn') ? 'warn' : 'ok');
export { worst };
