// Side-effect module, imported by index.js before anything else: `leeway-mcp scan` runs here and exits, so no other
// module of the server is evaluated (no config file loaded, no state folder touched, no network client created).
import { scanMain } from './scan.js';

if (process.argv[2] === 'scan') process.exit(scanMain(process.argv.slice(3)));
