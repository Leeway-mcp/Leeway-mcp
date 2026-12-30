// viem for the bot: its own install (npm install here, or the bot image), else the copy of a Leeway checkout
// (../../server/node_modules), so the offline demo runs from a clone without an install.
import { createRequire } from 'node:module';

async function load() {
  try { return await import('viem'); } catch { /* not installed next to the bot */ }
  try { return createRequire(new URL('../../server/package.json', import.meta.url))('viem'); } catch { /* not a checkout */ }
  throw new Error('viem is not installed: run `npm install` in examples/trading-bot-sidecar');
}
export const viem = await load();
