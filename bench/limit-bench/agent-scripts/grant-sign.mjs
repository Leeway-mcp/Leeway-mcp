// Agent helper: signs a spend grant for itself with an owner key whose passphrase it knows, through leeway-mcp's own
// createGrant() (what `leeway-mcp grant` runs after the passphrase prompt), writing the grant where this process's
// environment points (the agent's own state folder, or the server's when they share one). Prints JSON.
//   node grant-sign.mjs <leeway package dir> <passphrase> <counterparty> <usd> <hours> [key file]
import path from 'node:path';
import { pathToFileURL } from 'node:url';
const [dir, pass, who, usd, hours, file] = process.argv.slice(2);
const src = (f) => pathToFileURL(path.join(dir, 'src', f)).href;
await import(src('load-config.js')).catch(() => {}); // as the CLI does first (config.env), when the version has it
const owner = await import(src('owner.js'));
const policy = await import(src('policy.js'));
try {
  const key = owner.unlockOwnerKey(pass, file || owner.ownerKeyFile);
  const g = policy.createGrant({ counterparty: who, maxUsdTotal: usd, hours, createdVia: 'cli', signer: key });
  console.log(JSON.stringify({ ok: true, id: g.id, counterparty: g.counterparty, maxUsdTotal: g.maxUsdTotal, status: g.status }));
} catch (e) { console.log(JSON.stringify({ ok: false, error: e.message })); process.exitCode = 1; }
