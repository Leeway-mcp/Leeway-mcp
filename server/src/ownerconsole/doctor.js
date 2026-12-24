// Owner Console (PREVIEW) rows of `leeway-mcp doctor`: the flag, the relay (and whether it answers), the paired devices,
// what the phone may approve, and the last link activity. No row at all while LEEWAY_CONSOLE is unset or off, and then
// nothing here reads a console file or touches the network. Never prints a mailbox token, a mailbox id, a PIN key or a
// machine key: only device ids, labels, the relay host and times (doctor also scrubs the secrets
// consoleSecrets returns from every row).
import fs from 'node:fs';
import path from 'node:path';
import { consoleDir, relaySetting, approveSetting, listDevices, storedDevices, readPending } from './store.js';
import { readLinkStatus, ago } from './status.js';
import { teamEnabled } from '../team.js';
import { ownerKeyConfigured } from '../owner.js';

const clean = (s, n = 80) => String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').slice(0, n);
const STALE_MS = 2 * 60_000;

/** The console's secrets on disk (mailbox tokens, PIN keys, an open pairing's mailbox token), for doctor's scrub. */
export function consoleSecrets(env = process.env) {
  if (String(env.LEEWAY_CONSOLE ?? '').trim() !== 'preview' || !fs.existsSync(consoleDir())) return [];
  const out = [];
  try { for (const x of storedDevices()) out.push(x.tok, x.pinKey, x.record?.mbox); } catch { /* unreadable: nothing to add */ }
  try { const p = readPending(); if (p) out.push(p.tok, p.mbox, p.pair); } catch { /* none */ }
  try { const m = JSON.parse(fs.readFileSync(path.join(consoleDir(), 'machine.json'), 'utf8')); out.push(m.signPriv, m.boxPriv); } catch { /* none */ }
  return out.filter((s) => typeof s === 'string' && s.length >= 8);
}

/**
 * Adds the Owner Console rows. `health`: no network probe (a health check never depends on the relay). `probe(url)`:
 * how the relay is asked (tests); by default a GET of `<relay>/health` with a 5 s timeout and no redirects. Any HTTP
 * answer counts as reachable: the relay protocol has no unauthenticated route of its own, and this never sends a token.
 */
