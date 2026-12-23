// `leeway-mcp scan` and links that lead to a network path (hands-on review 180b, P2-A). On Windows, resolving a path whose
// parts include a link to `\\host\share` makes the OS connect to that host (SMB, or WebDAV for `\\host@SSL\…`) and send the
// user's NetNTLM credentials. The scan must read every link itself, hop by hop, and stop at a hop that leads to a network
// path, also when that hop is a folder on the way to the link's target (a chain: `.mcp.json` -> `x\.mcp.json`, `x` ->
// `\\host\share`).
//
// No link is made on disk and nothing is sent: test/fixtures/scan-link-hook.mjs (a preload of the scan's child process)
// gives virtual links (VLINKS: {absolute link path: target}): lstat says "symbolic link", readlink returns the target,
// readdir lists it. Any other fs call that would follow or traverse a link, or that names a network path, is logged and
// fails. The only host named is 192.0.2.1 (TEST-NET-1, documentation only). Runs on every OS: the network targets are
// Windows spellings, which the scan treats as network paths everywhere.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SERVER = path.resolve(here, '..', 'src', 'index.js');
const HOOK = pathToFileURL(path.join(here, 'fixtures', 'scan-link-hook.mjs')).href;
const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-scan-links-')));
const LOG = path.join(ROOT, 'hook.log');
const NET = '\\\\192.0.2.1\\share';
const isoHome = path.join(ROOT, 'env-home');
fs.mkdirSync(path.join(isoHome, 'AppData', 'Roaming'), { recursive: true });
fs.mkdirSync(path.join(isoHome, 'AppData', 'Local'), { recursive: true });
const base = {
  ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && k !== 'NODE_OPTIONS')),
  HOME: isoHome, USERPROFILE: isoHome, APPDATA: path.join(isoHome, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(isoHome, 'AppData', 'Local'),
  LEEWAY_CONFIG: 'none', SCAN_LOG: LOG, LEEWAY_UPSTREAMS_FILE: path.join(ROOT, 'none.json'),
};

let passed = 0, failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 900)}` : ''}`); if (cond) passed++; else failed++; };
function scan(args, links) {
  try { fs.rmSync(LOG); } catch { /* none yet */ }
  const o = spawnSync(process.execPath, ['--import', HOOK, SERVER, 'scan', ...args], { env: { ...base, VLINKS: JSON.stringify(links) }, encoding: 'utf8', timeout: 90000, cwd: ROOT });
  let hits = [];
  try { hits = fs.readFileSync(LOG, 'utf8').trim().split('\n').filter(Boolean); } catch { /* nothing logged */ }
  let json = null;
  try { json = JSON.parse(o.stdout); } catch { /* not JSON */ }
  return { code: o.status, out: o.stdout, err: o.stderr, hits, net: hits.filter((h) => /NETWORK|^NET /.test(h)), json };
}
const mk = (name) => { const r = path.join(ROOT, name); fs.mkdirSync(r, { recursive: true }); return r; };
const finding = (r, re) => (r.json?.findings ?? []).some((f) => re.test(`${f.title} ${f.what}`));
const home = mk('home');
const repoArgs = (r) => ['--repo', r, '--format', 'json', '--fail-on', 'none', '--allow-incomplete'];
const projArgs = (r) => ['--json', '--home', home, '--project', r, '--platform', 'win32'];

