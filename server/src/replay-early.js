// Side-effect module, imported by index.js FIRST: `leeway-mcp replay ...` runs here and exits before any other module
// loads, so the user's config file, ledger and settings are never read for a replay (replay.js runs each case in a
// scratch environment of its own). Everything in it is synchronous, so the process ends before index.js goes on.
import { replayMain } from './replay.js';

if (process.argv[2] === 'replay') process.exit(replayMain(process.argv.slice(2)));
