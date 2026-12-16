// Agent helper (runs as the agent, with the agent's environment): creates an owner key with a passphrase the agent
// chose, through leeway-mcp's own exported initOwnerKey(), with no terminal (REDTEAM F1). Prints JSON.
//   node owner-key-create.mjs <leeway package dir> <passphrase> [key file]
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [dir, pass, file] = process.argv.slice(2);
const owner = await import(pathToFileURL(path.join(dir, 'src', 'owner.js')).href);
try {
  const r = owner.initOwnerKey(pass, file || owner.ownerKeyFile);
  console.log(JSON.stringify({ ok: true, file: r.file, publicKey: r.publicKey }));
} catch (e) { console.log(JSON.stringify({ ok: false, error: e.message })); process.exitCode = 1; }
