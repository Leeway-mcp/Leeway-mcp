// The idempotency key a signing call runs under (idempotency.js withIdempotency), for a remote signer that takes its own
// idempotency header: signers/cdp.js derives CDP's X-Idempotency-Key from it. `{ key, scope, tool }` of the keyed run in
// progress, or null outside one (no key given). Read-only for the signer; never part of what the key is bound to, never
// logged. A module of its own (no imports), so a signer can read it without importing the idempotency store.
import { AsyncLocalStorage } from 'node:async_hooks';

const keyContext = new AsyncLocalStorage();
/** Runs `fn` with `{ key, scope, tool }` as the idempotency context (idempotency.js only). */
export const runWithIdempotencyKey = (ctx, fn) => keyContext.run(Object.freeze({ ...ctx }), fn);
/** The idempotency key of the call in progress (`{ key, scope, tool }`), or null when the call has none. */
export const idempotencyContext = () => keyContext.getStore() ?? null;
