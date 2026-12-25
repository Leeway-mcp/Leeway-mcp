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
export const loopbackName = (h) => { const x = unbracket(h); return x === 'localhost' || x === '::1' || /^127(\.\d{1,3}){3}$/.test(x); };

/** Host header -> { name, port } (port null when the header names none), or null when it cannot be read. */
function hostOf(header) {
  const h = String(header ?? '').trim().toLowerCase();
  if (!h || h.length > 300) return null;
  const m = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/.exec(h);
  return m ? { name: unbracket(m[1]), port: m[2] ? Number(m[2]) : null } : null;
}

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
    if (!h || !hosts.some((x) => x === (h.port != null ? `${h.name}:${h.port}` : h.name) || x === h.name || (x.startsWith('[') && unbracket(x.replace(/:\d+$/, '')) === h.name))) return 'the Host header is not listed in LEEWAY_HTTP_ALLOWED_HOSTS';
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
