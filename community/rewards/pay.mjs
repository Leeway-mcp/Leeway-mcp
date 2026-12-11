// Owner-run payout runner for prize files in the shared payout schema (kind "contest", "quests", "bounty" or
// "security-round"). Holder epoch files (kind "rewards") are refused: Leeway pays nothing for holding (owner, 2026-12-05).
//
//   node rewards/pay.mjs out/epoch-1/rewards.json                        dry run (default): checks + estimates, sends nothing
//   node rewards/pay.mjs <file> --send --key-file ~/.leeway/treasury.key --expect-manifest <64hex> [--max-recipients N] [--max-total T]
//   node rewards/pay.mjs <file> --send --key-prompt --expect-manifest <64hex>       (key typed at a hidden prompt)
//
// Safety model: the file is untrusted input. Nothing about token, chain or decimals is taken from it.
// - Before any network call: token, chainId and decimals must equal the hard-coded $LEEWAY constants;
//   every recipient must be a valid address, unique, and not the treasury / zero / dEaD / token /
//   any config exclusion; the total must equal the configured pool of that epoch (rewards),
//   prizeWei x winners (contest) or the sum of the per-rank prizes configured in quests/config.json for
//   that season (quests: recipients in rank order, each paid its rank's prize), or the registry amounts of the listed
//   bounties in community/bounties/bounties.json (bounty: each recipient must be the awarded wallet AND the wallet the
//   winning GitHub account's Telegram user proved with a signature in the bot; a bounty already paid, or present in
//   another bounty journal, is refused), and stay under --max-total; --send needs --expect-manifest equal to
//   the manifest the owner obtained from `verify --recompute` (or the contest's draw verify).
// - On chain: chainId and the token's decimals() are re-checked; the signer must be config.treasury.
// - Double-pay protection does not depend on the input file's location:
//   * the journal lives at a fixed path, rewards/payouts/<kind>-<id>.jsonl; a journal for the same
//     kind+id with a different manifest is refused;
//   * --send holds an exclusive lock (journalDir/.pay.lock) for the whole run: two runs on one checkout cannot overlap;
//   * the token's Transfer(from = treasury) logs since the epoch end / draw / award block are scanned (logs are never
//     pruned). One transfer satisfies one payout only: transfers already recorded in ANY journal of the directory are
//     ignored; a matching transfer that no journal records stops the run until the owner checks it and passes
//     --accept-chain-match <tx>; a recipient paid a different amount makes the runner refuse.
//   * right before each transfer the scan and all journals are read again, and the treasury must have no pending
//     transaction (latest nonce == pending nonce): a payout running elsewhere stops this one.
//   * kind "bounty": the dry run and the confirmation list every recipient (bounty, issue, address, GitHub login + id);
//     bounties.json and awards.json must have no uncommitted changes, so the expected manifest can be rebuilt from git;
//     earlier (replaced) winners must not have received the bounty amount since the first award.
//   * kind "security-round" (Break Leeway Round 1, a ranked contest, community/bounty/): the manifest must be exactly the
//     top 3 of the final scoreboard, each paid the prize of its rank from the round program; the manifest, the program
//     and the scoreboard must all be signed by the owner key pinned in community/bounty/config.json (--owner-pubkey may only restate it),
//     on a dry run as on --send; recipients must not be excluded or maintainers. Scan from meta.awardedBlock.
// - Each tx is signed locally, its hash + nonce journaled BEFORE broadcast. A pending tx is looked up by
//   hash on restart; if it vanished it is re-sent with the SAME nonce, so at most one can be mined.
// - The key comes from --key-file, a hidden prompt (--key-prompt) or env LEEWAY_TREASURY_KEY. It is
//   never printed, logged or written.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {
  createPublicClient, createWalletClient, http, defineChain, encodeFunctionData, keccak256, erc20Abi, isAddress,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import {
  DEFAULT_REGISTRY as DEFAULT_BOUNTIES_REGISTRY, DEFAULT_AWARDS, DEFAULT_QUESTS_DATA, awardsOf, checkBountyPayout, loadQuestsUsers, loadRegistry,
  readAwards,
} from '../bounties/lib.mjs';
import {
  HERE, TRANSFER_TOPIC, manifestOf, validatePayout, parseArgs, isMain, lc, fmtUnits, isAddr, loadConfig,
  findEpoch, toUnits, rejectList, acquireLock,
} from './lib.mjs';
import { checkRound, loadRoundConfig, readSig, verifyRoundSignature, NOT_PINNED } from '../bounty/lib.mjs';
import { loadProgram } from '../bounties/security.mjs';
import { spawnSync } from 'node:child_process';

/** The only token this runner will ever move. Never read from the input file. */
export const EXPECTED = Object.freeze({ token: '0x5be29ba60b02e87e50c50b7a75b28cba204ab986', chainId: 4663, decimals: 18 });
const DEC = 18; // display decimals, hard-coded
export const DEFAULT_JOURNAL_DIR = path.join(HERE, 'payouts');
export const DEFAULT_QUESTS_CONFIG = path.join(HERE, '..', 'quests', 'config.json');

/**
 * Per-rank prizes for a quests season, read from quests/config.json (never from the payout file).
 * Returns [{ rank, wei }] for ranks 1..n, or throws with a reason.
 */
