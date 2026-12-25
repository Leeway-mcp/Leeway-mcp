// Saved addresses of the Check screen. Inside Telegram they live in Telegram CloudStorage (Bot API 6.9+): Telegram keeps
// them for this user and this bot, on all their devices. In a browser they live in this tab's sessionStorage (the
// screen's ctx.store). Leeway's server never stores them: the screen sends them with each check as `known` addresses
// (for the look-alike rule) and the API forgets them after the answer.
//
// CloudStorage limits (core.telegram.org/bots/webapps#cloudstorage): keys of 1-128 characters [A-Za-z0-9_-], values
// of at most 4096 characters, 1024 keys per user. The list is packed into CLOUD_KEYS: "<40 hex>.<saved-at, base 36>"
// items joined by ",", newest first; whatever does not fit is dropped from the oldest end.

export const CLOUD_KEYS = Object.freeze(['ck_saved_0', 'ck_saved_1', 'ck_saved_2', 'ck_saved_3', 'ck_saved_4']);
export const CLOUD_VALUE_MAX = 4096;
export const CLOUD_TIMEOUT_MS = 2500;
const ADDR_RE = /^0x[0-9a-fA-F]{40}$/;
const ITEM_RE = /^([0-9a-fA-F]{40})\.([0-9a-z]{1,11})$/;

/** A clean list: [{ address, at }], 0x addresses only, no duplicates (case-insensitive), at most max. */
export function cleanSaved(list, max = 200) {
  const out = []; const seen = new Set();
  for (const x of Array.isArray(list) ? list : []) {
    const a = typeof x?.address === 'string' ? x.address : '';
    if (!ADDR_RE.test(a) || seen.has(a.toLowerCase())) continue;
    seen.add(a.toLowerCase());
    const at = Number.isSafeInteger(x.at) && x.at > 0 ? x.at : 0;
    out.push({ address: a, at });
    if (out.length >= max) break;
  }
  return out;
}

/** The list -> one string per CLOUD_KEYS entry (unused keys get ''), each at most CLOUD_VALUE_MAX characters. */
export function encodeSaved(list, max = 200) {
  const chunks = CLOUD_KEYS.map(() => '');
  let k = 0;
  for (const x of cleanSaved(list, max)) {
    const item = `${x.address.slice(2)}.${Math.floor(x.at / 1000).toString(36)}`;
    while (k < chunks.length && chunks[k].length + (chunks[k] ? 1 : 0) + item.length > CLOUD_VALUE_MAX) k++;
    if (k >= chunks.length) break;
    chunks[k] += (chunks[k] ? ',' : '') + item;
  }
  return chunks;
}

/** Strings read from CLOUD_KEYS (an object keyed by key, or an array in key order) -> the list. Bad items are skipped. */
export function decodeSaved(values, max = 200) {
  const arr = Array.isArray(values) ? values : CLOUD_KEYS.map((k) => values?.[k]);
  const list = [];
  for (const v of arr) {
    if (typeof v !== 'string' || !v) continue;
    for (const item of v.split(',')) {
      const m = ITEM_RE.exec(item);
      if (m) list.push({ address: `0x${m[1]}`, at: parseInt(m[2], 36) * 1000 });
    }
  }
  return cleanSaved(list, max);
}

/** Telegram's CloudStorage when Telegram opened the page and supports it (6.9+), else null. */
export function cloudStorageOf(win = globalThis.window ?? globalThis) {
  try {
    const W = win?.Telegram?.WebApp;
    if (!W || typeof W.initData !== 'string' || !W.initData || !W.platform || W.platform === 'unknown') return null;
    if (typeof W.isVersionAtLeast !== 'function' || !W.isVersionAtLeast('6.9')) return null;
    const C = W.CloudStorage;
    return C && typeof C.getItems === 'function' && typeof C.setItem === 'function' ? C : null;
  } catch { return null; }
}

const withTimeout = (p, ms) => new Promise((ok, no) => {
  const t = setTimeout(() => no(new Error('timeout')), ms);
  p.then((v) => { clearTimeout(t); ok(v); }, (e) => { clearTimeout(t); no(e); });
});

/**
 * @param {object} o
 * @param {object|null} o.cloud   Telegram.WebApp.CloudStorage (cloudStorageOf()), or null in a browser
 * @param {object} o.local        { get() -> list, set(list) }: the screen's sessionStorage
 * @returns {{ kind: () => 'cloud'|'session', load: () => Promise<Array>, save: (list) => Promise<boolean> }}
 */
export function createSavedStore({ cloud = null, local, max = 200, timeoutMs = CLOUD_TIMEOUT_MS } = {}) {
  let kind = cloud ? 'cloud' : 'session';
  let written = CLOUD_KEYS.map(() => null); // what each key holds, so a save writes only the keys that change
  const readLocal = () => { try { return cleanSaved(local?.get?.(), max); } catch { return []; } };
  async function load() {
    if (kind !== 'cloud') return readLocal();
    try {
      const values = await withTimeout(new Promise((ok, no) => {
        try { cloud.getItems([...CLOUD_KEYS], (err, v) => (err ? no(new Error(String(err))) : ok(v || {}))); } catch (e) { no(e); }
      }), timeoutMs);
      written = CLOUD_KEYS.map((k) => (typeof values[k] === 'string' ? values[k] : ''));
      return decodeSaved(values, max);
    } catch {
      kind = 'session'; // Telegram did not answer: keep this session's list in the tab, say so on screen
      return readLocal();
    }
  }
  async function save(list) {
    const clean = cleanSaved(list, max);
    if (kind !== 'cloud') { try { local?.set?.(clean); return true; } catch { return false; } }
    const chunks = encodeSaved(clean, max);
    const jobs = CLOUD_KEYS.map((k, i) => (chunks[i] === written[i] ? null : withTimeout(new Promise((ok, no) => {
      try { cloud.setItem(k, chunks[i], (err) => (err ? no(new Error(String(err))) : ok(true))); } catch (e) { no(e); }
    }), timeoutMs).then(() => { written[i] = chunks[i]; return true; }))).filter(Boolean);
    try { await Promise.all(jobs); return true; } catch { return false; }
  }
  return { kind: () => kind, load, save };
}
