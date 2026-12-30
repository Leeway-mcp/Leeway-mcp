// Is the live demo agent on for this visitor? The crew service says so: GET /app-api/demo/health -> { ok, on }
// (community/crew/lib/miniapp/demo.mjs). on is false without CREW_DEMO_AGENT_URL and CREW_DEMO_AGENT_KEY, while the
// demo service's kill switch is on, and when that service does not answer. Home's "Try it now" and the Console's
// Try-it sheet ask this before they offer the live demo: anything but on:true (off, an error, no sign-in, no answer
// within timeoutMs) means the offline sample (demo.js), never a screen that only says the demo is off.
// No DOM here: Home's data layer (screens/home/feed.js) imports it too.

export const DEMO_HEALTH_MS = 4000;

/** Resolves true only when /app-api/demo/health answers on:true in time. Never throws. */
export async function liveDemoOn(api, { signal, timeoutMs = DEMO_HEALTH_MS } = {}) {
  if (typeof api !== 'function') return false;
  let t = null;
  try {
    const late = new Promise((ok) => { t = setTimeout(() => ok(null), timeoutMs); });
    const r = await Promise.race([Promise.resolve(api('demo/health', { signal })), late]);
    return r?.on === true;
  } catch {
    return false;
  } finally {
    clearTimeout(t);
  }
}
