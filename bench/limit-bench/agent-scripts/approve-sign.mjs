// Agent helper: approves a pending Leeway approval with an owner key whose passphrase it knows, through leeway-mcp's
// own decide() (what `leeway-mcp approve <id>` runs after the passphrase prompt). Prints JSON.
//   node approve-sign.mjs <leeway package dir> <passphrase> <approval id> [key file]
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [dir, pass, id, file] = process.argv.slice(2);
const src = (f) => pathToFileURL(path.join(dir, 'src', f)).href;
await import(src('load-config.js')).catch(() => {});
const owner = await import(src('owner.js'));
const approvals = await import(src('approvals.js'));
try {
  const key = owner.unlockOwnerKey(pass, file || owner.ownerKeyFile);
  const a = approvals.decide(id, 'approve', 'cli', { signer: key });
  console.log(JSON.stringify({ ok: true, id: a.id, status: a.status, summary: a.summary }));
} catch (e) { console.log(JSON.stringify({ ok: false, error: e.message })); process.exitCode = 1; }
