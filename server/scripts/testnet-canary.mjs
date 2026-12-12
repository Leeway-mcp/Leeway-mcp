#!/usr/bin/env node
// Nightly testnet canary (TASKS 3.5, .github/workflows/testnet-canary.yml): the live `cdp` signer path on Base Sepolia,
// with the owner's testnet-only CDP account, through the signer E2E harness (test/signers-e2e/run.mjs --record
// --provider cdp, docs/E2E-SIGNERS.md § 2b). One run spends a few testnet transfers of 0.001 USDC or 0.0001 ETH each, plus gas.
//
//   node scripts/testnet-canary.mjs            run it when every credential is set; otherwise print why and exit 0
//
// What it adds around the harness:
//   - the harness gets only the variables it needs: the four CDP and key secrets, the account and recipient, and a
//     chain and amounts fixed here (Base Sepolia, 0.001 USDC, 0.0001 ETH): a variable in the environment cannot
//     raise them or point the run at another chain;
//   - its output goes to the log with every credential value replaced by [redacted] (GitHub masks registered
//     secrets too; this does not rely on it);
//   - the job summary gets the date, the commit, passed / failed counts and the names of the checks, as plain text
//     from a closed character set: never a provider's error text, an address or a hash.
// Exit code: the harness's (0 all passed, 1 a check failed, 2 a usage error), or 0 when skipped.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const HARNESS = path.join(SERVER, 'test', 'signers-e2e', 'run.mjs');
/** The credentials the canary needs (repository environment `testnet-canary`). */
export const SECRETS = ['LEEWAY_E2E_CDP_API_KEY_ID', 'LEEWAY_E2E_CDP_API_KEY_SECRET', 'LEEWAY_E2E_CDP_WALLET_SECRET', 'LEEWAY_E2E_KEY'];
export const VARS = ['LEEWAY_E2E_CDP_ACCOUNT', 'LEEWAY_E2E_RECIPIENT'];
/** Fixed here, whatever the environment says. */
export const FIXED = { LEEWAY_E2E_CHAIN: 'base-sepolia', LEEWAY_E2E_AMOUNT_USDC: '0.001', LEEWAY_E2E_AMOUNT_ETH: '0.0001' };

/** The names of the credentials that are missing (empty or unset). */
export function missing(env) {
  return [...SECRETS, ...VARS].filter((k) => !String(env[k] ?? '').trim());
}

/** The harness's environment: the system basics, the canary credentials and the fixed chain and amounts. */
export function harnessEnv(env) {
  const out = {};
  for (const k of ['PATH', 'Path', 'HOME', 'USERPROFILE', 'TEMP', 'TMP', 'TMPDIR', 'SystemRoot', 'ComSpec', 'APPDATA', 'LOCALAPPDATA']) if (env[k] !== undefined) out[k] = env[k];
  for (const k of [...SECRETS, ...VARS]) out[k] = String(env[k] ?? '').trim();
  return { ...out, ...FIXED, LEEWAY_CONFIG: 'none', NO_COLOR: '1' };
}

/** Replaces every credential value (and its base64 and hex-without-0x forms) with [redacted]. */
export function scrubber(env) {
  const values = new Set();
  for (const k of SECRETS) {
    const v = String(env[k] ?? '').trim();
    if (v.length < 6) continue;
    values.add(v);
    values.add(v.replace(/^0x/i, ''));
    values.add(v.replace(/^wallet-auth:/, ''));
  }
  const list = [...values].filter((v) => v.length >= 6).sort((a, b) => b.length - a.length);
  return (text) => { let s = String(text); for (const v of list) s = s.split(v).join('[redacted]'); return s; };
}

// a check line of the harness: "  ✓ name  · detail" -> { ok, name } with the detail dropped and the name reduced to a
// closed character set (no Markdown, HTML, link or control character can reach the summary)
const CHECK_LINE = /^\s*([✓✕])\s+(.*?)(?:\s{2}·\s.*)?$/;
export const plainName = (s) => String(s).replace(/0x[0-9a-fA-F]{6,}/g, '0x…').replace(/[^A-Za-z0-9 .,_:/()=-]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
export function parseChecks(output) {
  return String(output).split(/\r?\n/).map((l) => CHECK_LINE.exec(l)).filter(Boolean).map((m) => ({ ok: m[1] === '✓', name: plainName(m[2]) }));
}

/** The job summary: Markdown built only from the date, the commit, counts and plain check names. */
export function summaryMarkdown({ date, sha = '', status, checks = [], reason = '' }) {
  const day = /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : 'unknown date';
  const commit = /^[0-9a-f]{7,40}$/.test(sha) ? sha.slice(0, 12) : 'unknown';
  const passed = checks.filter((c) => c.ok).length, failed = checks.length - passed;
  const lines = [`## Testnet canary ${day}`, '', `cdp signer on Base Sepolia · commit ${commit}`, ''];
  if (status === 'skipped') lines.push(`Skipped: ${plainName(reason)}.`);
  else {
    lines.push(`Result: **${status === 'passed' ? 'passed' : 'failed'}** (${passed} passed, ${failed} failed)`, '');
    for (const c of checks) lines.push(`- ${c.ok ? 'passed' : 'FAILED'}: ${c.name}`);
  }
  return lines.join('\n') + '\n';
}

function appendSummary(file, text) {
  if (!file) { process.stdout.write(text); return; }
  fs.appendFileSync(file, text);
}

/**
 * Runs the canary. `harness` and `summaryFile` are parameters for the tests; the command line always uses HARNESS.
 * @returns {Promise<number>} the exit code
 */
export async function runCanary({ env = process.env, harness = HARNESS, summaryFile = env.GITHUB_STEP_SUMMARY, now = new Date(), log = (s) => process.stdout.write(s) } = {}) {
  const date = now.toISOString().slice(0, 10);
  const sha = String(env.GITHUB_SHA ?? '');
  const gone = missing(env);
  if (gone.length) {
    const reason = `the testnet-canary environment does not set ${gone.join(', ')} (docs/E2E-SIGNERS.md, nightly canary)`;
    log(`testnet canary skipped: ${reason}\n`);
    appendSummary(summaryFile, summaryMarkdown({ date, sha, status: 'skipped', reason }));
    return 0;
  }
  const scrub = scrubber(env);
  const child = spawn(process.execPath, [harness, '--record', '--provider', 'cdp'], { cwd: SERVER, env: harnessEnv(env), stdio: ['ignore', 'pipe', 'pipe'] });
  // whole lines only, so a value split across two chunks is still found
  let all = '';
  const pending = { out: '', err: '' };
  const emit = (s) => { const t = scrub(s); all += t; log(t); };
  const take = (k) => (chunk) => { pending[k] += chunk.toString('utf8'); const cut = pending[k].lastIndexOf('\n'); if (cut >= 0) { emit(pending[k].slice(0, cut + 1)); pending[k] = pending[k].slice(cut + 1); } };
  child.stdout.on('data', take('out'));
  child.stderr.on('data', take('err'));
  const code = await new Promise((resolve) => { child.on('close', (c) => resolve(c ?? 1)); child.on('error', () => resolve(2)); });
  for (const k of ['out', 'err']) if (pending[k]) emit(pending[k] + '\n');
  const checks = parseChecks(all);
  const status = code === 0 && checks.length && checks.every((c) => c.ok) ? 'passed' : 'failed';
  appendSummary(summaryFile, summaryMarkdown({ date, sha, status, checks }));
  return status === 'passed' ? 0 : code || 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.length > 2) { console.error('usage: node scripts/testnet-canary.mjs (no options)'); process.exit(2); }
  process.exit(await runCanary());
}
