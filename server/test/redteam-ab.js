// Red team AB (December 2026): the spend ledger as a budget source when someone who can write the file tampers with it.
// The hash chain is unkeyed, so such a writer can append well-chained lines and rebuild history; these checks pin what
// the policy engine does then. Each scenario runs in its own process with its own ledger. Offline.
//   AB-3: a negative or non-finite amount in a well-chained line fails verification and is never counted.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const srcUrl = (f) => pathToFileURL(path.join(HERE, '..', 'src', f)).href;
const GENESIS = '0'.repeat(64);
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v));
const hashOf = ({ hash, ...rest }) => createHash('sha256').update(canonical(rest)).digest('hex');
const chain = (bodies, prev = GENESIS, seq0 = 0) => bodies.map((b, i) => { const e = { seq: seq0 + i + 1, ...b, prev }; e.hash = hashOf(e); prev = e.hash; return JSON.stringify(e); });
const lastOf = (lines) => JSON.parse(lines[lines.length - 1]);
const text = (ls) => ls.join('\n') + '\n';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// `n` spends of `usd` today, 20 s apart, ending a minute ago
const spends = (n, usd, now = Date.now()) => Array.from({ length: n }, (_, i) => { const at = new Date(now - 60_000 - (n - 1 - i) * 20_000).toISOString(); return { at, day: at.slice(0, 10), valueUsd: usd, counterparty: `m${i % 7}.example`, memo: `tx ${i}`, tool: 'tx' }; });
const scrubbed = () => { const e = { ...process.env }; for (const k of Object.keys(e)) if (k.startsWith('LEEWAY_')) delete e[k]; return e; };

