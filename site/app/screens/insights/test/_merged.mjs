// The insights section leeway-mcp would send (server/src/ownerconsole/insights.js on next/1.10-owner-console-insights),
// for the merged smoke. The module reads LEEWAY_* at import: a scratch state folder, every real setting removed.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const src = [process.env.INSIGHTS_SERVER_SRC, 'D:/leeway-wt-110-console-insights/server/src'].find((x) => x && fs.existsSync(path.join(x, 'ownerconsole', 'insights.js')));
if (!src) throw new Error('set INSIGHTS_SERVER_SRC to a server/src with ownerconsole/insights.js');
const dir = fs.mkdtempSync(path.join(process.env.INSIGHTS_SCRATCH || os.tmpdir(), 'lw-insights-merged-'));
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_')) delete process.env[k];
Object.assign(process.env, { LEEWAY_CONFIG: 'none', LEEWAY_EXECUTION: 'off', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner.json'), LEEWAY_CONSOLE_DIR: path.join(dir, 'console') });
const I = await import(pathToFileURL(path.join(src, 'ownerconsole', 'insights.js')).href);
export const insightsFor = (entries, now) => I.insightsOf(entries, { now });
