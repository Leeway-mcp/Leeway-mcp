// Owner Console (PREVIEW) pairing in the terminal: the QR code `leeway-mcp console pair` prints, and what it says after
// the pairing about the link (does a running server pick the phone up, or is a restart needed). Display only.
import { encodeQr, qrLines } from './qr.js';
import { readLinkStatus, ago } from './status.js';

/**
 * The QR code for an open pairing (`o` from link.js openPairing): the `startapp` link when LEEWAY_CONSOLE_APP_LINK is
 * set (a phone camera opens the Mini App with the pairing in it), else the pairing string itself (the Mini App's own
 * scanner reads it). Black on bright white, so it scans on dark and light terminal themes.
 */
export function pairingQr(o, { ansi = true } = {}) {
  const text = o.link ?? o.pairing;
  let q;
  try { q = encodeQr(text, { ecl: 'L' }); } catch { return ''; }
  return `\n${qrLines(q, { ansi }).join('\n')}\n`;
}

const alive = (pid) => { try { process.kill(Number(pid), 0); return true; } catch (e) { return e.code === 'EPERM'; } };
const FRESH_MS = 45_000; // a running link writes its status at least every ~30 s (a 20 s long-poll, writes every 10 s)

/**
 * After a pairing: waits up to `waitMs` for a Leeway process to start (or already run) the console link, and says which
 * it is, or that no running server has the link and what to do. Reads only link-status.json (display data).
 */
export async function afterPairing({ pairedAt = Date.now(), waitMs = 12_000, stepMs = 500, now = () => Date.now() } = {}) {
  const until = now() + waitMs;
  for (;;) {
    const st = readLinkStatus();
    const t = now();
    const pid = Number(st?.pid);
    if (st && pid && alive(pid)) {
      if (Number(st.startedAt) >= pairedAt - 1000) return `The console link started in the running Leeway server (process ${pid}) for this phone: no restart needed. Open the Owner Console in the Mini App.`;
      if (t - Number(st.at) < FRESH_MS) return `The running Leeway server (process ${pid}) already runs the console link (last relay answer ${ago(st.lastOkAt, t)}): it picks this phone up within about 30 s, no restart needed.`;
    }
    if (t >= until) break;
    await new Promise((ok) => setTimeout(ok, stepMs));
  }
  return 'No running Leeway server has started the console link yet. A server with LEEWAY_CONSOLE=preview and LEEWAY_CONSOLE_RELAY in its environment (your MCP client config) starts it by itself within a few seconds; if yours does not, restart your MCP client once (a server started before this version, or without those settings, does not watch for new devices), or run `leeway-mcp console run` in a terminal. Check with `leeway-mcp console status`.';
}
