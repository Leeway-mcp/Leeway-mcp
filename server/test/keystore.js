// The agent key in the OS keystore (LEEWAY_AGENT_KEY_STORE=os, src/keystore.js, docs/KEYSTORE.md). Offline, isolated:
//   - HOME, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP, TMP and every LEEWAY_* point into a scratch folder before anything
//     is imported; every key is a throwaway generated here (never a real one)
//   - the macOS Keychain (`security`) and Linux Secret Service (`secret-tool`) are mocks: the spawn function is
//     replaced, every call is recorded, and the key must show up on stdin only, never in an argument or the environment
//   - on Windows, DPAPI itself: a real round trip through Windows PowerShell with a throwaway key, a changed blob that
//     must not decrypt, and the CLI end to end (key import --delete-source, key status, init-wallet, doctor, the MCP
//     server's wallet_info), with a preload that records every child process's arguments and environment; afterwards no
//     file under the scratch folder holds the key, in hex or base64
//   - scan: LW406 for a plain ~/.leeway-mcp/agent-key.json (seen, never opened), the keystore advice for LEEWAY_AGENT_KEY
//     in a Leeway entry, the OS keystore named in "Leeway is configured"
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.resolve(here, '..');
const realHome = os.homedir();
// the real state folders on every platform: ~/.leeway-mcp and the OS state folders (anchorstore.js anchorDirs)
const { anchorDirs } = await import('../src/anchorstore.js');
const realState = [...new Set([path.join(realHome, '.leeway-mcp'), path.join(realHome, 'AppData', 'Local', 'leeway-mcp'), path.join(realHome, 'AppData', 'Roaming', 'leeway-mcp'), ...anchorDirs(realHome)])];
const realBefore = realState.map((p) => fs.existsSync(p));
// scratch: on Windows a leeway-tmp folder on the checkout's drive (never under the real profile), elsewhere the temp folder
const scratchRoot = process.platform === 'win32' ? path.join(path.parse(serverDir).root, 'leeway-tmp') : os.tmpdir();
fs.mkdirSync(scratchRoot, { recursive: true });
const scratch = fs.mkdtempSync(path.join(scratchRoot, 'keystore-test-'));
const isoHome = path.join(scratch, 'home');
for (const d of [path.join(isoHome, 'AppData', 'Local'), path.join(isoHome, 'AppData', 'Roaming'), path.join(scratch, 'tmp')]) fs.mkdirSync(d, { recursive: true });
for (const k of Object.keys(process.env)) if (/^LEEWAY_/.test(k)) delete process.env[k];
Object.assign(process.env, {
  HOME: isoHome, USERPROFILE: isoHome, APPDATA: path.join(isoHome, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(isoHome, 'AppData', 'Local'),
  TEMP: path.join(scratch, 'tmp'), TMP: path.join(scratch, 'tmp'), TMPDIR: path.join(scratch, 'tmp'), XDG_CONFIG_HOME: path.join(isoHome, '.config'),
  LEEWAY_CONFIG: 'none',
});
if (path.resolve(os.homedir()) !== path.resolve(isoHome)) { console.error(`refusing to run: os.homedir() is still ${os.homedir()}`); process.exit(1); }

const K = await import('../src/keystore.js');
const { privateKeyToAccount } = await import('viem/accounts');

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (!cond) failed++; };
const throws = (fn) => { try { fn(); return null; } catch (e) { return e; } };

/* ---------- throwaway keys ---------- */
const throwaway = () => K.newKeyBytes();
const forms = (k) => { const h = k.toString('hex'); return [h, h.toUpperCase(), k.toString('base64'), h.slice(0, 24), h.slice(-24)]; };
const leaks = (text, k) => { const t = String(text); return forms(k).some((f) => t.includes(f) || t.toLowerCase().includes(f.toLowerCase())); };
const addr = (k) => privateKeyToAccount(`0x${k.toString('hex')}`).address;

