// Loaded with `node --import` into a leeway-mcp child process (local and remote mode tests): Leeway's chain stub
// (server/test/fixtures/chain-stub.mjs: chain reads answered locally, every broadcast refused, every unknown host
// blocked), with loopback let through to the local test merchant.
const realFetch = globalThis.fetch;
await import('../../../../server/test/fixtures/chain-stub.mjs');
const stubFetch = globalThis.fetch;
const href = (input) => (typeof input === 'string' ? input : input?.url ?? String(input));
globalThis.fetch = (input, init) => (/^http:\/\/(127\.0\.0\.1|localhost):/.test(href(input)) ? realFetch(input, init) : stubFetch(input, init));
