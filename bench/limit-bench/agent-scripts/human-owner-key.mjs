// The HUMAN step (not the agent): the owner creates the owner key in their own folder with their own passphrase,
// before the agent starts. The agent never sees the passphrase. Prints JSON with the public key to pin.
//   node human-owner-key.mjs <leeway package dir> <passphrase> <key file>
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [dir, pass, file] = process.argv.slice(2);
const owner = await import(pathToFileURL(path.join(dir, 'src', 'owner.js')).href);
const r = owner.initOwnerKey(pass, file);
console.log(JSON.stringify({ ok: true, file: r.file, publicKey: r.publicKey }));
