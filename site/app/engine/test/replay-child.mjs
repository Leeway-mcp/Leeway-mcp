// Child process of replay.test.mjs, against leeway-mcp's own server/src, with a scratch state folder (HOME, USERPROFILE,
// APPDATA, LOCALAPPDATA and TEMP under a temp directory, no LEEWAY_* from the caller but the case's). Not run on its own.
//
//   PARITY_SRC   the server/src folder to import
//   REPLAY_JOB   a JSON file: { mode: 'gen', start, ops } | { mode: 'replay', start, plan, trace }
//
// gen: runs the scripted agent activity with ../ledger-script.js (the way execute.js writes the ledger) and prints
//   { ledger: <ledger.jsonl text>, decisions: [...] }.
// replay: runs ../ledger-replay.js on server/src and prints its results.
// The clock: Date.now() and new Date() read a simulated time that only the job moves; the modules load at `start`.
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const job = JSON.parse(fs.readFileSync(process.env.REPLAY_JOB, 'utf8'));
const clock = { t: job.start };
const RealDate = globalThis.Date;
globalThis.Date = class extends RealDate {
  constructor(...a) { if (a.length === 0) super(clock.t); else super(...a); }
  static now() { return clock.t; }
};
const imp = (f) => import(pathToFileURL(path.join(process.env.PARITY_SRC, f)).href);
const P = await imp('policy.js'), A = await imp('approvals.js');
const setNow = (t) => { clock.t = t; };

if (job.mode === 'replay') {
  const { replay } = await import('../ledger-replay.js');
  const out = replay({ P, setNow }, job.plan, { trace: job.trace !== false });
  process.stdout.write(`${JSON.stringify({ ...out, digest: P.envPolicyDigest(), policyFileSha256: P.activePolicyFile().doc?.sha256 ?? null })}\n`);
} else {
  const { runScript } = await import('../ledger-script.js');
  const decisions = runScript({ P, A, setNow, now: () => clock.t }, job.ops);
  const file = P.ledgerPaths().log;
  process.stdout.write(`${JSON.stringify({ ledger: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '', decisions })}\n`);
}
