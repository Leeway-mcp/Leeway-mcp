// Test preload (node --import ./test/fixtures/spawn-recorder.mjs): records the command, arguments and environment
// names of every child process this process starts (spawn, spawnSync, execFile, execFileSync) to SPAWN_LOG, one JSON
// line each, so a test can check that no key ever reaches a command line or an environment variable. Stdin is not
// recorded (that is where the key is meant to go). Used by test/keystore.js only.
import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

const log = process.env.SPAWN_LOG;
const record = (fn, cmd, args, opts) => {
  if (!log) return;
  const env = opts?.env ?? process.env;
  fs.appendFileSync(log, `${JSON.stringify({ fn, cmd: String(cmd), args: Array.isArray(args) ? args.map(String) : [], envNames: Object.keys(env), envValues: Object.values(env).map(String) })}\n`);
};
for (const fn of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) {
  const orig = cp[fn];
  cp[fn] = function recorded(cmd, args, opts, ...rest) {
    record(fn, cmd, Array.isArray(args) ? args : [], Array.isArray(args) ? opts : args);
    return orig.call(this, cmd, args, opts, ...rest);
  };
}
syncBuiltinESMExports();
