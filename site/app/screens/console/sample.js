// The offline preview's first held request (demo.js), in one place: the preview shows it in the Console and Home's
// product card tells its story ("An agent asked to pay $12. Leeway held it."). Sample data (an example.* host), not a
// real merchant or a statistic. The figures are what leeway-mcp's own engine does with them: a $12 x402 payment under
// a $10 per-payment limit is held for the owner (screens/home/test/model.test.mjs runs it through site/app/engine).
// Pure: no DOM, no crypto, so Home can import it without the Console.
export const HELD_SAMPLE = Object.freeze({
  id: 'D3M0A1B2C3D4E5F6', kind: 'x402', chain: 'base',
  amount: '12.00', symbol: 'USDC', value_usd: 12, per_payment_limit_usd: 10,
  counterparty: 'data.example', what: 'export: 90 days of orders (CSV)',
  agent_id: 'research', agent_name: 'Research agent',
});
const money = (n) => `$${Number(n).toFixed(2)}`;
/** The reason the Console shows for it ("$12.00 is above the per-payment limit of $10.00"). */
export const heldReason = (s = HELD_SAMPLE) => `${money(s.value_usd)} is above the per-payment limit of ${money(s.per_payment_limit_usd)}`;
/** The request line ('Pay 12.00 USDC to data.example for "export: 90 days of orders (CSV)"'). */
export const heldSummary = (s = HELD_SAMPLE) => `Pay ${s.amount} ${s.symbol} to ${s.counterparty} for "${s.what}"`;
