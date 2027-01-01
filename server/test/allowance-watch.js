// Allowance watchdog (allowancewatch.js, `leeway-mcp allowances`). Fully offline: a scripted chain answers every RPC
// (eth_blockNumber, eth_getBlockByNumber, eth_getLogs with the limits public RPCs really have, eth_call for ERC-20 and
// Permit2 allowance(), eth_getCode), in process for the core and over a loopback HTTP JSON-RPC server for the CLI
// (LEEWAY_RPC_BASE_SEPOLIA). The RPC error texts are the ones public RPCs answered (recorded 2026-12-22).
// Everything runs in a scratch folder: HOME, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP, TMP and every LEEWAY_* path.
import { encodeAbiParameters, decodeFunctionData, keccak256, toBytes } from 'viem';
import { spawn } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-allow-watch-'));
for (const k of Object.keys(process.env)) if (k.startsWith('LEEWAY_')) delete process.env[k];
const SCRATCH = { HOME: path.join(dir, 'home'), USERPROFILE: path.join(dir, 'home'), APPDATA: path.join(dir, 'appdata'), LOCALAPPDATA: path.join(dir, 'local'), TEMP: path.join(dir, 'tmp'), TMP: path.join(dir, 'tmp') };
for (const d of new Set(Object.values(SCRATCH))) fs.mkdirSync(d, { recursive: true });
Object.assign(process.env, SCRATCH, {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'),
  LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'no-key.json'), LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '',
});

const W = await import('../src/allowancewatch.js');
const { PERMIT2, TOPICS, watchAllowances, classifyLogError, pairsFromLogs, erc20RevokeData, permit2RevokeData, isUnlimited, formatAllowanceReport, assess } = W;
const { isRevokeCall } = await import('../src/onchain.js');

