// Prints the MCP tools/list answer of a Leeway server checkout as JSON, one line, for byte comparisons:
//   node tools-list.mjs <path to a leeway server/ folder>
// The caller sets the environment (scratch state, the flags under test). Nothing is requested from the network: the
// server is created and listed over an in-memory transport, no tool is called.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const server = path.resolve(process.argv[2]);
const req = createRequire(path.join(server, 'package.json'));
const sdk = (p) => import(pathToFileURL(req.resolve(p)).href);
const { Client } = await sdk('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await sdk('@modelcontextprotocol/sdk/inMemory.js');
const { createServer } = await import(pathToFileURL(path.join(server, 'src', 'tools.js')).href);
const [a, b] = InMemoryTransport.createLinkedPair();
await createServer().connect(b);
const c = new Client({ name: 'tools-list', version: '1.0.0' });
await c.connect(a);
const { tools } = await c.listTools();
process.stdout.write(`${JSON.stringify(tools)}\n`);
await c.close();
process.exit(0);
