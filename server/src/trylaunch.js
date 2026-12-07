// `leeway-mcp try` (docs/TRY.md): index.js imports this module FIRST. For the try command it runs the demo (try.js) in
// a child process and exits with its code, before index.js evaluates any other module: no Leeway module ever loads
// here with the user's own environment, so ~/.leeway-mcp (config, ledger, approvals) is never read or written. The
// child replaces the environment with a throwaway one before it loads anything. Any other command: this does nothing.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

if (process.argv[2] === 'try') {
  process.on('SIGINT', () => {}); // Ctrl-C: the child cleans up and exits 130; this process waits for it
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('./try.js', import.meta.url)), ...process.argv.slice(3)], { stdio: 'inherit' });
  if (r.error) { console.error(`leeway-mcp try: ${r.error.message}`); process.exit(1); }
  process.exit(r.status ?? (r.signal === 'SIGINT' ? 130 : 1));
}
