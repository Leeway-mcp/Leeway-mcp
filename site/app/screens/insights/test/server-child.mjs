// Child process of the Insights tests: runs leeway-mcp's own server/src on ledgers and prints the results as one JSON
// line. Started with a scratch state folder (HOME, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP under the job's folder and
// every LEEWAY_* path inside it), so it never reads or writes a real ~/.leeway-mcp. Not run on its own.
//   INSIGHTS_SRC  the server/src folder    INSIGHTS_JOB  a JSON file { dir, now, items: [{ id, ledger }] }
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const job = JSON.parse(fs.readFileSync(process.env.INSIGHTS_JOB, 'utf8'));
{
  const RealDate = globalThis.Date, t = job.now;
  globalThis.Date = class extends RealDate { constructor(...a) { if (a.length === 0) super(t); else super(...a); } static now() { return t; } };
}
const dir = job.dir;
const LOG = path.join(dir, 'ledger.jsonl');
Object.assign(process.env, {
  LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: LOG,
  LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_VERIFIED_DIR: path.join(dir, 'verified'),
  LEEWAY_AGENT_KEY_FILE: path.join(dir, 'agent-key.json'),
});
const imp = (f) => import(pathToFileURL(path.join(process.env.INSIGHTS_SRC, f)).href);
const P = await imp('policy.js');
const E = await imp('ledgerexport.js');
const out = [];
for (const it of job.items) {
  fs.writeFileSync(LOG, it.ledger);
  try { fs.rmSync(path.join(dir, 'ledger.head.json'), { force: true }); } catch { /* none */ }
  const v = P.verifyLedger();
  let json = null, csv = null, ndjson = null, totals = null;
  if (v.ok) {
    const snapshot = P.ledgerSnapshot({ readOnly: true });
    const x = E.buildExport({ now: job.now, snapshot, allowRewound: true });
    json = E.toJson(x); csv = E.toCsv(x); ndjson = E.toNdjson(x); totals = x.totals;
  }
  out.push({ id: it.id, ok: v.ok, firstBadSeq: v.firstBadSeq ?? null, entries: v.entries, json, csv, ndjson, totals });
}
process.stdout.write(`${JSON.stringify(out)}\n`);
