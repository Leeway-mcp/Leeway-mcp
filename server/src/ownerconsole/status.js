// Owner Console (PREVIEW) link activity: what the process holding the link last did with the relay, for `doctor`,
// `console status` and `console pair` (to tell the owner whether a running server picked up the new device).
// Display only: the file is written by whichever Leeway process runs the link and can be edited by anything running as
// this OS user, so nothing decides anything from it. It holds times, a process id, the relay host and a short error
// text; never a mailbox token, a mailbox id, a key or a pairing secret.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { consoleDir } from './store.js';

const FILE = () => path.join(consoleDir(), 'link-status.json');
const WRITE_EVERY_MS = 10_000;
const clean = (s, n = 160) => String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
  // a mailbox id or bearer token never reaches here (relayCall redacts /m/<id>), but strip anything that looks like one
  .replace(/\/m\/[A-Za-z0-9_-]+/g, '/m/…').replace(/Bearer\s+\S+/gi, 'Bearer …').replace(/[A-Za-z0-9_-]{32,}/g, '…').slice(0, n);

/** The last link activity written by a link process, or null (none yet, or unreadable). */
export function readLinkStatus() {
  try {
    const s = JSON.parse(fs.readFileSync(FILE(), 'utf8'));
    return s && typeof s === 'object' && !Array.isArray(s) ? s : null;
  } catch { return null; }
}

function writeStatus(s) {
  // only into a console folder that exists (the link holds its lease there): a link status never creates the folder
  if (!fs.existsSync(consoleDir())) return;
  const tmp = `${FILE()}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try { fs.writeFileSync(tmp, JSON.stringify(s, null, 2), { mode: 0o600 }); fs.renameSync(tmp, FILE()); } catch { try { fs.rmSync(tmp, { force: true }); } catch { /* gone */ } }
}

/**
 * A recorder for one link run: `fetch` wraps the relay fetch and notes each call's outcome (time, ok or the error), by
 * kind of call (inbox poll, state push, answer sent), without the URL. Writes at most every 10 s, and at once when the
 * link starts, an answer to the phone is sent, or the relay goes from answering to failing or back.
 */
export function linkRecorder({ relayUrl, base = globalThis.fetch, now = () => Date.now() } = {}) {
  let host = null;
  try { host = new URL(relayUrl).host; } catch { host = null; }
  const s = { v: 1, pid: process.pid, relay: host, startedAt: now(), lastRequestAt: null, lastOkAt: null, lastPollAt: null, lastStateAt: null, lastAnswerAt: null, lastErrorAt: null, lastError: null };
  let wroteAt = 0, failing = null, begun = false;
  const flush = (force) => { const t = now(); if (!force && t - wroteAt < WRITE_EVERY_MS) return; wroteAt = t; s.at = t; writeStatus(s); };
  const kindOf = (url, method) => { const p = String(url).split('?')[0]; return /\/inbox$/.test(p) ? 'poll' : /\/state$/.test(p) && method === 'PUT' ? 'state' : /\/outbox$/.test(p) && method === 'POST' ? 'answer' : 'other'; };
  const fetchImpl = async (url, init = {}) => {
    const k = kindOf(url, init.method), t0 = now();
    s.lastRequestAt = t0;
    // the first request: this process holds the link lease and has a device to serve; say so at once (console pair waits
    // for it), not after the first long-poll returns
    if (!begun) { begun = true; s.startedAt = t0; flush(true); }
    try {
      const res = await base(url, init);
      const t = now();
      if (res.ok) {
        s.lastOkAt = t;
        if (k === 'poll') s.lastPollAt = t; else if (k === 'state') s.lastStateAt = t; else if (k === 'answer') s.lastAnswerAt = t;
      } else { s.lastErrorAt = t; s.lastError = `HTTP ${res.status}`; }
      const flip = failing !== !res.ok;
      failing = !res.ok;
      flush(flip || (res.ok && k === 'answer'));
      return res;
    } catch (e) {
      s.lastErrorAt = now();
      s.lastError = clean(e?.name === 'AbortError' ? 'timed out or stopped' : e?.cause?.code ?? e?.message ?? e);
      const flip = failing !== true;
      failing = true;
      flush(flip);
      throw e;
    }
  };
  return { fetch: fetchImpl, status: () => ({ ...s }) };
}

/** How long ago `t` (ms) was, in words. */
export function ago(t, now = Date.now()) {
  if (!Number.isFinite(Number(t))) return 'never';
  const d = Math.max(0, Math.round((now - Number(t)) / 1000));
  return d < 90 ? `${d} s ago` : d < 5400 ? `${Math.round(d / 60)} min ago` : d < 172800 ? `${Math.round(d / 3600)} h ago` : `${Math.round(d / 86400)} days ago`;
}

/** One line about the link activity for the terminal, or null when no link has run on this console folder. */
export function linkActivityLine(st = readLinkStatus(), now = Date.now()) {
  if (!st) return null;
  const err = st.lastErrorAt && (!st.lastOkAt || st.lastErrorAt > st.lastOkAt) ? `; failing since ${ago(st.lastErrorAt, now)} (${clean(st.lastError, 80) || 'error'})` : '';
  return `link last run by process ${Number(st.pid) || '?'}${st.relay ? ` to ${clean(st.relay, 80)}` : ''}: started ${ago(st.startedAt, now)}, last relay answer ${ago(st.lastOkAt, now)}, last answer to the phone ${ago(st.lastAnswerAt, now)}${err}`;
}
