// What the health card remembers on this phone, shared by the Setup screen's Verify step and the Health screen:
//   - the doctor output you pasted (sessionStorage, the shell's lw:health: namespace: gone when Telegram closes the app);
//   - the stop drill you marked as done (localStorage, so it survives a restart: your own note, never sent anywhere).
import { createStore } from '../../shell/ctx.js';
import { parseDoctor } from './doctor.js';

let store = null;
const session = () => { try { return globalThis.sessionStorage ?? null; } catch { return null; } };
const st = () => (store ??= createStore('health', session()));
const DRILL_KEY = 'lw:health:drill';
const local = () => { try { return globalThis.localStorage ?? null; } catch { return null; } };

/** Saves a paste (only when it parses as doctor output). -> the parse result. */
export function saveDoctor(text, { now = Date.now() } = {}) {
  const doc = parseDoctor(text);
  if (!doc.ok) return doc;
  try { st().set('doctor', { text: String(text), at: now }); } catch { /* too large for the store: kept for this view only */ }
  return doc;
}
/** The saved paste: {doc, at} or null. */
export function loadDoctor() {
  let v = null;
  try { v = st().get('doctor', null); } catch { v = null; }
  if (!v || typeof v.text !== 'string') return null;
  const doc = parseDoctor(v.text);
  return doc.ok ? { doc, at: Number(v.at) || null } : null;
}
export function forgetDoctor() { try { st().remove('doctor'); } catch { /* nothing */ } }

export function loadDrill() {
  try { const v = JSON.parse(local()?.getItem(DRILL_KEY) ?? 'null'); return v && Number.isFinite(v.at) ? v : null; } catch { return null; }
}
export function markDrill({ now = Date.now() } = {}) { try { local()?.setItem(DRILL_KEY, JSON.stringify({ at: now })); } catch { /* private mode */ } return { at: now }; }
export function clearDrill() { try { local()?.removeItem(DRILL_KEY); } catch { /* nothing */ } }
