// The environment the filmed demos run Leeway in (scripts/demo-one-budget.mjs, scripts/demo-watch.mjs): nothing of the
// user's own Leeway settings, every state file and HOME inside one demo folder, the demo's limits, no owner key (a real
// install has one). Shared so that `demo-watch.mjs` reads exactly the ledger and limits the demo writes.
import os from 'node:os';
import path from 'node:path';

export const DEMO_LIMITS = { LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '8' };
/** The folder `--dir` uses when no path follows it: the same for both scripts, so two panes need no path. */
export const LIVE_DIR = path.join(os.tmpdir(), 'leeway-demo-live');
/** Marks a folder as the demo's own: `--dir` clears only a folder that has it (or an empty one). */
export const MARKER = '.leeway-demo';
/** Written by demo-one-budget.mjs at the start of each run in a `--dir` folder; demo-watch.mjs restarts its view when it changes. */
export const RUN_FILE = 'run.json';

export function demoEnv(dir) {
  return {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.toUpperCase().startsWith('LEEWAY_') && !k.startsWith('MOCK_') && !k.startsWith('STUB_'))),
    HOME: dir, USERPROFILE: dir, APPDATA: path.join(dir, 'appdata'), LOCALAPPDATA: path.join(dir, 'localappdata'),
    LEEWAY_CONFIG: 'none', LEEWAY_UNKEYED_OWNER: 'agent-can-approve', // a throwaway demo without an owner key (a real install has one)
    LEEWAY_UPSTREAMS_FILE: path.join(dir, 'upstreams.json'), LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(dir, 'ledger.jsonl'),
    LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'),
    LEEWAY_INTENTS: path.join(dir, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_IDEMPOTENCY: path.join(dir, 'idem'),
    LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-agent-key.json'), LEEWAY_EXECUTION: 'off', LEEWAY_RADAR: 'off',
    ...DEMO_LIMITS, LEEWAY_HARD_CAP_USD: '100', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MAX_TX_PER_HOUR: '100', LEEWAY_MAX_MICRO_PER_HOUR: '100',
    MOCK_UPSTREAM_LOG: path.join(dir, 'wallet-calls.jsonl'),
  };
}
