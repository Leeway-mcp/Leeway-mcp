// Break Leeway round 1 regression test (52/91): a grant made under looser caps covers nothing once the owner tightens
// the grant cap (LEEWAY_GRANT_MAX_USD), the hard cap or LEEWAY_GRANT_MAX_HOURS: it is listed over_limit with the reason.
// Offline, mocks only: a throwaway ed25519 owner key made here, temp state, no network, nothing signed on chain.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generateKeyPairSync, createPrivateKey } from 'node:crypto';

const self = fileURLToPath(import.meta.url);
const mode = process.argv[2] || 'main';
const out = (o) => console.log('@@' + JSON.stringify(o));

function stateEnv(dir, extra = {}) {
  const keep = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_')));
  return {
    ...keep, LEEWAY_CONFIG: 'none',
    LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'),
    LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'),
    LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
    LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-agent-key.json'),
    LEEWAY_POLICY_FILE: '', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '',
    LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000',
    LEEWAY_REQUIRE_APPROVAL: 'true', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '',
    LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_SANCTIONS: 'off',
    ...extra,
  };
}
function child(args, env) {
  const r = spawnSync(process.execPath, [self, ...args], { env, encoding: 'utf8', timeout: 120000 });
  const line = (r.stdout || '').split('\n').filter((l) => l.startsWith('@@')).pop();
  if (!line) { console.error(r.stdout, r.stderr); throw new Error(`child ${args[0]} gave no result (exit ${r.status})`); }
  return JSON.parse(line.slice(2));
}

/* ---------------- children ---------------- */
if (mode === 'grant-create') {
  const P = await import('../src/policy.js');
  const signer = createPrivateKey(process.env.R1_OWNER_PRIV);
  const g = P.createGrant({ counterparty: 'api.example.com', maxUsdTotal: 50, maxUsdPerTx: 20, hours: 24, createdVia: 'test', signer });
  const fits = P.createGrant({ counterparty: 'fits.example.com', maxUsdTotal: 10, maxUsdPerTx: 10, hours: 1, createdVia: 'test', signer });
  out({ id: g.id, status: g.status, fits: fits.id, fitsStatus: fits.status });
  process.exit(0);
}
if (mode === 'grant-tightened') {
  const P = await import('../src/policy.js');
  const [id, fits] = process.argv.slice(3);
  const res = {};
  const view = P.listGrants().find((g) => g.id === id);
  res.listed = view?.status;
  res.why = view?.why ?? null;
  res.fitsStatus = P.listGrants().find((g) => g.id === fits)?.status;
  res.newGrantRefused = (() => { try { P.createGrant({ counterparty: 'api.example.com', maxUsdTotal: 50, maxUsdPerTx: 20, hours: 24, signer: createPrivateKey(process.env.R1_OWNER_PRIV) }); return false; } catch { return true; } })();
  const r = P.evaluate({ valueUsd: 10, merchant: 'api.example.com' });
  res.spend = { decision: r.decision, grant: r.grant ?? null, reasons: r.reasons };
  res.later = P.evaluate({ valueUsd: 5, merchant: 'api.example.com', now: Date.now() + 2 * 3600_000 }).decision;
  res.fitsSpend = P.evaluate({ valueUsd: 5, merchant: 'fits.example.com' }).grant ?? null;
  out(res);
  process.exit(0);
}

/* ---------------- main ---------------- */
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'r1-grant-caps-'));
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const keyEnv = { LEEWAY_OWNER_PUBKEY: publicKey.export({ format: 'der', type: 'spki' }).toString('base64'), R1_OWNER_PRIV: privateKey.export({ format: 'pem', type: 'pkcs8' }) };
let failed = 0;
const check = (name, cond, extra) => { console.log(`${cond ? '✓' : '✕'} ${name}${extra !== undefined ? `  · ${JSON.stringify(extra)}` : ''}`); if (!cond) failed++; };
const sub = (n) => { const d = path.join(root, n); fs.mkdirSync(d); return d; };
// 52 / 91: a grant made under loose caps covers nothing after the owner tightens them
{
  const d = sub('grants');
  const loose = stateEnv(d, { ...keyEnv, LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '25', LEEWAY_HARD_CAP_USD: '500', LEEWAY_GRANT_MAX_USD: '50', LEEWAY_GRANT_MAX_HOURS: '24' });
  const tight = stateEnv(d, { ...keyEnv, LEEWAY_DAILY_LIMIT_USD: '10', LEEWAY_PER_TX_LIMIT_USD: '10', LEEWAY_HARD_CAP_USD: '20', LEEWAY_GRANT_MAX_USD: '10', LEEWAY_GRANT_MAX_HOURS: '1' });
  const g = child(['grant-create'], loose);
  check('52: owner-signed $50/24h grant and a $10/1h grant created under loose caps', g.status === 'active' && g.fitsStatus === 'active', g);
  const r = child(['grant-tightened', g.id, g.fits], tight);
  check('52: control: the same grant cannot be created under the tightened caps', r.newGrantRefused);
  check('52: the old grant is listed over_limit after tightening, with the reason', r.listed === 'over_limit' && /grant cap/.test(r.why ?? ''), { listed: r.listed, why: r.why });
  check('52: the old grant no longer covers a $10 spend (needs approval, reason names the grant)', r.spend.decision === 'needs_approval' && !r.spend.grant && r.spend.reasons.some((x) => x.includes(g.id) && /over limit/.test(x)), r.spend);
  check('52: and not 2 h later either', r.later === 'needs_approval', r.later);
  check('52: control: a grant within the tightened caps still covers', r.fitsStatus === 'active' && r.fitsSpend === g.fits, { status: r.fitsStatus, grant: r.fitsSpend });
}
fs.rmSync(root, { recursive: true, force: true });
console.log(failed ? `\n${failed} grant cap check(s) failed` : '\nall grant cap checks passed');
process.exit(failed ? 1 : 0);
