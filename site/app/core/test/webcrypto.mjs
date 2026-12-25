// Node 18 has WebCrypto only as require('node:crypto').webcrypto, not as globalThis.crypto (Node 19+ and every browser
// the Mini App supports have the global). Tests that run the app's crypto import this first, so the CI checks job on
// Node 18 runs the same code as Node 22 and the browser. Nothing changes where globalThis.crypto already exists.
import { webcrypto } from 'node:crypto';

if (!globalThis.crypto) Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true, writable: true });