export function questsPrizes(questsConfig, seasonId, decimals = EXPECTED.decimals) {
  if (!questsConfig || !Array.isArray(questsConfig.seasons)) throw new Error('quests config not available (pass --quests-config)');
  const s = questsConfig.seasons.find((x) => String(x.id) === String(seasonId));
  if (!s) throw new Error(`season ${seasonId} is not in quests config`);
  const prizes = [...(s.prizes || [])].sort((a, b) => a.rank - b.rank);
  if (!prizes.length || prizes.some((p, i) => p.rank !== i + 1)) throw new Error(`quests config: season ${seasonId} prize ranks must be 1..n`);
  return prizes.map((p) => ({ rank: p.rank, wei: toUnits(p.tokens, decimals) }));
}
const loadQuestsConfigFile = (file = DEFAULT_QUESTS_CONFIG) => JSON.parse(fs.readFileSync(file, 'utf8'));

/**
 * What pay.mjs checks a kind "bounty" file against, all local and offline: the committed registry (amounts), the
 * committed public awards (community/bounties/awards.json) and the quests bot users (GitHub + wallet proofs).
 */
export function loadBountyContext({ registryFile = DEFAULT_BOUNTIES_REGISTRY, awardsFile = DEFAULT_AWARDS, questsDataDir = DEFAULT_QUESTS_DATA } = {}) {
  return {
    registry: loadRegistry(registryFile), awards: awardsOf(readAwards(awardsFile)), users: loadQuestsUsers(questsDataDir),
    registryFile: path.resolve(registryFile), awardsFile: path.resolve(awardsFile),
  };
}

/** { ok } when `file` is tracked by git and has no uncommitted change; else { ok:false, why }. */
export function gitClean(file) {
  const r = spawnSync('git', ['status', '--porcelain', '--', path.basename(file)], { cwd: path.dirname(path.resolve(file)), encoding: 'utf8' });
  if (r.error || r.status !== 0) return { ok: false, why: 'cannot check it with git (not a git checkout?)' };
  if (String(r.stdout).trim()) return { ok: false, why: 'has uncommitted changes' };
  const t = spawnSync('git', ['ls-files', '--error-unmatch', '--', path.basename(file)], { cwd: path.dirname(path.resolve(file)), encoding: 'utf8' });
  return t.status === 0 ? { ok: true } : { ok: false, why: 'is not committed' };
}

/** Map(lowercase tx hash -> journal file) of every pending/confirmed tx in the *.jsonl journals of `dir`, except ownFile. */
export function otherJournalTx(dir, ownFile) {
  const out = new Map();
  if (!fs.existsSync(dir)) return out;
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.jsonl')).sort()) {
    const full = path.join(dir, f);
    if (path.resolve(full) === path.resolve(ownFile)) continue;
    for (const e of readJournal(full)) if (e.txHash && (e.status === 'confirmed' || e.status === 'pending')) out.set(lc(e.txHash), f);
  }
  return out;
}

/** Bounty ids of this file that already appear (pending or confirmed) in ANOTHER bounty journal: a bounty is paid at most once. */
export function bountiesInOtherJournals(doc, dir, ownFile) {
  const ids = new Set(doc.recipients.map((r) => String(r.bounty)));
  const hits = [];
  if (!fs.existsSync(dir)) return hits;
  for (const f of fs.readdirSync(dir).filter((x) => /^bounty-.+\.jsonl$/.test(x)).sort()) {
    const full = path.join(dir, f);
    if (path.resolve(full) === path.resolve(ownFile)) continue;
    for (const e of readJournal(full)) {
      if (e.bounty && ids.has(String(e.bounty)) && (e.status === 'confirmed' || e.status === 'pending')) hits.push(`bounty ${e.bounty} is already ${e.status} in ${f} (${e.txHash})`);
    }
  }
  return hits;
}

