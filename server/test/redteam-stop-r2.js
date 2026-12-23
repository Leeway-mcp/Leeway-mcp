// Red team R2 of the stop switch and `leeway-mcp watch` (D:\leeway-review\redteam-stop-1222\RETEST-R2.md) as a
// regression suite: the red team's proofs of concept, each check now stating the defence that holds (test/redteam-stop-r2/).
// Offline: Telegram through test/fixtures/tg-mock.mjs with a fake token, chain reads through test/fixtures/chain-stub.mjs
// or a mocked RPC; every child process gets its own scratch HOME, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP and TMP and no
// LEEWAY_* / STUB_* / TG_MOCK* from the parent.
//   telegram.mjs  R2-1 planted telegram-offset.json, R2-2 planted message id, the real polling loop across restarts,
//                 /resume@OtherBot, queued / same-second / undated /resume, a stop dated in the future (I-3)
//   signer.mjs    R2-3 a stop between the calls of a sequential batch, the on-chain limits send, wallet.js sendCalls
//   revoke.mjs    R2-4 revoke bounds under concurrency (one process and many), fee, unreadable allowance, other shapes
//   status.mjs    R2-5 owner key created while servers run, R2-6 resume written while no server ran, R2-7 rewind status,
//                 R2-8 timed stop copies, R2-9 watch label, invalid config files, edited ledgers
//   integ.mjs     the integration run: Permit2 and unknown-token revokes while stopped, doctor --health while stopped
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
let failed = 0;
for (const part of ['telegram', 'signer', 'revoke', 'status', 'integ']) {
  console.log(`\n-- red team R2: ${part}`);
  const r = spawnSync(process.execPath, [path.join(HERE, 'redteam-stop-r2', `${part}.mjs`)], { cwd: path.join(HERE, '..'), stdio: 'inherit', timeout: 600_000 });
  if (r.status !== 0) { failed++; console.log(`✕ ${part}: exit ${r.status ?? r.signal}`); }
}
console.log(failed ? `\n${failed} red team R2 part(s) FAILED` : '\nall red team R2 checks passed');
process.exit(failed ? 1 : 0);
