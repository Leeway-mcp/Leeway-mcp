// Test helper: run scripts/hash-password.mjs as if its stdin were a raw-mode terminal. The chunks (JSON array, argv[2])
// are delivered one 'data' event each, the way a terminal hands over key presses and pastes: typing gives one
// character per chunk, a paste gives the whole text, often with the Enter inside it.
//   node tty-sim.mjs '["secret pass phrase\r","secret pass phrase\r"]'
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const chunks = JSON.parse(process.argv[2]);
Object.defineProperty(process.stdin, 'isTTY', { value: true });
process.stdin.setRawMode = () => process.stdin;
process.stdin.resume = () => process.stdin;
process.stdin.pause = () => process.stdin;
let i = 0;
const tick = () => { if (i < chunks.length) { process.stdin.emit('data', chunks[i++]); setTimeout(tick, 15); } };
setTimeout(tick, 30);
// After the last chunk nothing else arrives: if the script is still waiting for Enter, stop it (exit 3 = stuck).
const stuck = setTimeout(() => { process.stderr.write('tty-sim: still waiting for input\n'); process.exit(3); }, 30 + chunks.length * 15 + 3000);
stuck.unref();
const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/hash-password.mjs');
await import(pathToFileURL(script).href);
