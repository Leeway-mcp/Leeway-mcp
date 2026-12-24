// Break Leeway Round 1, report 72: an allowlist entry added to an empty anchored allowlist (or a new counterparty budget)
// was classified as a tightening, applied silently, and made the address "known", so LEEWAY_NEW_RECIPIENT=deny no longer
// stopped it. Now the change is held (loud), the list or budget is in force at once (it only restricts), and the address
// is not known until the owner confirms. Two "server starts" (child processes) on one isolated state folder. Offline, no keys.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SRC = pathToFileURL(path.join(HERE, '..', 'src')).href;
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-r1-72-'));
let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const driver = path.join(ROOT, 'driver.mjs');
fs.writeFileSync(driver, `
const { evaluateOwnerState, applyOwnerState } = await import('${SRC}/ownerstate.js');
const P = await import('${SRC}/policy.js');
const ev = evaluateOwnerState({ write: true }); applyOwnerState(ev);
const r = P.evaluate({ valueUsd: 0.5, recipient: process.env.TO, recipients: [process.env.TO], policyDoc: null });
const other = P.evaluate({ valueUsd: 0.5, recipient: process.env.OTHER, recipients: [process.env.OTHER], policyDoc: null });
console.log(JSON.stringify({ held: ev.newlyHeld.length + ev.held.length, items: ev.held.flatMap((h) => h.items), warnings: ev.warnings.length, decision: r.decision, reason: r.reasons[0], known: P.configKnownAddresses(), budget: P.policy.counterpartyLimits[process.env.TO] ?? null, allowlist: P.policy.allowlist, other: other.decision }));
`);
const TO = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const OTHER = '0xdddddddddddddddddddddddddddddddddddddddd';
const start = (home, extra = {}) => {
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_'))), HOME: home, USERPROFILE: home,
    APPDATA: path.join(home, 'Roaming'), LOCALAPPDATA: path.join(home, 'Local'), LEEWAY_CONFIG: 'none', LEEWAY_SANCTIONS: 'off', LEEWAY_MALICIOUS_LIST: 'off',
    LEEWAY_NEW_RECIPIENT: 'deny', TO, OTHER, ...extra };
  // no LEEWAY_UNKEYED_OWNER opt-out: with it anchored nothing is protected (changes apply with a WARNING) by design
  delete env.LEEWAY_UNKEYED_OWNER;
  const r = spawnSync(process.execPath, [driver], { env, encoding: 'utf8', timeout: 60000 });
  const line = (r.stdout || '').trim().split('\n').filter((l) => l.startsWith('{')).at(-1);
  if (!line) console.log(r.stderr.slice(-800));
  return line ? JSON.parse(line) : {};
};
for (const [label, extra] of [['allowlist added to an empty anchored allowlist', { LEEWAY_ALLOWLIST: TO }], ['new counterparty budget', { LEEWAY_COUNTERPARTY_LIMITS: `${TO}=3` }]]) {
  const home = path.join(ROOT, label.replace(/\W+/g, '-')); fs.mkdirSync(home, { recursive: true });
  const a = start(home);
  check(`72 (${label}): anchor start, $0.50 to a new recipient is denied`, a.decision === 'deny', JSON.stringify(a));
  const b = start(home, extra);
  check(`72 (${label}): the addition is held (a held change: doctor ✗, a start line, a ledger entry), not applied silently`, b.held > 0 && b.items.some((i) => /counts as known|count as known/.test(i)), JSON.stringify(b.items));
  // 1.9.1 (red team rt-110 E-1): the held item no longer promises that confirming makes any entry known; it names where
  // an entry must come from (the environment or a trusted config file; a file Leeway does not trust, every one on Windows, never)
  check(`72 (${label}): the held item says what confirming does, and that an untrusted config file never makes an entry known`, b.items.some((i) => /once this change is confirmed, an entry set in the environment \(the MCP client config\) or in a config file Leeway trusts counts as known/.test(i) && /one from a config file it does not trust \(every config file on Windows\) never does, confirmed or not/.test(i)) && !b.items.some((i) => /only once confirmed\)$/.test(i)), JSON.stringify(b.items));
  check(`72 (${label}): while it is held the address is not known, so $0.50 to it is still denied (new recipient)`, b.decision === 'deny' && !b.known.includes(TO), JSON.stringify(b));
  if (label.includes('allowlist')) check('72: the allowlist itself is in force while held (it only restricts): another recipient is refused', b.allowlist.includes(TO) && b.other === 'deny', JSON.stringify(b));
  else check('72: the budget itself is in force while held (it only restricts)', b.budget === 3, JSON.stringify(b));
  const c = start(home, extra);
  check(`72 (${label}): a second start with the same settings keeps it held, not applied`, c.held > 0 && c.decision === 'deny', JSON.stringify(c));
  const d = start(home);
  check(`72 (${label}): a start with the anchored settings withdraws it; nothing held`, d.held === 0 && d.decision === 'deny', JSON.stringify(d));
}
// an address on the anchored allowlist stays known while another change is held
{
  const home = path.join(ROOT, 'anchored-allowlist'); fs.mkdirSync(home, { recursive: true });
  const a = start(home, { LEEWAY_ALLOWLIST: TO });
  check('control: an allowlist anchored at the first start makes its address known (the spend is allowed)', a.decision === 'allow' && a.known.includes(TO), JSON.stringify(a));
  const b = start(home, { LEEWAY_ALLOWLIST: TO, LEEWAY_COUNTERPARTY_LIMITS: `${OTHER}=3` });
  check('control: while a new budget for another address is held, the anchored allowlist entry stays known', b.held > 0 && b.decision === 'allow' && b.known.includes(TO) && !b.known.includes(OTHER), JSON.stringify(b));
}
const homeC = path.join(ROOT, 'control'); fs.mkdirSync(homeC, { recursive: true });
start(homeC);
const c = start(homeC, { LEEWAY_DAILY_LIMIT_USD: '100000' });
check('72 control: a raised daily limit is loud (held or warned)', c.held > 0 || c.warnings > 0, JSON.stringify(c));
fs.rmSync(ROOT, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall owner-state known-address checks pass');
process.exit(failed ? 1 : 0);
