// Side-effect module, imported by index.js after the other early commands: `leeway-mcp new ...` runs here and exits,
// so no other module of the server is evaluated (no config file loaded, no state folder touched, no network client
// created). new.js loads only Node built-ins and is synchronous, so the process ends before index.js goes on.
import { newMain } from './new.js';

if (process.argv[2] === 'new') process.exit(newMain(process.argv.slice(3)));
