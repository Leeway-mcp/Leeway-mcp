// `leeway-mcp <command> --help` (and `leeway-mcp help <command>`): what the command does, its usage lines (from index.js
// USAGE, so they never drift from the parser), the options that need a word, its exit codes and its page in docs/
// (hands-on review 1.9.0, P4-4: help was one usage line and a link to the docs root). Loads nothing.
const REPO = 'https://github.com/Leeway-mcp/Leeway-mcp';
export const DOCS = `${REPO}/blob/main/docs`;
export const EXIT_DOC = `${DOCS}/EXIT_CODES.md`;
// a page under docs/, `../<file>` for one at the repository root, a folder without an extension
const docsUrl = (d) => (d.startsWith('../') ? `${REPO}/blob/main/${d.slice(3)}` : /\.md$/.test(d) ? `${DOCS}/${d}` : `${REPO}/tree/main/docs/${d}`);
const STD = '0 done · 1 failed or refused (the message says why) · 2 a usage error (unknown option, missing or malformed argument)';

/**
 * what: lines that say what the command does; options: [flag, meaning]; exit: the exit codes when they are not STD;
 * docs: the page under docs/ (or a path from the repository root)
 */
export const HELP = {
  http: { what: ['The MCP server over Streamable HTTP, for remote agents. Needs LEEWAY_HTTP_TOKEN (16+ characters); the', 'agent sends it as a bearer token.'], options: [['--port 3333', 'the port (default 3333)'], ['--host 127.0.0.1', 'the address to bind (default loopback)']], exit: '1 refused to start (no token, a token problem, invalid configuration) · 2 a usage error', docs: 'OPS.md' },
  proxy: { what: ['Leeway Firewall: a JSON-RPC proxy that runs the policy in front of any wallet or agent framework. It holds no', 'key: it forwards a request or refuses it.'], options: [['--upstream <rpc-url>', 'the RPC the allowed requests go to (or LEEWAY_PROXY_UPSTREAM)'], ['--chain <name>', 'the chain the upstream serves'], ['--port 8545 / --host 127.0.0.1', 'where it listens']], exit: '1 refused to start · 2 a usage error', docs: 'FIREWALL.md' },
  'signer-rpc': { what: ['The key holder behind Leeway Firewall (docs/SIDECAR.md): a JSON-RPC endpoint that holds the agent wallet key and', 'signs what the firewall forwards to it, for its own address and chain only. Needs LEEWAY_SIGNER_RPC_TOKEN (16+', 'characters), which only the firewall gets, in its upstream URL, and LEEWAY_SIGNER_RPC_CHAIN. No policy of its own:', 'never point a bot at it. eth_signTransaction is off unless LEEWAY_SIGNER_RPC_SIGN_TRANSACTION=on.'], options: [['--upstream <rpc-url>', 'the real RPC it fills and broadcasts through (or LEEWAY_SIGNER_RPC_UPSTREAM)'], ['--chain <name>', 'the chain it signs on, which the upstream must serve (or LEEWAY_SIGNER_RPC_CHAIN; required)'], ['--port 8546 / --host 127.0.0.1', 'where it listens'], ['--health', 'ask this signer\'s /health and exit 0 or 1 (the compose healthcheck)']], exit: '1 refused to start, or not healthy · 2 a usage error', docs: 'SIDECAR.md' },
  setup: {
    what: [
      'The owner-first setup. Run it yourself, in your own terminal, before an AI agent gets a shell on this machine:',
      'it creates the owner key (or shows the one you have), writes its pin (LEEWAY_OWNER_PUBKEY) and your limits into',
      'the MCP client configs it finds (a diff and a y/n for each file, a backup kept next to it), then runs `doctor`',
      'with the env each written entry starts Leeway with. It never writes a bot token or another secret.',
    ],
    options: [['--project <dir>', 'also look at the project MCP configs in <dir> (default: the current folder)']],
    exit: '0 done: the key is pinned and doctor found no problem · 1 not done: no terminal, the owner key is not pinned in any client config, doctor found a problem (✗), or setup stopped on an error · 2 a usage error',
    docs: 'AGENT_PROOF.md',
  },
  init: { what: ['The interactive settings wizard: writes ~/.leeway-mcp/config.env and prints the MCP client config snippets.', 'For a new install, `leeway-mcp setup` (owner key first) is the way to start.'], exit: '0 done · 1 no terminal, or the wizard failed', docs: '../README.md' },
  'init-wallet': {
    what: ['Creates the agent hot wallet: a new key, in the OS keystore with LEEWAY_AGENT_KEY_STORE=os (no plain file),', 'otherwise in ~/.leeway-mcp/agent-key.json. With a wallet already there it changes nothing and shows it. Next to', 'an agent key in the OS keystore that this shell does not read, it refuses: the fix is LEEWAY_AGENT_KEY_STORE=os.'],
    options: [['--force', 'make a second, separate plain wallet next to a keystore key anyway']],
    exit: '0 created, or a wallet exists already · 1 refused (a keystore key next to it, a plain key file in keystore mode) or failed', docs: 'KEYSTORE.md',
  },
  key: {
    what: ['The agent key in the OS keystore (DPAPI on Windows, Keychain on macOS, Secret Service on Linux). export and', 'remove are owner actions, asked in a terminal; a key on probation does not unlock them.'],
    options: [['status [--json]', 'where the agent key comes from, and the keystore entry read back'], ['import --from-file <path>', 'put a key file in the keystore; --delete-source then overwrites and deletes the file'], ['export --to-file <path>', 'write the key in plain text to a NEW file, readable by your OS user only (on Windows an owner-only ACL)'], ['remove', 'delete the keystore entry']],
    exit: '0 done · 1 refused or failed (status: a problem with the keystore key in keystore mode) · 2 a usage error', docs: 'KEYSTORE.md',
  },
  approvals: { what: ['Lists the approval requests (the spends that wait for you). With an id: that request, the MCP call\'s', 'arguments in full.'], docs: 'APPROVAL_CHANNELS.md' },
  approve: { what: ['Approves a waiting request. With an owner key: your owner passphrase, in a terminal. With team approvals:', 'one signed vote (--as <approver>, --server <url> to vote from your own machine).'], docs: 'APPROVAL_CHANNELS.md' },
  deny: { what: ['Denies a waiting request. With team approvals: one signed vote (--as <approver>).'], docs: 'APPROVAL_CHANNELS.md' },
  grants: { what: ['Lists the spend grants: standing permission to pay one counterparty up to an amount for some hours.'], docs: 'POLICY.md' },
  grant: { what: ['Gives a spend grant: <counterparty> (a merchant host, a 0x address, or kyberswap:<chain>:<sellToken>) may be paid', 'up to <usd> in total for <hours>, without asking each time. Owner only (passphrase with an owner key).'], options: [['--per-tx <usd>', 'cap each payment under the grant'], ['--agent <id>', 'only for that agent (multi-agent mode)']], docs: 'POLICY.md' },
  'revoke-grant': { what: ['Ends a spend grant now.'], docs: 'POLICY.md' },
  session: { what: ['x402 budget sessions: a budget, a per-payment cap, the merchants and the hours an agent may pay without asking', 'each time. suggest reads the ledger and proposes one (read-only).'], docs: 'POLICY.md' },
  intent: { what: ['Intent mandates: the agent proposes what it means to do, the owner approves or denies it, and the spends that', 'follow are checked against it.'], docs: 'INTENTS.md' },
  agents: { what: ['Multi-agent mode: one token, profile and set of limits per agent. add, rotate and disable are owner actions', '(signed with the owner key when one is set). A token is shown once; only its SHA-256 is stored.'], docs: 'MULTI_AGENT.md' },
  approvers: { what: ['The 0.9 approver registry (team approvals). Once `team init` anchored the roster, changes go through `team`.'], docs: 'TEAM_APPROVALS.md' },
  'approver-key': { what: ['An approver\'s own Ed25519 key, for signed votes (team approvals). The key file never leaves this machine.'], docs: 'TEAM_APPROVALS.md' },
  radar: { what: ['Spend radar: analytics and anomaly alerts from the verified ledger (read-only).'], options: [['--days 7', 'the window'], ['--json', 'machine-readable']], docs: 'RADAR.md' },
  stop: {
    what: ['The stop switch. Anyone may stop: every Leeway process on this ledger refuses every spend from its next decision', 'on, and the owner is told. Only the owner resumes (`leeway-mcp resume`). No passphrase is asked: a stop only', 'tightens.'],
    options: [['--reason <text>', 'shown with the stop (to the owner, in doctor and watch)'], ['--for <N>m|<N>h|<N>d', 'the stop lifts itself after that time'], ['--status [--json]', 'show the stop in force and exit with its state']],
    exit: '0 stopped (written to the ledger; a mistyped option or a bad --for is a warning on stderr, the stop is recorded anyway, without an end for a bad --for) · 1 the stop could not be written · --status: 2 a usage error (an unknown option) · --status: 0 not stopped, 3 stopped · --status: 4 stopped here, but the ledger holds a resume this process does not accept · --status: 5 the ledger fails verification (every spend is refused)',
    docs: 'STOP.md',
  },
  resume: {
    what: ['Lifts the stop. Owner only: the resume is signed with your owner key (passphrase, in your own terminal). An', 'owner key on probation lifts no stop, and that is said before any passphrase is asked; a stop given with --for', 'still lifts itself.'],
    exit: '0 resumed, or nothing was stopped · 1 refused (no owner key, a key on probation, a wrong passphrase, no terminal) or failed',
    docs: 'STOP.md',
  },
  watch: { what: ['A live, read-only view of the decisions (paid, parked, denied, stopped), today\'s budget and the stop state.', 'It never writes and never takes the ledger lock.'], options: [['--since 2h|today|all', 'how far back (default today)'], ['--no-follow', 'print once and exit'], ['--json', 'one JSON object per line'], ['--no-color', 'plain text']], docs: 'WATCH.md' },
  'owner-key': { what: ['The owner key: approvals, grants, sessions and owner changes must be signed with it. init creates it (a', 'passphrase, in your own terminal); show prints its fingerprint and pin; changes lists the owner changes held', 'for confirmation; confirm signs one.'], options: [['init --rotate --out <file>', 'a new key in a new file; the current key confirms the switch']], docs: 'AGENT_PROOF.md' },
  'owner-state': { what: ['The owner state anchored at the first server start. reset starts it over; accept-reset stops the start warning', 'about a reset you made; acknowledge-setup is the last step of a new keyed install; acknowledge-older stops the', 'start warning about an older version that ran while LEEWAY_ALLOWLIST_PARTIES was on, once you reviewed it.'], docs: 'AGENT_PROOF.md' },
  'decision-secret': { what: ['The secret that signs decision links (Slack, Discord, email). init creates it; show prints where it is.'], docs: 'APPROVAL_CHANNELS.md' },
  decisions: { what: ['Serves the decision links only (/decide), for Slack, Discord or email approvals.'], options: [['--port 3334 / --host 127.0.0.1', 'where it listens']], exit: '1 refused to start (no decision-link secret) · 2 a usage error', docs: 'APPROVAL_CHANNELS.md' },
  passkey: { what: ['Passkey approvals (preview, LEEWAY_PASSKEY=preview): enrol, list and revoke the passkeys that approve.'], docs: 'APPROVAL_CHANNELS.md' },
  console: { what: ['The Owner Console (preview, off unless LEEWAY_CONSOLE=preview and LEEWAY_CONSOLE_RELAY are in the environment):', 'pair a phone with the Leeway Telegram Mini App (in your own terminal, with the owner key), list and revoke paired', 'devices, show the link to the relay, or run that link in the foreground. A new pairing views, denies and stops only.'], options: [['--label <name>', 'pair: a name for the phone'], ['--approve full|deny-only', 'pair: full also lets the phone approve, with its PIN (default deny-only)'], ['--max-usd <usd>|none', 'pair, with --approve full: the largest request the phone may approve'], ['--no-qr', 'pair: leave out the QR code']], docs: 'OWNER_CONSOLE.md' },
  policy: { what: ['Policy as code (LEEWAY_POLICY_FILE): check a policy file, test it against cases, replay the ledger through it,', 'or start from a template.'], exit: '0 done (test: every case passes) · 1 a policy problem or a case that fails · 2 a usage error, or an invalid policy or case', docs: 'POLICY.md' },
  replay: { what: ['Re-runs a public AI-agent money-loss incident offline through the policy, under stated configurations.'], docs: 'REPLAY.md' },
  verified: { what: ['Leeway Verified: a signed policy statement, per-payment attestations and the key document. verify checks', 'someone else\'s statement and needs no configuration.'], exit: '0 done (verify: valid) · 1 failed (verify: invalid) · 2 a usage error', docs: 'VERIFIED.md' },
  mandate: { what: ['Owner-signed portable mandates (preview, LEEWAY_MANDATES=preview). verify checks one someone shows you and needs', 'no configuration.'], docs: 'specs/leeway-mandate-v1.md' },
  ledger: {
    what: ['The ledger: verify recomputes the hash chain and checks the head marker; export writes it for accounting and', 'audit, with a signed manifest; verify-export checks an export; anchor publishes the head in a transaction (a dry', 'run by default); acknowledge-rewind accepts a ledger that went backwards (owner, in a terminal).'],
    exit: '0 done (verify: the chain and the head check out) · 1 failed (verify: it does not) · 2 a usage error', docs: 'LEDGER_EXPORT.md',
  },
  sanctions: { what: ['Recipient screening: the bundled OFAC SDN list and your extra list. check looks one address up.'], exit: '0 done (check: not listed) · 1 failed · 2 a usage error, or (check) an extra list was skipped under LEEWAY_SANCTIONS_ON_ERROR=open · 3 (check) LISTED', docs: 'SCREENING.md' },
  doctor: { what: ['Checks the configuration, the RPCs, the approval channel, the owner key and state, the ledger and the MCP spend', 'firewall, one row each, with a fix for each problem.'], options: [['--health', 'offline checks only, plus this server\'s /health (the Docker HEALTHCHECK)'], ['--sidecar [--project <name>]', 'on the Docker host: is the bot\'s key behind Leeway (docs/SIDECAR.md)? Exit 0 locked, 1 not'], ['--sidecar --accept <container>', 'an audited host-level agent (node-exporter, cadvisor) that can read every file: reported, not blocking; repeatable']], exit: '0 no problem (✗) · 1 at least one problem · 2 a usage error (an unknown option: nothing is checked)', docs: '../README.md' },
  isolate: {
    what: ['Moves Leeway out of the agent\'s reach in one command: a Docker container (--mode docker) or its own OS user', '(--mode user, Linux with systemd), and points the client at it over HTTP. It prints the plan first;', '--dry-run changes nothing. --undo puts the client config back.'],
    options: [['--client <name>', 'claude-code, cursor, vscode or windsurf'], ['--dry-run', 'print the plan, change nothing (works without Docker)'], ['--yes', 'do not ask before running the plan']],
    exit: '0 done, or a dry run · 1 refused or failed here (no Docker, no systemd, node inside the home folder; nothing changed unless the message says so) · 2 a usage error (an unknown option or client, a malformed value)',
    docs: 'ISOLATE.md',
  },
  allowances: {
    what: ['Allowance watchdog: the open ERC-20 and Permit2 allowances of the agent wallet (or --address), read from the', 'chain, a risk per row and the exact revoke. Read-only: it signs and writes nothing.'],
    options: [['--chain <name|id>[,...]', 'the chains to read (default: the execution chains)'], ['--address 0x..', 'another address than the agent wallet'], ['--json', 'machine-readable, with exit_code']],
    exit: '0 nothing to revoke · 3 a row says REVOKE · 2 an allowance could not be read live, or a usage error (no verdict either way) · 1 failed (no agent wallet)',
    docs: 'ALLOWANCES.md',
  },
  'onchain-limits': { what: ['On-chain limits (LEEWAY_ONCHAIN_LIMITS=spend-permissions): a spend permission the owner\'s smart wallet signs,', 'so the chain itself caps what the agent can spend.'], docs: 'ONCHAIN_LIMITS.md' },
  'safe-proposals': { what: ['LEEWAY_SIGNER=safe-propose: settles the proposals the Safe executed (they become spends in the ledger, once)', 'and lists the open ones.'], docs: 'SIGNERS.md' },
  team: { what: ['Team approvals: the roster anchored in the ledger, signed votes, quorum rules, and joining from your own', 'machine.'], exit: `${STD} · 2 also: a revocation or vote the team server did not confirm with a signed receipt`, docs: 'TEAM_APPROVALS.md' },
  gateway: { what: ['MCP spend firewall (preview): an MCP server over stdio in front of the upstream MCP servers in upstreams.json;', 'money-moving tool calls go through the policy first.'], exit: '1 refused to start (no usable upstream, a file problem) · 2 a usage error', docs: 'SPEND_FIREWALL.md' },
  upstream: { what: ['The upstreams of the MCP spend firewall and their tool mappings: add (signed with the owner key), remove, adopt', '(confirm entries the unsigned first adoption recorded), test, presets and report.'], options: [['add <name> ... --replace', 'replace an entry: also how an entry added without the owner key gets its signature'], ['adopt [<name>...]', 'confirm, signed, entries that are only on the unsigned adoption record']], docs: 'SPEND_FIREWALL.md' },
  scan: { what: ['Which AI tools on this machine can spend money: MCP configs and skills of the AI clients (offline, read-only).'], exit: '0 no finding at or above --fail-on · 1 a finding · 2 an error (a usage error, a scan that could not complete) · 3 (--repo) incomplete', docs: 'SCAN.md' },
  new: { what: ['Lists the starter templates, or copies one into a new or empty folder (offline).'], docs: 'tutorials' },
  merchant: { what: ['For sellers: a merchant key and a signed merchant statement for /.well-known/leeway-merchant.json.'], docs: 'MERCHANT_STATEMENTS.md' },
  try: { what: ['The 60-second guided demo: a scripted agent against the real policy engine and tools, offline, on a', 'throwaway state folder. --scenario <name> runs an attack on a trading bot through the Leeway Firewall', '(injection, drain, approve, lookalike-swap: TRY_SCENARIOS.md) or replays a cited public incident (freysa,', 'otp-self-raise, x402-overcharge, aixbt-dashboard: SCENARIOS.md) on synthetic fixtures; --list lists them.'], docs: 'TRY.md' },
};
const ALIAS = { firewall: 'proxy', sessions: 'session', intents: 'intent', mandates: 'mandate' };

/** The help block of one command, or null when there is none (index.js then prints the usage lines alone). */
export function helpBlock(cmd, usageLines) {
  const h = HELP[ALIAS[cmd] ?? cmd];
  if (!h) return null;
  const out = [];
  if (usageLines) out.push(usageLines, '');
  out.push(...h.what);
  if (h.options?.length) {
    const w = Math.min(34, Math.max(...h.options.map(([f]) => f.length)));
    out.push('', 'options:', ...h.options.map(([f, d]) => `  ${f.padEnd(w)}  ${d}`));
  }
  out.push('', 'exit codes (the same rule for every command: docs/EXIT_CODES.md):', ...(h.exit ?? STD).split(' · ').map((x) => `  ${x}`));
  out.push(`docs: ${docsUrl(h.docs)}`);
  return out.join('\n');
}
