// Poller state for Wallet Watch: per chain the last processed block, the scope in use, native balance snapshots and
// failure tracking; shared, the counterparty memory for the look-alike check. File-backed (atomic writes) by default,
// in memory for tests. M3 can pass any object with the same four methods (for example one backed by the crew SQLite).
//
// Files (in CREW_DATA_DIR/watch, gitignored): chain-<key>.json, memory.json. They hold watched addresses (no Telegram
// ids): the data directory is private.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_DATA_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../data');

const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
function writeAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** @returns {{loadChain(key), saveChain(key, state), loadMemory(), saveMemory(memory)}} */
export function fileStateStore(dir = path.join(process.env.CREW_DATA_DIR || DEFAULT_DATA_DIR, 'watch')) {
  const safe = (k) => { if (!/^[a-z0-9-]{1,32}$/.test(k)) throw new Error('bad chain key'); return k; };
  return {
    dir,
    loadChain: (key) => readJson(path.join(dir, `chain-${safe(key)}.json`)),
    saveChain: (key, s) => writeAtomic(path.join(dir, `chain-${safe(key)}.json`), s),
    loadMemory: () => readJson(path.join(dir, 'memory.json')),
    saveMemory: (m) => writeAtomic(path.join(dir, 'memory.json'), m),
  };
}

export function memoryStateStore() {
  const chains = new Map();
  let memory = null;
  const clone = (v) => (v === null || v === undefined ? null : JSON.parse(JSON.stringify(v)));
  return {
    chains,
    loadChain: (key) => clone(chains.get(key)),
    saveChain: (key, s) => { chains.set(key, clone(s)); },
    loadMemory: () => clone(memory),
    saveMemory: (m) => { memory = clone(m); },
  };
}