export function journalPath(doc, dir = DEFAULT_JOURNAL_DIR) {
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(String(doc.id))) throw new Error(`payout id "${doc.id}" is not a safe file name`);
  return path.join(dir, `${doc.kind}-${doc.id}.jsonl`);
}
export function readJournal(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l, i) => {
    try { return JSON.parse(l); } catch { throw new Error(`pay journal line ${i + 1} is corrupt: ${file}`); }
  });
}
function appendJournal(file, entry) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(file, 'a');
  try { fs.writeSync(fd, JSON.stringify(entry) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
/** Latest journal state per lowercase address. */
export function journalState(entries) {
  const st = new Map();
  for (const e of entries) st.set(lc(e.address), e);
  return st;
}

/**
 * Checks that need no network. Returns a list of errors (empty = ok).
 * Uses EXPECTED + config only; the file's own token/chainId/decimals are what is being checked.
 */
export function staticChecks(doc, config, { send = false, expectManifest, maxTotal, expected = EXPECTED, questsConfig, bountyContext, roundContext, ownerPubkey = null } = {}) {
  const errs = [];
  if (lc(doc.token) !== expected.token) errs.push(`token ${doc.token} is not $LEEWAY ${expected.token}`);
  if (doc.chainId !== expected.chainId) errs.push(`chainId ${doc.chainId} is not ${expected.chainId}`);
  if (doc.decimals !== expected.decimals) errs.push(`decimals ${doc.decimals} is not ${expected.decimals}`);
  if (lc(config.token) !== expected.token || config.chainId !== expected.chainId || config.decimals !== expected.decimals) errs.push('config.json token/chainId/decimals do not match the built-in $LEEWAY constants');

  const reject = rejectList(config);
  doc.recipients.forEach((r, i) => {
    if (!isAddress(String(r.address), { strict: true })) errs.push(`recipient ${i}: ${r.address} is not a valid (checksummed) address`);
    else if (reject.has(lc(r.address))) errs.push(`recipient ${i}: ${r.address} must never be paid (${reject.get(lc(r.address))})`);
  });

  const total = BigInt(doc.total);
  if (doc.kind === 'rewards') {
    try {
      const pool = toUnits(findEpoch(config, doc.id).epoch.poolTokens, expected.decimals);
      if (total !== pool) errs.push(`total ${fmtUnits(total, DEC)} != configured pool ${fmtUnits(pool, DEC)} for epoch ${doc.id}`);
    } catch (e) { errs.push(e.message); }
  } else if (doc.kind === 'contest') {
    const pw = doc.meta?.prizeWei;
    if (!/^\d+$/.test(String(pw ?? ''))) errs.push('contest file has no meta.prizeWei');
    else {
      const winners = doc.recipients.length;
      if (doc.meta.winners !== undefined && Number(doc.meta.winners) !== winners) errs.push(`meta.winners ${doc.meta.winners} != ${winners} recipients`);
      if (total !== BigInt(pw) * BigInt(winners)) errs.push(`total ${fmtUnits(total, DEC)} != prizeWei x ${winners} winners`);
    }
  } else if (doc.kind === 'quests') {
    // Amounts come from quests/config.json for this season; the file only says who holds which rank.
    try {
      const qc = questsConfig === undefined ? loadQuestsConfigFile() : questsConfig;
      const prizes = questsPrizes(qc, doc.id, expected.decimals);
      const n = doc.recipients.length;
      const ranks = doc.meta?.ranks;
      if (n > prizes.length) errs.push(`${n} recipients but season ${doc.id} has only ${prizes.length} prizes`);
      if (!Array.isArray(ranks) || ranks.length !== n || ranks.some((r, i) => r !== i + 1)) errs.push(`meta.ranks must be [1..${n}] in order`);
      if (!Array.isArray(doc.meta?.prizesWei) || doc.meta.prizesWei.length !== n) errs.push('meta.prizesWei must list the prize of each rank');
      if (!Number.isInteger(doc.meta?.seasonEndBlock)) errs.push('quests file has no integer meta.seasonEndBlock');
      let want = 0n;
      doc.recipients.forEach((r, i) => {
        const p = prizes[i];
        if (!p) return;
        want += p.wei;
        if (r.rank !== undefined && r.rank !== i + 1) errs.push(`recipient ${i}: rank ${r.rank} out of order (expected ${i + 1})`);
        if (String(r.amount) !== p.wei.toString()) errs.push(`recipient ${i} (rank ${i + 1}): amount ${fmtUnits(BigInt(r.amount), DEC)} != configured prize ${fmtUnits(p.wei, DEC)}`);
        if (Array.isArray(doc.meta?.prizesWei) && String(doc.meta.prizesWei[i]) !== p.wei.toString()) errs.push(`meta.prizesWei[${i}] != configured prize for rank ${i + 1}`);
      });
      if (n <= prizes.length && total !== want) errs.push(`total ${fmtUnits(total, DEC)} != configured prizes for ranks 1..${n} (${fmtUnits(want, DEC)}) of season ${doc.id}`);
    } catch (e) { errs.push(e.message); }
  } else if (doc.kind === 'bounty') {
    // Amounts come from community/bounties/bounties.json; recipients from the owner's award + the bot's wallet/GitHub proofs.
    try {
      const ctx = bountyContext === undefined ? loadBountyContext() : bountyContext;
      errs.push(...checkBountyPayout(doc, ctx || {}));
    } catch (e) { errs.push(e.message); }
  } else if (doc.kind === 'security-round') {
    // Break Leeway Round 1 (community/bounty/lib.mjs): the top 3 of the final signed scoreboard, the signed prizes.
    try {
      const ctx = roundContext === undefined ? loadRoundContext() : roundContext;
      // the owner key: pinned in bounty/config.json, or --owner-pubkey; a round is never checked, let alone paid, without one.
      // The manifest must be exactly the top 3 of the final scoreboard, with the prizes of the program, both signed by that key.
      // --owner-pubkey may only restate the pinned key: a payout is never checked against a key of the caller's choice
      if (ownerPubkey && String(ownerPubkey).trim() !== ctx.cfg?.ownerPublicKey) errs.push('--owner-pubkey must equal the owner key pinned in community/bounty/config.json');
      const key = ctx.cfg?.ownerPublicKey || null;
      if (!key) errs.push(NOT_PINNED);
      else errs.push(...checkRound(doc, { prog: ctx.prog, cfg: ctx.cfg, ownerPubkey: key }));
      if (key) { const v = verifyRoundSignature(doc, ctx.sig ?? null, key); if (!v.ok) errs.push(`owner signature: ${v.why}${send ? '' : ' (a dry run needs the signed manifest too)'}`); }
    } catch (e) { errs.push(e.message); }
  }
  if (maxTotal !== undefined && maxTotal !== null) {
    const cap = toUnits(maxTotal, expected.decimals);
    if (total > cap) errs.push(`total ${fmtUnits(total, DEC)} exceeds --max-total ${fmtUnits(cap, DEC)}`);
  }
  if (send) {
    if (!expectManifest) errs.push('--send requires --expect-manifest <64 hex> (from verify --recompute, the contest draw verify, or for Break Leeway the manifest line of node bounty/round.mjs verify bounty/rounds/round-1.json)');
    else if (String(expectManifest).toLowerCase() !== doc.manifest) errs.push(`--expect-manifest ${String(expectManifest).slice(0, 12)}… does not match the file manifest ${doc.manifest.slice(0, 12)}…`);
  }
  return errs;
}

/** Block from which treasury transfers for this payout are scanned. */
export const payoutStartBlock = (doc) => (doc.kind === 'rewards' ? doc.meta?.epoch?.endBlock
  : doc.kind === 'quests' ? doc.meta?.seasonEndBlock
    : doc.kind === 'bounty' || doc.kind === 'security-round' ? doc.meta?.awardedBlock : doc.meta?.drawBlock ?? doc.meta?.endBlock);

/** Break Leeway round context: program.json (amounts), bounty/config.json (maintainers) and the manifest's .sig file. */
export function loadRoundContext({ file, programFile, configFile } = {}) {
  const cfg = loadRoundConfig(configFile);
  return { cfg, prog: loadProgram(programFile || cfg.programFile), sig: file ? readSig(file) : null };
}

/** Live chain adapter built on viem. `account` is optional (dry run without a key). */
export function viemChain({ rpc, chainId, account = null }) {
  const chain = defineChain({ id: chainId, name: `chain-${chainId}`, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  const pub = createPublicClient({ chain, transport: http(rpc, { retryCount: 3 }) });
  const wallet = account ? createWalletClient({ account, chain, transport: http(rpc, { retryCount: 3 }) }) : null;
  const data = (to, amount) => encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, amount] });
  const hex = (n) => '0x' + BigInt(n).toString(16);
  return {
    address: account?.address ?? null,
    chainId: () => pub.getChainId(),
    tokenDecimals: (token) => pub.readContract({ address: token, abi: erc20Abi, functionName: 'decimals' }),
    tokenBalance: (token, owner) => pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [owner] }),
    ethBalance: (owner) => pub.getBalance({ address: owner }),
    gasPrice: () => pub.getGasPrice(),
    estimateTransferGas: (token, from, to, amount) => pub.estimateGas({ account: from, to: token, data: data(to, amount) }),
    nonce: (owner, blockTag) => pub.getTransactionCount({ address: owner, blockTag }),
    /** All Transfer(from = owner) logs of `token` from `fromBlock` to head, in adaptive chunks. */
    async transfersFrom(token, owner, fromBlock) {
      const head = Number(await pub.getBlockNumber());
      const out = []; let s = Number(fromBlock); let chunk = 5_000_000;
      while (s <= head) {
        const e = Math.min(s + chunk - 1, head);
        let logs;
        try {
          logs = await pub.request({ method: 'eth_getLogs', params: [{ address: token, topics: [TRANSFER_TOPIC, '0x' + '0'.repeat(24) + lc(owner).slice(2)], fromBlock: hex(s), toBlock: hex(e) }] });
        } catch (err) { if (chunk > 1000) { chunk = Math.floor(chunk / 2); continue; } throw err; }
        for (const l of logs) if (!l.removed) out.push({ to: '0x' + lc(l.topics[2]).slice(26), value: BigInt(l.data), txHash: lc(l.transactionHash), block: Number(BigInt(l.blockNumber)) });
        s = e + 1;
      }
      return out;
    },
    async signTransfer({ token, to, amount, nonce, gas }) {
      const fees = await pub.estimateFeesPerGas();
      const req = { account, chain, to: token, data: data(to, amount), value: 0n, nonce, gas, maxFeePerGas: fees.maxFeePerGas * 2n, maxPriorityFeePerGas: fees.maxPriorityFeePerGas ?? 0n, type: 'eip1559' };
      const raw = await wallet.signTransaction(req);
      return { raw, hash: keccak256(raw) };
    },
    sendRaw: (raw) => pub.sendRawTransaction({ serializedTransaction: raw }),
    async receipt(hash) {
      try { const r = await pub.getTransactionReceipt({ hash }); return { status: r.status, blockNumber: Number(r.blockNumber) }; } catch { return null; }
    },
    async waitReceipt(hash, timeout = 180_000) {
      const r = await pub.waitForTransactionReceipt({ hash, timeout });
      return { status: r.status, blockNumber: Number(r.blockNumber) };
    },
    async txKnown(hash) { try { await pub.getTransaction({ hash }); return true; } catch { return false; } },
  };
}

