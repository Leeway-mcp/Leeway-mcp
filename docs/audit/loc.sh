#!/usr/bin/env bash
# Approximate size of each in-scope component of the audit (docs/audit/SCOPE.md, section 3).
# Run from the repository root: bash docs/audit/loc.sh
# Counts non-blank lines of the listed source files. Tests, fixtures, vendored code, generated files and
# CI-checked copies of server code (extension/lib/onchain.js, extension/lib/sanctions-core.js,
# extension/lib/verified-core.js, extension/lib/sanctions-list.js, site/js/onchain.js, site/js/verified-core.js)
# are not counted. Data files (the OFAC list JSON, the Public Suffix List) are not code and are not counted.
# The code uses long lines (about 78 characters per line on average in server/src), so these numbers understate
# the reading effort compared with a codebase in a narrower style.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

declare -a NAMES FILES
add() { NAMES+=("$1"); FILES+=("$2"); }

add "A. Execution gate, MCP tool surface, idempotency" \
    "server/src/execute.js server/src/tools.js server/src/wallet.js server/src/idempotency.js server/src/profiles.js server/src/signers/index.js server/src/signers/common.js server/src/signers/local.js"
add "B. Policy engine, ledger, delegation (grants, sessions, mandates), config, multi-agent" \
    "server/src/policy.js server/src/policyfile.js server/src/intents.js server/src/agents.js server/src/config.js server/src/configfile.js server/src/load-config.js server/src/canonical.js server/src/hosts.js"
add "C. Simulation, contract-call analysis, screening" \
    "server/src/onchain.js server/src/contracts.js server/src/allowances.js server/src/data.js server/src/sanctions.js server/src/sanctions-core.js server/src/sanctions-update.js"
add "D. Approval paths and owner key (CLI, Telegram, admin HTTP, decision links, Slack/Discord/email)" \
    "server/src/approvals.js server/src/owner.js server/src/telegram.js server/src/decisions.js server/src/notify.js server/src/content.js server/src/outbound.js server/src/smtp.js server/src/index.js server/src/card.js"
add "E. On-chain limits (0.8, Coinbase Spend Permissions)" \
    "server/src/onchainLimits.js server/src/onchainFunding.js server/src/onchainLimitsCli.js site/js/permit.js site/permit.html"
add "F. Leeway Firewall (JSON-RPC proxy)" \
    "server/src/firewall.js"
add "G. Team approvals" \
    "server/src/team.js server/src/teamhttp.js server/src/teamlog.js"
add "H. Payment protocols (x402 parts live in execute.js; MPP preview; x402 Endpoint Facts)" \
    "server/src/mpp.js server/src/x402index.js"
add "I. Pluggable signers (preview)" \
    "server/src/signers/config.js server/src/signers/privy.js server/src/signers/turnkey.js server/src/signers/safe.js server/src/signers/safe-allowance.js server/src/signers/safe-propose.js server/src/signers/safe-roles.js"
add "J. Leeway Guard (browser extension, own code)" \
    "extension/background.js extension/content.js extension/inject.js extension/popup.js extension/popup.html extension/manifest.json extension/lib/analyze.js extension/lib/calls.js extension/lib/screen.js extension/lib/poison.js extension/lib/badge.js extension/lib/chains.js"
add "K. Leeway Verified (statements, attestations, verifier)" \
    "server/src/verified.js server/src/verified-core.js server/src/verified-verify.js"
add "L. Community payout tooling (rewards payout, Break Leeway round tooling)" \
    "community/rewards/pay.mjs community/rewards/lib.mjs community/rewards/compute.mjs community/rewards/verify.mjs community/rewards/indexer.mjs community/bounty/lib.mjs community/bounty/round.mjs community/bounty/launch.mjs"
add "M. Framework adapters" \
    "server/src/adapters/index.js server/src/adapters/firewall.js server/src/adapters/vercel-ai.js server/src/adapters/openai-agents.js server/src/adapters/langchain.js server/src/adapters/agentkit.js"
add "N. Supporting code (doctor and dashboard, radar, ledger export, equity guardrails, policy CLI, init wizard)" \
    "server/src/console.js server/src/radar.js server/src/ledgerexport.js server/src/pdf.js server/src/equities.js server/src/policycli.js server/src/init.js"

total_files=0; total_loc=0
printf '| Component | Files | Non-blank lines |\n|---|---:|---:|\n'
for i in "${!NAMES[@]}"; do
  n=0; loc=0
  for f in ${FILES[$i]}; do
    [ -f "$f" ] || { echo "missing: $f" >&2; exit 1; }
    n=$((n + 1)); loc=$((loc + $(grep -cv '^[[:space:]]*$' "$f")))
  done
  total_files=$((total_files + n)); total_loc=$((total_loc + loc))
  printf '| %s | %d | %d |\n' "${NAMES[$i]}" "$n" "$loc"
done
printf '| **Total** | **%d** | **%d** |\n' "$total_files" "$total_loc"

# Source files in server/src, extension/ and the listed community folders that no component lists (should be
# only the out-of-scope ones named in SCOPE.md section 4).
listed=" ${FILES[*]} "
unlisted=$(git ls-files 'server/src/*.js' 'server/src/**/*.js' 'extension/*.js' 'extension/lib/*.js' \
  'community/rewards/*.mjs' 'community/bounty/*.mjs' | grep -v '/test/' | sort -u | while read -r f; do
  case "$listed" in *" $f "*) ;; *) echo "$f";; esac; done)
if [ -n "$unlisted" ]; then
  printf '\nNot counted above (out of scope, copies or generated):\n%s\n' "$unlisted"
fi
