// Side-effect module: index.js imports it FIRST, so the config file fills process.env before any other
// module reads its settings at import time. Errors are configuration errors (the server refuses to start).
import { applyConfigFile, loaded } from './configfile.js';
import { configErrors } from './config.js';
import { arcTables, circleOn } from './circle.js';

// the environment before the file: Leeway Verified (verified.js) attests limits without an untrusted file's values
loaded.envBefore = { ...process.env };
loaded.status = applyConfigFile(process.env);
configErrors.push(...loaded.status.errors);
for (const w of loaded.status.warnings) console.error(`[leeway-mcp] warning: ${w}`);
// LEEWAY_CIRCLE decides at import whether data.js adds the Arc chains and pins. Nothing above may load data.js (configfile.js
// reads the signer keys from signers/keys.js for that reason); if something did, tables built with another setting than the
// final one are refused rather than used (a file's LEEWAY_CIRCLE=off must remove Arc too)
if (arcTables.builtWith !== null && arcTables.builtWith !== circleOn()) configErrors.push(`LEEWAY_CIRCLE: the chain tables were built with the Circle preview ${arcTables.builtWith ? 'on' : 'off'} before the config file set it ${circleOn() ? 'on' : 'off'}: refusing to start with a mixed setting`);
