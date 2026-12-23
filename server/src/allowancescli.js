// `leeway-mcp allowances`: the allowance watchdog (allowancewatch.js) bound to Leeway's chains, known tokens and spenders,
// denylist, screening lists and ledger. Read-only: it signs nothing and writes nothing (not even the owner state).
//
//   leeway-mcp allowances [--chain <name|id>[,...]] [--address 0x..] [--days 90] [--stale-days 60] [--token 0x..]...
//                         [--max-requests 200] [--json]
// Exit code: 3 when a row says REVOKE (critical or high), else 2 when an allowance could not be read live (RPC trouble),
// else 0; 2 also for a usage error (an unknown option or chain, a malformed value: no verdict either way, as for `scan`),
// 1 for a failure (no agent wallet, an unreadable address). A log window not covered in full is a warning
// (scanned.events_complete). docs/EXIT_CODES.md
import { CHAINS, rpc, X402_USDC } from './data.js';
import { TOKENS, pinnedRouter } from './onchain.js';
import { contractAllowEntries } from './contracts.js';
import { approvePins } from './approvalpins.js';
import { sanctionedEntry } from './sanctions.js';
import { policy, ledgerSnapshot } from './policy.js';
import { execution, agentAddress } from './wallet.js';
import { evaluateOwnerState, applyOwnerState } from './ownerstate.js';
import { printableText, terminalJson } from './teamlog.js';
import { watchAllowances, formatAllowanceReport, PERMIT2 } from './allowancewatch.js';

export const USAGE = 'usage: leeway-mcp allowances [--chain <name|id>[,...]] [--address 0x..] [--days 90] [--stale-days 60] [--token 0x..]... [--max-requests 200] [--json]';
// the x402 upto proxy (execute.js UPTO_PROXY): the Permit2 spender of every x402 "upto" payment Leeway signs
const UPTO_PROXY = '0x4020a4f3b7b90cca423b9fabcc0ce57c6c240002';
const lc = (s) => String(s ?? '').toLowerCase();
const ADDR = /^0x[0-9a-f]{40}$/;

/** The chain named by a name or a chain id, or null. */
export function chainByNameOrId(v) {
  const s = lc(String(v ?? '').trim());
  if (Object.hasOwn(CHAINS, s)) return s;
  if (/^\d+$/.test(s)) return Object.keys(CHAINS).find((k) => String(CHAINS[k].id) === s) ?? null;
  return null;
}

/** Candidate tokens, known spenders and pinned pairs for one chain. */
export function chainInputs(chain, { ledgerEntries = [], extraTokens = [] } = {}) {
  const tokens = [];
  for (const [symbol, [address, decimals]] of Object.entries(TOKENS[chain] ?? {})) tokens.push({ address: lc(address), symbol, decimals, source: 'curated' });
  if (X402_USDC[chain]) tokens.push({ address: X402_USDC[chain].address, symbol: 'USDC', decimals: X402_USDC[chain].decimals, source: 'x402' });
  for (const t of extraTokens) tokens.push({ address: lc(t), source: '--token' });
  // newest ledger entries first: past the watchdog's token cap, the oldest ones are dropped
  for (const e of [...ledgerEntries].reverse()) {
    if (e?.action?.chain !== chain) continue;
    for (const a of e.action.assets ?? []) if (ADDR.test(lc(a))) tokens.push({ address: lc(a), source: 'ledger' });
  }
  const spenders = [{ address: PERMIT2, label: 'Permit2', kinds: ['erc20'], source: 'pinned' }, { address: UPTO_PROXY, label: 'x402 upto proxy (pinned)', kinds: ['permit2'], source: 'pinned' }];
  if (pinnedRouter(chain)) spenders.push({ address: lc(pinnedRouter(chain)), label: 'KyberSwap router (pinned)', kinds: ['erc20'], source: 'pinned' });
  for (const e of contractAllowEntries.values()) if (e.chain === '*' || e.chain === chain) spenders.push({ address: e.address, label: 'LEEWAY_CONTRACT_ALLOWLIST', kinds: ['erc20', 'permit2'], source: 'allowlist' });
  const pairs = [];
  for (const p of approvePins) if (p.chain === '*' || p.chain === chain) {
    pairs.push({ kind: 'erc20', token: p.token, spender: p.spender, source: 'LEEWAY_APPROVE_ALLOW' });
    if (!spenders.some((s) => s.address === lc(p.spender))) spenders.push({ address: lc(p.spender), label: 'LEEWAY_APPROVE_ALLOW', kinds: [], source: 'pin' });
  }
  return { tokens, spenders, pairs };
}

