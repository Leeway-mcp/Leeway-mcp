// Static checks of .github/workflows/templates.yml, the nightly run of every `leeway-mcp new` template from the packed
// package (TASKS 2.7), and of its driver server/scripts/template-runs.mjs. Offline: reads files, and starts the driver
// only with an unknown template name (refused before anything is packed). What it asserts:
//   - triggers: a schedule and workflow_dispatch only (no push, pull_request, pull_request_target or workflow_run);
//   - permissions: exactly contents: read at the top, none on the job, no id-token; checkout keeps no credentials;
//   - no secret anywhere (no `secrets.` expression, no key, mnemonic, RPC or CDP setting), no `${{ }}` inside a run
//     script, no continue-on-error, every action pinned by a full commit SHA;
//   - Linux, Windows and macOS, fail-fast off, a timeout, the job only in the upstream repository;
//   - the last step runs the driver from server/; the driver covers every template of server/templates/manifest.json,
//     each has its test/template-<name>.js, and the job summary is a plain Markdown table with the wall-clock times.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseYaml } from './workflow-yaml.js';
import { TEMPLATES, USES_PACKAGE, summaryMarkdown } from '../scripts/template-runs.mjs';

const SERVER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.join(SERVER, '..');
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };

const text = fs.readFileSync(path.join(root, '.github', 'workflows', 'templates.yml'), 'utf8');
const wf = parseYaml(text, 'templates.yml');
const on = wf.on ?? wf.true ?? {};
const triggers = Object.keys(on).sort();

/* ---------- triggers and permissions ---------- */
check('triggers are exactly schedule and workflow_dispatch', JSON.stringify(triggers) === '["schedule","workflow_dispatch"]', triggers.join(', '));
check('one nightly cron', Array.isArray(on.schedule) && on.schedule.length === 1 && /^\d+ \d+ \* \* \*$/.test(on.schedule[0]?.cron ?? ''), JSON.stringify(on.schedule));
check('no pull_request_target, workflow_run or pull_request anywhere in the file', !/pull_request|workflow_run/.test(text));
check('top-level permissions are exactly contents: read', JSON.stringify(wf.permissions) === '{"contents":"read"}', JSON.stringify(wf.permissions));
check('no id-token and no write permission anywhere', !/id-token|:\s*write\b/.test(text));
check('no workflow-level defaults', wf.defaults === undefined);
const jobs = Object.entries(wf.jobs ?? {});
check('one job, "templates"', jobs.length === 1 && jobs[0][0] === 'templates', jobs.map(([k]) => k).join(', '));
const job = wf.jobs?.templates ?? {};
check('the job sets no permissions of its own', job.permissions === undefined);
check('the job runs only in the upstream repository (a fork spends nothing)', job.if === "github.repository == 'Leeway-mcp/Leeway-mcp'", job.if);

/* ---------- no secrets, no spend ---------- */
check('no secrets expression', !/secrets\./i.test(text));
check('no key, mnemonic, RPC, CDP or token setting', !/PRIVATE_KEY|MNEMONIC|SEED|_RPC|RPC_URL|CDP_|API_KEY|_TOKEN|AGENT_KEY/i.test(text));
const steps = job.steps ?? [];
const runs = steps.filter((s) => s.run).map((s) => s.run);
check('no ${{ }} expression inside a run script (nothing interpolated into a shell)', runs.length > 0 && runs.every((r) => !r.includes('${{')), runs.filter((r) => r.includes('${{')).join(' | '));
check('every run step is one command (Windows pwsh reports only the last exit code)', runs.every((r) => r.trim().split('\n').length === 1), runs.filter((r) => r.trim().includes('\n')).join(' | '));
check('no continue-on-error anywhere', !/continue-on-error/.test(text));
check('no shell override', steps.every((s) => s.shell === undefined));
const envKeys = Object.keys(job.env ?? {});
check('job env: only LEEWAY_TEMPLATE_PYTHON of the LEEWAY_* settings', envKeys.filter((k) => k.startsWith('LEEWAY_')).join(',') === 'LEEWAY_TEMPLATE_PYTHON', envKeys.join(', '));

