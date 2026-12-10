// The owner's commands against a demo run's state folder (Leeway's own CLI, `leeway-mcp approve`, run there):
//
//   node owner.ts approve <approval id> --state <folder>
//   node owner.ts deny <approval id> --state <folder>
//   node owner.ts sessions --state <folder>
//   node owner.ts verify --state <folder>
//
// agent.ts prints the approve command with its folder when it waits for you.
import fs from 'node:fs';
import path from 'node:path';
import { owner, STATE_MARKER } from './leeway.ts';

const USAGE = 'usage: node owner.ts approve|deny <approval id> --state <folder> | sessions --state <folder> | verify --state <folder>';
const args = process.argv.slice(2);
const i = args.indexOf('--state');
const state = i >= 0 ? args[i + 1] : undefined;
const [cmd, id] = args.filter((_, j) => j !== i && j !== i + 1);
const fail = (msg: string): never => { console.error(`${msg}\n${USAGE}`); process.exit(2); };
if (!state) fail('--state <folder> is missing');
const dir = path.resolve(state ?? '');
if (!fs.existsSync(path.join(dir, STATE_MARKER)) || !fs.existsSync(path.join(dir, '.leeway-mcp', 'config.env'))) fail(`${state} is not a demo state folder`);
const COMMANDS: Record<string, string[]> = { approve: ['approve', id ?? ''], deny: ['deny', id ?? ''], sessions: ['session', 'list'], verify: ['ledger', 'verify'] };
const leewayArgs = cmd && Object.hasOwn(COMMANDS, cmd) ? COMMANDS[cmd] : fail(`unknown command ${JSON.stringify(cmd ?? '')}`);
if ((cmd === 'approve' || cmd === 'deny') && !/^[0-9A-Fa-f]{16}$/.test(id ?? '')) fail('an approval id is 16 hex characters');
const r = owner(dir, leewayArgs);
console.log(r.out);
process.exit(r.status ?? 1);
