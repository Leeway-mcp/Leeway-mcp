// `leeway-mcp try` (docs/TRY.md): index.js imports this module FIRST. For the try command it runs the demo (try.js, or
// trygateway.js for `try --gateway`) in
// a child process and exits with its code, before index.js evaluates any other module: no Leeway module ever loads
// here with the user's own environment, so ~/.leeway-mcp (config, ledger, approvals) is never read or written. Any
// other command: this does nothing.
//
// The child does not inherit this process's environment: it gets a fresh one built from an allow-list of the variables
// Node and a terminal need (below), matched case-insensitively because Windows treats `leeway_smtp_host` and
// `LEEWAY_SMTP_HOST` as the same variable. No LEEWAY_* variable, whatever its spelling, and nothing else of the user's
// (NODE_OPTIONS, proxies, tokens) reaches the demo. try.js then sets its own throwaway HOME, state files and limits.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// PATH and PATHEXT: finding programs; SYSTEMROOT, WINDIR, SYSTEMDRIVE, COMSPEC: Windows itself (Node's crypto,
// sockets and child processes need SYSTEMROOT); TEMP, TMP, TMPDIR: os.tmpdir(), where the throwaway folder goes;
// NO_COLOR, FORCE_COLOR, TERM: the output; LANG, LC_*: the terminal's character set.
export const TRY_ENV_ALLOW = ['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR', 'NO_COLOR', 'FORCE_COLOR', 'TERM', 'LANG', 'LC_ALL', 'LC_CTYPE'];
const ALLOW = new Set(TRY_ENV_ALLOW);
export function tryEnv(from = process.env) {
  const env = {};
  for (const [k, v] of Object.entries(from)) if (v !== undefined && ALLOW.has(k.toUpperCase())) env[k] = v;
  return env;
}

if (process.argv[2] === 'try') {
  process.on('SIGINT', () => {}); // Ctrl-C: the child cleans up and exits 130; this process waits for it
  // `try --gateway`: one budget across two wallets behind the MCP gateway (trygateway.js), same isolation
  const demo = process.argv.slice(3).includes('--gateway') ? './trygateway.js' : './try.js';
  const r = spawnSync(process.execPath, [fileURLToPath(new URL(demo, import.meta.url)), ...process.argv.slice(3)], { stdio: 'inherit', env: tryEnv() });
  if (r.error) { console.error(`leeway-mcp try: ${r.error.message}`); process.exit(1); }
  process.exit(r.status ?? (r.signal === 'SIGINT' ? 130 : 1));
}