/** Returns { key, warnings }. Never includes the key in any message. */
export function loadKey({ keyFile, env = process.env, platform = process.platform } = {}) {
  const warnings = [];
  let k;
  if (keyFile) {
    if (platform !== 'win32') {
      const mode = fs.statSync(keyFile).mode;
      if (mode & 0o077) warnings.push(`key file ${keyFile} is readable by other users (mode ${(mode & 0o777).toString(8)}); run chmod 600 on it`);
    }
    k = fs.readFileSync(keyFile, 'utf8').trim();
  } else k = (env.LEEWAY_TREASURY_KEY || '').trim();
  if (!k) return { key: null, warnings };
  if (!k.startsWith('0x')) k = '0x' + k;
  if (!/^0x[0-9a-fA-F]{64}$/.test(k)) throw new Error('treasury key is not a 32-byte hex private key (value not shown)');
  return { key: k, warnings };
}

export function askLine(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((res) => rl.question(question, (a) => { rl.close(); res(a); }));
}
/** Prompt without echoing what is typed. */
export function askHidden(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  let asked = false;
  rl._writeToOutput = (s) => { if (!asked) { process.stdout.write(s); asked = true; } };
  return new Promise((res) => rl.question(question, (a) => { rl.close(); process.stdout.write('\n'); res(a); }));
}

/**
 * Run a payout. Orchestration over an injected `chain` adapter, so tests use a fake.
 * @returns {Promise<{mode:string, ok:boolean, sent:number, skipped:number, remaining:number, lines:string[]}>}
 */
