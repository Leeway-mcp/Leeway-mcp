// The agent key in the OS keystore (LEEWAY_AGENT_KEY_STORE=os) instead of LEEWAY_AGENT_KEY or a plain key file.
//
//   Windows  DPAPI, current-user scope, through the built-in Windows PowerShell 5.1
//            ([System.Security.Cryptography.ProtectedData]): only an encrypted blob is kept, in agent-key.keystore.json
//   macOS    the login Keychain, a generic password (service leeway-mcp), through /usr/bin/security
//   Linux    the Secret Service (GNOME Keyring, KWallet) through secret-tool (libsecret). Without secret-tool Leeway
//            refuses with a message: it never falls back to a plain file
//
// No third-party package and no native module: each OS's own tool, run with spawnSync and no shell. The key never goes
// on a command line, in an environment variable or in a temporary file: it travels only through the child's stdin or
// stdout pipe, as raw bytes (DPAPI) or as hex built byte by byte in a Buffer, and every Buffer that held it is zeroed
// once used. (JavaScript strings cannot be wiped: viem takes the key as a hex string, so the one copy that signs lives
// as long as the process, as it always did with the key file.) Nothing here prints, logs or returns the key except
// readKeystoreKey to wallet.js; an error carries the tool's stderr with any 64-hex run redacted, never its stdout.
//
// agent-key.keystore.json, next to the key file (LEEWAY_AGENT_KEY_FILE's folder, by default ~/.leeway-mcp), says where
// the key is: backend, service, account, the address it must derive to and, for DPAPI, the encrypted blob. It holds no
// plain-text secret; on Windows it holds the key itself, encrypted for the Windows user (anyone with a copy of the
// profile and the user's Windows password can decrypt it offline), so deleting it deletes the key: it is written
// read-only, and `key remove` is the way to take it away. It is bound to its state folder: the account name is a hash
// of the folder, a reference whose account is not this folder's is refused, and the DPAPI blob is encrypted with that
// account as part of its entropy, so a blob pasted in from another folder does not decrypt here.
//
// The OS tools are taken from fixed system paths, never from PATH or the environment (red team R1, B-1 / B-2):
// Windows PowerShell from C:\Windows\System32 (or SystemRoot when it is exactly <drive>:\Windows), /usr/bin/security,
// and secret-tool from /usr/bin or /usr/local/bin only when the file and its folder are owned by root and not writable by
// group or others. PowerShell also loads nothing from a folder the user or the caller chose: its scripts call no cmdlet
// and its PSModulePath is the Windows folder's own (psEnv; red team 1.9.0 pass 3, K-1).
//
// This is hygiene, not a boundary: anything that runs as the same OS user (an agent with a shell included) can ask the
// keystore for the key as Leeway does. It keeps the key out of files that sync tools, backups, repositories and
// scanners read; only a separate OS user or a container keeps it from the agent (docs/AGENT_PROOF.md, docs/KEYSTORE.md).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { privateKeyToAccount } from 'viem/accounts';

export const KEYSTORE_ENV = 'LEEWAY_AGENT_KEY_STORE';
export const SERVICE = 'leeway-mcp';
export const META_NAME = 'agent-key.keystore.json';
const META_KIND = 'leeway-agent-key-ref';
const LABEL = 'Leeway agent key';
const KEYCHAIN_LABEL = 'leeway-mcp-agent-key'; // no space: `security -i` splits its command line on white space
// DPAPI optional entropy, with the folder's account appended (sent on stdin): a blob made by another program with
// ProtectedData, or for another Leeway state folder, does not decrypt here
const ENTROPY = 'leeway-mcp agent key v1|';
const TIMEOUT_MS = 60_000; // the Keychain may ask the user to unlock it
export const BACKEND_LABEL = Object.freeze({
  dpapi: 'Windows DPAPI (current user)',
  keychain: 'macOS Keychain (login keychain)',
  libsecret: 'Secret Service through secret-tool (libsecret)',
});
export const KEYSTORE_DOCS = 'docs/KEYSTORE.md';

