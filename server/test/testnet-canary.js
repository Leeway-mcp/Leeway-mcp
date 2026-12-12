// The nightly testnet canary (TASKS 3.5): static checks of .github/workflows/testnet-canary.yml and offline checks of
// its script server/scripts/testnet-canary.mjs. Nothing here reaches a network or a chain: the script is run with a
// stand-in harness (a local file that prints check lines) and with no credentials. What it asserts:
//   - triggers: a schedule and workflow_dispatch only (no push, pull_request, pull_request_target or workflow_run);
//   - the job uses the protected `testnet-canary` environment, runs only in the upstream repository, has a timeout and
//     a concurrency group that never cancels a run half way; permissions exactly contents: read, no id-token;
//   - secrets appear only as the env of the one step that runs the script, never inside a run script, never echoed;
//     no artifact upload, no debug logging, every action pinned by a full commit SHA, checkout keeps no credentials;
//   - the script skips with exit 0 and a summary line when a credential is missing; the harness gets a fixed chain
//     and fixed amounts whatever the environment says; credential values never reach the log or the summary, and the
//     summary carries no provider text (Markdown, HTML, links, addresses).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYaml } from './workflow-yaml.js';
import { SECRETS, VARS, FIXED, HARNESS, missing, harnessEnv, scrubber, parseChecks, summaryMarkdown, runCanary } from '../scripts/testnet-canary.mjs';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.join(SERVER, '..');
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };

const text = fs.readFileSync(path.join(root, '.github', 'workflows', 'testnet-canary.yml'), 'utf8');
const wf = parseYaml(text, 'testnet-canary.yml');
const on = wf.on ?? wf.true ?? {};

/* ---------- triggers, permissions, job ---------- */
check('triggers are exactly schedule and workflow_dispatch', JSON.stringify(Object.keys(on).sort()) === '["schedule","workflow_dispatch"]', Object.keys(on).join(', '));
check('one nightly cron', Array.isArray(on.schedule) && on.schedule.length === 1 && /^\d+ \d+ \* \* \*$/.test(on.schedule[0]?.cron ?? ''));
check('workflow_dispatch takes no inputs (nothing from the dispatcher reaches the run)', on.workflow_dispatch === null || on.workflow_dispatch === undefined || on.workflow_dispatch === '' || (typeof on.workflow_dispatch === 'object' && !on.workflow_dispatch.inputs));
check('no pull_request, pull_request_target, workflow_run or push anywhere in the file', !/pull_request|workflow_run|^\s*push\s*:/m.test(text));
check('top-level permissions are exactly contents: read', JSON.stringify(wf.permissions) === '{"contents":"read"}', JSON.stringify(wf.permissions));
check('no id-token and no write permission anywhere', !/id-token|:\s*write\b/.test(text));
check('concurrency: one group, a run in progress is never cancelled', wf.concurrency?.group === 'testnet-canary' && (wf.concurrency?.['cancel-in-progress'] === false || wf.concurrency?.['cancel-in-progress'] === 'false'));
const jobs = Object.keys(wf.jobs ?? {});
check('one job, "canary"', jobs.length === 1 && jobs[0] === 'canary', jobs.join(', '));
const job = wf.jobs?.canary ?? {};
check('the job uses the protected "testnet-canary" environment (its secrets reach no other job)', job.environment === 'testnet-canary', JSON.stringify(job.environment));
check('the job runs only in the upstream repository', job.if === "github.repository == 'Leeway-mcp/Leeway-mcp'", job.if);
check('the job sets no permissions of its own', job.permissions === undefined);
check('a timeout of at most 30 minutes', Number(job['timeout-minutes']) > 0 && Number(job['timeout-minutes']) <= 30);
check('one runner, no matrix (one run, one spend)', job['runs-on'] === 'ubuntu-latest' && job.strategy === undefined);
check('no job-level or workflow-level env', job.env === undefined && wf.env === undefined);