export async function runAllowances(argv, { out = (s) => console.log(s), err = (s) => console.error(s) } = {}) {
  const opt = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 && argv[i + 1] != null && !argv[i + 1].startsWith('--') ? argv[i + 1] : null; };
  const opts = (name) => argv.flatMap((a, i) => (a === `--${name}` && argv[i + 1] ? argv[i + 1].split(',') : [])).map((x) => x.trim()).filter(Boolean);
  const json = argv.includes('--json');
  // a usage error (exit 2, with the usage), not a failure (exit 1)
  const usage = (msg) => Object.assign(new Error(msg), { usage: true });
  const num = (name, def, min, max) => { const v = opt(name); if (v == null) return def; const n = Number(v); if (!Number.isInteger(n) || n < min || n > max) throw usage(`--${name} must be a whole number from ${min} to ${max}`); return n; };
  try {
    const known = new Set(['chain', 'address', 'days', 'stale-days', 'token', 'max-requests', 'json']);
    for (const a of argv.slice(1)) if (a.startsWith('--') && !known.has(a.slice(2))) throw usage(`unknown option ${a}`);
    const names = opts('chain');
    const chains = names.length ? names.map((n) => chainByNameOrId(n) ?? (() => { throw usage(`unknown chain "${n}": use one of ${Object.keys(CHAINS).join(', ')} or its chain id`); })()) : execution.chains.length ? execution.chains : ['base-sepolia'];
    const address = opt('address');
    if (address != null && !ADDR.test(lc(address))) throw usage('--address must be a 0x address (40 hex digits)');
    const tokens = opts('token');
    for (const t of tokens) if (!ADDR.test(lc(t))) throw usage(`--token ${t} is not a 0x address`);
    const days = num('days', 90, 1, 3650), staleDays = num('stale-days', 60, 1, 3650), maxRequests = num('max-requests', 200, 1, 10000);

    // the denylist in force: the anchored owner state's (it may hold entries the environment dropped), read-only
    const notes = [];
    try { applyOwnerState(evaluateOwnerState(), { limits: true }); } catch (e) { notes.push(`owner state not read (${e.message}): the denylist comes from the environment and config file only`); }
    let ledger = [];
    try { const s = ledgerSnapshot({ readOnly: true }); if (s.ok) ledger = s.entries; else notes.push(`ledger not read (${s.error}): tokens the agent used are not added to the candidates`); } catch (e) { notes.push(`ledger not read (${e.message})`); }
    const listed = (a) => { const h = sanctionedEntry(a); return h ? { list: `${h.list}, ${h.list_date}`, kind: h.kind === 'malicious' ? 'malicious' : 'sanctions' } : null; };

    const reports = [];
    for (const chain of [...new Set(chains)]) {
      let owner = address ? lc(address) : null, agentWallet = !address;
      if (!owner) {
        try { owner = lc(await agentAddress(chain)); } catch (e) { throw new Error(`could not read the agent wallet address on ${chain} (${e.message}): pass --address 0x..`); }
        if (!ADDR.test(owner)) throw new Error('no agent wallet configured (LEEWAY_AGENT_KEY or `leeway-mcp init-wallet`): pass --address 0x.. to check another address');
      } else {
        try { agentWallet = lc(await agentAddress(chain)) === owner; } catch { agentWallet = false; }
      }
      const inputs = chainInputs(chain, { ledgerEntries: ledger, extraTokens: tokens });
      const r = await watchAllowances({ chain, chainId: CHAINS[chain].id, owner, rpc, days, staleDays, maxRequests, denylist: policy.denylist, listed, agentWallet, ...inputs });
      r.warnings.push(...notes);
      reports.push(r);
    }
    const code = reports.some((r) => r.summary.revoke > 0) ? 3 : reports.some((r) => !r.scanned.reads_complete) ? 2 : 0;
    if (json) out(terminalJson({ reports, exit_code: code }));
    else {
      out(printableText(reports.map(formatAllowanceReport).join('\n\n')));
      out(printableText('\nRead-only: nothing was signed. Each revoke runs through Leeway\'s policy gate when the agent calls it (simulation, limits, owner approval if the policy asks). docs/ALLOWANCES.md'));
    }
    return code;
  } catch (e) {
    err(printableText(e.usage ? `${e.message}\n${USAGE}` : e.message));
    return e.usage ? 2 : 1;
  }
}