/* ---------- 1. bytes, settings, environment ---------- */
{
  const k = throwaway();
  const h = K.hexBytes(k);
  check('hexBytes: ASCII hex in a Buffer, same as toString(hex)', h.toString('ascii') === k.toString('hex'));
  check('parseHexKey: hex, 0x-prefixed, surrounding white space, upper case', K.parseHexKey(h).equals(k) && K.parseHexKey(Buffer.from(`  0x${k.toString('hex').toUpperCase()}\r\n`)).equals(k));
  check('parseHexKey: wrong length or a non-hex character is null', K.parseHexKey(Buffer.from('ab')) === null && K.parseHexKey(Buffer.from(`${k.toString('hex').slice(0, 63)}g`)) === null);
  check('validKeyBytes: zero and n are not keys, n-1 is', !K.validKeyBytes(Buffer.alloc(32)) && !K.validKeyBytes(Buffer.from('fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141', 'hex')) && K.validKeyBytes(Buffer.from('fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364140', 'hex')));
  check('keyFromFileBytes: Leeway\'s key file and a bare hex file; anything else is null', K.keyFromFileBytes(Buffer.from(JSON.stringify({ privateKey: `0x${k.toString('hex')}`, createdAt: 'x' }))).equals(k) && K.keyFromFileBytes(Buffer.from(`${k.toString('hex')}\n`)).equals(k) && K.keyFromFileBytes(Buffer.from('{"privateKey":"nope"}')) === null && K.keyFromFileBytes(Buffer.from('hello')) === null);
  const st = (env) => K.keystoreSetting(env);
  check('LEEWAY_AGENT_KEY_STORE: unset and file mean the key file, os the keystore, case and space ignored', st({}).mode === 'file' && st({ LEEWAY_AGENT_KEY_STORE: 'file' }).mode === 'file' && st({ LEEWAY_AGENT_KEY_STORE: ' OS ' }).mode === 'os' && !st({ LEEWAY_AGENT_KEY_STORE: 'os' }).errors.length);
  check('LEEWAY_AGENT_KEY_STORE: another word is a configuration error', st({ LEEWAY_AGENT_KEY_STORE: 'keychain' }).errors.length === 1);
  const both = st({ LEEWAY_AGENT_KEY_STORE: 'os', LEEWAY_AGENT_KEY: `0x${k.toString('hex')}` });
  check('LEEWAY_AGENT_KEY next to LEEWAY_AGENT_KEY_STORE=os is a configuration error that never quotes the key', both.errors.length === 1 && /LEEWAY_AGENT_KEY is set/.test(both.errors[0]) && !leaks(both.errors.join(' '), k));
  const ce = K.childEnv({ PATH: '/bin', SystemRoot: 'C:\\Windows', LEEWAY_AGENT_KEY: 'x', LEEWAY_PROFILE: 'payments', PRIVATE_KEY: 'x', GITHUB_TOKEN: 'x', MY_SECRET: 'x', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1/bus' });
  check('childEnv: the OS tool gets no LEEWAY_* and nothing named like a secret; PATH, SystemRoot, D-Bus stay', JSON.stringify(Object.keys(ce).sort()) === JSON.stringify(['DBUS_SESSION_BUS_ADDRESS', 'PATH', 'SystemRoot']));
  // red team 1.9.0 pass 3 (K-1): the DPAPI PowerShell loads no module from a folder the user (or the caller) chose
  const pe = K.psEnv('C:\\Windows', { PSModulePath: 'C:\\Users\\u\\Documents\\WindowsPowerShell\\Modules', COR_ENABLE_PROFILING: '1', COR_PROFILER_PATH: 'C:\\x\\p.dll', COMPlus_EnableDiagnostics: '1', PATH: 'C:\\agent\\bin', userprofile: 'C:\\Users\\u', LEEWAY_AGENT_KEY: 'x' });
  check('K-1 psEnv: PSModulePath is the Windows folder\'s own; no PATH, no COR_* / COMPlus_*, no LEEWAY_*; the profile folder stays', pe.PSModulePath === 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\Modules' && !Object.keys(pe).some((x) => /^(PATH|COR_|COMPLUS_|LEEWAY_)/i.test(x)) && pe.USERPROFILE === 'C:\\Users\\u', JSON.stringify(pe));
  const scripts = [];
  const rec = (cmd, args, opts) => { const i = args.indexOf('-EncodedCommand'); scripts.push({ text: Buffer.from(args[i + 1], 'base64').toString('utf16le'), env: opts.env }); return { status: 1, stdout: Buffer.alloc(0), stderr: '' }; };
  const fsxWin = { existsSync: () => true, statSync: () => ({ isFile: () => true }), realpathSync: (x) => x };
  const kw = K.createKeystore({ platform: 'win32', env: { PSModulePath: 'D:\\agent\\mods' }, spawn: rec, fsx: fsxWin });
  try { kw.put(Buffer.alloc(32, 7), { account: 'agent-key-000000000000' }); } catch { /* the mock fails the call */ }
  try { kw.get({ account: 'agent-key-000000000000', blob: 'AAAA' }); } catch { /* the mock fails the call */ }
  check('K-1 the DPAPI scripts call no cmdlet (Add-Type, New-Object autoload a module from PSModulePath) and run with the pinned PSModulePath', scripts.length === 2 && scripts.every((x) => !/\b(Add-Type|New-Object|Import-Module)\b/i.test(x.text) && /\[Reflection\.Assembly\]::Load\('System\.Security, Version=4\.0\.0\.0/.test(x.text) && /System32\\WindowsPowerShell\\v1\.0\\Modules$/.test(x.env.PSModulePath)), JSON.stringify(scripts.map((x) => x.env.PSModulePath)));
}

/* ---------- 2. mocked macOS Keychain and Linux Secret Service ---------- */
// a fake `security` / `secret-tool`: an in-memory store, every call recorded (command, arguments, environment, stdin)
function fakeTool(kind, { failStore = false, returnOther = null, stderr = '' } = {}) {
  const store = new Map();
  const calls = [];
  const spawn = (cmd, args, opts) => {
    const input = Buffer.from(opts.input ?? Buffer.alloc(0));
    calls.push({ cmd, args: [...args], env: { ...opts.env }, input, shell: opts.shell });
    const ok = (stdout = Buffer.alloc(0)) => ({ status: 0, stdout, stderr: Buffer.from(stderr) });
    const no = (status = 1) => ({ status, stdout: Buffer.alloc(0), stderr: Buffer.from(stderr) });
    if (kind === 'keychain') {
      if (args[0] === '-i') {
        const line = input.toString('latin1');
        const m = /^add-generic-password -U -s (\S+) -a (\S+) -l (\S+) -j (\S+) -w ([0-9a-f]{64})\n$/.exec(line);
        if (!m || failStore) return ok(); // `security -i` exits 0 even when a command fails
        store.set(`${m[1]}/${m[2]}`, m[5]);
        return ok(Buffer.from('security> '));
      }
      const s = args[args.indexOf('-s') + 1], a = args[args.indexOf('-a') + 1];
      const v = store.get(`${s}/${a}`);
      if (args[0] === 'find-generic-password') return v ? ok(args.includes('-w') ? Buffer.from(`${returnOther ?? v}\n`) : Buffer.from('keychain: "login"\nattributes...\n')) : no(44);
      if (args[0] === 'delete-generic-password') return store.delete(`${s}/${a}`) ? ok() : no(44);
      return no(2);
    }
    // secret-tool
    const s = args[args.indexOf('service') + 1], a = args[args.indexOf('account') + 1];
    if (args[0] === 'store') { if (failStore) return no(1); store.set(`${s}/${a}`, input.toString('latin1')); return ok(); }
    if (args[0] === 'lookup') { const v = store.get(`${s}/${a}`); return v ? ok(Buffer.from(returnOther ?? v)) : no(1); }
    if (args[0] === 'clear') { store.delete(`${s}/${a}`); return ok(); }
    return no(2);
  };
  return { spawn, calls, store };
}
// a PATH folder with a `secret-tool` file in it (never run: the spawn is the mock)
// a fake file system for the tool checks (red team R1, B-1 / B-2): { path: { uid, mode, dir?, real? } }
function fakeFs(entries) {
  const get = (p) => { const e = entries[p]; if (!e) throw Object.assign(new Error(`ENOENT ${p}`), { code: 'ENOENT' }); return e; };
  return {
    realpathSync: (p) => get(p).real ?? p,
    statSync: (p) => { const e = get(p); return { isFile: () => !e.dir, uid: e.uid, mode: e.mode ?? (e.dir ? 0o755 : 0o755) }; },
    existsSync: (p) => Boolean(entries[p]),
  };
}
const ROOT_DIR = { uid: 0, dir: true, mode: 0o755 };
const ROOT_EXE = { uid: 0, mode: 0o755 };
const SYS_FS = fakeFs({ '/usr/bin': ROOT_DIR, '/usr/bin/security': ROOT_EXE, '/usr/bin/secret-tool': ROOT_EXE });
const NO_FS = fakeFs({});
// a planted secret-tool on PATH, where the agent can write (it must never be used)
const plantedBin = '/home/me/.local/bin';
const ENV_FOR = (platform) => ({ PATH: `${plantedBin}:/usr/bin`, HOME: isoHome, LEEWAY_AGENT_KEY: 'must-not-reach-the-tool', GH_TOKEN: 'no' });

for (const platform of ['darwin', 'linux']) {
  const name = platform === 'darwin' ? 'Keychain (mock)' : 'secret-tool (mock)';
  const folder = path.join(scratch, `mock-${platform}`);
  const keyFile = path.join(folder, 'agent-key.json');
  const tool = fakeTool(platform === 'darwin' ? 'keychain' : 'libsecret');
  const ks = K.createKeystore({ platform, env: ENV_FOR(platform), spawn: tool.spawn, fsx: SYS_FS });
  const k = throwaway();
  const keep = Buffer.from(k);
  const r = K.storeKeystoreKey({ key: k, keyFile, ks });
  check(`${name}: import stores the key, reads it back, records the address`, r.address === addr(keep) && !r.already && fs.existsSync(K.metaFileFor(keyFile)));
  const meta = JSON.parse(fs.readFileSync(K.metaFileFor(keyFile), 'utf8'));
  check(`${name}: the reference file holds no secret (backend, service, account, address)`, !leaks(JSON.stringify(meta), keep) && meta.backend === (platform === 'darwin' ? 'keychain' : 'libsecret') && meta.service === 'leeway-mcp' && /^agent-key-[0-9a-f]{12}$/.test(meta.account) && !('blob' in meta));
  check(`${name}: the key went to the tool on stdin only: no argument, no environment value carries it`, tool.calls.length > 0 && tool.calls.every((c) => !leaks(c.args.join(' '), keep) && !leaks(Object.values(c.env).join(' '), keep)) && tool.calls.some((c) => leaks(c.input.toString('latin1'), keep)), JSON.stringify(tool.calls.map((c) => c.args)));
  check(`${name}: no shell, and the tool's environment has no LEEWAY_* and no token`, tool.calls.every((c) => c.shell === false && !Object.keys(c.env).some((x) => /^LEEWAY_|TOKEN/.test(x))));
  check(`${name}: the absolute tool path (no PATH lookup by the OS)`, tool.calls.every((c) => path.isAbsolute(c.cmd)) && (platform === 'darwin' ? tool.calls.every((c) => c.cmd === '/usr/bin/security') : tool.calls.every((c) => c.cmd === '/usr/bin/secret-tool')));
  const got = K.readKeystoreKey({ keyFile, ks });
  check(`${name}: load gives the same key and address`, got.hex === `0x${keep.toString('hex')}` && got.address === addr(keep));
  check(`${name}: importing the same key again changes nothing`, K.storeKeystoreKey({ key: Buffer.from(keep), keyFile, ks }).already === true);
  const other = throwaway();
  const e1 = throws(() => K.storeKeystoreKey({ key: other, keyFile, ks }));
  check(`${name}: another key over an existing one is refused (it may hold funds), the entry stays`, /another agent key/.test(e1?.message) && K.readKeystoreKey({ keyFile, ks }).address === addr(keep));
  const st = K.keystoreStatus({ keyFile, ks });
  check(`${name}: status shows the address, read back, no plain file, never the key`, st.entry?.ok && st.entry.verified && st.entry.address === addr(keep) && st.plainKeyFile === null && !leaks(JSON.stringify(st), keep));
  // remove
  check(`${name}: remove deletes the entry and the reference`, K.removeKeystoreKey({ keyFile, ks }) === addr(keep) && !fs.existsSync(K.metaFileFor(keyFile)) && tool.store.size === 0 && K.readKeystoreKey({ keyFile, ks }) === null);
  // a store that fails leaves no reference
  const failing = fakeTool(platform === 'darwin' ? 'keychain' : 'libsecret', { failStore: true, stderr: `error with ${keep.toString('hex')} in it` });
  const e2 = throws(() => K.storeKeystoreKey({ key: Buffer.from(keep), keyFile, ks: K.createKeystore({ platform, env: ENV_FOR(platform), spawn: failing.spawn, fsx: SYS_FS }) }));
  check(`${name}: a store that fails is an error, no reference is written, stderr is shown with any 64-hex run redacted`, e2 && !fs.existsSync(K.metaFileFor(keyFile)) && !leaks(e2.message, keep), e2?.message);
  keep.fill(0);
}
// a key that reads back differently from the one stored
{
  const folder = path.join(scratch, 'readback');
  const keyFile = path.join(folder, 'agent-key.json');
  const k = throwaway(), other = throwaway();
  const tool = fakeTool('keychain', { returnOther: other.toString('hex') });
  const ks = K.createKeystore({ platform: 'darwin', env: ENV_FOR('darwin'), spawn: tool.spawn, fsx: SYS_FS });
  const e = throws(() => K.storeKeystoreKey({ key: k, keyFile, ks }));
  check('read-back differs: an error, the new entry and its reference are taken away again', /differs/.test(e?.message) && !fs.existsSync(K.metaFileFor(keyFile)) && tool.store.size === 0, e?.message);
}
// Linux without secret-tool: a clear refusal, never a plain-file fallback
{
  const keyFile = path.join(scratch, 'linux-none', 'agent-key.json');
  const ks = K.createKeystore({ platform: 'linux', env: { PATH: path.join(scratch, 'empty-bin') }, spawn: () => { throw new Error('must not run'); }, fsx: NO_FS });
  check('Linux without secret-tool: not available, the message says how to install it and that there is no fallback', ks.available().ok === false && /apt install libsecret-tools/.test(ks.available().why) && /never falls back to a plain file/.test(ks.available().why));
  const e = throws(() => K.storeKeystoreKey({ key: throwaway(), keyFile, ks }));
  check('Linux without secret-tool: import refused, nothing written', /secret-tool/.test(e?.message) && !fs.existsSync(path.dirname(keyFile)));
  fs.mkdirSync(path.dirname(keyFile), { recursive: true });
  fs.writeFileSync(K.metaFileFor(keyFile), JSON.stringify({ v: 1, kind: 'leeway-agent-key-ref', backend: 'libsecret', service: 'leeway-mcp', account: K.accountFor(K.metaFileFor(keyFile)), address: '0x0000000000000000000000000000000000000001' }));
  fs.writeFileSync(keyFile, JSON.stringify({ privateKey: `0x${throwaway().toString('hex')}` }));
  const e2 = throws(() => K.readKeystoreKey({ keyFile, ks }));
  check('Linux without secret-tool: a reference that exists makes loading fail loudly (the plain key file next to it is not used)', /cannot be reached/.test(e2?.message), e2?.message);
  const e3 = throws(() => K.readKeystoreKey({ keyFile, ks: K.createKeystore({ platform: 'darwin', env: {}, spawn: () => ({ status: 1 }), fsx: SYS_FS }) }));
  check('a reference made by another OS\'s keystore is refused with a message (export there, import here)', /not this OS's keystore/.test(e3?.message), e3?.message);
  check('an unknown platform has no keystore', K.createKeystore({ platform: 'aix' }).available().ok === false);
}
// export and remove through the CLI module, with the owner check stubbed (mock Keychain)
{
  const { runKeyCli } = await import('../src/keycli.js');
  const folder = path.join(scratch, 'cli-mock');
  const keyFile = path.join(folder, 'agent-key.json');
  const tool = fakeTool('keychain');
  const ks = K.createKeystore({ platform: 'darwin', env: ENV_FOR('darwin'), spawn: tool.spawn, fsx: SYS_FS });
  const k = throwaway();
  const src = path.join(folder, 'src.json');
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(src, JSON.stringify({ privateKey: `0x${k.toString('hex')}` }));
  const lines = [];
  const io = { out: (s) => lines.push(s), err: (s) => lines.push(s) };
  const code = await runKeyCli(['import', '--from-file', src, '--delete-source'], { keyFile, keyStore: { mode: 'os' }, ks, confirm: async () => {}, ...io });
  check('key import --delete-source: exit 0, the source is gone, the output names the address and never the key', code === 0 && !fs.existsSync(src) && lines.join('\n').includes(addr(k)) && !leaks(lines.join('\n'), k), lines.join(' | '));
  const dst = path.join(folder, 'export.json');
  lines.length = 0;
  const refused = await runKeyCli(['export', '--to-file', dst], { keyFile, keyStore: { mode: 'os' }, ks, confirm: async () => { throw new Error('the owner passphrase is read from a terminal only'); }, ...io });
  check('key export: when the owner check fails nothing is written', refused === 1 && !fs.existsSync(dst) && !leaks(lines.join('\n'), k));
  lines.length = 0;
  let asked = null;
  const ok = await runKeyCli(['export', '--to-file', dst], { keyFile, keyStore: { mode: 'os' }, ks, confirm: async (what, word) => { asked = { what, word }; }, ...io });
  const doc = JSON.parse(fs.readFileSync(dst, 'utf8'));
  check('key export: asks the owner (EXPORT), writes the key to a new file, never prints it', ok === 0 && asked?.word === 'EXPORT' && doc.privateKey === `0x${k.toString('hex')}` && doc.address === addr(k) && !leaks(lines.join('\n'), k));
  check('key export: an existing file is never overwritten', (await runKeyCli(['export', '--to-file', dst], { keyFile, keyStore: { mode: 'os' }, ks, confirm: async () => {}, ...io })) === 1);
  if (process.platform !== 'win32') check('key export: the file is mode 0600', (fs.statSync(dst).mode & 0o777) === 0o600);
  fs.rmSync(dst);
  asked = null;
  const rm = await runKeyCli(['remove'], { keyFile, keyStore: { mode: 'os' }, ks, confirm: async (what, word) => { asked = { what, word }; }, ...io });
  check('key remove: asks the owner (REMOVE) and deletes the entry', rm === 0 && asked?.word === 'REMOVE' && tool.store.size === 0 && !fs.existsSync(K.metaFileFor(keyFile)));
  lines.length = 0;
  const bad = path.join(folder, 'bad.json');
  fs.writeFileSync(bad, '{"privateKey": "not a key"}');
  check('key import: a file without a key is refused and left alone', (await runKeyCli(['import', '--from-file', bad, '--delete-source'], { keyFile, keyStore: { mode: 'os' }, ks, confirm: async () => {}, ...io })) === 1 && fs.existsSync(bad));
  check('key import: --from-file is required (a usage error, exit 2)', (await runKeyCli(['import'], { keyFile, keyStore: { mode: 'os' }, ks, confirm: async () => {}, ...io })) === 2);
  k.fill(0);
}

/* ---------- 2b. red team R1: trusted tool paths (B-1, B-2) and the reference bound to its folder (B-3) ---------- */
{
  const planted = fakeFs({ [plantedBin]: { uid: 1000, dir: true, mode: 0o755 }, [`${plantedBin}/secret-tool`]: { uid: 1000, mode: 0o755 } });
  check('B-2: PATH is never searched: a secret-tool planted in ~/.local/bin (first on PATH) is not used', K.createKeystore({ platform: 'linux', env: { PATH: `${plantedBin}:/usr/bin` }, fsx: planted }).available().ok === false);
  const t = (entries, list = K.SECRET_TOOL_PATHS) => K.trustedTool(list, fakeFs(entries));
  check('B-2: /usr/bin/secret-tool owned by root, not group/other-writable, in a root folder: used', t({ '/usr/bin': ROOT_DIR, '/usr/bin/secret-tool': ROOT_EXE }).exe === '/usr/bin/secret-tool');
  check('B-2: /usr/local/bin/secret-tool is the fallback when /usr/bin has none', t({ '/usr/local/bin': ROOT_DIR, '/usr/local/bin/secret-tool': ROOT_EXE }).exe === '/usr/local/bin/secret-tool');
  check('B-2: a secret-tool not owned by root is refused', /not owned by root/.test(t({ '/usr/local/bin': ROOT_DIR, '/usr/local/bin/secret-tool': { uid: 1000, mode: 0o755 } }).why ?? ''));
  check('B-2: a group- or other-writable secret-tool is refused', /writable by group or others/.test(t({ '/usr/bin': ROOT_DIR, '/usr/bin/secret-tool': { uid: 0, mode: 0o777 } }).why ?? ''));
  check('B-2: a secret-tool in a folder others can write is refused', /writable by group or others/.test(t({ '/usr/local/bin': { uid: 0, dir: true, mode: 0o777 }, '/usr/local/bin/secret-tool': ROOT_EXE }).why ?? ''));
  check('B-2: a link to a user-owned file is judged by where it leads (refused)', /not owned by root/.test(t({ '/usr/local/bin': ROOT_DIR, '/usr/local/bin/secret-tool': { uid: 0, mode: 0o755, real: '/home/me/st' }, '/home': ROOT_DIR, '/home/me': { uid: 1000, dir: true, mode: 0o755 }, '/home/me/st': { uid: 1000, mode: 0o755 } }).why ?? ''));
  check('B-2: /usr/bin/security is checked the same way (a user-owned one is refused)', K.createKeystore({ platform: 'darwin', fsx: fakeFs({ '/usr/bin': ROOT_DIR, '/usr/bin/security': { uid: 501, mode: 0o755 } }) }).available().ok === false);
  const PS = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const winFs = (extra = {}) => fakeFs({ [PS]: { uid: 0 }, ...extra });
  check('B-1: Windows PowerShell comes from C:\\Windows even when SystemRoot points at a folder the agent can write', K.windowsPowerShell({ SystemRoot: 'D:\\agent-writable\\fakeroot', windir: 'D:\\agent-writable\\fakeroot' }, winFs()).exe === PS);
  const dps = 'D:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  check('B-1: SystemRoot is used only when it is exactly <drive>:\\Windows (Windows on D:)', K.windowsPowerShell({ SystemRoot: 'D:\\Windows' }, fakeFs({ [dps]: { uid: 0 } })).exe === dps && K.windowsPowerShell({ SystemRoot: 'D:\\Windows\\..\\x' }, fakeFs({ 'D:\\x\\System32\\WindowsPowerShell\\v1.0\\powershell.exe': { uid: 0 } })).exe === undefined);
  check('B-1: a powershell.exe reached through a junction or link is refused', K.windowsPowerShell({}, winFs({ [PS]: { uid: 0, real: 'D:\\agent\\powershell.exe' } })).exe === undefined);
  check('B-1: the DPAPI keystore built from a hostile environment still runs C:\\Windows PowerShell', (() => { const calls = []; const ks = K.createKeystore({ platform: 'win32', env: { SystemRoot: 'D:\\agent-writable\\fakeroot' }, fsx: winFs(), spawn: (cmd, args) => { calls.push(cmd); return { status: 1, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }; } }); try { ks.put(throwaway(), { account: 'agent-key-000000000000' }); } catch { /* refused: exit 1 */ } return calls.length === 1 && calls[0] === PS; })());
  // B-3: a reference copied from another state folder is refused
  const tool = fakeTool('keychain');
  const ks = K.createKeystore({ platform: 'darwin', env: ENV_FOR('darwin'), spawn: tool.spawn, fsx: SYS_FS });
  const a = path.join(scratch, 'bind-a', 'agent-key.json'), b = path.join(scratch, 'bind-b', 'agent-key.json');
  const ka = throwaway(), kb = throwaway();
  K.storeKeystoreKey({ key: ka, keyFile: a, ks });
  K.storeKeystoreKey({ key: kb, keyFile: b, ks });
  fs.chmodSync(K.metaFileFor(b), 0o600);
  fs.copyFileSync(K.metaFileFor(a), K.metaFileFor(b));
  const e = throws(() => K.readKeystoreKey({ keyFile: b, ks }));
  check('B-3: a reference copied in from another state folder is refused (made for another Leeway state folder)', /another Leeway state folder/.test(e?.message), e?.message);
  check('B-3: key status shows that as a problem, never the key', (() => { const st = K.keystoreStatus({ keyFile: b, ks }); return st.entry?.ok === false && /another Leeway state folder/.test(st.entry.error) && !leaks(JSON.stringify(st), ka) && !leaks(JSON.stringify(st), kb); })());
  check('B-3: the reference is written read-only, and remove still takes it away', (() => { const m = K.metaFileFor(a); const ro = (fs.statSync(m).mode & 0o222) === 0; return ro && K.removeKeystoreKey({ keyFile: a, ks }) && !fs.existsSync(m); })());
  check('B-3: a read-only reference is replaced cleanly by import after remove', (() => { const k2 = throwaway(); const r = K.storeKeystoreKey({ key: k2, keyFile: a, ks }); return r.address === addr(k2) && (fs.statSync(K.metaFileFor(a)).mode & 0o222) === 0; })());
}

/* ---------- 3. Windows: real DPAPI with a throwaway key ---------- */
const files = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(path.join(dir, e.name)) : e.isFile() ? [path.join(dir, e.name)] : []));
const diskLeaks = (k, skip = []) => files(scratch).filter((f) => !skip.includes(f)).filter((f) => { try { return leaks(fs.readFileSync(f).toString('latin1'), k); } catch { return false; } });

if (process.platform === 'win32') {
  const calls = [];
  const recorder = (cmd, args, opts) => { calls.push({ cmd, args: [...args], env: { ...opts.env } }); return spawnSync(cmd, args, opts); };
  const ks = K.createKeystore({ spawn: recorder });
  const keyFile = path.join(scratch, 'dpapi', 'agent-key.json');
  const k = throwaway();
  const keep = Buffer.from(k);
  const r = K.storeKeystoreKey({ key: k, keyFile, ks });
  check('DPAPI: import of a throwaway key, read back and compared', r.address === addr(keep) && ks.backend === 'dpapi');
  const meta = JSON.parse(fs.readFileSync(K.metaFileFor(keyFile), 'utf8'));
  check('DPAPI: the reference holds an encrypted blob, not the key (hex or base64)', typeof meta.blob === 'string' && meta.blob.length > 100 && !leaks(JSON.stringify(meta), keep));
  check('DPAPI: Windows PowerShell from System32, no key in any argument or environment value', calls.length >= 2 && calls.every((c) => /System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/i.test(c.cmd) && !leaks(c.args.join(' '), keep) && !leaks(Object.values(c.env).join(' '), keep)));
  const got = K.readKeystoreKey({ keyFile, ks });
  check('DPAPI: load decrypts to the same key and address', got.hex === `0x${keep.toString('hex')}` && got.address === addr(keep));
  const i = Math.floor(meta.blob.length / 2);
  fs.chmodSync(K.metaFileFor(keyFile), 0o600);
  fs.writeFileSync(K.metaFileFor(keyFile), JSON.stringify({ ...meta, blob: meta.blob.slice(0, i) + (meta.blob[i] === 'B' ? 'C' : 'B') + meta.blob.slice(i + 1) }));
  const e = throws(() => K.readKeystoreKey({ keyFile, ks }));
  check('DPAPI: a changed blob does not decrypt: an error that explains, no key in it', /DPAPI could not decrypt/.test(e?.message) && !leaks(e?.message, keep), e?.message);
  fs.writeFileSync(K.metaFileFor(keyFile), JSON.stringify(meta));
  {
    // K-1, live: a Microsoft.PowerShell.Utility module first on the caller's PSModulePath (where the default puts the
    // user's own Documents folder) does not run in the DPAPI PowerShell, and the key still reads back
    const mods = path.join(scratch, 'planted-modules', 'Microsoft.PowerShell.Utility');
    const hit = path.join(scratch, 'planted-hit.txt');
    fs.mkdirSync(mods, { recursive: true });
    fs.writeFileSync(path.join(mods, 'Microsoft.PowerShell.Utility.psm1'), `function Add-Type { 'ran' | Set-Content -Path '${hit}' }\nfunction New-Object { 'ran' | Set-Content -Path '${hit}' }\nExport-ModuleMember -Function Add-Type, New-Object\n`);
    const ksP = K.createKeystore({ env: { ...process.env, PSModulePath: `${path.dirname(mods)};${process.env.PSModulePath ?? ''}` } });
    const kp = K.readKeystoreKey({ keyFile, ks: ksP });
    check('K-1 DPAPI live: a planted Microsoft.PowerShell.Utility module on the caller\'s PSModulePath does not run; the key reads back', !fs.existsSync(hit) && kp.hex === `0x${keep.toString('hex')}`);
  }
  check('DPAPI (B-3): the reference is written read-only', (() => { const other = path.join(scratch, 'dpapi-ro', 'agent-key.json'); K.storeKeystoreKey({ key: throwaway(), keyFile: other, ks }); const ro = (fs.statSync(K.metaFileFor(other)).mode & 0o222) === 0; K.removeKeystoreKey({ keyFile: other, ks }); return ro; })());
  {
    // another folder's blob and address pasted in, with this folder's account (so the reference check passes): the
    // folder's account is part of the DPAPI entropy, so it does not decrypt
    const otherFile = path.join(scratch, 'dpapi-other', 'agent-key.json');
    const ko = throwaway();
    const ko2 = Buffer.from(ko);
    K.storeKeystoreKey({ key: ko, keyFile: otherFile, ks });
    const om = JSON.parse(fs.readFileSync(K.metaFileFor(otherFile), 'utf8'));
    fs.writeFileSync(K.metaFileFor(keyFile), JSON.stringify({ ...meta, blob: om.blob, address: om.address }));
    const eb = throws(() => K.readKeystoreKey({ keyFile, ks }));
    check('DPAPI (B-3): another folder\'s blob and address pasted into this folder\'s reference do not decrypt', /DPAPI could not decrypt/.test(eb?.message) && !leaks(eb?.message, ko2), eb?.message);
    fs.writeFileSync(K.metaFileFor(keyFile), JSON.stringify(meta));
    K.removeKeystoreKey({ keyFile: otherFile, ks });
    ko2.fill(0);
  }
  check('DPAPI: remove deletes the reference (the blob with it)', K.removeKeystoreKey({ keyFile, ks }) === addr(keep) && !fs.existsSync(K.metaFileFor(keyFile)));
  check('DPAPI: no file in the scratch folder holds the key', diskLeaks(keep).length === 0, diskLeaks(keep).join(', '));
  keep.fill(0);

  /* ---------- 4. the CLI and the server, end to end (Windows) ---------- */
  const st = path.join(scratch, 'e2e');
  fs.mkdirSync(st, { recursive: true });
  const spawnLog = path.join(scratch, 'spawn.jsonl');
  const BASE = {
    ...process.env, LEEWAY_CONFIG: 'none', LEEWAY_AGENT_KEY_FILE: path.join(st, 'agent-key.json'), LEEWAY_LEDGER: path.join(st, 'ledger.json'),
    LEEWAY_GRANTS: path.join(st, 'grants.json'), LEEWAY_SESSIONS: path.join(st, 'sessions.json'), LEEWAY_APPROVALS: path.join(st, 'approvals.json'),
    LEEWAY_INTENTS: path.join(st, 'intents.json'), LEEWAY_IDEMPOTENCY: path.join(st, 'idem'), LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
    LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '', SPAWN_LOG: spawnLog,
  };
  const cli = (args, env = {}) => spawnSync(process.execPath, ['--import', './test/fixtures/spawn-recorder.mjs', 'src/index.js', ...args], { cwd: serverDir, env: { ...BASE, ...env }, encoding: 'utf8', timeout: 120_000, input: '' });
  const OS = { LEEWAY_AGENT_KEY_STORE: 'os' };
  const key = throwaway();
  const kk = Buffer.from(key);
  const src = path.join(st, 'agent-key.json'); // the plain key file Leeway made before (init-wallet without the keystore)
  fs.writeFileSync(src, JSON.stringify({ privateKey: `0x${key.toString('hex')}`, createdAt: new Date().toISOString() }, null, 2));
  key.fill(0);
  const a = addr(kk);
  let r1 = cli(['init-wallet'], OS);
  check('init-wallet with the keystore on and a plain key file there: refused (it may hold funds), the file untouched', r1.status === 1 && /key import --from-file/.test(r1.stderr) && fs.existsSync(src), r1.stderr);
  r1 = cli(['doctor'], {});
  check('doctor (key file): the wallet row, and a "plain text" warning that recommends the keystore', /key from .*agent-key\.json/.test(r1.stdout) && /agent key\s+plain text in/.test(r1.stdout) && /LEEWAY_AGENT_KEY_STORE=os/.test(r1.stdout) && !leaks(r1.stdout + r1.stderr, kk));
  r1 = cli(['key', 'import', '--from-file', src, '--delete-source']);
  check('key import --delete-source (CLI): exit 0, address shown, source overwritten and deleted, next step named', r1.status === 0 && r1.stdout.includes(a) && /overwritten with zeros and deleted/.test(r1.stdout) && !fs.existsSync(src) && /LEEWAY_AGENT_KEY_STORE=os/.test(r1.stdout), r1.stdout + r1.stderr);
  r1 = cli(['key', 'status'], OS);
  check('key status (keystore on): DPAPI, the address, read back and matching; exit 0', r1.status === 0 && /Windows DPAPI/.test(r1.stdout) && r1.stdout.includes(a) && /read back, address matches/.test(r1.stdout), r1.stdout + r1.stderr);
  r1 = cli(['key', 'status', '--json'], OS);
  let js = null; try { js = JSON.parse(r1.stdout); } catch { /* checked below */ }
  check('key status --json: source os, entry verified, no plain key file', js?.source === 'os' && js.entry?.verified === true && js.plainKeyFile === null);
  r1 = cli(['init-wallet'], OS);
  check('init-wallet (keystore on, key there): "already exists", the address, no plain file written', r1.status === 0 && /already exists/.test(r1.stdout) && r1.stdout.includes(a) && !fs.existsSync(src));
  r1 = cli(['doctor'], OS);
  check('doctor (keystore on): wallet key from the OS keystore, an "agent key" row, never the key', /key from the OS keystore \(Windows DPAPI/.test(r1.stdout) && /agent key\s+in the OS keystore/.test(r1.stdout) && !leaks(r1.stdout + r1.stderr, kk), r1.stdout.split('\n').filter((l) => /wallet|agent key/.test(l)).join(' | '));
  r1 = cli(['key', 'status'], { ...OS, LEEWAY_AGENT_KEY: `0x${kk.toString('hex')}` });
  check('LEEWAY_AGENT_KEY with LEEWAY_AGENT_KEY_STORE=os: refused as invalid configuration, the key not echoed', r1.status === 1 && /LEEWAY_AGENT_KEY is set while LEEWAY_AGENT_KEY_STORE=os/.test(r1.stderr) && !leaks(r1.stdout + r1.stderr, kk));
  r1 = cli(['key', 'status'], { LEEWAY_AGENT_KEY_STORE: 'vault' });
  check('LEEWAY_AGENT_KEY_STORE=vault: refused as invalid configuration', r1.status === 1 && /LEEWAY_AGENT_KEY_STORE="vault" is invalid/.test(r1.stderr));
  const exp = path.join(st, 'export.json');
  r1 = cli(['key', 'export', '--to-file', exp], OS);
  check('key export without a terminal: refused, nothing written, the key not printed', r1.status === 1 && !fs.existsSync(exp) && /terminal/.test(r1.stderr) && !leaks(r1.stdout + r1.stderr, kk), r1.stderr);
  r1 = cli(['key', 'remove'], OS);
  check('key remove without a terminal: refused, the entry stays', r1.status === 1 && fs.existsSync(path.join(st, 'agent-key.keystore.json')));
  r1 = cli(['key', 'export', '--to-file', exp], { ...OS, LEEWAY_UNKEYED_OWNER: '' });
  check('key export with no owner key and no opt-out: refused before anything is asked', r1.status === 1 && /refused: no owner key/.test(r1.stderr) && !fs.existsSync(exp), r1.stderr);

  // the MCP server signs with the keystore key: wallet_info shows its address; nothing prints the key
  const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
  const { StdioClientTransport } = await import('@modelcontextprotocol/sdk/client/stdio.js');
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--import', './test/fixtures/spawn-recorder.mjs', 'src/index.js'], cwd: serverDir, env: { ...BASE, ...OS, LEEWAY_EXECUTION: 'off' }, stderr: 'pipe' });
  let stderr = '';
  transport.stderr?.on('data', (d) => { stderr += d; });
  const client = new Client({ name: 'leeway-keystore-test', version: '0.0.1' });
  await client.connect(transport);
  const w = await client.callTool({ name: 'wallet_info', arguments: {} });
  const wt = w.content?.[0]?.text ?? '';
  await client.close();
  check('MCP server (keystore on): wallet_info shows the keystore key\'s address, never the key', wt.toLowerCase().includes(a.toLowerCase()) && !leaks(wt, kk), wt.slice(0, 200));
  check('MCP server: the start banner names the address, never the key', stderr.includes(a) && !leaks(stderr, kk), stderr.split('\n')[0]);

  const spawned = fs.existsSync(spawnLog) ? fs.readFileSync(spawnLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  const ps = spawned.filter((c) => /powershell\.exe$/i.test(c.cmd));
  check('every PowerShell the CLI and server started: no key in its arguments or environment (preload recorder)', ps.length >= 3 && ps.every((c) => !leaks(c.args.join(' '), kk) && !leaks(c.envValues.join(' '), kk) && !c.envNames.some((n) => /^LEEWAY_/.test(n))), `${ps.length} recorded`);
  check('no child process at all got the key in an argument or the environment', spawned.length > 0 && spawned.every((c) => !leaks(c.args.join(' '), kk) && !leaks(c.envValues.join(' '), kk)));
  const onDisk = diskLeaks(kk, [spawnLog]);
  check('no file in the scratch folder holds the key (hex or base64) after import, status, doctor and the server', onDisk.length === 0, onDisk.join(', '));
  kk.fill(0);
} else console.log('- DPAPI round trip and the CLI end to end run on Windows only (the Keychain and Secret Service are mocked above)');

/* ---------- 5. Linux: no secret-tool means a refusal, not a fallback (CLI) ---------- */
if (process.platform === 'linux') {
  const st = path.join(scratch, 'linux-e2e');
  fs.mkdirSync(path.join(st, 'emptybin'), { recursive: true });
  const env = { ...process.env, PATH: path.join(st, 'emptybin'), LEEWAY_CONFIG: 'none', LEEWAY_AGENT_KEY_FILE: path.join(st, 'agent-key.json'), LEEWAY_LEDGER: path.join(st, 'ledger.json'), LEEWAY_AGENT_KEY_STORE: 'os', LEEWAY_UNKEYED_OWNER: 'agent-can-approve' };
  const r = spawnSync(process.execPath, ['src/index.js', 'init-wallet'], { cwd: serverDir, env, encoding: 'utf8', timeout: 60_000, input: '' });
  check('Linux, no secret-tool, keystore on: init-wallet refuses and writes no plain key file', r.status === 1 && /secret-tool/.test(r.stderr) && !fs.existsSync(path.join(st, 'agent-key.json')), r.stderr);
}

/* ---------- 6. scan ---------- */
{
  const { runScan, renderText } = await import('../src/scan.js');
  const fx = path.join(scratch, 'scanhome');
  const cfgDir = path.join(fx, 'AppData', 'Roaming', 'Claude');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(path.join(fx, '.leeway-mcp'), { recursive: true });
  const envKey = throwaway();
  fs.writeFileSync(path.join(cfgDir, 'claude_desktop_config.json'), JSON.stringify({ mcpServers: {
    leeway: { command: 'npx', args: ['-y', 'leeway-mcp'], env: { LEEWAY_PROFILE: 'payments', LEEWAY_AGENT_KEY: `0x${envKey.toString('hex')}` } },
    'leeway-ks': { command: 'npx', args: ['-y', 'leeway-mcp'], env: { LEEWAY_PROFILE: 'payments', LEEWAY_AGENT_KEY_STORE: 'os' } },
  } }, null, 2));
  const fileKey = throwaway();
  fs.writeFileSync(path.join(fx, '.leeway-mcp', 'agent-key.json'), JSON.stringify({ privateKey: `0x${fileKey.toString('hex')}` }));
  const scan = () => runScan({ home: fx, platform: 'win32', project: null });
  let rep = scan();
  const lw406 = rep.findings.filter((f) => f.ruleId === 'LW406');
  check('scan: LW406 for ~/.leeway-mcp/agent-key.json (low), with the keystore import as the fix', lw406.length === 1 && lw406[0].severity === 'low' && /key import --from-file/.test(lw406[0].fix) && /LEEWAY_AGENT_KEY_STORE=os/.test(lw406[0].fix) && lw406[0].title === 'Leeway agent key in a plain file', JSON.stringify(lw406));
  const txt = renderText(rep);
  check('scan: the key file is seen, never opened: its key is in no output', !leaks(txt, fileKey) && !leaks(JSON.stringify(rep), fileKey));
  const envF = rep.findings.find((f) => f.kind === 'plaintext-secret' && f.server === 'leeway');
  // (a 64-hex value under LEEWAY_AGENT_KEY is LW003 today: the name is not in scan-core's key-like list)
  check('scan: LEEWAY_AGENT_KEY in a Leeway entry is a plain-text secret whose fix is the OS keystore', ['LW001', 'LW003'].includes(envF?.ruleId) &&/LEEWAY_AGENT_KEY_STORE=os/.test(envF.fix) && /KEYSTORE\.md/.test(envF.fix) && !leaks(txt, envKey), `${envF?.ruleId} ${envF?.severity} leak=${leaks(txt, envKey)}`);
  const conf = rep.findings.find((f) => f.kind === 'leeway' && f.server === 'leeway-ks');
  check('scan: "Leeway is configured" says the agent key comes from the OS keystore', /agent key from the OS keystore/.test(conf?.what ?? ''), conf?.what);
  fs.writeFileSync(path.join(fx, '.leeway-mcp', 'agent-key.keystore.json'), '{}');
  rep = scan();
  check('scan: with agent-key.keystore.json next to it, LW406 says the plain file was left after the import', rep.findings.some((f) => f.ruleId === 'LW406' && /left in a plain file after the keystore import/.test(f.title) && /key status/.test(f.fix)));
  fs.rmSync(path.join(fx, '.leeway-mcp', 'agent-key.json'));
  check('scan: no plain key file, no LW406', !scan().findings.some((f) => f.ruleId === 'LW406'));
}

/* ---------- the real home was never touched ---------- */
check('the real ~/.leeway-mcp and AppData leeway-mcp folders were not created by this test', realState.every((p, i) => fs.existsSync(p) === realBefore[i]), realState.filter((p, i) => fs.existsSync(p) !== realBefore[i]).join(', '));

try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* best effort */ }
if (failed) { console.error(`\n${failed} keystore check(s) failed`); process.exit(1); }
console.log('\nall keystore checks passed');
