// Owner Console keystore: the device's pairings in IndexedDB, one record per paired machine (PROTOCOL.md 2.2 step 2).
// A record holds the device's CryptoKeyPairs (created non-extractable: IndexedDB keeps the CryptoKey objects, script
// can use them, nothing can export the private halves), the machine's public keys learned from the pairing string,
// the mailbox id, the device's envelope counter `seq` and the last state seq accepted (rollback refusal, 1.2).
// Pairing exchange v3 (hands-on review F1) adds `pinSecret` (a non-extractable HMAC CryptoKey: the PIN key is keyed by it),
// `pv: 3` and `confirmed` (set only after Leeway answered this phone's pair-confirm), `machineFp` (the machine key's
// fingerprint in the terminal's format) and `out` (commands sent and not answered yet: F4). The PIN and the PIN key are
// never stored. Without IndexedDB (node tests, the demo) a memory store is used.
import { recordProblem, PAIR_PV } from './protocol.js';

const DB = 'leeway-console', STORE = 'pairings', VERSION = 1;

function idb(win) {
  const f = win?.indexedDB;
  if (!f) return null;
  return new Promise((resolve, reject) => {
    let req;
    try { req = f.open(DB, VERSION); } catch (e) { reject(e); return; }
    req.onupgradeneeded = () => { const db = req.result; if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'machineId' }); };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB did not open'));
    req.onblocked = () => reject(new Error('IndexedDB is blocked by another tab'));
  });
}
const tx = (db, mode, fn) => new Promise((resolve, reject) => {
  const t = db.transaction(STORE, mode); const s = t.objectStore(STORE);
  let out; const r = fn(s);
  if (r) r.onsuccess = () => { out = r.result; };
  t.oncomplete = () => resolve(out); t.onerror = () => reject(t.error); t.onabort = () => reject(t.error || new Error('aborted'));
});

export function memoryKeystore() {
  const m = new Map();
  return {
    kind: 'memory',
    list: async () => [...m.values()],
    get: async (id) => m.get(id) ?? null,
    put: async (rec) => { m.set(rec.machineId, rec); return rec; },
    del: async (id) => { m.delete(id); },
  };
}

/** The IndexedDB keystore, or null when this WebView has none (the caller shows the "unsupported" state). */
export async function openKeystore(win = globalThis.window ?? globalThis) {
  let db;
  try { db = await idb(win); } catch { return null; }
  if (!db) return null;
  return {
    kind: 'indexeddb',
    list: () => tx(db, 'readonly', (s) => s.getAll()),
    get: async (id) => (await tx(db, 'readonly', (s) => s.get(id))) ?? null,
    put: async (rec) => { await tx(db, 'readwrite', (s) => s.put(rec)); return rec; },
    del: (id) => tx(db, 'readwrite', (s) => s.delete(id)),
  };
}

/**
 * The stored pairings, checked (hands-on review F9): a record whose ids are not the hashes of its keys is refused (it was
 * edited: same-origin script can write IndexedDB), and one paired before exchange v3 is kept apart (pair it again).
 * -> {ok: [records], old: [records], bad: [{machineId, problem}]}
 */
export async function loadRecords(ks) {
  let all = [];
  try { all = await ks.list(); } catch { all = []; }
  const ok = [], old = [], bad = [];
  for (const r of all) {
    const problem = await recordProblem(r);
    if (problem) { bad.push({ machineId: r?.machineId ?? null, problem }); continue; }
    if (r.pv === PAIR_PV && r.confirmed === true && r.device?.pinSecret) ok.push(r); else old.push(r);
  }
  return { ok, old, bad };
}

/** The next envelope seq for this pairing, persisted before it is used (strictly increasing, 1.1). */
export async function nextSeq(ks, rec) {
  rec.seq = (Number(rec.seq) || 1) + 1;
  await ks.put(rec);
  return rec.seq;
}