/** LEEWAY_AGENT_KEY_STORE: `os`, or `file` / unset (LEEWAY_AGENT_KEY or the key file, as before). */
export function keystoreSetting(env = process.env) {
  const raw = String(env[KEYSTORE_ENV] ?? '').trim().toLowerCase();
  const errors = [];
  let mode = 'file';
  if (raw === 'os') mode = 'os';
  else if (raw !== '' && raw !== 'file') errors.push(`${KEYSTORE_ENV}="${String(env[KEYSTORE_ENV]).replace(/[^\x20-\x7e]/g, '?').slice(0, 40)}" is invalid: expected os (the agent key in the OS keystore, ${KEYSTORE_DOCS}) or file (the default: LEEWAY_AGENT_KEY or the key file)`);
  // two sources for one key: refuse rather than guess which one signs
  if (mode === 'os' && String(env.LEEWAY_AGENT_KEY ?? '').trim()) errors.push(`LEEWAY_AGENT_KEY is set while ${KEYSTORE_ENV}=os: remove LEEWAY_AGENT_KEY from the environment and the client config (put the key in the keystore first with \`leeway-mcp key import\`, ${KEYSTORE_DOCS})`);
  return { mode, errors };
}

export const backendFor = (platform = process.platform) => (platform === 'win32' ? 'dpapi' : platform === 'darwin' ? 'keychain' : platform === 'linux' ? 'libsecret' : null);
/** Where the keystore reference lives for a key file path. */
export const metaFileFor = (keyFile) => path.join(path.dirname(path.resolve(keyFile)), META_NAME);
/** The keystore account name for a state folder: one entry per folder. */
export const accountFor = (metaFile) => `agent-key-${crypto.createHash('sha256').update(path.dirname(path.resolve(metaFile))).digest('hex').slice(0, 12)}`;

/* ------------------------------------------------------------------ bytes (no strings for the key) */
const HEX = Buffer.from('0123456789abcdef');
/** ASCII hex of `buf`, in a new Buffer (the caller zeroes it). */
export function hexBytes(buf) {
  const out = Buffer.alloc(buf.length * 2);
  for (let i = 0; i < buf.length; i++) { out[2 * i] = HEX[buf[i] >> 4]; out[2 * i + 1] = HEX[buf[i] & 15]; }
  return out;
}
const nib = (c) => (c >= 48 && c <= 57 ? c - 48 : c >= 97 && c <= 102 ? c - 87 : c >= 65 && c <= 70 ? c - 55 : -1);
const isSpace = (c) => c === 32 || c === 9 || c === 10 || c === 13;
/** 32 key bytes from ASCII bytes holding 64 hex characters (optional 0x, surrounding white space), else null. */
export function parseHexKey(bytes) {
  let a = 0, b = bytes.length;
  while (a < b && isSpace(bytes[a])) a++;
  while (b > a && isSpace(bytes[b - 1])) b--;
  if (b - a === 66 && bytes[a] === 48 && (bytes[a + 1] === 120 || bytes[a + 1] === 88)) a += 2;
  if (b - a !== 64) return null;
  const out = Buffer.alloc(32);
  for (let i = 0; i < 32; i++) {
    const h = nib(bytes[a + 2 * i]), l = nib(bytes[a + 2 * i + 1]);
    if (h < 0 || l < 0) { out.fill(0); return null; }
    out[i] = (h << 4) | l;
  }
  return out;
}
// secp256k1 group order: a private key is 1 .. n-1
const N = Buffer.from('fffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141', 'hex');
export const validKeyBytes = (k) => Buffer.isBuffer(k) && k.length === 32 && k.some((x) => x !== 0) && Buffer.compare(k, N) < 0;
/** The address of 32 key bytes (viem needs the key as a hex string: the one string copy, dropped right away). */
export const addressOf = (k) => privateKeyToAccount(`0x${k.toString('hex')}`).address;
/** A new random agent key (32 bytes, valid for secp256k1). */
export function newKeyBytes() {
  for (;;) { const k = crypto.randomBytes(32); if (validKeyBytes(k)) return k; k.fill(0); }
}
/**
 * The key in a key file's bytes: Leeway's key file ({"privateKey": "0x…"}) or a file holding only the hex key.
 * Returns 32 bytes or null; never echoes the content.
 */
