#!/usr/bin/env node
// `npm test`: runs every suite in order and stops at the first failure, like the old `a && b && c` chain, with one
// difference: LEEWAY_CONFIG defaults to `none`, so a developer's own ~/.leeway-mcp/config.env never changes what a
// test sees (a suite that tests the config file sets LEEWAY_CONFIG itself). Set LEEWAY_CONFIG to keep yours. Likewise
// LEEWAY_UNKEYED_OWNER defaults to the opt-out (see below).
// Usage: node scripts/run-tests.mjs [--list] [--from <n>]   (the steps are numbered from 1 in the output)
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const STEPS = [
  "node scripts/sync-site.mjs --check",
  "node scripts/vendor-base-account.mjs --check",
  "node ../extension/scripts/sync-core.mjs --check",
  "node ../extension/test/poison.test.mjs",
  "node ../extension/test/coverage.test.mjs",
  "node ../extension/test/screening.test.mjs",
  "node ../extension/test/parity.test.mjs",
  "node ../extension/test/badge.test.mjs",
  "node ../extension/test/wrapped.test.mjs",
  "node ../extension/test/eip7702.test.mjs",
  "node ../extension/test/router.test.mjs",
  "node ../extension/test/permit2.test.mjs",
  "node test/sign-or-dont.js",
  "node test/smoke.js",
  "node test/policy.js",
  "node test/allowlist-micro.js",
  "node test/equities.js",
  "node test/execution.js",
  "node test/smart.js",
  "node test/allowances.js",
  "node test/grants.js",
  "node test/grant-race.js",
  "node test/x402.js",
  "node test/sessions.js",
  "node test/robinhood.js",
  "node test/robinhood-stocks.js",
  "node test/robinhood-sim-reads.js",
  "node test/parity-guard-demo.js",
  "node test/replay.js",
  "node test/console.js",
  "node test/channels.js",
  "node test/passkeys.js",
  "node test/security.js",
  "node test/owner-key.js",
  "node test/profiles.js",
  "node test/config-hardening.js",
  "node test/rpc-override.js",
  "node test/unattended.js",
  "node test/bench-key.js",
  "node test/recipient-guards.js",
  "node test/security-074.js",
  "node test/security-074-ext.js",
  "node test/ux-074.js",
  "node test/redteam.js",
  "node test/redteam-075.js",
  "node test/redteam-075c.js",
  "node test/redteam-075d.js",
  "node test/redteam-075e.js",
  "node test/redteam-075f.js",
  "node test/redteam-ab.js",
  "node test/redteam-ae.js",
  "node test/lockfile.js",
  "node test/review-075.js",
  "node ../extension/test/simulation-errors.test.mjs",
  "node test/simulation-errors.js",
  "node test/break-leeway-claims.js",
  "node test/break-leeway-history.js",
  "node test/site-claims-treasury.js",
  "node test/radar-claims.js",
  "node test/onchainLimits.js",
  "node test/onchainExec.js",
  "node test/policy-file.js",
  "node test/policy-templates.js",
  "node test/policy-v2.js",
  "node test/policy-playground.js",
  "node test/radar.js",
  "node test/incremental-ledger.js",
  "node test/intents.js",
  "node test/intents-layers.js",
  "node test/multi-agent.js",
  "node test/multi-agent-09.js",
  "node test/firewall.js",
  "node test/eip7702-5792.js",
  "node test/hex-bounds.js",
  "node test/x402-v2.js",
  "node test/x402-v2-integration.js",
  "node test/x402-schemes.js",
  "node test/balance-diff-09.js",
  "node test/redteam-09g.js",
  "node test/redteam-09i.js",
  "node test/verified.js",
  "node test/team-approvals.js",
  "node test/signers.js",
  "node test/signers-safe.js",
  "node test/signers-roles.js",
  "node test/signers-09.js",
  "node test/signers-10.js",
  "node test/signers-cdp.js",
  "node test/signers-e2e/run.mjs",
  "node test/mcp-apps.js",
  "node test/elicit.js",
  "node test/x402-index.js",
  "node ../community/x402-index/test/x402-index.test.mjs",
  "node --test ../actions/policy-check/test/diff.test.mjs ../actions/policy-check/test/diff-soundness.test.mjs ../actions/policy-check/test/action.test.mjs",
  "node test/ledger-export.js",
  "node test/screening.js",
  "node test/lookalike.js",
  "node test/claude-plugin.js",
  "node test/release-workflow.js",
  "node test/workflow-id-token.js",
  "node test/check-listings.js",
  "node test/install-links.js",
  "node test/scan.js",
  "node test/scan-repo.js",
  "node test/idempotency.js",
  "node test/otel.js",
  "node test/adapters.js",
  "node test/adapters-mastra-adk.js",
  "node test/adapters-eliza.js",
  "node test/python-examples.js",
  "node test/tutorials.js",
  "node test/python-guard.js",
  "node test/team-1.0.js",
  "node test/team-grants.js",
  "node test/team-grants-cli.js",
  "node test/team-grants-notify.js",
  "node test/redteam-aq.js",
  "node scripts/verified-vectors.mjs --check",
  "node test/verified-10.js",
  "node test/mpp.js",
  "node test/paid-mcp.js",
  "node test/mpp-e2e/run.mjs",
  "node test/image-claims.js",
  "node test/try.js",
  "node test/new.js",
  "node test/template-x402-agent.js",
  "node test/early-dispatch.js",
  "node test/try-page.js",
  "node bench/run.mjs --quick --check",
  "node test/no-hold-points-claims.js",
  "node scripts/container-smoke.mjs",
  "node test/site-claims-ops.js",
  "node test/crew-claims.js",
  "node test/agent-claims.js"
];

const args = process.argv.slice(2);
if (args.includes('--list')) { STEPS.forEach((s, i) => console.log(`${String(i + 1).padStart(2)}  ${s}`)); process.exit(0); }
const from = Math.max(1, Number(args[args.indexOf('--from') + 1] || 1) || 1);
// LEEWAY_UNKEYED_OWNER: since 1.3.0, owner actions without an owner key are refused by default. Most suites predate that
// and exercise the unkeyed behaviour on purpose (unsigned grants, CLI approvals in a throwaway folder), so they run with
// the opt-out; the suites that test the default (owner-key.js, grants.js, sessions.js, redteam-aq.js) remove it where they
// need to.
const env = { ...process.env, LEEWAY_CONFIG: process.env.LEEWAY_CONFIG ?? 'none', LEEWAY_UNKEYED_OWNER: process.env.LEEWAY_UNKEYED_OWNER ?? 'agent-can-approve' };
const started = Date.now();
for (const [i, step] of STEPS.entries()) {
  if (i + 1 < from) continue;
  const [cmd, ...rest] = step.split(' ');
  if (cmd !== 'node') { console.error(`step ${i + 1}: only node commands are run here: ${step}`); process.exit(2); }
  console.log(`\n[${i + 1}/${STEPS.length}] ${step}`);
  const r = spawnSync(process.execPath, rest, { cwd: serverDir, env, stdio: 'inherit' });
  if (r.status !== 0) { console.error(`\nnpm test: step ${i + 1} failed (${step}) with ${r.status ?? r.signal}; rerun from here with: node scripts/run-tests.mjs --from ${i + 1}`); process.exit(r.status ?? 1); }
}
console.log(`\nnpm test: ${STEPS.length - from + 1} suite(s) passed in ${Math.round((Date.now() - started) / 1000)} s`);
