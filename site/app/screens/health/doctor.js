// `leeway-mcp doctor` output, read back into rows. Pure; runs in the browser and in node.
//
// What doctor prints (server/src/console.js doctor, leeway-mcp 1.14.0; the rows added since 1.9.1 are in LABELS too):
//   Leeway doctor[ --health] · v<version>
//     <mark> <label padded to 20> <detail>        mark: ✓ fine · ! a warning · ✗ a problem (doctor exits 1)
//         fix: <what to do>                       optional, belongs to the row above
//   <n> problem(s) · <m> warning(s)
// A label is padded to 20 characters, so the detail starts at a fixed column; labels of 20 characters or more are
// followed by one space. Text pasted through a chat may lose the padding, so the labels doctor can print (LABELS, which
// test/doctor.test.mjs checks against console.js) are matched first. Everything here is the user's own text: the screen
// shows it with textContent only, and nothing in it leaves the phone.

/**
 * Every row label doctor prints (console.js doctor and channelChecks; the 1.10 Owner Console rows too), but one: the
 * multisig proposals row, whose first word the app's claims scanner bans in any app text. That row still parses by its
 * padded column, as a label this list does not know; test/doctor.test.mjs names it as the one exception.
 */
export const LABELS = Object.freeze([
  'approval card decision page (preview)', 'chat-client approvals (preview)', 'owner console (preview)', 'malicious-address list',
  'counterparty budgets', 'recipient screening', 'passkeys (preview)', 'passkey revocation', 'allow / deny lists', 'on-chain vs ledger',
  'mcp spend firewall', 'idempotency store', 'reservations file', 'owner state reset', 'config file keys', 'execution chains',
  'approval webhook', 'approval channel', 'on-chain renewal', 'ledger head copy', 'decision secret', 'velocity limits', 'telegram anchor',
  'circuit breaker', 'approvals store', 'on-chain limits', 'decision links', 'roster binding', 'contract calls', 'new recipients',
  'allowance pins', 'pending spends', 'owner settings', 'http transport', 'firewall proxy', 'approvals lock',
  'console device', 'console relay', 'policy limits', 'approval rule', 'x402 networks', 'network trust', 'spend journal', 'sent payments',
  'owner key pin', 'docker socket', 'owner console', 'tool profile', 'per-tx limit', 'signer check', 'signer chain', 'rpc override',
  'owner change', 'ledger lock', 'config file', 'policy file', 'ledger head', 'spend radar', 'stop switch', 'radar pause', 'owner state',
  'owner trust', 'state files', 'owner token', 'otel export', 'x402 index', 'look-alike', 'approvers', 'deny veto', 'execution',
  'avalanche', 'hyperevm', 'agent key', 'owner key', 'isolation', 'http bind', 'webhooks', 'passkeys', 'settings', 'telegram', 'sessions',
  'mandates', 'discord', 'passkey', 'agents', 'roster', 'signer', 'wallet', 'ledger', 'health', 'slack', 'email', 'today', 'node',
  'rules', 'rule',
  // leeway-mcp 1.10.0 to 1.14.0 (server/src/console.js: built as 1.10 to 1.14, first on npm in 1.14.0)
  'setting names in lower case', 'ledger verify threads', 'approver signatures', 'unknown settings', 'ledger rotation',
  'agent passport', 'client config', 'weekly digest', 'console link', 'x402 pay-to', 'x402 POST', 'team host',
  'allowlist parties', 'x402 merchants', 'paid MCP servers', 'local dashboard', 'trading limits',
]);
const BY_LENGTH = [...LABELS].sort((a, b) => b.length - a.length);
const RPC_LABEL = /^rpc [a-z0-9-]{1,40}$/;
// ✓ ✔ √ fine · ! warning · ✗ ✘ × problem (terminals and chat apps swap the check and cross for look-alikes)
const MARK = { '✓': 'ok', '✔': 'ok', '√': 'ok', '!': 'warn', '✗': 'bad', '✘': 'bad', '×': 'bad' };
const ROW = /^\s*([✓✔√!✗✘×])\s(.*)$/u;
const FIX = /^\s*fix:\s?(.*)$/;
const HEAD = /Leeway doctor(\s+--health)?(?:\s*[·•|-]\s*v(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?))?/;
const FOOT = /^\s*(\d+)\s+problems?\s*[·•|-]\s*(\d+)\s+warnings?\s*$/;
// ANSI colour codes and other control characters (a terminal copy may carry them), not tab or newline
const CTRL = /\u001b\[[0-9;?]*[A-Za-z]|[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
export const MAX_TEXT = 256 * 1024;
export const MAX_ROWS = 600;

/** Splits "<label padded to 20> <detail>" (the part after the mark). */
export function splitLabel(rest) {
  const s = String(rest);
  // the exact layout: label + padding to 20 + one space (an indented "  rule" keeps its two leading spaces)
  if (s.length > 21 && s[20] === ' ' && s.slice(0, 20).trim()) {
    const label = s.slice(0, 20).trim();
    if (LABELS.includes(label) || RPC_LABEL.test(label)) return { label, detail: s.slice(21).trim() };
  }
  // a known label at the start, then whitespace or the end (padding lost on the way, or a label of 20+ characters)
  const t = s.trimStart();
  for (const l of BY_LENGTH) if (t === l || (t.startsWith(l) && /\s/.test(t[l.length]))) return { label: l, detail: t.slice(l.length).trim() };
  const rpc = /^(rpc [a-z0-9-]{1,40})(?:\s+|$)(.*)$/.exec(t);
  if (rpc) return { label: rpc[1], detail: rpc[2].trim() };
  // an unknown label (a newer doctor): the padded column if it is there, else up to the first run of two spaces
  if (s.length > 21 && s[20] === ' ' && s.slice(0, 20).trim()) return { label: s.slice(0, 20).trim(), detail: s.slice(21).trim(), unknown: true };
  const m = /^(\S.*?)\s{2,}(.*)$/.exec(t);
  return m ? { label: m[1], detail: m[2].trim(), unknown: true } : { label: t.split(/\s/)[0] || '?', detail: t.slice((t.split(/\s/)[0] || '').length).trim(), unknown: true };
}

/**
 * Pasted doctor output -> {ok, why?, version, health, rows: [{mark, status, label, detail, fix}], counts: {problems,
 * warnings} | null, countsMatch, unknown: labels not in LABELS}. `ok` is false when the text holds no doctor row at all.
 */
export function parseDoctor(text) {
  const raw = String(text ?? '');
  if (!raw.trim()) return { ok: false, why: 'empty', rows: [] };
  if (raw.length > MAX_TEXT) return { ok: false, why: 'too_long', rows: [] };
  const lines = raw.replace(/\r\n?/g, '\n').replace(CTRL, '').split('\n');
  const rows = [];
  let version = null, health = false, counts = null, sawHead = false;
  for (const line of lines) {
    if (!sawHead) {
      const h = HEAD.exec(line);
      if (h) { sawHead = true; health = Boolean(h[1]); version = h[2] ?? null; continue; }
    }
    const f = FIX.exec(line);
    if (f && rows.length) { const last = rows[rows.length - 1]; last.fix = last.fix ? `${last.fix} ${f[1].trim()}` : f[1].trim(); continue; }
    const foot = FOOT.exec(line);
    if (foot) { counts = { problems: Number(foot[1]), warnings: Number(foot[2]) }; continue; }
    const r = ROW.exec(line);
    if (r && rows.length < MAX_ROWS) {
      const { label, detail, unknown } = splitLabel(r[2]);
      rows.push({ mark: r[1], status: MARK[r[1]], label, detail, fix: null, ...(unknown && { unknown: true }) });
    }
  }
  if (!rows.length) return { ok: false, why: sawHead ? 'no_rows' : 'not_doctor', rows: [], version, health };
  const nBad = rows.filter((x) => x.status === 'bad').length, nWarn = rows.filter((x) => x.status === 'warn').length;
  return {
    ok: true, version, health, rows, counts,
    // doctor --health prints only the ✗ rows, so its warning count cannot be checked against the rows
    countsMatch: counts ? counts.problems === nBad && (health || counts.warnings === nWarn) : null,
    unknown: [...new Set(rows.filter((x) => x.unknown).map((x) => x.label))],
  };
}

/** The rows with `label` (doctor prints some labels more than once: owner key, owner state, isolation). */
export const rowsOf = (doc, label) => (doc?.rows ?? []).filter((r) => r.label === label);
/** The worst status of the rows with `label`, or null when doctor printed none. */
export function worst(doc, label) {
  const rs = rowsOf(doc, label);
  if (!rs.length) return null;
  return rs.some((r) => r.status === 'bad') ? 'bad' : rs.some((r) => r.status === 'warn') ? 'warn' : 'ok';
}
/** The commands a fix names in backticks (`leeway-mcp setup`), each made runnable with npx, without duplicates. */
export function fixCommands(text) {
  const out = [];
  for (const m of String(text ?? '').matchAll(/`([^`\n]{3,200})`/g)) {
    const c = m[1].trim();
    if (!/^(npx -y )?leeway-mcp\b/.test(c)) continue;
    const cmd = c.startsWith('npx ') ? c : `npx -y ${c}`;
    if (!/<[^>]+>/.test(cmd) && !out.includes(cmd)) out.push(cmd);
  }
  return out;
}
/** Dollar figures in a detail ("daily $50.00 · per-tx $25.00 · hard cap $500.00") -> {daily, perTx, hard, micro}. */
export function limitsOf(detail) {
  const g = (re) => { const m = re.exec(String(detail ?? '')); return m ? Number(m[1].replace(/,/g, '')) : null; };
  return { daily: g(/daily \$([\d,]+(?:\.\d+)?)/), perTx: g(/per-tx \$([\d,]+(?:\.\d+)?)/), hard: g(/hard cap \$([\d,]+(?:\.\d+)?)/), micro: g(/micro \$([\d,]+(?:\.\d+)?)/) };
}
