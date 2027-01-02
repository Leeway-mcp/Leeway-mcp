#!/usr/bin/env node
// `npm test`: runs every suite in order and stops at the first failure, like the old `a && b && c` chain, with one
// difference: LEEWAY_CONFIG defaults to `none`, so a developer's own ~/.leeway-mcp/config.env never changes what a
// test sees (a suite that tests the config file sets LEEWAY_CONFIG itself). Set LEEWAY_CONFIG to keep yours. Likewise
// LEEWAY_UNKEYED_OWNER defaults to the opt-out (see below).
// Usage: node scripts/run-tests.mjs [--list] [--from <n>]   (the steps are numbered from 1 in the output)
// On GitHub Actions (GITHUB_ACTIONS=true) a failed step also prints ::error annotations (scripts/ci-annotations.mjs):
// the step, its exit code and its failing output lines, masked, so a red run can be read through the public API.
// Live checks (test/fixtures/live-checks.mjs) that a local run skips on network failures are counted across suites in
// the last line; a release run sets LEEWAY_LIVE_TESTS=1 so that none can be skipped.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { failureAnnotations } from './ci-annotations.mjs';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const STEPS = [
  "node scripts/sync-site.mjs --check",
  "node scripts/vendor-base-account.mjs --check",
  "node ../extension/scripts/sync-core.mjs --check",
  "node test/run-tests-annotations.js",
  "node ../extension/test/poison.test.mjs",
  "node ../extension/test/coverage.test.mjs",
  "node ../extension/test/screening.test.mjs",
  "node ../extension/test/parity.test.mjs",
  "node ../extension/test/badge.test.mjs",
  "node ../extension/test/wrapped.test.mjs",
  "node ../extension/test/eip7702.test.mjs",
  "node ../extension/test/inject.test.mjs",
  "node ../extension/test/overlay.test.mjs",
  "node ../extension/test/router.test.mjs",
  "node ../extension/test/rt154-permit-spender.test.mjs",
  "node ../extension/test/rt154-method-wrapper.test.mjs",
  "node ../extension/test/rt154-arm-after-close.test.mjs",
  "node ../extension/test/permit2.test.mjs",
  "node ../extension/test/r1-guard-verdict.test.mjs",
  "node ../extension/test/lists.test.mjs",
  "node test/sign-or-dont.js",
  "node test/r1-permit-page.js",
  "node test/r1-site-scripts.js",
  "node test/smoke.js",
  "node test/policy.js",
  "node test/r1-denylist-subdomains.js",
  "node test/allowlist-micro.js",
  "node test/round1-party-budget.js",
  "node test/allowlist-parties.js",
  "node test/allowlist-parties-ownerstate.js",
  "node test/owner-older-ack.js",
  "node test/older-marker.js",
  "node test/older-live.js",
  "node test/round1-allowlist-parties.js",
  "node test/denylist-receivers.js",
  "node test/calldata-parties-fixes.js",
  "node test/rt154-mandate-party-budget.js",
  "node test/equities.js",
  "node test/round1-equities.js",
  "node test/execution.js",
  "node test/round1-approval-drift.js",
  "node test/smart.js",
  "node test/allowances.js",
  "node test/allowance-watch.js",
  "node test/allowance-alerts.js",
  "node test/redteam-alerts-r1.js",
  "node test/r1-allowance-setters.js",
  "node test/grants.js",
  "node test/round1-grant-revoke.js",
  "node test/rt154-revoke-readonly-ledger.js",
  "node test/grant-race.js",
  "node test/reservations.js",
  "node test/reservation-claims-copy.js",
  "node test/hold-day-boundary.js",
  "node test/fuzz-regressions.js",
  "node test/invariant-fuzz.js",
  "node test/round1-grant-caps.js",
  "node test/x402.js",
  "node test/x402-ssrf.js",
  "node test/sessions.js",
  "node test/session-visibility.js",
  "node test/session-recap.js",
  "node test/session-suggest.js",
  "node test/init-sessions.js",
  "node test/redteam-sessions-14.js",
  "node test/robinhood.js",
  "node test/robinhood-stocks.js",
  "node test/robinhood-sim-reads.js",
  "node test/hyperevm-elysium.js",
  "node test/hyperevm-moneypath.js",
  "node test/hyperevm-corewriter.js",
  "node test/policy-late-chains.js",
  "node test/parity-guard-demo.js",
  "node test/replay.js",
  "node test/console.js",
  "node test/console-qr.js",
  "node test/owner-console-polish.js",
  "node test/isolate.js",
  "node test/redteam-isolate-r1.js",
  "node test/channels.js",
  "node test/r1-smtp-security.js",
  "node test/passkeys.js",
  "node test/owner-console.js",
  "node test/owner-console-rt.js",
  "node test/owner-console-v2.js",
  "node test/owner-console-insights.js",
  "node test/owner-console-v3.js",
  "node test/decision-pages-browser.js",
  "node test/security.js",
  "node test/owner-key.js",
  "node test/agent-proof.js",
  "node test/agent-proof-2.js",
  "node test/agent-proof-3.js",
  "node test/owner-probation.js",
  "node test/owner-probation-3.js",
  "node test/owner-probation-4.js",
  "node test/owner-setup-ack.js",
  "node test/owner-notice.js",
  "node test/setup.js",
  "node test/rt190b-setup-case.js",
  "node test/cli-followups-190.js",
  "node test/cli-unknown-options.js",
  "node test/rt190-open-items.js",
  "node test/agent-templates.js",
  "node test/trading-pack.js",
  "node test/trading-limits.js",
  "node test/trading-ownerstate.js",
  "node test/micro-daily.js",
  "node test/older-versions.js",
  "node test/ownerstate-parity.js",
  "node test/day-boundary.js",
  "node test/owner-state-invalid.js",
  "node test/r1-owner-known.js",
  "node test/roster-chain.js",
  "node test/upstream-records.js",
  "node test/printable-180.js",
  "node test/telegram-poll.js",
  "node test/approvals-write-failure.js",
  "node test/profiles.js",
  "node test/config-hardening.js",
  "node test/rpc-override.js",
  "node test/unattended.js",
  "node test/bench-key.js",
  "node test/keystore.js",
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
  "node test/token-meta-values.js",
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
  "node test/digest.js",
  "node test/incremental-ledger.js",
  "node test/ledger-deep-line.js",
  "node test/ledger-memory.js",
  "node test/ledger-scale.js",
  "node test/ledger-open-errors.js",
  "node test/intents.js",
  "node test/round1-mandate-pins.js",
  "node test/intents-layers.js",
  "node test/spend-stop.js",
  "node test/spend-stop-race.js",
  "node test/redteam-stop-r1.js",
  "node test/redteam-stop-r2.js",
  "node test/stop-fresh-folder.js",
  "node test/redteam-190-merge.js",
  "node test/watch.js",
  "node test/watch-probation.js",
  "node test/breaker.js",
  "node test/redteam-breaker-r1.js",
  "node test/breaker-owner-guard.js",
  "node test/breaker-sim-verdicts.js",
  "node test/demo-one-budget.js",
  "node test/agent-self-stop.js",
  "node test/rt1-resume-wording.js",
  "node test/ux190-owner-ux.js",
  "node test/setup-enter-pin.js",
  "node test/mandates-core.js",
  "node test/mandates.js",
  "node test/anchor.js",
  "node test/anchor-owner-state.js",
  "node test/round1-intents-lock.js",
  "node test/multi-agent.js",
  "node test/multi-agent-09.js",
  "node test/firewall.js",
  "node test/sidecar.js",
  "node test/r1-firewall-reads.js",
  "node test/r1-firewall-3009.js",
  "node test/agentkit-style-guard.js",
  "node test/r1-personal-sign.js",
  "node test/eip7702-5792.js",
  "node test/hex-bounds.js",
  "node test/x402-v2.js",
  "node test/reserve-x402-upto.js",
  "node test/x402-v2-integration.js",
  "node test/x402-schemes.js",
  "node test/x402-usdg.js",
  "node test/x402-usdg-e2e.js",
  "node test/x402-post.js",
  "node test/x402-post-rt.js",
  "node test/x402-post-rails.js",
  "node test/x402-post-ship.js",
  "node test/x402-post-113.js",
  "node scripts/e2e-usdg-live.mjs --mock",
  "node test/balance-diff-09.js",
  "node test/redteam-09g.js",
  "node test/redteam-09i.js",
  "node test/verified.js",
  "node test/team-approvals.js",
  "node test/paidmcp-void-stale-team.js",
  "node test/round1-team-der.js",
  "node test/rt154-team-key-spaces.js",
  "node test/signers.js",
  "node test/signers-safe.js",
  "node test/signers-roles.js",
  "node test/signers-09.js",
  "node test/signers-10.js",
  "node test/signers-cdp.js",
  "node test/signers-e2e/run.mjs",
  "node test/mcp-apps.js",
  "node test/elicit.js",
  "node test/mcp-apps-cards.js",
  "node test/mcp-apps-ui.js",
  "node test/mcp-spend-firewall.js",
  "node test/mcp-spend-firewall-hardening.js",
  "node test/rt190b-size-field.js",
  "node test/integration-160.js",
  "node test/lab-claims.js",
  "node test/examples-160.js",
  "node test/review-160-gateway.js",
  "node test/review-160-mandates.js",
  "node test/review-160-ownerstate.js",
  "node test/wallet-presets.js",
  "node test/gateway-presets-rh-oak.js",
  "node test/redteam-presets-r1.js",
  "node test/redteam-presets-r2.js",
  "node test/redteam-presets-r3.js",
  "node test/redteam-presets-r4.js",
  "node test/redteam-presets-r5.js",
  "node test/redteam-presets-r6.js",
  "node test/redteam-presets-r7.js",
  "node test/gateway-presets-stop.js",
  "node test/x402-index.js",
  "node test/x402-trust-index.js",
  "node test/x402-payto-burn.js",
  "node test/payee-checks.js",
  "node test/public-executors.js",
  "node test/x402-option-days.js",
  "node ../community/x402-index/test/x402-index.test.mjs",
  "node test/merchant-statements.js",
  "node ../community/x402-index/test/merchant.test.mjs",
  "node --test ../actions/policy-check/test/diff.test.mjs ../actions/policy-check/test/diff-soundness.test.mjs ../actions/policy-check/test/action.test.mjs",
  "node test/ledger-export.js",
  "node test/ledger-export-manifest.js",
  "node test/screening.js",
  "node test/screening-pin.js",
  "node test/malicious-list.js",
  "node test/rewind-custom-ledger.js",
  "node test/lookalike.js",
  "node test/counterparty-lookalike.js",
  "node test/x402-payto-check.js",
  "node test/claude-plugin.js",
  "node test/release-workflow.js",
  "node test/workflow-id-token.js",
  "node test/check-listings.js",
  "node test/install-links.js",
  "node test/scan.js",
  "node test/scan-repo.js",
  "node test/scan-links.js",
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
  "node scripts/mandate-vectors.mjs --check",
  "node scripts/merchant-vectors.mjs --check",
  "node test/verified-10.js",
  "node test/r1-verified-shape.js",
  "node scripts/passport-vectors.mjs --check",
  "node scripts/ecosystem-names.mjs --check",
  "node test/passport.js",
  "node test/passport-header.js",
  "node test/mpp.js",
  "node test/circle.js",
  "node test/circle-170.js",
  "node test/circle-170-review.js",
  "node test/review-170-prep.js",
  "node test/circle-e2e-arc.js",
  "node test/r1-unrecorded-spend.js",
  "node test/pending-clock-step.js",
  "node test/r1-ledger-faults.js",
  "node test/rt154-claims-transient.js",
  "node test/uqa-doctor-claims.js",
  "node test/r1-swap-regate.js",
  "node test/paid-mcp.js",
  "node test/r1-paidmcp-stale-approval.js",
  "node test/paidmcp-void-stale.js",
  "node test/paidmcp-pins-moved.js",
  "node ../packages/x402-guard/test/guard.test.mjs",
  "node ../packages/x402-guard/test/hardening.test.mjs",
  "node ../packages/x402-guard/test/concurrency.test.mjs",
  "node ../packages/x402-guard/test/rt/redteam.test.mjs",
  "node test/mpp-e2e/run.mjs",
  "node test/image-claims.js",
  "node test/pypi-claims.js",
  "node test/npm-label-claims.js",
  "node test/templates-workflow.js",
  "node test/testnet-canary.js",
  "node test/approval-pattern.js",
  "node test/try.js",
  "node test/try-gateway.js",
  "node test/try-scenario.js",
  "node test/try-trading-scenarios.js",
  "node test/new.js",
  "node test/template-x402-agent.js",
  "node test/template-mcp-budget.js",
  "node test/template-pydantic-ai.js",
  "node test/template-cloudflare-agent.js",
  "node test/early-dispatch.js",
  "node test/try-page.js",
  "node test/receipts-page.js",
  "node test/bench-check.js",
  "node bench/run.mjs --quick --check",
  "node test/no-hold-points-claims.js",
  "node scripts/container-smoke.mjs",
  "node test/site-claims-ops.js",
  "node test/site-claims-retry.js",
  "node test/i18n-claims.js",
  "node test/crew-claims.js",
  "node test/crew-i18n.js",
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
// one report file per step (LIVE_CHECKS_REPORT): the live-check sections that skipped on network failures
const reportDir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-npm-test-live-'));
const liveSkips = new Map();
const readReport = (file) => {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return; }
  for (const line of text.split('\n')) {
    let e = null;
    try { e = JSON.parse(line); } catch { continue; }
    const n = Number(e?.skipped);
    if (!Number.isInteger(n) || n <= 0) continue;
    const label = String(e.label ?? '?').replace(/[^\w .-]/g, '').slice(0, 40) || '?';
    liveSkips.set(label, (liveSkips.get(label) ?? 0) + n);
  }
};
const skipSummary = () => {
  const total = [...liveSkips.values()].reduce((a, b) => a + b, 0);
  return total ? `; ${total} live check(s) skipped (network): ${[...liveSkips].map(([l, n]) => `${l} ${n}`).join(', ')}` : '';
};
const skipNote = () => {
  if (!liveSkips.size) return;
  console.log('npm test: live checks were skipped because the network failed (reasons in the suites\' "skipped (network" lines).');
  console.log('npm test: a release run must count them: set LEEWAY_LIVE_TESTS=1 (CI and GitHub Actions always do).');
};
const cleanup = () => { try { fs.rmSync(reportDir, { recursive: true, force: true }); } catch { /* a temp folder */ } };
const annotate = process.env.GITHUB_ACTIONS === 'true';
// on GitHub Actions the suite's output is passed through as it comes and its last 4 MB kept for the annotations
const KEEP = 4 * 1024 * 1024;
const runPiped = (args, env) => new Promise((done) => {
  let kept = '';
  const keep = (d) => { kept += d; if (kept.length > KEEP) kept = kept.slice(-KEEP); };
  const c = spawn(process.execPath, args, { cwd: serverDir, env, stdio: ['inherit', 'pipe', 'pipe'] });
  c.stdout.setEncoding('utf8').on('data', (d) => { process.stdout.write(d); keep(d); });
  c.stderr.setEncoding('utf8').on('data', (d) => { process.stderr.write(d); keep(d); });
  c.on('error', (e) => { keep(`${e.message}\n`); });
  c.on('close', (status, signal) => done({ status, signal, output: kept }));
});
for (const [i, step] of STEPS.entries()) {
  if (i + 1 < from) continue;
  const [cmd, ...rest] = step.split(' ');
  if (cmd !== 'node') { console.error(`step ${i + 1}: only node commands are run here: ${step}`); process.exit(2); }
  console.log(`\n[${i + 1}/${STEPS.length}] ${step}  (${new Date().toISOString().slice(11, 19)} UTC, ${Math.round((Date.now() - started) / 1000)} s in)`);
  const t0 = Date.now();
  const reportFile = path.join(reportDir, `step-${i + 1}.jsonl`);
  const stepEnv = { ...env, LIVE_CHECKS_REPORT: reportFile };
  const r = annotate ? await runPiped(rest, stepEnv) : spawnSync(process.execPath, rest, { cwd: serverDir, env: stepEnv, stdio: 'inherit' });
  readReport(reportFile);
  if (r.status !== 0) {
    const code = r.status ?? r.signal;
    for (const line of failureAnnotations({ n: i + 1, total: STEPS.length, step, code, seconds: Math.round((Date.now() - t0) / 1000), output: r.output ?? '', env: process.env })) console.log(line);
    console.error(`\nnpm test: step ${i + 1} failed (${step}) with ${code}; rerun from here with: node scripts/run-tests.mjs --from ${i + 1}${skipSummary()}`);
    skipNote();
    cleanup();
    process.exit(r.status ?? 1);
  }
}
console.log(`\nnpm test: ${STEPS.length - from + 1} suite(s) passed in ${Math.round((Date.now() - started) / 1000)} s${skipSummary()}`);
skipNote();
cleanup();
