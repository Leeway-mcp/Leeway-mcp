// Test fixture (node --import): the Telegram Bot API mock (tg-mock.mjs) for every https://api.telegram.org call, while
// requests to a loopback address (the test's mock Owner Console relay on 127.0.0.1) keep the real fetch. Anything else
// is refused by tg-mock, so the process stays offline. Used by test/owner-console-v2.js.
const real = globalThis.fetch;
await import('./tg-mock.mjs');
const tg = globalThis.fetch;
globalThis.fetch = (url, init) => (/^http:\/\/127\.0\.0\.1:\d+\//.test(String(url instanceof Request ? url.url : url)) ? real(url, init) : tg(url, init));
