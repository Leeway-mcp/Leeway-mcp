// Break Leeway round 1 regression test (87, the allowlist and the parties of a spend): with LEEWAY_ALLOWLIST set to a
// listed address and a listed host, the four cases below. Off (the default) the allowlist checks the counterparty only,
// exactly as before; LEEWAY_ALLOWLIST_PARTIES=on binds every party, so value reaches only listed addresses; and the
// policy-file alternative (a deny rule `counterparty not_in [...]`, which matches every party) refuses all four with the
// switch off. Offline, evaluate() only, every mode in its own scratch HOME; nothing signed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF = fileURLToPath(import.meta.url);
const SRC = path.join(path.dirname(SELF), '..', 'src');
const A = '0x' + 'aa'.repeat(20), B = '0x' + 'bb'.repeat(20);
const CASES = {
  direct: { valueUsd: 20, recipient: B, movesValue: true },
  behindListed: { valueUsd: 20, recipient: A, parties: [B], movesValue: true },
  x402ListedHost: { valueUsd: 20, merchant: 'api.example.com', parties: [B], recipients: [], x402: true, x402Host: 'api.example.com' },
  x402OtherHost: { valueUsd: 20, merchant: 'evil.example.com', parties: [B], recipients: [], x402: true, x402Host: 'evil.example.com' },
};

if (process.argv[2] === 'child') {
  const P = await import(pathToFileURL(path.join(SRC, 'policy.js')).href);
  const res = {};
  for (const [k, a] of Object.entries(CASES)) { const r = P.evaluate(a); res[k] = { d: r.decision, why: r.reasons }; }
  console.log('@@' + JSON.stringify(res));
  process.exit(0);
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-allowlist-parties-'));
let failed = 0, passed = 0;
const check = (name, cond, extra) => { console.log(`${cond ? '✓' : '✕'} ${name}${!cond && extra !== undefined ? `  · ${JSON.stringify(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };
const keep = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
const run = (name, extra = {}) => {
  const h = path.join(root, name);
  for (const d of ['AppData/Local', 'AppData/Roaming', 'tmp']) fs.mkdirSync(path.join(h, d), { recursive: true });
  const env = { ...keep, HOME: h, USERPROFILE: h, APPDATA: path.join(h, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(h, 'AppData', 'Local'), TEMP: path.join(h, 'tmp'), TMP: path.join(h, 'tmp'), TMPDIR: path.join(h, 'tmp'),
    LEEWAY_CONFIG: 'none', LEEWAY_RADAR: 'off', LEEWAY_SANCTIONS: 'off', LEEWAY_MALICIOUS_LIST: 'off', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
    LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_ALLOWLIST: `${A},api.example.com`, ...extra };
  if (extra.POLICY) { const f = path.join(h, 'leeway.policy.json'); fs.writeFileSync(f, extra.POLICY); env.LEEWAY_POLICY_FILE = f; delete env.POLICY; }
  const r = spawnSync(process.execPath, [SELF, 'child'], { env, encoding: 'utf8', timeout: 60000 });
  const line = (r.stdout || '').split('\n').filter((l) => l.startsWith('@@')).pop();
  if (!line) { console.log(r.stdout.slice(-800), r.stderr.slice(-800)); throw new Error(`child ${name} gave no result`); }
  return JSON.parse(line.slice(2));
};
const NOT_LISTED = (x) => (x.why ?? []).some((r) => r.startsWith(`${B} is not on the allowlist`));

const off = run('off');
check('default (off): $20 straight to an off-list address is refused', off.direct.d === 'deny' && NOT_LISTED(off.direct), off.direct);
check('default (off): $20 to a listed address that reaches an off-list party is allowed (the counterparty only, unchanged)', off.behindListed.d === 'allow', off.behindListed);
check('default (off): x402 $20 to a listed host with an off-list pay-to is allowed (unchanged)', off.x402ListedHost.d === 'allow', off.x402ListedHost);
check('default (off): x402 $20 to an off-list host is refused', off.x402OtherHost.d === 'deny' && off.x402OtherHost.why.includes('evil.example.com is not on the allowlist'), off.x402OtherHost);

const on = run('on', { LEEWAY_ALLOWLIST_PARTIES: 'on' });
for (const k of Object.keys(CASES)) check(`LEEWAY_ALLOWLIST_PARTIES=on: ${k} is refused`, on[k].d === 'deny', on[k]);
check('on: the off-list party is named as a party of the spend', ['behindListed', 'x402ListedHost'].every((k) => on[k].why.some((r) => r.startsWith(`${B} is not on the allowlist (a party of this spend: it receives value or a right in it; LEEWAY_ALLOWLIST_PARTIES=on); to allow it, add it to LEEWAY_ALLOWLIST`))), on);

const rule = JSON.stringify({ version: 2, rules: [{ name: 'only-listed-payees', effect: 'deny', when: { counterparty: { not_in: [A, 'api.example.com'] } } }] });
const pf = run('policy-file', { POLICY: rule });
for (const k of Object.keys(CASES)) check(`the policy-file alternative (deny counterparty not_in [...], switch off): ${k} is refused`, pf[k].d === 'deny', pf[k]);

fs.rmSync(root, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