export function keyFromFileBytes(bytes) {
  const bare = parseHexKey(bytes);
  if (bare) return bare;
  let doc = null;
  try { doc = JSON.parse(bytes.toString('utf8')); } catch { return null; }
  const pk = doc && typeof doc === 'object' && typeof doc.privateKey === 'string' ? doc.privateKey : null;
  if (!pk) return null;
  const b = Buffer.from(pk, 'latin1');
  try { return parseHexKey(b); } finally { b.fill(0); }
}

/* ------------------------------------------------------------------ the child processes */
// The child's environment: this process's, without Leeway's settings and anything named like a secret (the key itself is
// never in it; this keeps other secrets away from a tool that does not need them)
const SECRETISH = /^LEEWAY_|KEY|TOKEN|SECRET|PASSWORD|PASSPHRASE|MNEMONIC|SEED|CREDENTIAL/i;
export function childEnv(env = process.env) {
  const out = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === 'string' && !SECRETISH.test(k)) out[k] = v;
  return out;
}
const clean = (s) => String(s ?? '').replace(/<[^>]*>/g, ' ').replace(/_x000[dDaA]_/g, ' ').replace(/[0-9a-fA-F]{64}/g, '[redacted]').replace(/[^\x20-\x7e]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
const FSX = { statSync: fs.statSync, realpathSync: fs.realpathSync.native ?? fs.realpathSync, existsSync: fs.existsSync };
/**
 * A POSIX system tool Leeway trusts with the key: the first candidate (fixed absolute paths, never PATH) that is a regular
 * file which, once its links are resolved, is owned by root and not writable by group or others, in a folder with the same
 * properties. Returns { exe } or { why }.
 */
export function trustedTool(candidates, fsx = FSX) {
  const why = [];
  for (const c of candidates) {
    let real, st, dst;
    try { real = fsx.realpathSync(c); st = fsx.statSync(real); dst = fsx.statSync(path.posix.dirname(real)); } catch { why.push(`${c}: not there`); continue; }
    if (!st.isFile()) { why.push(`${c}: not a regular file`); continue; }
    if (st.uid !== 0 || dst.uid !== 0) { why.push(`${c}: not owned by root`); continue; }
    if ((st.mode & 0o022) || (dst.mode & 0o022)) { why.push(`${c}: writable by group or others`); continue; }
    return { exe: c };
  }
  return { why: why.join('; ') };
}
/**
 * Windows PowerShell 5.1, from the Windows folder: C:\Windows, or SystemRoot / windir only when it is exactly
 * <drive>:\Windows (the environment may be set by whoever starts Leeway, so any other value is ignored). The file must be
 * there, a regular file, and reached without a link (its real path is itself). Returns { exe } or { why }.
 */
export function windowsPowerShell(env = process.env, fsx = FSX) {
  const r = windowsExe(['System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'], env, fsx);
  return r.exe ? r : { why: `Windows PowerShell was not found at ${r.tried.join(' or ')}: Leeway uses it to reach DPAPI` };
}
/** A program of the Windows folder (`rel`: its path parts under it), found as windowsPowerShell finds PowerShell. */
export function windowsExe(rel, env = process.env, fsx = FSX) {
  const roots = ['C:\\Windows', ...[env.SystemRoot, env.windir].filter((v) => typeof v === 'string' && /^[A-Za-z]:\\Windows$/i.test(v))];
  const tried = [];
  for (const root of [...new Set(roots.map((r) => r.toLowerCase()))].map((r) => roots.find((x) => x.toLowerCase() === r))) {
    const exe = path.win32.join(root, ...rel);
    tried.push(exe);
    try {
      if (!fsx.existsSync(exe) || !fsx.statSync(exe).isFile()) continue;
      if (fsx.realpathSync(exe).toLowerCase() !== exe.toLowerCase()) continue; // reached through a junction or link
      return { exe, root };
    } catch { /* next */ }
  }
  return { tried };
}

/**
 * Windows: gives `file` an owner-only ACL, for a file that holds a secret in plain text (`key export`). Node's mode 0600
 * means nothing there: a new file inherits its folder's ACL, which on a second drive or a shared folder often grants
 * Authenticated Users or Users read or modify (hands-on review 1.9.0, F). icacls and whoami from the Windows folder
 * (never PATH), a minimal environment: the inherited entries are removed, and this Windows user's SID gets full control,
 * nothing else. Returns {ok: true, sid} or {ok: false, why}. `run` and `fsx` are for tests.
 */
export function ownerOnlyAcl(file, { env = process.env, fsx = FSX, run = spawnSync } = {}) {
  const icacls = windowsExe(['System32', 'icacls.exe'], env, fsx);
  const whoami = windowsExe(['System32', 'whoami.exe'], env, fsx);
  if (!icacls.exe || !whoami.exe) return { ok: false, why: `${!icacls.exe ? 'icacls.exe' : 'whoami.exe'} was not found in the Windows folder` };
  const cenv = { SystemRoot: icacls.root, windir: icacls.root };
  const w = run(whoami.exe, ['/user', '/fo', 'csv', '/nh'], { env: cenv, encoding: 'utf8', windowsHide: true, timeout: 20000 });
  const sid = /\bS-1-5-(?:\d+-)*\d+\b/.exec(String(w?.stdout ?? ''))?.[0];
  if (w?.status !== 0 || !sid) return { ok: false, why: `whoami did not give this user's SID${w?.error ? ` (${w.error.code ?? w.error.message})` : ''}` };
  const r = run(icacls.exe, [path.resolve(file), '/inheritance:r', '/grant:r', `*${sid}:(F)`], { env: cenv, encoding: 'utf8', windowsHide: true, timeout: 20000 });
  if (r?.status !== 0) return { ok: false, why: `icacls failed (exit ${r?.status ?? r?.error?.code ?? '?'})` };
  return { ok: true, sid };
}

/* ------------------------------------------------------------------ backends */
const enc = (s) => Buffer.from(s, 'utf16le').toString('base64');
// No cmdlet at all (red team 1.9.0 pass 3, K-1): Add-Type and New-Object live in the Microsoft.PowerShell.Utility module,
// which PowerShell autoloads from PSModulePath, and its default starts with the user's own
// Documents\WindowsPowerShell\Modules. A module of that name planted there (a file write, no shell needed) ran inside the
// process that gets the raw key on stdin or holds it decrypted. The assembly is loaded by its full name, arrays are
// made with ::new, and the child's PSModulePath is the Windows folder's own (psEnv)
const PS_HEAD = "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'\n[void][Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a')\n"
  + `$ent=[Text.Encoding]::UTF8.GetBytes('${ENTROPY}')\n$scope=[Security.Cryptography.DataProtectionScope]::CurrentUser\n`;
// stdin: the 32 raw key bytes, then the folder's account (ASCII, at most 64 bytes). stdout: the DPAPI blob, base64. The
// key bytes are cleared in the child too.
const PS_PROTECT = `${PS_HEAD}$in=[Console]::OpenStandardInput()
$buf=[byte[]]::new(32)
$n=0
while($n -lt 32){$r=$in.Read($buf,$n,32-$n); if($r -le 0){break}; $n+=$r}
if($n -ne 32){[Array]::Clear($buf,0,32); [Console]::Error.WriteLine('leeway: expected 32 key bytes on stdin'); exit 3}
$acc=[byte[]]::new(65)
$m=0
while($m -lt 65){$r=$in.Read($acc,$m,65-$m); if($r -le 0){break}; $m+=$r}
if($m -lt 1 -or $m -gt 64){[Array]::Clear($buf,0,32); [Console]::Error.WriteLine('leeway: expected the folder account after the key'); exit 3}
$ent=$ent+$acc[0..($m-1)]
try { $blob=[Security.Cryptography.ProtectedData]::Protect($buf,[byte[]]$ent,$scope) } finally { [Array]::Clear($buf,0,32) }
[Console]::Out.Write([Convert]::ToBase64String($blob))`;
// stdin: the folder's account on the first line, then the blob, base64. stdout: the 32 raw key bytes, cleared in the
// child once written.
const PS_UNPROTECT = `${PS_HEAD}$acc=[Console]::In.ReadLine()
if(-not $acc -or $acc.Length -gt 64){[Console]::Error.WriteLine('leeway: expected the folder account'); exit 3}
$ent=[byte[]]($ent+[Text.Encoding]::ASCII.GetBytes($acc))
$b64=[Console]::In.ReadToEnd().Trim()
$blob=[Convert]::FromBase64String($b64)
$pt=[Security.Cryptography.ProtectedData]::Unprotect($blob,$ent,$scope)
try { $o=[Console]::OpenStandardOutput(); $o.Write($pt,0,$pt.Length); $o.Flush() } finally { [Array]::Clear($pt,0,$pt.Length) }`;
const psArgs = (script) => ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', enc(script)];
/**
 * The environment of the DPAPI PowerShell (K-1): only what Windows and PowerShell need, PSModulePath set to the Windows
 * folder's own modules, nothing else of this process's (no PSModulePath of the caller, no COR_PROFILER / COMPlus_* that
 * load a DLL into a .NET process, no secrets). DPAPI itself reads no environment variable.
 */
export function psEnv(root, env = process.env) {
  const out = { SystemRoot: root, windir: root, PSModulePath: path.win32.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules') };
  for (const k of ['SystemDrive', 'USERPROFILE', 'USERNAME', 'USERDOMAIN', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'COMPUTERNAME', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE']) {
    const hit = Object.keys(env).find((x) => x.toUpperCase() === k.toUpperCase());
    if (hit && typeof env[hit] === 'string') out[k] = env[hit];
  }
  return out;
}

/**
 * The keystore of this OS. `spawn` (spawnSync's signature) and `platform` are there for tests: they replace the OS tool
 * with a mock. Each method throws an Error with a message for the owner; none returns or logs the key except get().
 */
export function createKeystore({ platform = process.platform, env = process.env, spawn = spawnSync, fsx = FSX } = {}) {
  const backend = backendFor(platform);
  const label = BACKEND_LABEL[backend] ?? `none on ${platform}`;
  const run = (cmd, args, input, childEnvironment = childEnv(env)) => {
    const r = spawn(cmd, args, { input: input ?? Buffer.alloc(0), env: childEnvironment, windowsHide: true, timeout: TIMEOUT_MS, maxBuffer: 1 << 20, shell: false });
    if (r.error?.code === 'ENOENT') throw new Error(`${path.basename(cmd)} was not found (${label})`);
    if (r.error?.code === 'ETIMEDOUT' || r.signal === 'SIGTERM') throw new Error(`${path.basename(cmd)} did not answer within ${TIMEOUT_MS / 1000} s (${label}: a locked keychain waiting for a password?)`);
    if (r.error) throw new Error(`${path.basename(cmd)} could not run: ${clean(r.error.message)}`);
    return r;
  };
  const zero = (r) => { if (Buffer.isBuffer(r?.stdout)) r.stdout.fill(0); };

  if (backend === 'dpapi') {
    const ps = windowsPowerShell(env, fsx);
    const need = () => { if (!ps.exe) throw new Error(ps.why); return ps.exe; };
    return {
      backend, label,
      available: () => (ps.exe ? { ok: true } : { ok: false, why: ps.why }),
      put(key, meta) {
        const input = Buffer.concat([key, Buffer.from(meta.account, 'ascii')]);
        let r;
        try { r = run(need(), psArgs(PS_PROTECT), input, psEnv(ps.root, env)); } finally { input.fill(0); }
        const blob = Buffer.isBuffer(r.stdout) ? r.stdout.toString('ascii').trim() : String(r.stdout ?? '').trim();
        if (r.status !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(blob) || blob.length < 64) throw new Error(`DPAPI could not encrypt the key (exit ${r.status}${clean(r.stderr) ? `: ${clean(r.stderr)}` : ''})`);
        return { blob };
      },
      get(meta) {
        if (typeof meta.blob !== 'string' || !meta.blob) throw new Error(`${META_NAME} holds no DPAPI blob`);
        const r = run(need(), psArgs(PS_UNPROTECT), Buffer.from(`${meta.account}\n${meta.blob}`, 'ascii'), psEnv(ps.root, env));
        try {
          if (r.status !== 0 || !Buffer.isBuffer(r.stdout) || r.stdout.length !== 32) throw new Error('DPAPI could not decrypt the agent key: the blob was changed, made for another Leeway state folder, or made by another Windows user or on another machine (export it there with `leeway-mcp key export` and import it here)');
          return Buffer.from(r.stdout);
        } finally { zero(r); }
      },
      present: (meta) => typeof meta.blob === 'string' && meta.blob.length > 0,
      remove: () => {}, // the blob is in the reference file, which the caller deletes
    };
  }

  if (backend === 'keychain') {
    const tool = trustedTool(['/usr/bin/security'], fsx);
    const need = () => { if (!tool.exe) throw new Error(`/usr/bin/security cannot be used: ${tool.why}`); return tool.exe; };
    const find = (meta, withSecret) => run(need(), ['find-generic-password', '-s', meta.service, '-a', meta.account, ...(withSecret ? ['-w'] : [])]);
    return {
      backend, label,
      available: () => (tool.exe ? { ok: true } : { ok: false, why: `/usr/bin/security cannot be used: ${tool.why}` }),
      put(key, meta) {
        // `security -i` reads its command from stdin: the key never appears in the process list (add-generic-password
        // -w <password> on the command line would put it there)
        const hex = hexBytes(key);
        const line = Buffer.concat([Buffer.from(`add-generic-password -U -s ${meta.service} -a ${meta.account} -l ${KEYCHAIN_LABEL} -j ${meta.address} -w `), hex, Buffer.from('\n')]);
        hex.fill(0);
        let r;
        try { r = run(need(), ['-i'], line); } finally { line.fill(0); }
        zero(r);
        if (r.status !== 0 || find(meta, false).status !== 0) throw new Error(`the Keychain did not store the key (exit ${r.status}${clean(r.stderr) ? `: ${clean(r.stderr)}` : ''})`);
        return {};
      },
      get(meta) {
        const r = find(meta, true);
        try {
          if (r.status !== 0) throw new Error(`the Keychain has no Leeway agent key for this folder (service ${meta.service}, account ${meta.account}; exit ${r.status}${clean(r.stderr) ? `: ${clean(r.stderr)}` : ''})`);
          const k = Buffer.isBuffer(r.stdout) ? parseHexKey(r.stdout) : null;
          if (!k) throw new Error('the Keychain entry does not hold a 32-byte hex key');
          return k;
        } finally { zero(r); }
      },
      present: (meta) => { const r = find(meta, false); zero(r); return r.status === 0; },
      remove(meta) {
        const r = run(need(), ['delete-generic-password', '-s', meta.service, '-a', meta.account]);
        zero(r);
        if (r.status !== 0 && r.status !== 44) throw new Error(`the Keychain did not remove the entry (exit ${r.status})`); // 44: no such item
      },
    };
  }

  if (backend === 'libsecret') {
    const tool = trustedTool(SECRET_TOOL_PATHS, fsx);
    const missing = `${LINUX_MISSING} (${tool.why})`;
    const attrs = (meta) => ['service', meta.service, 'account', meta.account];
    const need = () => { if (!tool.exe) throw new Error(missing); return tool.exe; };
    const lookup = (meta) => run(need(), ['lookup', ...attrs(meta)]);
    return {
      backend, label,
      available: () => (tool.exe ? { ok: true } : { ok: false, why: missing }),
      put(key, meta) {
        const hex = hexBytes(key);
        let r;
        try { r = run(need(), ['store', `--label=${LABEL}`, ...attrs(meta)], hex); } finally { hex.fill(0); }
        zero(r);
        if (r.status !== 0) throw new Error(`secret-tool did not store the key (exit ${r.status}${clean(r.stderr) ? `: ${clean(r.stderr)}` : ''}). A Secret Service (GNOME Keyring, KWallet) must run in this session; a headless server usually has none: there, keep the key file and run Leeway as its own OS user (docs/AGENT_PROOF.md)`);
        return {};
      },
      get(meta) {
        const r = lookup(meta);
        try {
          if (r.status !== 0 || !r.stdout?.length) throw new Error(`the Secret Service has no Leeway agent key for this folder (service ${meta.service}, account ${meta.account}; exit ${r.status}${clean(r.stderr) ? `: ${clean(r.stderr)}` : ''})`);
          const k = Buffer.isBuffer(r.stdout) ? parseHexKey(r.stdout) : null;
          if (!k) throw new Error('the Secret Service entry does not hold a 32-byte hex key');
          return k;
        } finally { zero(r); }
      },
      present: (meta) => { const r = lookup(meta); const ok = r.status === 0 && r.stdout?.length > 0; zero(r); return ok; },
      remove(meta) { const r = run(need(), ['clear', ...attrs(meta)]); zero(r); },
    };
  }

  const why = `no OS keystore Leeway knows on ${platform} (Windows, macOS and Linux only)`;
  const no = () => { throw new Error(why); };
  return { backend: null, label, available: () => ({ ok: false, why }), put: no, get: no, present: () => false, remove: no };
}
export const SECRET_TOOL_PATHS = Object.freeze(['/usr/bin/secret-tool', '/usr/local/bin/secret-tool']);
export const LINUX_MISSING = 'secret-tool (libsecret) was not found as a root-owned /usr/bin/secret-tool or /usr/local/bin/secret-tool (PATH is never searched): install it (Debian / Ubuntu: apt install libsecret-tools; Fedora: dnf install libsecret) with a Secret Service such as GNOME Keyring or KWallet running. Leeway never falls back to a plain file: without it, unset LEEWAY_AGENT_KEY_STORE to keep the key file';

/* ------------------------------------------------------------------ the reference file */
/**
 * The reference (no plain-text secret; on Windows the key encrypted for the user), or null when there is none. Throws
 * when it exists and is not one, or when it was made for another state folder (its account is not this folder's).
 */
export function readMeta(metaFile) {
  let text;
  try { text = fs.readFileSync(metaFile, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw new Error(`${metaFile} cannot be read: ${e.code || e.message}`); }
  let m;
  try { m = JSON.parse(text); } catch { throw new Error(`${metaFile} is not valid JSON`); }
  if (!m || m.kind !== META_KIND || m.v !== 1 || typeof m.address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(m.address) || !BACKEND_LABEL[m.backend] || typeof m.service !== 'string' || typeof m.account !== 'string' || !/^[a-z0-9-]{1,64}$/.test(m.account) || !/^[a-z0-9-]{1,64}$/.test(m.service)) throw new Error(`${metaFile} is not a Leeway keystore reference`);
  // bound to this state folder (red team R1, B-3): a reference copied in from another folder is not used
  if (m.service !== SERVICE || m.account !== accountFor(metaFile)) throw new Error(`${metaFile} was made for another Leeway state folder (account ${m.account}, this folder's is ${accountFor(metaFile)}): refusing to use it. Export the key where it was imported and import it here`);
  return m;
}
// written read-only (on Windows: the read-only attribute), so that a plain `del` or an editor does not remove or change
// it by accident; Leeway clears the flag itself before it replaces or removes it
function writeMeta(metaFile, m) {
  fs.mkdirSync(path.dirname(metaFile), { recursive: true });
  const tmp = `${metaFile}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(m, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  unlockMeta(metaFile);
  fs.renameSync(tmp, metaFile);
  try { fs.chmodSync(metaFile, 0o400); } catch { /* best effort */ }
}
function unlockMeta(metaFile) { try { fs.chmodSync(metaFile, 0o600); } catch { /* not there */ } }
function deleteMeta(metaFile) { unlockMeta(metaFile); fs.rmSync(metaFile, { force: true }); }

/* ------------------------------------------------------------------ what wallet.js and the CLI use */
/**
 * The agent key from the keystore, checked against the address in the reference: { hex, address, backend, label }, or
 * null when this folder has no reference (no key in the keystore yet). Throws on any other problem (no keystore on
 * this OS, the tool failed, a key that does not match): the caller never falls back to a plain file.
 */
export function readKeystoreKey({ keyFile, ks = createKeystore() }) {
  const metaFile = metaFileFor(keyFile);
  const meta = readMeta(metaFile);
  if (!meta) return null;
  if (meta.backend !== ks.backend) throw new Error(`${metaFile} points at ${BACKEND_LABEL[meta.backend]}, which is not this OS's keystore (${ks.label}): export the key where it was imported and import it here`);
  const av = ks.available();
  if (!av.ok) throw new Error(`the agent key is in the OS keystore, which cannot be reached: ${av.why}`);
  const k = ks.get(meta);
  try {
    if (!validKeyBytes(k)) throw new Error('the OS keystore entry is not a valid secp256k1 key');
    const address = addressOf(k);
    if (address.toLowerCase() !== meta.address.toLowerCase()) throw new Error(`the key in the OS keystore derives to ${address}, not ${meta.address} as ${META_NAME} records: refusing to sign with it`);
    return { hex: `0x${k.toString('hex')}`, address, backend: ks.backend, label: ks.label };
  } finally { k.fill(0); }
}

/**
 * Puts 32 key bytes in the keystore for this key file's folder and writes the reference, then reads the key back and
 * compares it before returning. The caller keeps ownership of `key` (and zeroes it). A different key already there is
 * refused (it may hold funds): the owner exports and removes it first.
 */
export function storeKeystoreKey({ key, keyFile, ks = createKeystore() }) {
  if (!validKeyBytes(key)) throw new Error('not a valid secp256k1 private key (32 bytes, 1 .. n-1)');
  const av = ks.available();
  if (!av.ok) throw new Error(av.why);
  const metaFile = metaFileFor(keyFile);
  const address = addressOf(key);
  const prev = readMeta(metaFile);
  if (prev && prev.address.toLowerCase() !== address.toLowerCase()) throw new Error(`another agent key (${prev.address}) is already in the OS keystore for this folder (${metaFile}). It may hold funds: run \`leeway-mcp key export --to-file <file>\` and \`leeway-mcp key remove\` first if you mean to replace it`);
  const meta = { v: 1, kind: META_KIND, backend: ks.backend, service: SERVICE, account: accountFor(metaFile), address, createdAt: new Date().toISOString() };
  if (prev && prev.backend === ks.backend) {
    // the same key again: nothing to do when the entry is there and reads back
    try { const r = readKeystoreKey({ keyFile, ks }); if (r) return { address, backend: ks.backend, label: ks.label, metaFile, already: true }; } catch { /* store it again below */ }
  }
  Object.assign(meta, ks.put(key, meta));
  writeMeta(metaFile, meta);
  // a new entry that does not read back is taken away again (an entry for the same key that was there stays)
  const undo = () => { if (!prev) { try { ks.remove(meta); } catch { /* best effort */ } deleteMeta(metaFile); } };
  let back = null;
  try { back = ks.get(meta); } catch (e) { undo(); throw new Error(`the key was stored but did not read back (${e.message}); the plain source was left as it was`); }
  try {
    if (back.length !== 32 || !crypto.timingSafeEqual(back, key)) { undo(); throw new Error('the key read back from the OS keystore differs from the one stored; the plain source was left as it was'); }
  } finally { back.fill(0); }
  return { address, backend: ks.backend, label: ks.label, metaFile, already: false };
}

/** Removes the keystore entry and the reference. Returns the address it held, or null when there was none. */
export function removeKeystoreKey({ keyFile, ks = createKeystore() }) {
  const metaFile = metaFileFor(keyFile);
  const meta = readMeta(metaFile);
  if (!meta) return null;
  if (meta.backend === ks.backend) ks.remove(meta);
  deleteMeta(metaFile);
  return meta.address;
}

/** What `key status` and doctor show: never the key. `verify`: read the key back and compare the address. */
export function keystoreStatus({ keyFile, ks = createKeystore(), verify = true } = {}) {
  const metaFile = metaFileFor(keyFile);
  const out = { backend: ks.backend, label: ks.label, available: ks.available(), metaFile, entry: null, plainKeyFile: fs.existsSync(keyFile) ? path.resolve(keyFile) : null };
  let meta;
  try { meta = readMeta(metaFile); } catch (e) { out.entry = { ok: false, error: e.message }; return out; }
  if (!meta) return out;
  out.entry = { ok: true, address: meta.address, backend: meta.backend, account: meta.account, createdAt: meta.createdAt ?? null };
  if (verify) {
    try { const r = readKeystoreKey({ keyFile, ks }); out.entry.verified = Boolean(r); } catch (e) { out.entry.ok = false; out.entry.error = e.message; }
  }
  return out;
}

/**
 * Overwrites a plain key file with zeros (same length, flushed to disk) and deletes it. On SSDs and copy-on-write file
 * systems the old blocks may survive: the docs say so, and the key is best treated as exposed for as long as it was
 * in plain text.
 */
export function wipeFile(file) {
  const fd = fs.openSync(file, 'r+');
  try {
    const size = fs.fstatSync(fd).size;
    const z = Buffer.alloc(Math.min(size, 1 << 16));
    for (let off = 0; off < size; off += z.length) fs.writeSync(fd, z, 0, Math.min(z.length, size - off), off);
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  fs.unlinkSync(file);
}
