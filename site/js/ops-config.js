// Site operations config: the one place that says where the first-party API lives.
// Analytics (POST {apiBase}/t/event) and feedback tickets (POST {apiBase}/tickets) both read it.
// Default: "/api" on the same origin, so no third party ever sees a request.
// If the API is down or not deployed yet, analytics silently does nothing and the feedback
// form tells people to email support@leeway.icu instead.
export const OPS = Object.freeze({
  apiBase: '/api',
  supportEmail: 'support@leeway.icu',
  securityEmail: 'security@leeway.icu',
  advisoryUrl: 'https://github.com/Leeway-mcp/Leeway-mcp/security/advisories/new',
  requestTimeoutMs: 10000,
});

export const apiUrl = (p) => `${OPS.apiBase.replace(/\/+$/, '')}/${p.replace(/^\/+/, '')}`;
