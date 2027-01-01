// Node 18 has no global `crypto` (browsers and Node 19+ do). background.js and content.js call
// crypto.getRandomValues, so a suite that loads them imports this first.
import { webcrypto } from 'node:crypto';

if (!globalThis.crypto) globalThis.crypto = webcrypto;
