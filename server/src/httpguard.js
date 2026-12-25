// The MCP endpoint of `leeway-mcp http` (/mcp): checks beyond the bearer token (red team 1.11 "Pay from code", RT-9).
//
//   Origin  A browser adds Origin to every cross-site POST. No MCP client this server serves runs in a page, so a request
//           that carries an Origin is refused (403) unless that exact origin is listed in LEEWAY_HTTP_ALLOWED_ORIGINS
//           (comma separated, "scheme://host[:port]"). A page that learned the token can still not drive the endpoint.
//   Host    Bound to a loopback address (the default, 127.0.0.1), the Host header must name this machine: localhost,
//           127.0.0.1 or [::1], on the port the server listens on (DNS rebinding: a public name that resolves to
//           127.0.0.1 sends its own name). LEEWAY_HTTP_ALLOWED_HOSTS (comma separated, "host" or "host:port") replaces
//           that list, and on any other bind (a container on 0.0.0.0) it is the only list: unset there, any Host passes,
//           as before, and the Origin check still holds.
//   Scope   LEEWAY_X402_CLIENT_TOKEN (with LEEWAY_X402_CLIENT=preview, single-agent mode): a token for the leeway-x402 hook
//           in the agent's app. A request with it sees only x402_authorize, x402_authorize_outcome and approval_status
//           (read-only, for the wait), never x402_pay, send_transaction or any other tool of the agent's profile.
// Each check runs after the token check (a request without a valid token is still a plain 401).

/** The tools the hook token reaches (LEEWAY_X402_CLIENT_TOKEN). */
export const HOOK_TOKEN_TOOLS = Object.freeze(['x402_authorize', 'x402_authorize_outcome', 'approval_status']);
export const HOOK_TOKEN_ENV = 'LEEWAY_X402_CLIENT_TOKEN';

const list = (v) => String(v ?? '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
const unbracket = (h) => String(h).toLowerCase().replace(/^\[|\]$/g, '');
// the names of this machine: localhost and the loopback aliases common hosts files carry, 127.x in its full and short
// forms (127.1 is 127.0.0.1), ::1 (red team 2 H2: a loopback bind spelt 127.1 or ip6-localhost kept the check on)
const LOOPBACK_NAMES = new Set(['localhost', 'ip6-localhost', 'ip6-loopback', 'localhost6', 'localhost.localdomain', 'localhost6.localdomain6', '::1']);
export const loopbackName = (h) => {
  const x = unbracket(h);
  if (LOOPBACK_NAMES.has(x)) return true;
  const m = /^127((?:\.\d{1,8}){1,3})$/.exec(x);
  return Boolean(m && m[1].split('.').slice(1).every((p) => Number(p) <= 16777215));
};

/** Host header or list entry -> { name, port } (port null when it names none), or null when it cannot be read. */
function hostOf(header) {
  const h = String(header ?? '').trim().toLowerCase();
  if (!h || h.length > 300) return null;
  // names may carry "_" (container names, red team 2 H3)
  const m = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::(\d{1,5}))?$/.exec(h);
  return m ? { name: unbracket(m[1]), port: m[2] ? Number(m[2]) : null } : null;
}
// a LEEWAY_HTTP_ALLOWED_HOSTS entry: "host", "host:port", "[v6]", "[v6]:port" or a bare IPv6 address (no port)
const entryOf = (e) => (/^[0-9a-f]*:[0-9a-f]*:[0-9a-f:.]*$/.test(e) ? { name: e, port: null } : hostOf(e));

/**
 * Why a request to /mcp is refused for its Origin or Host, or null. `bindHost`: the address the server listens on;
 * `port`: the port it listens on.
 */
