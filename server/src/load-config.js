// Side-effect module: index.js imports it FIRST, so the config file fills process.env before any other
// module reads its settings at import time. Errors are configuration errors (the server refuses to start).
import { applyConfigFile, loaded } from './configfile.js';
import { configErrors } from './config.js';

// the environment before the file: Leeway Verified (verified.js) attests limits without an untrusted file's values
loaded.envBefore = { ...process.env };
loaded.status = applyConfigFile(process.env);
configErrors.push(...loaded.status.errors);
for (const w of loaded.status.warnings) console.error(`[leeway-mcp] warning: ${w}`);