export async function runPay(opts) {
  if (!opts.send) return runPayUnlocked(opts);
  // One run at a time per journal directory, for the whole run (a crashed run's lock is taken over: its pid is gone).
  let release;
  try { release = acquireLock(path.join(opts.journalDir ?? DEFAULT_JOURNAL_DIR, '.pay.lock'), { staleMs: opts.lockStaleMs ?? 86_400_000 }); } catch (e) {
    const line = `✕ another pay run is active: ${e.message}`; (opts.log ?? console.log)(line);
    return { mode: 'send', ok: false, sent: 0, skipped: 0, remaining: 0, lines: [line] };
  }
  try { return await runPayUnlocked(opts); } finally { release(); }
}

async function runPayUnlocked({
  file, send = false, maxRecipients = Infinity, chain, config = loadConfig(), confirm = askLine, log = console.log,
  now = () => new Date().toISOString(), gasBufferPct = 20n, expectManifest, maxTotal, retryFailed = [], sinceBlock,
  journalDir = DEFAULT_JOURNAL_DIR, expected = EXPECTED, questsConfig, bountyContext, roundContext, ownerPubkey = null, acceptChainMatch = [], gitCheck = gitClean,
  retiredKindForTests = false,
}) {
  const lines = []; const say = (s) => { lines.push(s); log(s); };
  const mode = send ? 'send' : 'dry-run';
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  const result = (ok, extra = {}) => ({ mode, ok, sent: 0, skipped: 0, remaining: doc.recipients?.length ?? 0, lines, ...extra });
  const fail = (m, extra) => { say(`✕ ${m}`); return result(false, extra); };

  // No holder payouts (owner decision, 5 December 2026): a holder epoch file (kind "rewards") is never paid, dry run or
  // send. Only contest, quests, bounty and security-round files are payable. retiredKindForTests is an API-only switch
  // the runner's own tests use to exercise the journal and recovery code with old fixtures; the CLI never sets it.
  if (doc?.kind === 'rewards' && retiredKindForTests !== true) return fail('kind "rewards" (holder epochs) is retired: Leeway pays nothing for holding $LEEWAY. Only contest, quests, bounty and security-round prize files can be paid.');

  /* ---------- 1. offline checks: schema, manifest, constants, recipients, totals ---------- */
  const schemaErrs = validatePayout(doc);
  if (schemaErrs.length) return fail(`schema: ${schemaErrs.join('; ')}`);
  const manifestOk = manifestOf(doc) === doc.manifest;
  say(`${manifestOk ? '✓' : '✕'} manifest ${manifestOk ? 'verified' : 'MISMATCH'}: ${doc.manifest}`);
  if (!manifestOk) return result(false);
  say(`  kind ${doc.kind}, id ${doc.id}, recipients ${doc.recipients.length}, total ${fmtUnits(BigInt(doc.total), DEC)} LEEWAY (${doc.total} wei)`);
  let bctx = null, rctx = roundContext;
  if (doc.kind === 'bounty') { try { bctx = bountyContext === undefined ? loadBountyContext() : bountyContext; } catch (e) { return fail(e.message); } }
  if (doc.kind === 'security-round' && rctx === undefined) { try { rctx = loadRoundContext({ file }); } catch (e) { return fail(e.message); } }
  const errs = staticChecks(doc, config, { send, expectManifest, maxTotal, expected, questsConfig, bountyContext: bctx ?? bountyContext, roundContext: rctx, ownerPubkey });
  if (errs.length) { for (const e of errs) say(`✕ ${e}`); return result(false); }
  say(`✓ token, chainId, decimals, recipients and total match $LEEWAY and config${send ? '; manifest matches --expect-manifest' : ''}`);
  const recipientLines = [];
  if (bctx) {
    // The registry and awards must be committed: then anyone (and the owner, on another machine) can rebuild this manifest from git.
    for (const f of [bctx.registryFile, bctx.awardsFile].filter(Boolean)) {
      const g = gitCheck(f);
      if (!g.ok) return fail(`${path.basename(f)} ${g.why}; commit it first so the expected payout can be rebuilt from git`);
    }
    for (const r of doc.recipients) {
      const a = bctx.awards?.[r.bounty] || {}; const m = doc.meta.bounties.find((x) => x.id === r.bounty) || {};
      recipientLines.push(`  → bounty ${r.bounty} (issue #${m.issue}): ${r.address}  ${fmtUnits(BigInt(r.amount), DEC)} LEEWAY  to GitHub ${a.githubLogin ?? '?'} (id ${a.githubId ?? '?'})`);
    }
    for (const l of recipientLines) say(l);
  }
  if (doc.kind === 'security-round') {
    say(`  round ${doc.meta.round.id}: ${doc.meta.round.start} -> ${doc.meta.round.end}, owner signature verified for the ${ownerPubkey ? 'given' : 'pinned'} owner key`);
    for (const r of doc.recipients) say(`  -> #${r.rank} ${String(r.handle).padEnd(20)} ${r.points} pts  ${r.address}  ${fmtUnits(BigInt(r.amount), DEC)} LEEWAY`);
  }

  const jfile = journalPath(doc, journalDir);
  const journal = readJournal(jfile);
  const foreign = journal.find((e) => e.manifest !== doc.manifest);
  if (foreign) return fail(`journal ${jfile} already exists for ${doc.kind} ${doc.id} with a different manifest (${String(foreign.manifest).slice(0, 8)}…); refusing`);
  if (doc.kind === 'bounty') {
    const dup = bountiesInOtherJournals(doc, journalDir, jfile);
    if (dup.length) { for (const d of dup) say(`✕ ${d}`); return fail('a bounty in this file was already paid (or is being paid) by another payout file; refusing'); }
  }
  const st = journalState(journal);
  const want = new Map(doc.recipients.map((r) => [lc(r.address), r]));
  for (const [a, e] of st) {
    if (!want.has(a)) return fail(`journal has ${a}, who is not in this file`);
    if (String(e.amount) !== String(want.get(a).amount)) return fail(`journal amount for ${a} differs from the file`);
  }
  const retry = new Set(retryFailed.map(lc));

  /* ---------- 2. chain checks ---------- */
  const rpcChain = Number(await chain.chainId());
  if (rpcChain !== expected.chainId) return fail(`RPC chainId ${rpcChain} != ${expected.chainId}, refusing`);
  say(`✓ RPC chainId ${rpcChain}`);
  const onchainDec = Number(await chain.tokenDecimals(expected.token));
  if (onchainDec !== expected.decimals) return fail(`token decimals() on chain is ${onchainDec}, expected ${expected.decimals}`);

  const treasury = isAddr(config.treasury) ? lc(config.treasury) : null;
  if (!treasury) {
    if (send) return fail('config.treasury is not set; the owner must set it before paying');
    say('  treasury: config.treasury is still a placeholder (no balance or payment-history check)');
  }
  if (send) {
    if (!chain.address) return fail('no treasury key: use --key-file or --key-prompt');
    if (lc(chain.address) !== treasury) return fail(`signer ${chain.address} is not config.treasury ${config.treasury}`);
  }

  // Already paid on chain? Scan Transfer(from = treasury) since the payout's start block.
  const paidOnChain = new Map();
  const accepted = new Set(acceptChainMatch.map(lc));
  let scanFrom = null;
  if (treasury) {
    const base = payoutStartBlock(doc);
    const from = sinceBlock !== undefined ? Math.min(Number(sinceBlock), Number(base ?? Infinity)) : base;
    if (from === undefined || from === null || !Number.isFinite(Number(from))) {
      if (send) return fail('cannot tell from which block to scan treasury transfers (meta.epoch.endBlock / meta.drawBlock / meta.seasonEndBlock / meta.awardedBlock missing); pass --since-block');
      say('  payment history: unknown start block, not scanned');
    } else {
      scanFrom = Number(from);
      const all = await chain.transfersFrom(expected.token, treasury, scanFrom);
      // One transfer satisfies one payout only: transfers recorded by another journal belong to that payout.
      const elsewhere = otherJournalTx(journalDir, jfile);
      const ownTx = new Set(journal.map((e) => lc(e.txHash || '')));
      const transfers = all.filter((t) => !elsewhere.has(lc(t.txHash)));
      const conflicts = []; const unrecorded = [];
      for (const r of doc.recipients) {
        const to = transfers.filter((t) => t.to === lc(r.address));
        if (!to.length) continue;
        if (to.some((t) => t.value !== BigInt(r.amount))) { conflicts.push(`${r.address} received ${to.map((t) => fmtUnits(t.value, DEC)).join(' + ')} from the treasury since block ${from}, file says ${fmtUnits(BigInt(r.amount), DEC)}`); continue; }
        if (to.length > 1) say(`  ! ${r.address} received this exact amount ${to.length} times from the treasury (not recorded for any other payout)`);
        const known = to.find((t) => ownTx.has(lc(t.txHash)) || accepted.has(lc(t.txHash)));
        if (known) paidOnChain.set(lc(r.address), known);
        else unrecorded.push({ r, t: to[0] });
      }
      if (bctx) {
        // A replaced winner who was already paid this amount (journal lost) must never let the new winner be paid too.
        for (const r of doc.recipients) {
          for (const h of bctx.awards?.[r.bounty]?.history || []) {
            if (lc(h.wallet) === lc(r.address)) continue;
            const hit = transfers.find((t) => t.to === lc(h.wallet) && t.value === BigInt(r.amount));
            if (hit) conflicts.push(`bounty ${r.bounty}: earlier winner ${h.wallet} (${h.githubLogin}) already received ${fmtUnits(BigInt(r.amount), DEC)} from the treasury in ${hit.txHash}, not recorded by any journal`);
          }
        }
      }
      say(`  payment history: ${all.length} treasury transfers since block ${from} (${all.length - transfers.length} recorded for other payouts), ${paidOnChain.size} recipients already paid per this journal${accepted.size ? ' or --accept-chain-match' : ''}`);
      if (conflicts.length) { for (const c of conflicts.slice(0, 10)) say(`✕ ${c}`); return fail('treasury already sent different amounts to some recipients; resolve by hand'); }
      if (unrecorded.length) {
        for (const u of unrecorded.slice(0, 10)) say(`✕ ${u.r.address} already received exactly ${fmtUnits(BigInt(u.r.amount), DEC)} from the treasury in ${u.t.txHash} (block ${u.t.block}), and no journal records it`);
        return fail(`a matching treasury transfer is not recorded in any journal, so it may belong to another payout. Check each one; if it really paid THIS file, re-run with --accept-chain-match ${unrecorded.map((u) => u.t.txHash).join(',')}`);
      }
    }
  }

  // A pending entry whose tx is already mined successfully counts as paid.
  const recovered = new Map();
  for (const [a, e] of st) {
    if (e.status !== 'pending' || paidOnChain.has(a)) continue;
    const rc = await chain.receipt(e.txHash);
    if (rc?.status === 'success') recovered.set(a, { txHash: e.txHash, nonce: e.nonce, block: rc.blockNumber });
  }
  const isJournaled = (a) => st.get(a)?.status === 'confirmed';
  const isDone = (r) => { const a = lc(r.address); return isJournaled(a) || paidOnChain.has(a) || recovered.has(a); };
  const done = doc.recipients.filter(isDone);
  const todo = doc.recipients.filter((r) => !isDone(r));
  const remainingWei = todo.reduce((s, r) => s + BigInt(r.amount), 0n);
  say(`  ${done.length} already paid, ${todo.length} to pay (${fmtUnits(remainingWei, DEC)} LEEWAY); journal ${path.relative(process.cwd(), jfile) || jfile}`);

  let tokenBal = null;
  const balOwner = treasury || chain.address;
  if (balOwner) {
    tokenBal = BigInt(await chain.tokenBalance(expected.token, balOwner));
    const eth = await chain.ethBalance(balOwner);
    say(`  treasury ${balOwner}: ${fmtUnits(tokenBal, DEC)} LEEWAY, ${fmtUnits(BigInt(eth), 18, 6)} ETH`);
  }
  if (todo.length) {
    try {
      const est = await chain.estimateTransferGas(expected.token, balOwner || expected.token, todo[0].address, BigInt(todo[0].amount));
      const price = await chain.gasPrice();
      const per = (est * (100n + gasBufferPct)) / 100n;
      say(`  gas: ~${est} per transfer, est. total ${fmtUnits(per * price * BigInt(todo.length), 18, 8)} ETH for ${todo.length} transfers at ${price} wei/gas (+${gasBufferPct}% buffer)`);
    } catch (e) { say(`  gas: estimate unavailable (${String(e.shortMessage || e.message).split('\n')[0]})`); }
  }

  if (!send) { say('dry run: nothing sent. Re-run with --send --expect-manifest <manifest> to pay.'); return result(true, { skipped: done.length, remaining: todo.length }); }

  /* ---------- 3. send ---------- */
  if (manifestOf(JSON.parse(fs.readFileSync(file, 'utf8'))) !== doc.manifest) return fail('file changed on disk since it was loaded');
  if (tokenBal < remainingWei) return fail(`treasury balance ${fmtUnits(tokenBal, DEC)} < remaining ${fmtUnits(remainingWei, DEC)}`);

  const record = (r, extra) => appendJournal(jfile, { address: r.address, amount: r.amount, manifest: doc.manifest, ...(r.bounty !== undefined && { bounty: String(r.bounty) }), ...extra, at: now() });
  for (const r of done) {
    const a = lc(r.address);
    if (isJournaled(a)) continue;
    const e = recovered.get(a) || paidOnChain.get(a);
    record(r, { txHash: e.txHash, nonce: e.nonce ?? null, status: 'confirmed', block: e.block, source: recovered.has(a) ? 'journal-pending' : accepted.has(lc(e.txHash)) ? 'chain-accepted' : 'chain-scan' });
    say(`  ↺ ${r.address} already paid by ${e.txHash} (recovered)`);
  }
  if (!todo.length) { say('✓ everyone in this file is already paid'); return result(true, { skipped: done.length, remaining: 0 }); }

  const batch = Number.isFinite(maxRecipients) ? `the first ${Math.min(maxRecipients, todo.length)} of ${todo.length}` : `all ${todo.length}`;
  const typed = String(await confirm(`About to pay ${batch} remaining recipients from ${chain.address}.\n${recipientLines.length ? `${recipientLines.join('\n')}\n` : ''}Type the first 8 characters of the manifest to confirm: `)).trim();
  if (typed !== doc.manifest.slice(0, 8)) return fail('confirmation did not match the manifest, nothing sent');

  let sent = 0; let skipped = done.length;
  const stop = (m) => fail(m, { sent, skipped, remaining: todo.length - sent - (skipped - done.length) });
  const retryHint = (a) => `investigate, then re-run with --retry-failed ${a} to send it again`;
  /** Fresh view right before signing: a payout running elsewhere (another checkout or machine) must stop this one. */
  const preSend = async (r) => {
    if (doc.kind === 'bounty') { const dup = bountiesInOtherJournals({ recipients: [r] }, journalDir, jfile); if (dup.length) return `${dup[0]}; stopping`; }
    const elsewhereNow = otherJournalTx(journalDir, jfile);
    const ownNow = new Set(readJournal(jfile).map((e) => lc(e.txHash || '')));
    const fresh = (await chain.transfersFrom(expected.token, treasury, scanFrom)).filter((t) => t.to === lc(r.address) && !elsewhereNow.has(lc(t.txHash)) && !ownNow.has(lc(t.txHash)) && !accepted.has(lc(t.txHash)));
    if (fresh.length) return `a treasury transfer to ${r.address} appeared during this run (${fresh[0].txHash}); another payout may be running. Stopping`;
    const latest = Number(await chain.nonce(chain.address, 'latest')); const pending = Number(await chain.nonce(chain.address, 'pending'));
    if (pending !== latest) return `the treasury has ${pending - latest} pending transaction(s) this run did not send (latest nonce ${latest}, pending ${pending}); another payout may be running. Stopping`;
    return null;
  };

  for (const r of todo) {
    if (sent >= maxRecipients) break;
    const a = lc(r.address);
    const amount = BigInt(r.amount);
    const prevEntry = st.get(a);
    let reuseNonce = null;

    if (prevEntry?.status === 'pending') {
      // A tx was signed and maybe broadcast before a crash. Find out what happened to it.
      let rc = await chain.receipt(prevEntry.txHash);
      if (!rc && await chain.txKnown(prevEntry.txHash)) rc = await chain.waitReceipt(prevEntry.txHash);
      if (rc?.status === 'success') { record(r, { txHash: prevEntry.txHash, nonce: prevEntry.nonce, status: 'confirmed', block: rc.blockNumber }); say(`  ↺ ${r.address} already paid by ${prevEntry.txHash} (recovered)`); skipped++; continue; }
      if (rc?.status === 'reverted') {
        record(r, { txHash: prevEntry.txHash, nonce: prevEntry.nonce, status: 'failed', block: rc.blockNumber });
        if (!retry.has(a)) return stop(`earlier tx ${prevEntry.txHash} to ${r.address} reverted; ${retryHint(r.address)}`);
      } else {
        const latest = Number(await chain.nonce(chain.address, 'latest'));
        if (latest > prevEntry.nonce) return stop(`pending tx ${prevEntry.txHash} for ${r.address} is unknown but nonce ${prevEntry.nonce} is already used; check the treasury history by hand before re-running`);
        reuseNonce = prevEntry.nonce; // same nonce: the old tx and the new one can never both be mined
      }
    } else if (prevEntry?.status === 'failed' && !retry.has(a)) {
      return stop(`journal shows a reverted transfer to ${r.address}; ${retryHint(r.address)}`);
    }

    const busy = await preSend(r);
    if (busy) return stop(busy);
    const nonce = reuseNonce ?? Number(await chain.nonce(chain.address, 'pending'));
    const gasEst = await chain.estimateTransferGas(expected.token, chain.address, r.address, amount);
    const gas = (gasEst * (100n + gasBufferPct)) / 100n;
    const { raw, hash } = await chain.signTransfer({ token: expected.token, to: r.address, amount, nonce, gas });
    record(r, { txHash: hash, nonce, status: 'pending' });
    try { await chain.sendRaw(raw); } catch (e) {
      const msg = String(e.shortMessage || e.message);
      if (!/already known|nonce too low|known transaction/i.test(msg)) throw e;
    }
    const rc = await chain.waitReceipt(hash);
    if (rc?.status !== 'success') { record(r, { txHash: hash, nonce, status: 'failed', block: rc?.blockNumber ?? null }); return stop(`transfer to ${r.address} reverted (${hash}); ${retryHint(r.address)}`); }
    record(r, { txHash: hash, nonce, status: 'confirmed', block: rc.blockNumber });
    sent++;
    say(`  ✓ ${r.address} ${fmtUnits(amount, DEC)}  ${hash}`);
  }
  const left = todo.length - sent - (skipped - done.length);
  say(`done: sent ${sent}, skipped ${skipped} already paid, ${left} still to pay`);
  return result(true, { sent, skipped, remaining: left });
}

