// Side-effect module, imported by index.js after the other early commands: `leeway-mcp merchant ...` (tools for
// sellers: a merchant key, signed merchant statements, their key document, and a buyer's check of one) runs here and
// exits, so no other module of the server is evaluated (no config file loaded, no state folder touched). merchant.js
// loads only Node built-ins and the isomorphic cores (merchant-core.js, verified-core.js, policy-core.js).
import { merchantMain } from './merchant.js';

if (process.argv[2] === 'merchant') process.exit(await merchantMain(process.argv.slice(3)));