export function mcpRequestProblem(req, { bindHost = '127.0.0.1', port = null, env = process.env } = {}) {
  const origin = req.headers?.origin;
  if (origin != null && origin !== '') {
    const allowed = list(env.LEEWAY_HTTP_ALLOWED_ORIGINS);
    if (!allowed.includes(String(origin).trim().toLowerCase())) return `requests from a web page (Origin ${String(origin).replace(/[^\x21-\x7e]/g, '?').slice(0, 100)}) are refused: no MCP client of this server runs in a browser. List the origin in LEEWAY_HTTP_ALLOWED_ORIGINS to allow it`;
  }
  const hosts = list(env.LEEWAY_HTTP_ALLOWED_HOSTS);
  const h = hostOf(req.headers?.host);
  if (hosts.length) {
    // an entry with a port matches that port only, IPv6 entries included (red team 2 H4); without one, any port
    if (!h || !hosts.map(entryOf).some((x) => x && x.name === h.name && (x.port == null || x.port === h.port))) return 'the Host header is not listed in LEEWAY_HTTP_ALLOWED_HOSTS';
    return null;
  }
  if (!loopbackName(bindHost)) return null;
  if (!h || !loopbackName(h.name) || (h.port != null && port != null && h.port !== Number(port))) return `the Host header does not name this machine (localhost, 127.0.0.1 or [::1]${port != null ? ` on port ${port}` : ''}): refused (DNS rebinding). Set LEEWAY_HTTP_ALLOWED_HOSTS to the names your clients use`;
  return null;
}

/**
 * The hook token from the environment: { token } (null when unset) or { error } (a reason to refuse to start).
 * `x402Client`: LEEWAY_X402_CLIENT=preview; `multi`: multi-agent mode; `others`: the agent and admin tokens.
 */
export function hookTokenSetting({ env = process.env, x402Client = false, multi = false, others = [] } = {}) {
  const t = env[HOOK_TOKEN_ENV];
  if (t == null || t === '') return { token: null };
  if (!x402Client) return { error: `${HOOK_TOKEN_ENV} is set but LEEWAY_X402_CLIENT is not preview: the token would reach no tool; unset it or turn the preview on` };
  if (multi) return { error: `${HOOK_TOKEN_ENV} is for single-agent mode; in multi-agent mode register an agent for the app whose tools are x402_authorize, x402_authorize_outcome and approval_status` };
  if (String(t).length < 16) return { error: `${HOOK_TOKEN_ENV} is shorter than 16 characters; use a long random token (openssl rand -hex 24)` };
  if (others.filter(Boolean).includes(t)) return { error: `${HOOK_TOKEN_ENV} must differ from LEEWAY_HTTP_TOKEN and LEEWAY_ADMIN_TOKEN, or the app's hook could reach every tool` };
  return { token: String(t) };
}

// The first refusal of each kind (Origin, Host) in a process is logged to stderr with what to set: a reverse proxy, a
// tunnel or a browser client otherwise only sees a 403 (red team 2 R1). Only the Origin or Host shown, never a header
// with a token in it.
const logged = new Set();
const shown = (v) => String(v ?? '').replace(/[^\x21-\x7e]/g, '?').slice(0, 100);
export function logFirstRefusal(req, why, log = (line) => process.stderr.write(`${line}\n`)) {
  const kind = /Origin/.test(why) && req?.headers?.origin ? 'origin' : 'host';
  if (logged.has(kind)) return false;
  logged.add(kind);
  const hint = kind === 'origin'
    ? `set LEEWAY_HTTP_ALLOWED_ORIGINS=${shown(req.headers.origin)} if that page is yours (a page needs a CORS-capable client; leeway-mcp sends no CORS headers)`
    : `behind a reverse proxy or a tunnel (Caddy, nginx, cloudflared, ngrok), set LEEWAY_HTTP_ALLOWED_HOSTS to the name it passes (here "${shown(req?.headers?.host)}"), or have it rewrite Host to localhost`;
  try { log(`leeway-mcp http: refused a /mcp request (403, logged once per process for each kind): ${why}. ${hint}`); } catch { /* logging never blocks */ }
  return true;
}