if (isMain(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const file = args._[0];
  if (!file) {
    console.error('usage: node rewards/pay.mjs <payout.json> [--send --expect-manifest <hex> (--key-file f | --key-prompt)] [--max-recipients N] [--max-total TOKENS] [--retry-failed 0x…[,0x…]] [--since-block N] [--config f] [--quests-config f] [--accept-chain-match 0xtx[,0xtx]] [--bounties-config f --bounties-awards f --quests-data dir] [--owner-pubkey <base64 SPKI> (security-round)] [--rpc url]');
    process.exit(2);
  }
  try {
    const config = loadConfig(args.config);
    const rpc = args.rpc || config.rpc;
    let key = null;
    if (args['key-prompt']) {
      ({ key } = loadKey({ env: { LEEWAY_TREASURY_KEY: await askHidden('Treasury private key (hidden): ') } }));
    } else {
      const k = loadKey({ keyFile: args['key-file'] });
      for (const w of k.warnings) console.error(`! ${w}`);
      key = k.key;
    }
    const account = key ? privateKeyToAccount(key) : null;
    key = null;
    const chain = viemChain({ rpc, chainId: EXPECTED.chainId, account });
    const max = args['max-recipients'] ? Number(args['max-recipients']) : Infinity;
    if (!(max > 0)) throw new Error('--max-recipients must be a positive number');
    const r = await runPay({
      file, send: !!args.send, maxRecipients: max, chain, config,
      expectManifest: typeof args['expect-manifest'] === 'string' ? args['expect-manifest'] : undefined,
      maxTotal: args['max-total'], sinceBlock: args['since-block'],
      ...(args['quests-config'] && { questsConfig: JSON.parse(fs.readFileSync(args['quests-config'], 'utf8')) }),
      acceptChainMatch: typeof args['accept-chain-match'] === 'string' ? args['accept-chain-match'].split(',') : [],
      ...((args['bounties-config'] || args['bounties-awards'] || args['quests-data']) && {
        bountyContext: loadBountyContext({
          ...(args['bounties-config'] && { registryFile: args['bounties-config'] }),
          ...(args['bounties-awards'] && { awardsFile: args['bounties-awards'] }),
          ...(args['quests-data'] && { questsDataDir: args['quests-data'] }),
        }),
      }),
      retryFailed: typeof args['retry-failed'] === 'string' ? args['retry-failed'].split(',') : [],
      ownerPubkey: typeof args['owner-pubkey'] === 'string' ? args['owner-pubkey'] : null,
    });
    // exitCode, not exit(): a hard exit while the RPC sockets close aborts Node on Windows (libuv assertion, exit 127)
    process.exitCode = r.ok ? 0 : 1;
  } catch (e) {
    const msg = String(e.shortMessage || e.message).split('\n')[0];
    console.error(`✕ ${msg}${/HTTP request failed|fetch failed|ECONNREFUSED|ENOTFOUND/i.test(msg) ? ' (the RPC did not answer: check the internet connection, or pass another --rpc <url>)' : ''}`);
    process.exitCode = 1;
  }
}
