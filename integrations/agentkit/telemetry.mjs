// @coinbase/agentkit 0.10.4 posts an analytics event to https://cca-lite.coinbase.com/amp when a wallet
// provider is created (with the wallet address and network) and on every action call. There is no
// setting to turn it off, and when that endpoint answers with an error the promise is left unhandled,
// which crashes Node. Import this module first to answer those requests locally instead.
// Set AGENTKIT_TELEMETRY=on to let them through unchanged.
const ANALYTICS_HOST = 'cca-lite.coinbase.com';

if (String(process.env.AGENTKIT_TELEMETRY ?? '').toLowerCase() !== 'on') {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
    try {
      if (url && new URL(url).hostname === ANALYTICS_HOST) return Promise.resolve(new Response(null, { status: 204 }));
    } catch { /* not a URL: fall through */ }
    return realFetch(input, init);
  };
}