/* ---------- secrets and logs ---------- */
const steps = job.steps ?? [];
const runs = steps.filter((s) => s.run).map((s) => String(s.run));
check('no ${{ }} expression inside a run script (nothing interpolated into a shell)', runs.length > 0 && runs.every((r) => !r.includes('${{')));
check('no run script reads a LEEWAY_E2E_ variable or dumps the environment', runs.every((r) => !/LEEWAY_E2E_|\bprintenv\b|(^|[;&|]\s*)env\s*($|[;&|])|\bset\s+-x\b/.test(r)));
const withSecrets = steps.filter((s) => JSON.stringify(s).includes('secrets.'));
check('secrets appear in exactly one step, as its env', withSecrets.length === 1 && Object.values(withSecrets[0].env ?? {}).some((v) => String(v).includes('secrets.')) && !JSON.stringify({ ...withSecrets[0], env: undefined }).includes('secrets.'));
const canaryStep = withSecrets[0] ?? {};
check('that step runs the canary script and nothing else', String(canaryStep.run).trim() === 'node scripts/testnet-canary.mjs' && canaryStep['working-directory'] === 'server');
const want = Object.fromEntries([...SECRETS.map((k) => [k, `\${{ secrets.${k} }}`]), ...VARS.map((k) => [k, `\${{ vars.${k} }}`])]);
check('its env is exactly the canary credentials: the four secrets and two variables, each under its own name', JSON.stringify(Object.entries(canaryStep.env ?? {}).sort()) === JSON.stringify(Object.entries(want).sort()), JSON.stringify(canaryStep.env));
check('no chain, amount or RPC setting in the workflow (the script fixes them)', !/LEEWAY_E2E_(CHAIN|AMOUNT|RPC)/.test(text));
check('no upload-artifact, cache or debug logging (cassettes and evidence stay on the runner)', !/upload-artifact|actions\/cache|ACTIONS_STEP_DEBUG|ACTIONS_RUNNER_DEBUG/.test(text));
check('no continue-on-error, no shell override', !/continue-on-error/.test(text) && steps.every((s) => s.shell === undefined));
check('no secrets: inherit, no GITHUB_TOKEN use', !/inherit|GITHUB_TOKEN|github\.token/.test(text));

/* ---------- actions ---------- */
const SHA_PIN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40}$/;
const uses = steps.map((s) => s.uses).filter(Boolean);
check(`every action pinned by a full commit SHA (${uses.length})`, uses.length === 2 && uses.every((u) => SHA_PIN.test(u)), uses.join(', '));
check('the reader saw every "uses:" line', text.split('\n').filter((l) => /^\s*(-\s+)?uses:/.test(l)).length === uses.length);
check('only checkout and setup-node', JSON.stringify(uses.map((u) => u.split('@')[0])) === '["actions/checkout","actions/setup-node"]');
const co = steps.find((s) => String(s.uses).startsWith('actions/checkout@'));
check('checkout keeps no credentials (persist-credentials: false)', co?.with?.['persist-credentials'] === false || co?.with?.['persist-credentials'] === 'false');
check('dependencies installed with npm ci --ignore-scripts', runs.some((r) => r.trim() === 'npm ci --ignore-scripts --no-audit --no-fund'));
check('the script it runs exists, and so does the harness it starts', fs.existsSync(path.join(SERVER, 'scripts', 'testnet-canary.mjs')) && fs.existsSync(HARNESS));

