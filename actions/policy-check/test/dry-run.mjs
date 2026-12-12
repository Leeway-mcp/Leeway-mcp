#!/usr/bin/env node
// Local dry run of the action: builds a throwaway git repository with a policy file, its cases and a sample ledger
// (commit 1, the base), changes the policy and the cases (commit 2, or the working tree), then runs the action with
// --dry-run against this checkout's engine (server/src/index.js, or the one test/engine.mjs finds) and prints the comment it would post.
//   node actions/policy-check/test/dry-run.mjs [--label policy-loosen-approved] [--keep]
// Set HOME, TEMP and the LEEWAY_* paths to a scratch folder first when running it on a machine that has a real Leeway.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { chainLedger } from '../src/anonymise.mjs';
import { run } from '../src/main.mjs';
import { ENGINE } from './engine.mjs';

export { ENGINE };
const here = path.dirname(fileURLToPath(import.meta.url));
const fixture = (name, side) => fs.readFileSync(path.join(here, 'fixtures', name, `${side}.json`), 'utf8');

const t = (day, hh, mm) => `2026-12-0${day}T${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}:00.000Z`;
const x402 = (at, usd, host) => ({ at, valueUsd: usd, counterparty: host, action: { type: 'x402', chain: 'base', assets: ['usdc'] } });
/** The sample ledger: data APIs on three days, a new vendor, a pricey call, a transfer and a swap. */
export function sampleLedger() {
  const b = [];
  for (let i = 0; i < 24; i++) b.push(x402(t(1, 8 + Math.floor(i / 4), (i % 4) * 15), 0.24, 'api.example-weather.com'));
  for (let i = 0; i < 6; i++) b.push(x402(t(2, 9, i * 5), 0.1, 'data.example-data.com'));
  b.push(x402(t(2, 11, 0), 2, 'data.example-data.com'));
  for (let i = 0; i < 3; i++) b.push(x402(t(2, 12 + i, 0), 0.2, 'api.new-vendor.com'));
  b.push({ at: t(3, 10, 0), valueUsd: 15, counterparty: '0x1111111111111111111111111111111111111111', action: { type: 'transfer', chain: 'base', assets: ['usdc'] } });
  b.push({ at: t(3, 11, 0), valueUsd: 30, counterparty: 'kyberswap', action: { type: 'swap', chain: 'base', assets: ['native', 'usdc'], slippageBps: 50 } });
  for (let i = 0; i < 4; i++) b.push(x402(t(3, 14, i * 10), 0.05, 'api.example-weather.com'));
  return chainLedger(b.sort((x, y) => x.at.localeCompare(y.at)));
}
const caseOf = (name, input, decision, rules) => ({ name, input: { chain: 'base', at: '2026-12-02T10:00:00Z', ...input }, expect: { decision, rules } });
export const BASE_CASES = { cases: [
  caseOf('transfers are refused', { action: 'transfer', counterparty: '0x1111111111111111111111111111111111111111', value_usd: 1 }, 'deny', ['x402-only']),
  caseOf('an unlisted merchant is refused', { action: 'x402', counterparty: 'evil.example.net', value_usd: 0.1 }, 'deny', ['listed-apis-only']),
  caseOf('a listed API under budget passes', { action: 'x402', counterparty: 'api.example-weather.com', value_usd: 0.1 }, 'allow', ['known-data-apis']),
] };
export const HEAD_CASES = { cases: [
  caseOf('an unlisted merchant is refused', { action: 'x402', counterparty: 'evil.example.net', value_usd: 0.1 }, 'deny', ['listed-apis-only']),
  caseOf('the new vendor is listed', { action: 'x402', counterparty: 'api.new-vendor.com', value_usd: 0.1 }, 'allow', []),
  caseOf('a listed API above $0.25 a call asks', { action: 'x402', counterparty: 'api.example-weather.com', value_usd: 0.3 }, 'needs_approval', ['known-data-apis']),
  caseOf('a $6 call asks', { action: 'x402', counterparty: 'api.new-vendor.com', value_usd: 6 }, 'needs_approval', ['pricey-call']),
] };

const sh = (cwd, ...args) => { const r = spawnSync('git', ['-c', 'user.name=Leeway', '-c', 'user.email=leeway-mcp@users.noreply.github.com', '-c', 'commit.gpgsign=false', ...args], { cwd, encoding: 'utf8' }); if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
const write = (dir, rel, text) => { const f = path.join(dir, ...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); };

/**
 * A repository at `dir`: commit 1 holds the base policy (fixture `loosen`), its cases and the sample ledger; then the
 * head policy and cases are written, and committed when `commitHead`. @returns {{base: string, head: string|null}}
 */
export function buildDemoRepo(dir, { commitHead = true, headPolicy = fixture('loosen', 'head'), headCases = HEAD_CASES } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  sh(dir, 'init', '-q', '-b', 'main');
  write(dir, 'README.md', 'demo\n');
  write(dir, 'agent/leeway.policy.json', fixture('loosen', 'base'));
  write(dir, 'agent/policy-tests/basic/cases.json', `${JSON.stringify(BASE_CASES, null, 2)}\n`);
  write(dir, 'agent/sample-ledger.jsonl', sampleLedger());
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'base policy');
  const base = sh(dir, 'rev-parse', 'HEAD');
  write(dir, 'agent/leeway.policy.json', headPolicy);
  write(dir, 'agent/policy-tests/basic/cases.json', `${JSON.stringify(headCases, null, 2)}\n`);
  if (!commitHead) return { base, head: null };
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'loosen the policy');
  return { base, head: sh(dir, 'rev-parse', 'HEAD') };
}

/** Runs the action in dry-run mode on a demo repository. */
export async function dryRun({ dir, base, head = null, labels = '', extra = [], log = () => {} }) {
  const argv = ['--dry-run', '--repo-dir', dir, '--base', base, ...(head ? ['--head', head] : []), '--leeway-command', JSON.stringify(['node', ENGINE]), '--ledger', 'agent/sample-ledger.jsonl', '--labels', labels, ...extra];
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GITHUB_|INPUT_)/.test(k)));
  return run({ env, argv, log });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-policy-action-demo-'));
  const { base, head } = buildDemoRepo(dir);
  const li = args.indexOf('--labels');
  const r = await dryRun({ dir, base, head, labels: li >= 0 ? args[li + 1] : '', extra: args.includes('--label') ? ['--label', args[args.indexOf('--label') + 1]] : [], log: (s) => { if (!s.startsWith('<!-- leeway-policy-check')) process.stderr.write(`${s}\n`); } }); // progress on stderr
  process.stdout.write(`${r.body}\n`); // the comment on stdout
  process.stderr.write(`\nresult: ${r.result} (exit code ${r.code})${args.includes('--keep') ? `; demo repository kept at ${dir}` : ''}\n`);
  if (!args.includes('--keep')) fs.rmSync(dir, { recursive: true, force: true });
}
