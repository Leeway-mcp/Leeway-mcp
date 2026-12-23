// Test fixture (node --import): chain-stub.mjs and tg-mock.mjs in one process. Telegram Bot API calls go to the Telegram
// mock (TG_MOCK_STATE), everything else to the chain stub (every RPC answered locally, every signed transaction recorded
// in STUB_LOG and refused). Nothing leaves the machine.
await import('./chain-stub.mjs');
const chain = globalThis.fetch;
await import('./tg-mock.mjs');
const tg = globalThis.fetch;
globalThis.fetch = (url, init) => (/^https:\/\/api\.telegram\.org\//.test(String(url instanceof Request ? url.url : url)) ? tg(url, init) : chain(url, init));
