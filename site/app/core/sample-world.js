// One sample world for every screen that shows sample data (review 18ba F8): the Console's offline preview and Home's
// product card (screens/console/sample.js, demo.js), the Insights and Policy Lab sample ledger (screens/lab/sample.js),
// the sample Agent Passport (screens/passport/sample.js, generated from this file by
// screens/passport/test/make-sample.mjs). Change a figure here and every one of them follows; the sample-world
// consistency test (core/test/sample-world.test.mjs) checks they agree.
// Everything here is made up: example.* hosts (RFC 2606), throwaway addresses, no real merchant or statistic.
// Pure: no DOM, no imports, so any screen can use it.

export const SAMPLE_WORLD = Object.freeze({
  /** The machine's limits (leeway-mcp settings in the sample). */
  dailyLimitUsd: 50,
  perPaymentUsd: 10,
  microAllowanceUsd: 0.5,
  /** Above this, the phone cannot approve (the Console's approve cap); the terminal still can. */
  phoneApproveMaxUsd: 50,
  /** The sample agents, by id. */
  agents: Object.freeze({
    research: Object.freeze({ id: 'research', name: 'Research agent' }),
    ops: Object.freeze({ id: 'ops', name: 'Ops agent' }),
  }),
  /** Sample counterparties: hosts are example.*, addresses are throwaway. */
  merchants: Object.freeze({
    data: 'data.example',
    apiData: 'api.data.example',
    weather: 'api.weather.example',
    news: 'news.example',
    maps: 'maps.example',
    promo: 'promo.example',
  }),
  /** A contractor paid by plain transfer (a believable address, not 0x5a5a…5a5a). */
  contractor: Object.freeze({ name: 'Contractor wallet', address: '0x3fa9c2e07b14d6e85c0af1b29d74e6c3b85a0d17' }),
});

/** "$10 a payment, $50 a day" from the world's limits. */
export const limitsLine = (w = SAMPLE_WORLD) => `$${w.perPaymentUsd} a payment, $${w.dailyLimitUsd} a day`;