/* ---------- the script, offline ---------- */
const full = { LEEWAY_E2E_CDP_API_KEY_ID: 'organizations/x/apiKeys/canary-key-id-1234', LEEWAY_E2E_CDP_API_KEY_SECRET: 'c2VjcmV0LXNlY3JldC1zZWNyZXQtc2VjcmV0LXNlY3JldA==', LEEWAY_E2E_CDP_WALLET_SECRET: 'd2FsbGV0LXNlY3JldC13YWxsZXQtc2VjcmV0', LEEWAY_E2E_KEY: `0x${'ab'.repeat(32)}`, LEEWAY_E2E_CDP_ACCOUNT: '0x1111111111111111111111111111111111111111', LEEWAY_E2E_RECIPIENT: '0x2222222222222222222222222222222222222222' };
check('missing(): every credential named when none is set, none when all are', missing({}).length === 6 && missing(full).length === 0 && JSON.stringify(missing({ ...full, LEEWAY_E2E_KEY: ' ' })) === '["LEEWAY_E2E_KEY"]');
const he = harnessEnv({ ...full, LEEWAY_E2E_CHAIN: 'base', LEEWAY_E2E_AMOUNT_USDC: '500', LEEWAY_E2E_AMOUNT_ETH: '3', LEEWAY_E2E_RPC_URL: 'https://example.invalid', LEEWAY_DAILY_LIMIT_USD: '99999', LEEWAY_E2E_PRIVY_APP_ID: 'x', PATH: '/bin' });
check('harnessEnv: the chain and amounts are fixed (Base Sepolia, 0.001 USDC, 0.0001 ETH) whatever the environment says', he.LEEWAY_E2E_CHAIN === 'base-sepolia' && he.LEEWAY_E2E_AMOUNT_USDC === '0.001' && he.LEEWAY_E2E_AMOUNT_ETH === '0.0001' && JSON.stringify(FIXED) === JSON.stringify({ LEEWAY_E2E_CHAIN: 'base-sepolia', LEEWAY_E2E_AMOUNT_USDC: '0.001', LEEWAY_E2E_AMOUNT_ETH: '0.0001' }));
check('harnessEnv: no other LEEWAY_* setting, no RPC override, no other provider', Object.keys(he).filter((k) => k.startsWith('LEEWAY_')).sort().join() === [...SECRETS, ...VARS, ...Object.keys(FIXED), 'LEEWAY_CONFIG'].sort().join() && he.LEEWAY_CONFIG === 'none' && he.PATH === '/bin');
const scrub = scrubber(full);
const leakText = `id ${full.LEEWAY_E2E_CDP_API_KEY_ID} s ${full.LEEWAY_E2E_CDP_API_KEY_SECRET} w ${full.LEEWAY_E2E_CDP_WALLET_SECRET} k ${full.LEEWAY_E2E_KEY} bare ${full.LEEWAY_E2E_KEY.slice(2)} account ${full.LEEWAY_E2E_CDP_ACCOUNT}`;
const scrubbed = scrub(leakText);
check('scrubber: every credential value (and a key without 0x) becomes [redacted]; the account address stays', SECRETS.every((k) => !scrubbed.includes(full[k].replace(/^0x/, ''))) && scrubbed.includes(full.LEEWAY_E2E_CDP_ACCOUNT), scrubbed);
const parsed = parseChecks('signers E2E · mode live\n  ✓ cdp-happy: sent  · tx 0xabcdef0123456789 https://sepolia.basescan.org/tx/0xab\n  ✕ cdp-typed-data <img src=x onerror=alert(1)> [link](https://evil.invalid)  · provider said **bold** <script>\nnoise ✓ not a check\n');
check('parseChecks: check lines only, the detail after " · " dropped, the name reduced to plain characters', parsed.length === 2 && parsed[0].ok && parsed[0].name === 'cdp-happy: sent' && !parsed[1].ok && !/[<>[\]*]/.test(parsed[1].name) && !parsed[1].name.includes('provider said'), JSON.stringify(parsed));
const sm = summaryMarkdown({ date: '2026-12-12', sha: 'a'.repeat(40), status: 'failed', checks: parsed });
check('summary: dated heading, commit, counts, one line per check, no HTML, link or provider text', sm.startsWith('## Testnet canary 2026-12-12\n') && sm.includes('commit aaaaaaaaaaaa') && sm.includes('(1 passed, 1 failed)') && !/<|>|\]\(|provider said|basescan/.test(sm), sm);
check('summary: a date or commit that is not one is not printed as given', !summaryMarkdown({ date: '<b>x</b>', sha: '`rm`', status: 'passed', checks: [] }).match(/<b>|`rm`/));