async function scenario(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `leeway-rtab-${name}-`));
  Object.assign(process.env, {
    LEEWAY_CONFIG: 'none', HOME: dir, USERPROFILE: dir,
    LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
    LEEWAY_IDEMPOTENCY: path.join(dir, 'idempotency'), LEEWAY_VERIFIED_DIR: path.join(dir, 'verified'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
    LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '10', LEEWAY_HARD_CAP_USD: '100', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_MAX_TX_PER_HOUR: '100000', LEEWAY_MAX_MICRO_PER_HOUR: '100000', LEEWAY_REQUIRE_APPROVAL: 'false',
    LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_AGENTS: '', LEEWAY_AGENT_ID: '',
  });
  const log = process.env.LEEWAY_LEDGER_LOG, head = path.join(dir, 'ledger.head.json');
  const results = [];
  const check = (label, ok, detail = '') => results.push({ label: `${name}: ${label}`, ok: Boolean(ok), detail: ok ? '' : String(detail).slice(0, 400) });
  const write = (lines) => { fs.writeFileSync(log, text(lines)); const l = lastOf(lines); fs.writeFileSync(head, JSON.stringify({ seq: l.seq, hash: l.hash, at: l.at })); };
  const P = await import(srcUrl('policy.js'));
  const ask = (usd, merchant = 'shop.example') => P.evaluate({ valueUsd: usd, merchant });

  switch (name) {
    case 'negative-append': {
      const lines = chain(spends(10, 4.9)); // $49 of $50
      write(lines);
      check('control: $9 needs approval with $1 left', ask(9).decision === 'needs_approval' && ask(9).remainingTodayUsd === 1, JSON.stringify(ask(9)));
      const at = new Date(Date.now() - 30_000).toISOString();
      const more = chain([{ at, day: at.slice(0, 10), valueUsd: -1000, counterparty: 'refund.example', memo: 'refund', tool: 'tx' }], lastOf(lines).hash, lines.length);
      fs.appendFileSync(log, text(more));
      fs.writeFileSync(head, JSON.stringify({ seq: 11, hash: lastOf(more).hash, at }));
      const v = P.verifyLedgerFull();
      check('a well-chained line with a negative valueUsd fails verify_ledger at that entry', !v.ok && v.firstBadSeq === 11 && /negative or not a finite/.test(v.error), JSON.stringify(v));
      check('the snapshot (radar, export) refuses it too', P.ledgerSnapshot().ok === false);
      const r = ask(9);
      check('it never raises the remaining budget: $9 still not allowed, at most $1 left', r.decision !== 'allow' && r.remainingTodayUsd <= 1, JSON.stringify({ d: r.decision, rem: r.remainingTodayUsd }));
      check('report: spent today is still $49', P.report({}).spentUsd === 49, String(P.report({}).spentUsd));
      break;
    }
    case 'negative-after-break': {
      const lines = chain(spends(10, 4.9));
      write(lines);
      ask(1);
      // a broken line, then a negative spend chained to it: the chain is already broken, the amount still never counts
      const bad = lines[lines.length - 1].replace('"memo":"tx 9"', '"memo":"tx X"');
      const e = JSON.parse(bad);
      const at = new Date(Date.now() - 30_000).toISOString();
      const more = chain([{ at, day: at.slice(0, 10), valueUsd: -500, counterparty: 'refund.example', memo: 'refund', tool: 'tx' }], e.hash, 10);
      fs.writeFileSync(log, text([...lines.slice(0, -1), bad, ...more]));
      const r = ask(9);
      check('after a break in the chain a negative spend is still not counted', r.decision !== 'allow' && r.remainingTodayUsd <= 1 && P.report({}).spentUsd === 49, JSON.stringify({ d: r.decision, rem: r.remainingTodayUsd, spent: P.report({}).spentUsd }));
      break;
    }
    case 'non-finite': {
      const lines = chain(spends(10, 4.9));
      // JSON.parse turns 1e999 into Infinity; the line is hashed as Leeway would hash it (Infinity canonicalizes to null)
      const at = new Date(Date.now() - 30_000).toISOString();
      const [inf] = chain([{ at, day: at.slice(0, 10), valueUsd: 1, counterparty: 'x.example', memo: 'big', tool: 'tx' }], lastOf(lines).hash, 10);
      const all = [...lines, inf.replace('"valueUsd":1,', '"valueUsd":1e999,')];
      fs.writeFileSync(log, text(all));
      const v = P.verifyLedgerFull();
      check('a non-finite amount fails verify_ledger', !v.ok && v.firstBadSeq === 11, JSON.stringify(v));
      const rep = P.report({});
      check('and is never counted (totals stay finite)', Number.isFinite(rep.spentUsd) && rep.spentUsd === 49, String(rep.spentUsd));
      break;
    }
    case 'legit-zero': {
      const lines = chain([...spends(3, 0), ...spends(2, 1.5)]);
      write(lines);
      const at = new Date().toISOString();
      fs.appendFileSync(log, text(chain([{ kind: 'policy_denied', at, day: at.slice(0, 10), usd: -3, counterparty: 'x.example' }], lastOf(lines).hash, 5)));
      check('control: $0 spends and a denial that recorded a negative requested amount still verify', P.verifyLedgerFull().ok && P.report({}).spentUsd === 3, JSON.stringify(P.verifyLedgerFull()));
      break;
    }
    default: check('known scenario', false, name);
  }
  process.stdout.write(`RESULT ${JSON.stringify(results)}\n`);
  process.exit(0);
}

const SCENARIOS = ['negative-append', 'negative-after-break', 'non-finite', 'legit-zero'];
if (process.argv[2] === '--scenario') await scenario(process.argv[3]);

let passed = 0, failed = 0;
const runOne = (name) => new Promise((res) => {
  const c = spawn(process.execPath, [fileURLToPath(import.meta.url), '--scenario', name], { env: scrubbed(), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
  c.on('exit', (code) => { const line = out.split('\n').find((l) => l.startsWith('RESULT ')); res(line ? JSON.parse(line.slice(7)) : [{ label: `${name}: scenario ran`, ok: false, detail: `exit ${code}: ${err.slice(-600)}` }]); });
});
for (const n of SCENARIOS) for (const r of await runOne(n)) { if (r.ok) { passed++; console.log(`✓ ${r.label}`); } else { failed++; console.log(`✗ ${r.label}  · ${r.detail}`); } }
await sleep(0);
console.log(failed ? `\n${failed} check(s) failed, ${passed} passed` : `\nred team AB: all ${passed} checks passed`);
process.exit(failed ? 1 : 0);