/* ---------- the scripted chain ---------- */
const A = (c) => `0x${c.repeat(40)}`;
const OWNER = A('1');
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e'; // base-sepolia x402 USDC: a candidate token Leeway knows
const JUNK = A('7'); // a token only events name
const S_UNL = A('a'), S_DENY = A('d'), S_REV = A('e'), S_EOA = A('5'), S_BAD = A('b'), S_OLD = A('c'), S_P2 = A('6'), S_P2X = A('9'), S_LIM = A('8');
const MAX = 2n ** 256n - 1n, MAX160 = 2n ** 160n - 1n;
const NOW = Date.UTC(2026, 11, 22, 12); // 2026-12-22 12:00 UTC
const LATEST = 3_000_000, SPB = 2; // 2 s blocks: 90 days = 3,888,000 blocks, so the scan reaches block 0
// block times and Permit2 expirations are relative to `now`: the in-process checks pass the fixed NOW; the CLI (its own
// process, the real clock) gets a fixture built at the time it runs, so the test holds on any date
const tsOf = (n, now = NOW) => Math.floor(now / 1000) - (LATEST - n) * SPB;
const pad = (a) => `0x${'0'.repeat(24)}${a.slice(2)}`;
const word = (v) => BigInt(v).toString(16).padStart(64, '0');
const ERC20_ABI = [
  { type: 'function', name: 'allowance', inputs: [{ type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'decimals', inputs: [], outputs: [{ type: 'uint8' }] },
  { type: 'function', name: 'symbol', inputs: [], outputs: [{ type: 'string' }] },
];
const P2_ABI = [{ type: 'function', name: 'allowance', inputs: [{ type: 'address' }, { type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint160' }, { type: 'uint48' }, { type: 'uint48' }] }];

function chain({ now = NOW, maxRange = 20_000, needAddress = true, archiveBelow = null, failCall = new Set(), rateLimitFirst = 0, erc20 = {}, p2 = {}, logs = [], codes = {} } = {}) {
  const st = { calls: [], rateLimited: rateLimitFirst };
  const fail = (message, extra = {}) => { throw Object.assign(new Error(`RPC error: ${message}`), extra); };
  const rpc = async (_chain, method, params = []) => {
    st.calls.push(method);
    if (method === 'eth_blockNumber') return `0x${LATEST.toString(16)}`;
    if (method === 'eth_getBlockByNumber') { const n = Number(BigInt(params[0])); return { number: params[0], timestamp: `0x${tsOf(n, now).toString(16)}` }; }
    if (method === 'eth_getCode') return codes[params[0].toLowerCase()] ?? '0x6080604052';
    if (method === 'eth_getLogs') {
      const f = params[0], from = Number(BigInt(f.fromBlock)), to = Number(BigInt(f.toBlock));
      if (st.rateLimited > 0) { st.rateLimited--; fail('Too Many Requests', { status: 429 }); }
      // the texts public RPCs answered (base-rpc.publicnode.com, rpc.mainnet.chain.robinhood.com, ethereum-rpc.publicnode.com)
      if (needAddress && !f.address) fail('Please specify an address in your request or, to remove restrictions, order a dedicated full node here: https://www.allnodes.com/base/host', { code: -32701 });
      if (to - from + 1 > maxRange) fail(`exceed maximum block range: ${maxRange}`, { code: -32701 });
      if (archiveBelow != null && from < archiveBelow) fail('Archive requests require a personal token. Get one at: https://www.allnodes.com/publicnode', { code: -32602 });
      const addrs = f.address ? new Set(f.address.map((x) => x.toLowerCase())) : null;
      return logs.filter((l) => { const b = Number(BigInt(l.blockNumber)); return b >= from && b <= to && (!addrs || addrs.has(l.address)) && f.topics[0].includes(l.topics[0]) && l.topics[1] === f.topics[1]; });
    }
    if (method === 'eth_call') {
      const { to, data } = params[0];
      const t = to.toLowerCase();
      if (t === PERMIT2) {
        const { args } = decodeFunctionData({ abi: P2_ABI, data });
        const k = `${args[1].toLowerCase()}:${args[2].toLowerCase()}`;
        if (failCall.has(`p2:${k}`)) fail('internal error');
        const v = p2[k] ?? { amount: 0n, expiration: 0 };
        return `0x${word(v.amount)}${word(v.expiration)}${word(0)}`;
      }
      const { functionName, args } = decodeFunctionData({ abi: ERC20_ABI, data });
      if (functionName === 'decimals') return `0x${word(t === USDC ? 6 : 18)}`;
      if (functionName === 'symbol') return encodeAbiParameters([{ type: 'string' }], [t === USDC ? 'USDC' : 'JUNK\u001b[31m']);
      const k = `${t}:${args[1].toLowerCase()}`;
      if (failCall.has(k)) fail('internal error');
      return `0x${word(erc20[k] ?? 0n)}`;
    }
    fail(`method ${method} not scripted`);
  };
  return { rpc, st };
}
const ev20 = (token, spender, block) => ({ address: token, blockNumber: `0x${block.toString(16)}`, topics: [TOPICS.approval, pad(OWNER), pad(spender)], data: `0x${word(1)}` });
const evP2 = (token, spender, block, t0 = TOPICS.p2Approval) => ({ address: PERMIT2, blockNumber: `0x${block.toString(16)}`, topics: [t0, pad(OWNER), pad(token), pad(spender)], data: '0x' });
const evNft = (token, spender, block) => ({ address: token, blockNumber: `0x${block.toString(16)}`, topics: [TOPICS.approval, pad(OWNER), pad(spender), pad(A('0'))], data: '0x' });

const KNOWN_TOKENS = [{ address: USDC, symbol: 'USDC', decimals: 6, source: 'x402' }];
const KNOWN_SPENDERS = [{ address: PERMIT2, label: 'Permit2', kinds: ['erc20'] }, { address: '0x4020a4f3b7b90cca423b9fabcc0ce57c6c240002', label: 'x402 upto proxy (pinned)', kinds: ['permit2'] }, { address: S_LIM, label: 'LEEWAY_CONTRACT_ALLOWLIST', kinds: ['erc20', 'permit2'] }];
const nowS = Math.floor(NOW / 1000);
const p2At = (s) => ({
  [`${USDC}:${S_P2}`]: { amount: MAX160, expiration: s + 10 * 86_400 }, // live, unlimited, 10 days left
  [`${USDC}:${S_P2X}`]: { amount: 1_000_000n, expiration: s - 3600 }, // expired an hour ago
});
const FIXTURE = {
  erc20: {
    [`${USDC}:${S_UNL}`]: MAX, // unlimited to an unknown contract
    [`${USDC}:${S_DENY}`]: 5_000_000n, // 5 USDC to a denylisted spender
    [`${USDC}:${S_REV}`]: 0n, // approved, then revoked
    [`${JUNK}:${S_EOA}`]: 10n ** 18n, // to a wallet
    [`${USDC}:${S_BAD}`]: 1_000_000n, // to an address on the malicious list
    [`${USDC}:${S_OLD}`]: 2_000_000n, // approved long ago
    [`${USDC}:${PERMIT2}`]: MAX, // the usual Permit2 setup (found without any event: a known spender)
    [`${USDC}:${S_LIM}`]: 3_000_000n, // limited, to an allowlisted contract: OK
  },
  p2: p2At(nowS),
  logs: [
    ev20(USDC, S_UNL, LATEST - 100), ev20(USDC, S_DENY, LATEST - 200), ev20(USDC, S_REV, LATEST - 300), ev20(JUNK, S_EOA, LATEST - 50_000),
    ev20(USDC, S_BAD, LATEST - 400), ev20(USDC, S_LIM, LATEST - 900), ev20(USDC, S_OLD, LATEST - 3_000_000 + 10), evP2(USDC, S_P2, LATEST - 500), evP2(USDC, S_P2X, LATEST - 600, TOPICS.p2Permit),
    evNft(JUNK, A('f'), LATEST - 700), // an ERC-721 Approval (4 topics): not an ERC-20 allowance
    { ...evP2(USDC, A('3'), LATEST - 800), address: A('4') }, // a "Permit2" event from another contract: ignored
  ],
  codes: { [S_EOA]: '0x', [S_BAD]: '0x6080' },
};
const base = { chain: 'base-sepolia', chainId: 84532, owner: OWNER, now: NOW, tokens: KNOWN_TOKENS, spenders: KNOWN_SPENDERS, denylist: [S_DENY], listed: (a) => (a === S_BAD ? { list: 'Leeway malicious-address list, 2026-12-16', kind: 'malicious' } : null), sleep: async () => {} };
const row = (r, spender, kind = 'erc20') => r.allowances.find((x) => x.spender.address === spender && x.kind === kind);

/* ---------- 1. the full picture ---------- */
// public RPC behaviour: no address-less log queries (the scan switches to the candidate tokens), a 20,000 block range limit
const c1 = chain({ ...FIXTURE });
const r1 = await watchAllowances({ ...base, rpc: c1.rpc });
check('address-less log queries refused: the scan filters on the candidate tokens and Permit2, and says so', r1.scanned.log_filter === 'candidate tokens and Permit2 only' && r1.warnings.some((w) => /refuses log queries without an address/.test(w)), r1.warnings[0]);
check('with the address filter, an approval on a token that is not a candidate is not seen (documented limit)', !row(r1, S_EOA) && row(r1, S_UNL)?.severity === 'high');
check('range limit named by the RPC is used as the chunk size, scan reaches the window start, complete', r1.scanned.from_block === 0 && r1.scanned.complete && r1.scanned.log_requests <= 155 + 2, `${r1.scanned.log_requests} log requests`);

const c2 = chain({ ...FIXTURE, needAddress: false });
const r2 = await watchAllowances({ ...base, rpc: c2.rpc });
check('an RPC that allows address-less queries: every contract scanned', r2.scanned.log_filter === 'every contract' && r2.scanned.complete, r2.warnings.join(' | '));
const unl = row(r2, S_UNL);
check('unlimited approval to an unknown contract: HIGH, REVOKE, amount "unlimited"', unl?.severity === 'high' && unl.verdict === 'REVOKE' && unl.amount.unlimited && unl.amount.human === 'unlimited' && unl.flags[0].code === 'unlimited_unknown_spender', unl && `${unl.severity} ${unl.flags.map((f) => f.code)}`);
check('revoke for an ERC-20 row: revoke_allowance with chain/token/spender, approve(spender, 0) calldata', unl?.revoke.tool === 'revoke_allowance' && unl.revoke.args.token === USDC && unl.revoke.args.spender === S_UNL && unl.revoke.data === `0x095ea7b3${word(BigInt(S_UNL))}${word(0)}` && unl.revoke.to === USDC);
const den = row(r2, S_DENY);
check('denylisted spender: CRITICAL, first in the list, even for a limited amount', den?.severity === 'critical' && den.flags[0].code === 'denylisted' && den.spender.denylisted && ['critical'].includes(r2.allowances[0].severity) && den.amount.human === '5', den && `${den.severity} ${den.amount.human}`);
const bad = row(r2, S_BAD);
check('spender on the malicious-address list: CRITICAL with the list named', bad?.severity === 'critical' && bad.flags.some((f) => f.code === 'screening_list' && /malicious-address list/.test(f.text)));
check('revoked (allowance 0) is not shown, and counted', !row(r2, S_REV) && r2.summary.revoked_seen === 1);
const eoa = row(r2, S_EOA);
check('allowance to a wallet (no code): MEDIUM for a limited amount, token not known to Leeway', eoa?.severity === 'medium' && eoa.flags[0].code === 'spender_eoa' && eoa.spender.type === 'eoa' && eoa.token.known === false);
check('a token symbol read from the chain is printable ASCII only', eoa?.token.symbol === 'JUNK?[31m', eoa?.token.symbol);
const old = row(r2, S_OLD);
check('approval older than the stale age: LOW with the age', old?.severity === 'low' && old.flags.some((f) => f.code === 'stale' && /about 69 days ago/.test(f.text)) && old.last_approval.block === 10 && old.last_approval.date === '2026-10-14', old && `${old.flags.map((f) => f.text).join('; ')} · ${old.last_approval.date}`);
const p2gate = row(r2, PERMIT2);
check('unlimited to Permit2 found without any event (known spender): LOW (the usual setup), REVIEW', p2gate?.severity === 'low' && p2gate.verdict === 'REVIEW' && p2gate.flags.some((f) => f.code === 'unlimited_permit2') && p2gate.source === 'known' && p2gate.last_approval.block === null);
check('no approval event in a fully scanned 90-day window: older than that, so stale (60 days)', p2gate?.flags.some((f) => f.code === 'stale' && /no approval in the last 90 days/.test(f.text)));
const lim = row(r2, S_LIM);
check('limited allowance to an allowlisted contract: OK, no revoke line in the text', lim?.severity === 'none' && lim.verdict === 'OK' && lim.flags.length === 0);

/* ---------- 2. Permit2 ---------- */
const p2 = row(r2, S_P2, 'permit2');
check('Permit2 allowance (live, unlimited uint160, 10 days left): shown with its expiration, HIGH (unknown spender)', p2?.severity === 'high' && p2.amount.unlimited && p2.expiration === new Date((nowS + 10 * 86_400) * 1000).toISOString() && !p2.dormant, p2 && `${p2.severity} exp ${p2.expiration}`);
check('Permit2 revoke: send_transaction to Permit2 with approve(token, spender, 0, 0)', p2?.revoke.tool === 'send_transaction' && p2.revoke.args.to === PERMIT2 && p2.revoke.args.value === '0' && p2.revoke.data === `0x87517c45${word(BigInt(USDC))}${word(BigInt(S_P2))}${word(0)}${word(0)}`);
check('expired Permit2 allowance (Permit event): not shown, counted as expired', !row(r2, S_P2X, 'permit2') && r2.summary.permit2_expired === 1);
check('ERC-721 Approval (4 topics) and a Permit2-shaped event from another contract are ignored', !r2.allowances.some((x) => x.spender.address === A('f') || x.spender.address === A('3')));
const longP2 = assess({ kind: 'permit2', unlimited: false, spender: { address: S_LIM, label: 'x', type: 'contract' }, expiresInDays: 200 });
check('Permit2 allowance valid for months: LOW long_expiry', longP2.severity === 'low' && longP2.flags[0].code === 'long_expiry');
// dormant: the token's ERC-20 allowance to Permit2 is 0, so the Permit2 allowance moves nothing until it is granted again
const c3 = chain({ ...FIXTURE, needAddress: false, erc20: { ...FIXTURE.erc20, [`${USDC}:${PERMIT2}`]: 0n } });
const r3 = await watchAllowances({ ...base, rpc: c3.rpc });
check('Permit2 allowance without an ERC-20 allowance to Permit2: listed, marked dormant', /moves nothing/.test(row(r3, S_P2, 'permit2')?.dormant ?? '') && !row(r3, PERMIT2));

/* ---------- 3. RPC trouble: partial result with warnings ---------- */
// the node keeps logs only for the newest 1,000,000 blocks; one allowance() call fails
const c4 = chain({ ...FIXTURE, needAddress: false, archiveBelow: LATEST - 1_000_000, failCall: new Set([`${USDC}:${S_DENY}`]) });
const r4 = await watchAllowances({ ...base, rpc: c4.rpc });
check('archive limit: the scan stops there, events not complete, and says how far it got', !r4.scanned.events_complete && !r4.scanned.complete && r4.scanned.from_block >= LATEST - 1_000_000 && r4.warnings.some((w) => /log scan incomplete: the RPC keeps no older logs/.test(w)), r4.warnings.find((w) => /incomplete/.test(w)));
check('a failed allowance() read: listed as unreadable with a warning (reads_complete false), the other rows still there', !r4.scanned.reads_complete && r4.unreadable?.some((u) => u.spender === S_DENY && /internal error/.test(u.error)) && r4.warnings.some((w) => /could not be read/.test(w)) && row(r4, S_UNL)?.severity === 'high' && !row(r4, S_DENY));
check('the old approval outside what the node keeps is not seen (no event, no candidate)', !row(r4, S_OLD));
// rate limited twice, then fine: retried after a pause, nothing lost
let slept = 0;
const c5 = chain({ ...FIXTURE, needAddress: false, rateLimitFirst: 2 });
const r5 = await watchAllowances({ ...base, rpc: c5.rpc, sleep: async () => { slept++; } });
check('rate limit (HTTP 429): retried after a pause, scan complete', slept === 2 && r5.scanned.complete && row(r5, S_UNL));
// rate limited for good: partial, says so
const c6 = chain({ ...FIXTURE, needAddress: false, rateLimitFirst: 1e9 });
const r6 = await watchAllowances({ ...base, rpc: c6.rpc });
check('rate limited for good: no events, known pairs still read live, warning', !r6.scanned.events_complete && r6.scanned.reads_complete && r6.warnings.some((w) => /rate-limited/.test(w)) && row(r6, PERMIT2) && !row(r6, S_UNL));
// the chain head itself cannot be read: nothing scanned, nothing thrown
const dead = async () => { throw new Error('fetch failed'); };
const r7 = await watchAllowances({ ...base, rpc: dead });
check('RPC down: a report with warnings, not an exception', r7.summary.active === 0 && !r7.scanned.complete && r7.warnings.some((w) => /could not read the chain head/.test(w)) && r7.unreadable?.length > 0);
// request budget
const r8 = await watchAllowances({ ...base, rpc: chain({ ...FIXTURE, needAddress: false }).rpc, maxRequests: 3 });
check('request budget reached: INCOMPLETE with the reason', !r8.scanned.complete && r8.warnings.some((w) => /request budget/.test(w)), `${r8.scanned.log_requests} requests`);

// an RPC that fails every log range with something unexpected: three skipped ranges in a row end the scan
const odd = chain({ ...FIXTURE, needAddress: false });
let logCalls = 0;
const r9 = await watchAllowances({ ...base, rpc: (c, m, p) => (m === 'eth_getLogs' && ++logCalls ? Promise.reject(new Error('RPC error: something odd')) : odd.rpc(c, m, p)), minChunk: 1_000_000 });
check('three unexpected failures in a row: the scan stops instead of spending the whole budget', logCalls <= 6 && r9.warnings.some((w) => /failed three ranges in a row/.test(w)) && r9.scanned.reads_complete, `${logCalls} log calls`);
// a rate-limited allowance() read is asked again after a pause
let limitedOnce = true;
const rl = chain({ ...FIXTURE, needAddress: false });
const r10 = await watchAllowances({ ...base, rpc: (c, m, p) => { if (m === 'eth_call' && limitedOnce) { limitedOnce = false; return Promise.reject(Object.assign(new Error('rpc.example responded 429'), { status: 429 })); } return rl.rpc(c, m, p); } });
check('a rate-limited allowance() read is retried: nothing unreadable', !limitedOnce && r10.scanned.reads_complete && !r10.unreadable);

/* ---------- 4. pieces ---------- */
check('topics: ERC-20 Approval is the well-known hash; Permit2 Approval and Permit match their signatures', TOPICS.approval === '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925' && TOPICS.p2Approval === keccak256(toBytes('Approval(address,address,address,uint160,uint48)')) && TOPICS.p2Permit === keccak256(toBytes('Permit(address,address,address,uint160,uint48,uint48)')));
const E = (m, extra = {}) => classifyLogError(Object.assign(new Error(`RPC error: ${m}`), extra));
check('recorded RPC errors are classified (range limit with its number, address required, archive, rate limit)',
  E('exceed maximum block range: 50000').kind === 'range' && E('exceed maximum block range: 50000').limit === 50000
  && E('query spans 49996 blocks (144300794 to 144350789), but only 30000 are allowed for this request; narrow the block range, or add an address filter').limit === 30000
  && E('Please specify an address in your request or, to remove restrictions, order a dedicated full node here: https://www.allnodes.com/base/host').kind === 'address_required'
  && E('Archive requests require a personal token. Get one at: https://www.allnodes.com/publicnode').kind === 'archive'
  && classifyLogError(Object.assign(new Error('rpc.example responded 429'), { status: 429 })).kind === 'rate_limited'
  && E('query returned more than 10000 results').kind === 'range'
  && classifyLogError(Object.assign(new Error('ethereum-rpc.publicnode.com responded 403'), { status: 403 })).kind === 'archive');
check('unlimited: from 2^96-1 (the uint96 max UNI stores) up, so 2^160-1 minus what was spent still counts; not 10^27 or 0', isUnlimited(MAX) && isUnlimited(2n ** 96n - 1n) && isUnlimited(MAX160 - 10n ** 20n) && !isUnlimited(2n ** 96n - 2n) && !isUnlimited(10n ** 27n) && !isUnlimited(0n) && !isUnlimited(null));
check('both revoke calls are revoke-shaped: they grant nothing (onchain.js isRevokeCall)', isRevokeCall(erc20RevokeData(S_UNL)) && isRevokeCall(permit2RevokeData(USDC, S_P2)));
// what the strict contract-call rule of the signing gate makes of them (contracts.js): the ERC-20 revoke on a token
// Leeway knows passes on to the limits; the Permit2 revoke is a contract call to Permit2, so a human decides
const { contractCallCheck } = await import('../src/contracts.js');
const gateRpc = chain({ ...FIXTURE, needAddress: false }).rpc;
const g20 = await contractCallCheck('base-sepolia', USDC, erc20RevokeData(S_UNL), { from: OWNER, rpc: gateRpc });
const gP2 = await contractCallCheck('base-sepolia', PERMIT2, permit2RevokeData(USDC, S_P2), { from: OWNER, rpc: gateRpc });
check('signing gate: the ERC-20 revoke is a proven revoke (no human for the calldata), the Permit2 revoke needs a human', g20 === null && typeof gP2 === 'string' && /non-allowlisted/.test(gP2), String(gP2));
check('pairsFromLogs keeps the newest block per pair and ignores logs for another owner', (() => { const p = pairsFromLogs([ev20(USDC, S_UNL, 5), ev20(USDC, S_UNL, 9), { ...ev20(USDC, S_DENY, 7), topics: [TOPICS.approval, pad(A('2')), pad(S_DENY)] }], OWNER); return p.length === 1 && p[0].block === 9; })());
const text = formatAllowanceReport(r2);
if (process.env.ALLOWANCE_WATCH_PRINT === '1') console.log(`\n${text}\n`); // the sample in docs/ALLOWANCES.md
check('text report: severity first, the revoke command per non-OK row, warnings, no raw escape characters', /^CRITICAL/m.test(text) && text.includes(`revoke: revoke_allowance {"chain":"base-sepolia","token":"${USDC}","spender":"${S_UNL}"}`) && /revoke: send_transaction \{"chain":"base-sepolia","to":"0x000000000022d473030f116ddee9f6b43ac78ba3"/.test(text) && !text.includes('\u001b'));
const notMine = await watchAllowances({ ...base, rpc: chain({ ...FIXTURE, needAddress: false }).rpc, agentWallet: false });
check('another address (--address): each revoke says to send it from the owning wallet', notMine.allowances.filter((x) => x.verdict !== 'OK').every((x) => /not the agent wallet/.test(x.revoke.note ?? '')));
let threw = null;
try { await watchAllowances({ ...base, owner: 'nope', rpc: dead }); } catch (e) { threw = e.message; }
check('a bad owner address throws', /not an address/.test(threw ?? ''));

/* ---------- 5. the CLI over a loopback JSON-RPC server ---------- */
const CLI_NOW = Date.now(); // the CLI reads the real clock
const cli = chain({ ...FIXTURE, p2: p2At(Math.floor(CLI_NOW / 1000)), now: CLI_NOW });
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => { body += d; });
  req.on('end', async () => {
    const q = JSON.parse(body);
    let out;
    try { out = { jsonrpc: '2.0', id: q.id, result: await cli.rpc('base-sepolia', q.method, q.params) }; } catch (e) { out = { jsonrpc: '2.0', id: q.id, error: { code: e.code ?? -32000, message: e.message.replace(/^RPC error: /, '') } }; }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(out));
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const ENV = { ...process.env, LEEWAY_RPC_BASE_SEPOLIA: `http://127.0.0.1:${server.address().port}`, LEEWAY_DENYLIST: S_DENY };
const run = (args) => new Promise((resolve) => {
  const p = spawn(process.execPath, ['src/index.js', 'allowances', ...args], { env: ENV });
  let stdout = '', stderr = '';
  p.stdout.on('data', (d) => { stdout += d; }); p.stderr.on('data', (d) => { stderr += d; });
  p.on('close', (code) => resolve({ code, stdout, stderr }));
});
const j = await run(['--chain', '84532', '--address', OWNER, '--json']);
let parsed = null;
try { parsed = JSON.parse(j.stdout); } catch { /* checked below */ }
const rep = parsed?.reports?.[0];
check('CLI --json (chain by id 84532): exit 3 when a row says REVOKE, one report for base-sepolia', j.code === 3 && parsed?.exit_code === 3 && rep?.chain === 'base-sepolia' && rep.chain_id === 84532, `exit ${j.code} ${j.stderr.slice(0, 160)}`);
check('CLI: LEEWAY_DENYLIST spender CRITICAL, unknown unlimited HIGH, Permit2 row, revoked not shown', rep && row(rep, S_DENY)?.severity === 'critical' && row(rep, S_UNL)?.severity === 'high' && row(rep, S_P2, 'permit2') && !row(rep, S_REV) && rep.agent_wallet === false);
check('CLI: the Permit2 row expires 10 days from now, the one that expired an hour ago is not shown', row(rep, S_P2, 'permit2')?.expiration === new Date((Math.floor(CLI_NOW / 1000) + 10 * 86_400) * 1000).toISOString() && !row(rep, S_P2X, 'permit2') && rep?.summary?.permit2_expired === 1, rep && JSON.stringify(row(rep, S_P2, 'permit2')?.expiration));
const t = await run(['--chain', 'base-sepolia', '--address', OWNER]);
check('CLI text: CRITICAL row, revoke lines, read-only footer', t.code === 3 && /^CRITICAL/m.test(t.stdout) && /revoke: revoke_allowance/.test(t.stdout) && /Read-only: nothing was signed/.test(t.stdout) && /not the agent wallet/.test(t.stdout));
const u = await run(['--chain', 'base-sepolia', '--address', 'nope']);
check('CLI: a bad --address is a usage error (exit 2)', u.code === 2 && /--address must be a 0x address/.test(u.stderr) && /usage: leeway-mcp allowances/.test(u.stderr));
const nk = await run(['--chain', 'base-sepolia']);
check('CLI without an agent wallet and without --address: exit 1, says to pass --address', nk.code === 1 && /pass --address/.test(nk.stderr), nk.stderr.split('\n')[0]);
const uo = await run(['--chain', 'base-sepolia', '--address', OWNER, '--bogus']);
check('CLI: an unknown option is refused (exit 2)', uo.code === 2 && /unknown option --bogus/.test(uo.stderr));
server.close();
check('the CLI wrote nothing: no state folder in the scratch HOME', !fs.existsSync(path.join(SCRATCH.HOME, '.leeway-mcp')) && !fs.existsSync(path.join(dir, 'ledger.json')), fs.existsSync(path.join(SCRATCH.HOME, '.leeway-mcp')) ? fs.readdirSync(path.join(SCRATCH.HOME, '.leeway-mcp')).join(',') : '');

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} check(s) failed` : '\nall allowance watchdog checks passed');
process.exit(failed ? 1 : 0);
