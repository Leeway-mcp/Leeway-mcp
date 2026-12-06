# Signer E2E evidence

This folder holds the records of **live** runs of the signer E2E harness (`node test/signers-e2e/run.mjs --record`, [docs/E2E-SIGNERS.md](../../../../docs/E2E-SIGNERS.md)): one JSON file per provider and scenario, named `<YYYY-MM-DD>-<scenario>.json`, written by the harness itself. Nothing here is hand-written.

Each record carries: the Leeway version and commit, the provider and its API host, the testnet chain, every provider exchange (method, path, status, duration; never a header value), the number of chain RPC calls, the results (account, transaction hash and explorer link, or the Safe transaction hash and queue link), and the SHA-256 of the cassette in `../fixtures/live/` the run recorded, so a reviewer can replay exactly what the provider answered (`node test/signers-e2e/run.mjs` prefers a live cassette when one exists).

The CHANGELOG cites these files when the pluggable signers leave preview. Until the owner has run the live mode, this folder holds only this README: the fixtures under `../fixtures/` were recorded from the mock providers (`--record=mock`) and prove the request and response **shapes** against the documented APIs, not a live run.
