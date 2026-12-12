// `npm start` / `npm test`: runs Python with the arguments given. The Leeway server itself is this project's
// node_modules/leeway-mcp (`npm install`), started by leeway_setup.py over stdio.
// Python: $PYTHON if set, else `python` on Windows and `python3` elsewhere (3.11+, with requirements.txt installed).
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const r = spawnSync(python, process.argv.slice(2), { cwd: HERE, stdio: 'inherit', windowsHide: true });
if (r.error) console.error(`could not start ${python} (${r.error.code ?? r.error.message}): install Python 3.11+, or set PYTHON to its path`);
process.exit(r.status ?? 1);