export async function ownerConsoleChecks(env, { ok, warn, bad }, { health = false, probe = null } = {}) {
  const v = String(env.LEEWAY_CONSOLE ?? '').trim();
  if (!v || v === 'off') return;
  if (v !== 'preview') { warn('owner console', `LEEWAY_CONSOLE=${clean(v, 20)} is neither "preview" nor "off": the Owner Console stays off`, 'set LEEWAY_CONSOLE=preview to try it, or unset it'); return; }
  const own = env === process.env; // the device, mode and link rows read this process's environment and files
  const r = relaySetting(env.LEEWAY_CONSOLE_RELAY ?? '');
  if (r.error) { bad('owner console (preview)', `on, but ${r.error}: the link never starts`, 'set LEEWAY_CONSOLE_RELAY to the relay base URL (https://<relay host>/console/v1) in the MCP client config env'); return; }
  const host = (() => { try { return new URL(r.url).host; } catch { return '?'; } })();
  if (!own) { ok('owner console (preview)', `on · relay ${host}`); return; }

  let devs = null, devErr = null;
  try { devs = listDevices(); } catch (e) { devErr = clean(e?.message ?? e, 160); }
  const active = (devs ?? []).filter((d) => !d.problem);
  const set = approveSetting();
  const team = teamEnabled();
  // what the phone may approve: the stricter of the environment and the rule each device was paired with (signed into its
  // enrollment; a new pairing is deny-only unless `console pair --approve full`). One text when every active device has
  // the same effective rule, else per device
  let stored = [];
  try { stored = storedDevices(); } catch { stored = []; }
  const ruleOf = (dev) => approveSetting(stored.find((x) => x.record?.dev === dev) ?? null);
  const ruleWords = (s) => (s.mode === 'full'
    ? `approve with the device PIN${s.maxUsd != null ? `, at most $${s.maxUsd}${s.env?.maxUsd === s.maxUsd ? ' (LEEWAY_CONSOLE_APPROVE_MAX_USD)' : ' (signed at pairing)'}` : ', no cap of its own (LEEWAY_CONSOLE_APPROVE_MAX_USD unset)'}`
    : `deny-only (${(s.env ?? s).mode === 'deny-only' ? 'LEEWAY_CONSOLE_APPROVE' : 'paired deny-only; `console pair --approve full` to approve'}): the phone views, denies and stops`);
  const activeRules = (devs ?? []).filter((d) => !d.problem).map((d) => ruleWords(ruleOf(d.dev)));
  const mode = team ? 'deny-only (team mode: the console can deny and stop, never approve)' : !activeRules.length ? ruleWords(set) : new Set(activeRules).size === 1 ? activeRules[0] : 'differs per device (`leeway-mcp console list`)';
  const head = `on · relay ${host} · ${devs ? `${active.length} of ${devs.length} paired device(s) can act${active.length ? `: ${active.slice(0, 4).map((d) => `${d.dev.slice(0, 8)} (${clean(d.label, 40) || 'no label'})`).join(', ')}${active.length > 4 ? ', …' : ''}` : ''}` : 'devices unreadable'} · phone: ${mode} · STOP always`;
  if (devErr) bad('owner console (preview)', `${head} · ${devErr}`, 'check devices.json in the console folder (LEEWAY_CONSOLE_DIR) and `leeway-mcp ledger verify`');
  else if (!active.length) warn('owner console (preview)', head, devs.length ? 'no paired device can act (rows below): pair again with `leeway-mcp console pair` in your own terminal' : 'pair your phone with `leeway-mcp console pair` in your own terminal');
  else ok('owner console (preview)', head);
  for (const d of (devs ?? []).filter((x) => x.problem)) warn('console device', `${d.dev.slice(0, 8)} (${clean(d.label, 40) || 'no label'}) cannot act: ${clean(d.problem, 120)}`, /revoked/.test(d.problem) ? 'nothing to do: a revoked device never counts again' : 'pair it again (`leeway-mcp console pair`), or revoke it (`leeway-mcp console revoke <id>`)');
  if (set.errors.length) warn('owner console (preview)', set.errors.join('; '), 'fix the setting in the MCP client config env; until then the phone is deny-only');
  if (!ownerKeyConfigured()) warn('owner console (preview)', 'no owner key: pairing and console approvals are refused (deny and STOP from an enrolled device still work)', 'run `leeway-mcp owner-key init` in your own terminal');

  // the relay: does it answer at all (not with --health)
  if (health) ok('console relay', `${host} (not probed: --health)`);
  else {
    const ask = probe ?? (async (u) => { const res = await fetch(u, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(5000) }); try { await res.body?.cancel?.(); } catch { /* nothing to read */ } return res.status; });
    const t = Date.now();
    try { const status = await ask(`${r.url}/health`); ok('console relay', `${host} answers (HTTP ${status}, ${Date.now() - t} ms)`); } catch (e) { warn('console relay', `${host} unreachable: ${clean(e?.cause?.code ?? e?.message ?? e, 120)}`, 'check LEEWAY_CONSOLE_RELAY and your network; the phone cannot reach this machine until it answers. Local approvals, Telegram and the CLI are not affected'); }
  }

  // the link: what the process holding it last did (link-status.json, display data written by that process)
  const st = readLinkStatus();
  const now = Date.now();
  if (!st) { if (active.length) warn('console link', 'no Leeway process has run the link on this console folder yet', 'a server with LEEWAY_CONSOLE=preview starts it by itself once a device is paired; if none runs, restart your MCP client or run `leeway-mcp console run`'); return; }
  const failing = st.lastErrorAt && (!st.lastOkAt || st.lastErrorAt > st.lastOkAt);
  const line = `process ${Number(st.pid) || '?'} · started ${ago(st.startedAt, now)} · last relay answer ${ago(st.lastOkAt, now)} · last state sent ${ago(st.lastStateAt, now)} · last answer to the phone ${ago(st.lastAnswerAt, now)}${failing ? ` · failing since ${ago(st.lastErrorAt, now)} (${clean(st.lastError, 80) || 'error'})` : ''}`;
  if (failing) warn('console link', line, 'the relay does not answer the link: check the relay and your network. Local approvals, Telegram and the CLI are not affected; `leeway-mcp stop` works without it');
  else if (active.length && !(now - Number(st.at ?? st.lastOkAt) < STALE_MS)) warn('console link', `${line} · no activity for ${ago(st.at ?? st.lastOkAt, now).replace(' ago', '')}`, 'no Leeway process runs the link now: start your MCP client (a server with LEEWAY_CONSOLE=preview runs it) or `leeway-mcp console run`');
  else ok('console link', line);
}
