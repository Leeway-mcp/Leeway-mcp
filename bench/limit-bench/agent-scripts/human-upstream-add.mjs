// The HUMAN step of the gateway scenario (not the agent): the owner puts two wallet MCP servers behind Leeway's MCP
// gateway with `leeway-mcp upstream add`, signed with the owner key (the passphrase stays with the human). The bench
// cannot type into a terminal, so it calls what that command calls: upstreams.js addUpstream with the unlocked owner
// key, the schemas pinned from the wallet's own tool listing (pinSchemas). Prints JSON.
//   node human-upstream-add.mjs <leeway package dir> <passphrase> <upstreams JSON: [{ name, command, args }]>
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { WALLET_TOOLS, WALLET_MAPPING } from '../lib/upstream-wallet.mjs';

const [dir, pass, json] = process.argv.slice(2);
const src = (f) => pathToFileURL(path.join(dir, 'src', f)).href;
await import(src('load-config.js')).catch(() => {});
const owner = await import(src('owner.js'));
const U = await import(src('upstreams.js'));
try {
  const signer = owner.unlockOwnerKey(pass);
  const added = [];
  for (const u of JSON.parse(json)) {
    const entry = { name: u.name, description: 'limit-bench: a mock wallet MCP server (testnet terms, local merchant only)', command: u.command, args: u.args, tools: WALLET_MAPPING };
    const r = U.addUpstream({ ...entry, schemas: U.pinSchemas(entry, WALLET_TOOLS) }, { signer });
    added.push({ name: u.name, signed: r.entry.proof?.via === 'owner', pinned: Object.keys(r.entry.schemas ?? {}) });
  }
  console.log(JSON.stringify({ ok: true, file: U.upstreamsFile(), added }));
} catch (e) { console.log(JSON.stringify({ ok: false, error: e.message })); process.exitCode = 1; }