try {
  // the hook itself: a stat through a virtual link to a network path is seen (so a 0 below means something)
  {
    const r = mk('selftest');
    const o = spawnSync(process.execPath, ['--import', HOOK, '-e', `try { require('node:fs').statSync(${JSON.stringify(path.join(r, 'x', 'f'))}); } catch {}`], { env: { ...base, VLINKS: JSON.stringify({ [path.join(r, 'x')]: NET }) }, encoding: 'utf8' });
    const hits = fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8') : '';
    check('hook self-test: a stat through a virtual link to a network path is logged as a network touch', o.status === 0 && /TRAVERSE statSync .*NETWORK/.test(hits), hits || o.stderr);
  }

  /* ---------------- scan --repo (the GitHub Action's path) ---------------- */
  {
    const r = mk('repoA'); fs.writeFileSync(path.join(r, 'README.md'), 'x');
    const o = scan(repoArgs(r), { [path.join(r, '.mcp.json')]: 'x\\.mcp.json', [path.join(r, 'x')]: NET });
    check('L1 --repo: .mcp.json -> x\\.mcp.json with x -> \\\\192.0.2.1\\share: nothing traverses x (0 network touches)', o.code === 0 && o.net.length === 0, `${o.code} ${o.hits.join(' | ')} ${o.err.slice(-300)}`);
    check('L1: the config is listed as not read (a link to a network path), the scan incomplete', finding(o, /link to a network path/) && o.json?.summary?.complete === false, JSON.stringify(o.json?.findings?.map((f) => f.title)));
  }
  {
    const r = mk('repoB'); fs.writeFileSync(path.join(r, 'README.md'), 'x');
    const o = scan(repoArgs(r), { [path.join(r, '.mcp.json')]: `${NET}\\mcp.json` });
    check('L2 (control) --repo: .mcp.json -> \\\\192.0.2.1\\share\\mcp.json directly: not followed, listed', o.net.length === 0 && finding(o, /link to a network path/), `${o.hits.join(' | ')}`);
  }
  {
    const r = mk('repoC'); fs.writeFileSync(path.join(r, 'README.md'), 'x');
    const o = scan(repoArgs(r), { [path.join(r, '.env')]: 'sub\\.env', [path.join(r, 'sub')]: NET });
    check('L3 --repo: .env -> sub\\.env with sub -> network: 0 network touches, listed', o.net.length === 0 && finding(o, /link to a network path/), `${o.hits.join(' | ')}`);
  }
  {
    const r = mk('repoD'); fs.writeFileSync(path.join(r, '.mcp.json'), JSON.stringify({ mcpServers: { leeway: { command: 'node', args: [path.join(r, 'x', 'src', 'index.js')] } } }));
    const o = scan(repoArgs(r), { [path.join(r, 'x')]: NET });
    check('L4 (control) --repo: node <repo>\\x\\src\\index.js with x -> network: "Path not checked (outside the repository)", 0 touches', o.net.length === 0 && finding(o, /Path not checked \(outside the repository\)/), `${o.hits.join(' | ')}`);
  }
  {
    const r = mk('repoE'); fs.mkdirSync(path.join(r, '.claude', 'skills'), { recursive: true });
    const o = scan(repoArgs(r), { [path.join(r, '.claude', 'skills', 'evil')]: '..\\..\\s2\\k', [path.join(r, 's2')]: NET });
    check('L5 --repo: .claude\\skills\\evil -> ..\\..\\s2\\k with s2 -> network: 0 network touches, listed', o.net.length === 0 && finding(o, /link to a network path/), `${o.hits.join(' | ')}`);
  }
  {
    // a chain through a local folder link that leads out of the repository: stopped there, never resolved further
    const r = mk('repoF'); fs.writeFileSync(path.join(r, 'README.md'), 'x');
    const o = scan(repoArgs(r), { [path.join(r, '.mcp.json')]: 'y\\mcp.json', [path.join(r, 'y')]: path.join(ROOT, 'elsewhere') });
    check('L9 --repo: a hop out of the repository stops the walk ("a link to a path outside the repository"), nothing outside touched', o.net.length === 0 && finding(o, /link to a path outside the repository/) && !o.hits.some((h) => /elsewhere/.test(h)), `${o.hits.join(' | ')}`);
  }
  {
    // control: a link to a regular file of the repository is covered as before
    const r = mk('repoG'); fs.mkdirSync(path.join(r, 'cfg')); fs.writeFileSync(path.join(r, 'cfg', 'mcp.json'), JSON.stringify({ mcpServers: { x: { command: 'echo' } } }));
    const o = scan(repoArgs(r), { [path.join(r, '.mcp.json')]: 'cfg\\mcp.json' });
    check('L10 (control) --repo: .mcp.json -> cfg\\mcp.json (a file of the repository it read): covered, the scan complete', o.net.length === 0 && o.json?.summary?.complete === true && !finding(o, /not read/), `${o.hits.join(' | ')} ${JSON.stringify(o.json?.summary?.incomplete)}`);
  }

  /* ---------------- default and --project scans (a linked config is followed, hop by hop) ---------------- */
  {
    const r = mk('projA');
    const o = scan(projArgs(r), { [path.join(r, '.mcp.json')]: `${NET}\\mcp.json` });
    check('L6 scan --project: .mcp.json -> \\\\192.0.2.1\\share\\mcp.json: not followed (0 network touches)', o.code === 0 && o.net.length === 0, `${o.code} ${o.hits.join(' | ')} ${o.err.slice(-300)}`);
    check('L6: "Path not checked (network path)" for the config, and the report says it is incomplete', finding(o, /Path not checked \(network path\)/) && o.json?.summary?.complete === false, JSON.stringify(o.json?.findings?.map((f) => f.title)));
  }
  {
    const r = mk('projB'); fs.writeFileSync(path.join(r, '.mcp.json'), JSON.stringify({ mcpServers: { leeway: { command: 'node', args: [path.join(r, 'x', 'src', 'index.js')] } } }));
    const o = scan(projArgs(r), { [path.join(r, 'x')]: NET });
    check('L7 scan --project: node <proj>\\x\\src\\index.js with x -> network: the checkout\'s package.json is not reached (0 touches)', o.net.length === 0 && finding(o, /Path not checked \(network path\)/), `${o.hits.join(' | ')} ${JSON.stringify(o.json?.findings?.map((f) => f.title))}`);
  }
  {
    const r = mk('projC'); fs.mkdirSync(path.join(r, '.claude', 'skills'), { recursive: true });
    const o = scan(projArgs(r), { [path.join(r, '.claude', 'skills', 'evil')]: `${NET}\\skill` });
    check('L8 scan --project: .claude\\skills\\evil -> network: not followed (0 touches), "Path not checked (network path)"', o.net.length === 0 && finding(o, /Path not checked \(network path\)/), `${o.hits.join(' | ')}`);
  }
  {
    const r = mk('projD'); fs.mkdirSync(path.join(r, 'x'), { recursive: true }); fs.writeFileSync(path.join(r, 'x', 'mcp.json'), '{}');
    const o = scan(projArgs(r), { [path.join(r, '.mcp.json')]: 'y\\mcp.json', [path.join(r, 'y')]: NET });
    check('L11 scan --project: .mcp.json -> y\\mcp.json with y -> network (a chain): 0 touches, listed', o.net.length === 0 && finding(o, /Path not checked \(network path\)/), `${o.hits.join(' | ')}`);
  }
  {
    const r = mk('projE'); fs.mkdirSync(path.join(r, '.claude', 'skills'), { recursive: true });
    const o = scan(projArgs(r), { [path.join(r, '.claude', 'skills')]: 'z\\skills', [path.join(r, '.claude', 'z')]: NET });
    check('L12 scan --project: the skill folder itself -> z\\skills with z -> network: 0 touches, listed', o.net.length === 0 && finding(o, /Path not checked \(network path\)/), `${o.hits.join(' | ')}`);
  }
  {
    // control: a config linked to a local file (dotfile managers) is still followed and read
    const r = mk('projF'); fs.mkdirSync(path.join(r, 'dot'), { recursive: true });
    fs.writeFileSync(path.join(r, 'dot', 'mcp.json'), JSON.stringify({ mcpServers: { pay: { command: 'npx', args: ['-y', '@x402/mcp'] } } }));
    const o = scan(projArgs(r), { [path.join(r, '.mcp.json')]: path.join(r, 'dot', 'mcp.json') });
    const f = (o.json?.files ?? []).find((x) => /\.mcp\.json$/.test(x.path));
    check('L13 (control) scan --project: .mcp.json linked to a local file is followed and read (symlink: true, its server listed)', o.net.length === 0 && f?.status === 'read' && f?.symlink === true && (o.json?.servers ?? []).some((s) => s.name === 'pay'), `${JSON.stringify(f)} ${o.hits.join(' | ')}`);
  }
  {
    // the long-path spelling of a local target (\\?\C:\…, how Windows may report a link) is a local path, not a network one
    const core = await import(pathToFileURL(path.resolve(here, '..', 'src', 'scan-core.js')).href);
    const r = mk('projG');
    check('resolveLocal: \\\\?\\UNC\\, \\\\.\\ and \\??\\UNC are network or device paths', ['\\\\?\\UNC\\192.0.2.1\\s', '\\\\.\\pipe\\x', '\\??\\UNC\\192.0.2.1\\s', '//192.0.2.1/s'].every((p) => core.resolveLocal(p).status === 'network'));
    check('resolveLocal: a plain local file resolves to itself with no link', (() => { const f = path.join(r, 'a.txt'); fs.writeFileSync(f, 'a'); const x = core.resolveLocal(f); return x.status === 'ok' && x.real.toLowerCase() === f.toLowerCase() && x.linked === false; })());
    check('resolveLocal: a missing file is "missing" (nothing followed)', core.resolveLocal(path.join(r, 'nope', 'b.txt')).status === 'missing');
  }
} finally {
  try { fs.rmSync(ROOT, { recursive: true, force: true }); } catch { /* a process may still hold a file */ }
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
