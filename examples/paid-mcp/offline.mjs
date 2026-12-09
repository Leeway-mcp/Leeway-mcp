// Preloaded into the Leeway process with --offline (node --import): the repository's chain stub answers the Base
// Sepolia USDC reads and the pay-to reputation lookup locally and blocks every other request, except loopback, where
// this example's paid MCP server runs. Without --offline, Leeway reads Base Sepolia from its public RPC (read-only).
const real = globalThis.fetch;
await import(new URL('../../server/test/fixtures/chain-stub.mjs', import.meta.url));
const stub = globalThis.fetch;
const loopback = /^http:\/\/(127\.0\.0\.1|localhost):/;
globalThis.fetch = (input, init) => (loopback.test(typeof input === 'string' ? input : input?.url ?? String(input)) ? real(input, init) : stub(input, init));