/* ---------- actions ---------- */
const SHA_PIN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_./-]+@[0-9a-f]{40}$/;
const uses = steps.map((s) => s.uses).filter(Boolean);
check(`every action pinned by a full commit SHA (${uses.length})`, uses.length === 3 && uses.every((u) => SHA_PIN.test(u)), uses.join(', '));
check('the reader saw every "uses:" line', text.split('\n').filter((l) => /^\s*(-\s+)?uses:/.test(l)).length === uses.length);
check('only checkout, setup-node and setup-python', JSON.stringify(uses.map((u) => u.split('@')[0])) === '["actions/checkout","actions/setup-node","actions/setup-python"]', uses.join(', '));
const co = steps.find((s) => String(s.uses).startsWith('actions/checkout@'));
check('checkout keeps no credentials (persist-credentials: false)', co?.with?.['persist-credentials'] === false || co?.with?.['persist-credentials'] === 'false', JSON.stringify(co?.with));
const nodeVer = String(steps.find((s) => String(s.uses).startsWith('actions/setup-node@'))?.with?.['node-version']);
check('Node 22 or later (the templates need 22.18+)', Number(nodeVer) >= 22, nodeVer);
const pyVer = String(steps.find((s) => String(s.uses).startsWith('actions/setup-python@'))?.with?.['python-version']);
check('Python 3.11 or later (the pydantic-ai template)', /^3\.(1[1-9])$/.test(pyVer), pyVer);

/* ---------- matrix ---------- */
const os = job.strategy?.matrix?.os ?? [];
check('Linux, Windows and macOS', ['ubuntu-latest', 'windows-latest', 'macos-latest'].every((o) => os.includes(o)) && os.length === 3, JSON.stringify(os));
check('fail-fast off (one OS failing still reports the others)', job.strategy?.['fail-fast'] === false || job.strategy?.['fail-fast'] === 'false');
check('a job timeout', Number(job['timeout-minutes']) > 0 && Number(job['timeout-minutes']) <= 120, job['timeout-minutes']);
check('runs-on is the matrix OS', job['runs-on'] === '${{ matrix.os }}', job['runs-on']);

/* ---------- the steps ---------- */
const last = steps.at(-1) ?? {};
check('the last step runs the driver from server/', last.run?.trim() === 'node scripts/template-runs.mjs' && last['working-directory'] === 'server', JSON.stringify(last));
check('the server dependencies are installed with npm ci --ignore-scripts', steps.some((s) => s['working-directory'] === 'server' && /^npm ci --ignore-scripts\b/.test(s.run ?? '')));
check('leeway-guard is installed from this checkout, never by name from PyPI', runs.some((r) => /pip install "\.\/python\/leeway-guard\[pydantic-ai\]"/.test(r)) && !runs.some((r) => /pip install\s+["']?leeway-guard\b/.test(r)));
check('the pydantic-ai requirements come from the template itself', runs.some((r) => /pip install -r server\/templates\/pydantic-ai\/requirements\.txt/.test(r)));

/* ---------- the driver ---------- */
const manifest = Object.keys(JSON.parse(fs.readFileSync(path.join(SERVER, 'templates', 'manifest.json'), 'utf8'))).sort();
check('the driver runs every template of templates/manifest.json', JSON.stringify([...TEMPLATES].sort()) === JSON.stringify(manifest), `${TEMPLATES.join(',')} vs ${manifest.join(',')}`);
check('each template has its test file', TEMPLATES.every((n) => fs.existsSync(path.join(SERVER, 'test', `template-${n}.js`))));
for (const n of USES_PACKAGE) check(`test/template-${n}.js takes the installed package (LEEWAY_TEMPLATE_PACKAGE)`, /process\.env\.LEEWAY_TEMPLATE_PACKAGE/.test(fs.readFileSync(path.join(SERVER, 'test', `template-${n}.js`), 'utf8')));
for (const n of TEMPLATES.filter((t) => !USES_PACKAGE.has(t))) check(`test/template-${n}.js packs the package itself`, /\['pack', '--json'/.test(fs.readFileSync(path.join(SERVER, 'test', `template-${n}.js`), 'utf8')));
const md = summaryMarkdown([{ name: 'x402-agent', ok: true, ms: 61234 }, { name: 'mcp-budget', ok: false, ms: 940 }], { os: 'Linux x64', node: '22.20.0', version: '1.4.0', packMs: 12000 });
check('job summary: a table with each template, its result and its wall-clock time',
  md.includes('| Template | Result | Wall clock |') && md.includes('| `x402-agent` | passed | 61.2 s |') && md.includes('| `mcp-budget` | **failed** | 0.9 s |') && md.includes('leeway-mcp 1.4.0') && md.includes('pack and install 12.0 s'), md);
const bad = spawnSync(process.execPath, [path.join(SERVER, 'scripts', 'template-runs.mjs'), '--only', 'nope'], { encoding: 'utf8', timeout: 30_000 });
check('the driver refuses an unknown template before packing anything (exit 2)', bad.status === 2 && /unknown template: nope/.test(bad.stderr), `${bad.status} ${bad.stderr}`);

console.log(failed ? `\n${failed} of ${passed + failed} templates workflow check(s) FAILED` : `\nall ${passed} templates workflow checks passed`);
process.exitCode = failed ? 1 : 0;
