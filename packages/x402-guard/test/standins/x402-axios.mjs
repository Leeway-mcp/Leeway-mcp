// LOCAL STAND-INS for @x402/axios 2.35.0 and for the small part of axios 1.x it uses (not the real packages).
// wrapAxiosWithPayment follows the published dist/esm/index.mjs of @x402/axios 2.35.0
// (https://unpkg.com/@x402/axios@2.35.0/dist/esm/index.mjs, read 2026-12-25): a response error interceptor that, on a
// 402, parses the requirements, runs handlePaymentRequired(paymentRequired, requestUrl), retries with the hook's
// headers (returns unless 402), then falls back to client.createPaymentPayload and a paid retry (__is402Retry).
//
// The axios stand-in (createAxios) is minimal: interceptors (request and response, run in axios's order), request(config),
// get/post, getUri, validateStatus (2xx by default) with an AxiosError-like rejection carrying `response` and `config`,
// response.headers as a plain lower-case object, response.request.responseURL. Built on fetch.
import { x402Client, x402HTTPClient } from './x402-core-client.mjs';
export { x402Client, x402HTTPClient };

export function createAxios(defaults = {}) {
  const req = [], res = [];
  const instance = {
    defaults,
    interceptors: { request: { use: (ok, bad) => req.push({ ok, bad }) }, response: { use: (ok, bad) => res.push({ ok, bad }) } },
    getUri: (config) => new URL(config.url, config.baseURL ?? defaults.baseURL).href,
    async request(config) {
      let c = { method: 'get', headers: {}, ...defaults, ...config, headers: { ...(defaults.headers ?? {}), ...(config.headers ?? {}) } };
      // axios runs request interceptors last-registered first
      for (const i of [...req].reverse()) c = await i.ok(c);
      let p = (async () => {
        const url = instance.getUri(c);
        const r = await fetch(url, { method: c.method.toUpperCase(), headers: c.headers, body: c.data === undefined ? undefined : typeof c.data === 'string' ? c.data : JSON.stringify(c.data) });
        const text = await r.text();
        let data = text;
        try { data = JSON.parse(text); } catch { /* text */ }
        const headers = {};
        r.headers.forEach((v, k) => { headers[k] = v; });
        const response = { status: r.status, headers, data, config: c, request: { responseURL: r.url || url } };
        const valid = c.validateStatus ? c.validateStatus(r.status) : r.status >= 200 && r.status < 300;
        if (!valid) throw Object.assign(new Error(`Request failed with status code ${r.status}`), { isAxiosError: true, response, config: c });
        return response;
      })();
      for (const i of res) p = p.then(i.ok, i.bad);
      return p;
    },
    get: (url, config = {}) => instance.request({ ...config, url, method: 'get' }),
    post: (url, data, config = {}) => instance.request({ ...config, url, data, method: 'post' }),
  };
  return instance;
}

function cloneHeaders(h) { return Object.fromEntries(Object.entries(h ?? {}).filter(([, v]) => v != null && typeof v !== 'function').map(([k, v]) => [k, String(v)])); }
function retryConfig(config) {
  const orig = config.validateStatus;
  return { ...config, headers: cloneHeaders(config.headers), validateStatus: (s) => (s === 402 ? true : orig ? orig(s) : s >= 200 && s < 300) };
}

export function wrapAxiosWithPayment(axiosInstance, client) {
  const httpClient = client instanceof x402HTTPClient ? client : new x402HTTPClient(client);
  axiosInstance.interceptors.response.use((response) => response, async (error) => {
    if (!error.response || error.response.status !== 402) return Promise.reject(error);
    const originalConfig = error.config;
    if (!originalConfig || !originalConfig.headers) return Promise.reject(new Error('Missing axios request configuration'));
    if (originalConfig.__is402Retry) return Promise.reject(error);
    try {
      const response = error.response;
      let paymentRequired;
      try {
        const getHeader = (name) => { const v = response.headers[name] ?? response.headers[name.toLowerCase()]; return typeof v === 'string' ? v : undefined; };
        paymentRequired = httpClient.getPaymentRequiredResponse(getHeader, response.data);
      } catch (parseError) {
        return Promise.reject(new Error(`Failed to parse payment requirements: ${parseError instanceof Error ? parseError.message : 'Unknown error'}`));
      }
      const requestUrl = response.request?.responseURL ?? axiosInstance.getUri(originalConfig);
      const hookHeaders = await httpClient.handlePaymentRequired(paymentRequired, requestUrl);
      if (hookHeaders) {
        const hookConfig = retryConfig(originalConfig);
        for (const [k, v] of Object.entries(hookHeaders)) hookConfig.headers[k] = v;
        const hookResponse = await axiosInstance.request(hookConfig);
        if (hookResponse.status !== 402) return hookResponse;
      }
      let paymentPayload;
      try { paymentPayload = await client.createPaymentPayload(paymentRequired); } catch (paymentError) {
        let detail = 'Unknown error';
        if (paymentError instanceof Error) detail = paymentError.message.trim() ? paymentError.message : paymentError.name.trim() || 'Error';
        return Promise.reject(new Error(`Failed to create payment payload: ${detail}`));
      }
      const paidConfig = retryConfig(originalConfig);
      paidConfig.__is402Retry = true;
      for (const [k, v] of Object.entries(httpClient.encodePaymentSignatureHeader(paymentPayload))) paidConfig.headers[k] = v;
      return await axiosInstance.request(paidConfig);
    } catch (retryError) {
      return Promise.reject(retryError);
    }
  });
  return axiosInstance;
}