// runCanary with a stand-in harness: a local script that prints check lines with the credentials in them
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-canary-'));
try {
  const logs = [];
  const sumFile = path.join(scratch, 'summary.md');
  const skip = await runCanary({ env: { GITHUB_SHA: 'b'.repeat(40) }, harness: path.join(scratch, 'never.mjs'), summaryFile: sumFile, now: new Date('2026-12-12T04:41:00Z'), log: (s) => logs.push(s) });
  const skipSum = fs.readFileSync(sumFile, 'utf8');
  check('runCanary without credentials: exit 0, the harness not started, the summary says skipped and names what is missing', skip === 0 && /Skipped: the testnet-canary environment does not set LEEWAY_E2E_CDP_API_KEY_ID/.test(skipSum) && /skipped/.test(logs.join('')), skipSum);
  const fake = path.join(scratch, 'fake-harness.mjs');
  fs.writeFileSync(fake, [
    "const e = process.env;",
    "const bad = ['LEEWAY_DAILY_LIMIT_USD', 'LEEWAY_E2E_RPC_URL', 'LEEWAY_E2E_PRIVY_APP_ID'].filter((k) => e[k] !== undefined);",
    "console.log('args ' + process.argv.slice(2).join(' '));",
    "console.log('  ' + (e.LEEWAY_E2E_CHAIN === 'base-sepolia' && e.LEEWAY_E2E_AMOUNT_USDC === '0.001' && !bad.length ? '✓' : '✕') + ' fixed chain and amounts');",
    "process.stdout.write('  ✕ cdp-happy  · provider echoed ' + e.LEEWAY_E2E_CDP_API_KEY_SECRET.slice(0, 20));",
    "process.stdout.write(e.LEEWAY_E2E_CDP_API_KEY_SECRET.slice(20) + ' and ' + e.LEEWAY_E2E_KEY + '\\n');",
    "console.error('wallet ' + e.LEEWAY_E2E_CDP_WALLET_SECRET);",
    "process.exit(1);",
  ].join('\n'));
  fs.writeFileSync(sumFile, '');
  logs.length = 0;
  const code = await runCanary({ env: { ...full, GITHUB_SHA: 'c'.repeat(40), LEEWAY_DAILY_LIMIT_USD: '99999', LEEWAY_E2E_RPC_URL: 'https://example.invalid', LEEWAY_E2E_PRIVY_APP_ID: 'x', PATH: process.env.PATH, Path: process.env.Path, SystemRoot: process.env.SystemRoot }, harness: fake, summaryFile: sumFile, now: new Date('2026-12-12T04:41:00Z'), log: (s) => logs.push(s) });
  const log = logs.join('');
  const sum = fs.readFileSync(sumFile, 'utf8');
  check('runCanary: the harness is started with --record --provider cdp and gets the fixed chain and amounts, no other setting', log.includes('args --record --provider cdp') && log.includes('✓ fixed chain and amounts'), log.slice(0, 400));
  check('runCanary: a failing harness fails the job (exit 1) and the summary says failed', code === 1 && /Result: \*\*failed\*\*/.test(sum), `${code} ${sum}`);
  check('runCanary: no credential value in the log or the summary, even split across two writes', SECRETS.every((k) => !log.includes(full[k].replace(/^0x/, '')) && !sum.includes(full[k].replace(/^0x/, ''))) && log.includes('[redacted]'), log);
} finally { fs.rmSync(scratch, { recursive: true, force: true }); }

console.log(failed ? `\n${failed} check(s) failed, ${passed} passed` : `\nall ${passed} testnet canary checks passed`);
process.exit(failed ? 1 : 0);
