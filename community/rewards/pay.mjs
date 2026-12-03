// Owner-run payout runner for ANY file in the shared payout schema (kind "rewards" or "contest").
//
//   node rewards/pay.mjs out/epoch-1/rewards.json                 dry run (default): checks + estimates, sends nothing
//   node rewards/pay.mjs out/epoch-1/rewards.json --from 0x…      dry run that also shows that wallet's balances
//   LEEWAY_TREASURY_KEY=0x… node rewards/pay.mjs <file> --send [--max-recipients N]
//   node rewards/pay.mjs <file> --send --key-file ./treasury.key [--rpc url]
//
// Safety model
// - The key is read from env LEEWAY_TREASURY_KEY or --key-file. It is never printed, logged or written.
// - --send re-verifies the manifest, checks the RPC chainId equals the file's chainId, checks the
//   treasury token balance covers what is left to pay, and asks the owner to type the first 8 chars
//   of the manifest.
// - One ERC-20 transfer per recipient, sequentially. Each tx is signed locally first, its hash and
//   nonce are appended to pay-journal.jsonl (next to the input file) BEFORE broadcast, then the
//   receipt result is appended. On restart: confirmed recipients are skipped; a pending tx is looked
//   up by hash; if it vanished it is re-sent with the SAME nonce, so at most one of the two can ever
//   be mined. A crash at any point never pays anyone twice.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import {
  createPublicClient, createWalletClient, http, defineChain, encodeFunctionData, keccak256, erc20Abi,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { manifestOf, validatePayout, parseArgs, isMain, lc, fmtUnits, isAddr } from './lib.mjs';

export const journalPath = (file) => path.join(path.dirname(path.resolve(file)), 'pay-journal.jsonl');

export function readJournal(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l, i) => {
    try { return JSON.parse(l); } catch { throw new Error(`pay journal line ${i + 1} is corrupt: ${file}`); }
  });
}
function appendJournal(file, entry) {
  const fd = fs.openSync(file, 'a');
  try { fs.writeSync(fd, JSON.stringify(entry) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}
/** Latest journal state per lowercase address. */
export function journalState(entries) {
  const st = new Map();
  for (const e of entries) st.set(lc(e.address), e);
  return st;
}

/** Live chain adapter built on viem. `account` is optional (dry run without a key). */
export function viemChain({ rpc, chainId, account = null }) {
  const chain = defineChain({ id: chainId, name: `chain-${chainId}`, nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } });
  const pub = createPublicClient({ chain, transport: http(rpc, { retryCount: 3 }) });
  const wallet = account ? createWalletClient({ account, chain, transport: http(rpc, { retryCount: 3 }) }) : null;
  const data = (to, amount) => encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [to, amount] });
  return {
    address: account?.address ?? null,
    chainId: () => pub.getChainId(),
    tokenBalance: (token, owner) => pub.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [owner] }),
    ethBalance: (owner) => pub.getBalance({ address: owner }),
    gasPrice: () => pub.getGasPrice(),
    estimateTransferGas: (token, from, to, amount) => pub.estimateGas({ account: from, to: token, data: data(to, amount) }),
    nonce: (owner, blockTag) => pub.getTransactionCount({ address: owner, blockTag }),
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

export function loadKey({ keyFile, env = process.env }) {
  let k = keyFile ? fs.readFileSync(keyFile, 'utf8').trim() : (env.LEEWAY_TREASURY_KEY || '').trim();
  if (!k) return null;
  if (!k.startsWith('0x')) k = '0x' + k;
  if (!/^0x[0-9a-fA-F]{64}$/.test(k)) throw new Error('treasury key is not a 32-byte hex private key (value not shown)');
  return k;
}

export function askLine(question) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((res) => rl.question(question, (a) => { rl.close(); res(a); }));
}

/**
 * Run a payout. Pure orchestration over an injected `chain` adapter, so tests use a fake.
 * @returns {Promise<{mode:string, ok:boolean, sent:number, skipped:number, remaining:number, lines:string[]}>}
 */
export async function runPay({ file, send = false, maxRecipients = Infinity, chain, confirm = askLine, log = console.log, now = () => new Date().toISOString(), gasBufferPct = 20n }) {
  const lines = []; const say = (s) => { lines.push(s); log(s); };
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
  const errs = validatePayout(doc);
  const manifestOk = manifestOf(doc) === doc.manifest;
  say(`${manifestOk ? '✓' : '✕'} manifest ${manifestOk ? 'verified' : 'MISMATCH'}: ${doc.manifest}`);
  if (errs.length) say(`✕ schema: ${errs.join('; ')}`);
  say(`  kind ${doc.kind}, id ${doc.id}, token ${doc.token}, chainId ${doc.chainId}`);
  say(`  recipients ${doc.recipients.length}, total ${fmtUnits(BigInt(doc.total), doc.decimals)} (${doc.total} wei)`);
  if (!manifestOk || errs.length) return { mode: send ? 'send' : 'dry-run', ok: false, sent: 0, skipped: 0, remaining: doc.recipients.length, lines };

  const jfile = journalPath(file);
  const journal = readJournal(jfile);
  const foreign = journal.find((e) => e.manifest && e.manifest !== doc.manifest);
  if (foreign) { say(`✕ ${jfile} belongs to another payout (manifest ${foreign.manifest.slice(0, 8)}…); move it away first`); return { mode: 'send', ok: false, sent: 0, skipped: 0, remaining: doc.recipients.length, lines }; }
  const st = journalState(journal);
  const want = new Map(doc.recipients.map((r) => [lc(r.address), r]));
  for (const [a, e] of st) {
    if (!want.has(a)) { say(`✕ journal has ${a}, who is not in this file`); return { mode: 'send', ok: false, sent: 0, skipped: 0, remaining: doc.recipients.length, lines }; }
    if (String(e.amount) !== String(want.get(a).amount)) { say(`✕ journal amount for ${a} differs from the file`); return { mode: 'send', ok: false, sent: 0, skipped: 0, remaining: doc.recipients.length, lines }; }
  }
  const rpcChain = Number(await chain.chainId());
  const chainOk = rpcChain === Number(doc.chainId);

  // A pending entry whose tx is already mined successfully counts as paid (balance already moved).
  // Dry run only looks; --send also records it in the journal.
  const recovered = new Map();
  if (chainOk) {
    for (const [a, e] of st) {
      if (e.status !== 'pending') continue;
      const rc = await chain.receipt(e.txHash);
      if (rc?.status === 'success') recovered.set(a, { ...e, status: 'confirmed', block: rc.blockNumber });
    }
  }
  const isDone = (r) => st.get(lc(r.address))?.status === 'confirmed' || recovered.has(lc(r.address));
  const done = doc.recipients.filter(isDone);
  const todo = doc.recipients.filter((r) => !isDone(r));
  const remainingWei = todo.reduce((s, r) => s + BigInt(r.amount), 0n);
  say(`  journal: ${done.length} already confirmed${recovered.size ? ` (${recovered.size} recovered from a pending tx)` : ''}, ${todo.length} to pay (${fmtUnits(remainingWei, doc.decimals)})`);
  say(`${chainOk ? '✓' : '✕'} RPC chainId ${rpcChain}${chainOk ? '' : ` != file chainId ${doc.chainId}`}`);

  const from = chain.address;
  let tokenBal = null;
  if (from) {
    tokenBal = await chain.tokenBalance(doc.token, from);
    const eth = await chain.ethBalance(from);
    say(`  treasury ${from}: ${fmtUnits(tokenBal, doc.decimals)} tokens, ${fmtUnits(eth, 18, 6)} ETH`);
  } else say('  treasury: unknown (pass --from 0x… or provide the key to see balances)');
  if (todo.length) {
    try {
      const est = await chain.estimateTransferGas(doc.token, from || doc.token, todo[0].address, BigInt(todo[0].amount));
      const price = await chain.gasPrice();
      const per = (est * (100n + gasBufferPct)) / 100n;
      say(`  gas: ~${est} per transfer, est. total ${fmtUnits(per * price * BigInt(todo.length), 18, 8)} ETH for ${todo.length} transfers at ${price} wei/gas (+${gasBufferPct}% buffer)`);
    } catch (e) { say(`  gas: estimate unavailable (${String(e.shortMessage || e.message).split('\n')[0]})`); }
  }

  if (!send) { say('dry run: nothing sent. Re-run with --send to pay.'); return { mode: 'dry-run', ok: chainOk, sent: 0, skipped: done.length, remaining: todo.length, lines }; }

  /* ---------- send mode gates ---------- */
  const fail = (m) => { say(`✕ ${m}`); return { mode: 'send', ok: false, sent: 0, skipped: done.length, remaining: todo.length, lines }; };
  if (!from) return fail('no treasury key: set LEEWAY_TREASURY_KEY or pass --key-file');
  if (!chainOk) return fail('chainId mismatch, refusing to send');
  if (manifestOf(JSON.parse(fs.readFileSync(file, 'utf8'))) !== doc.manifest) return fail('file changed on disk since it was loaded');
  if (tokenBal < remainingWei) return fail(`treasury balance ${fmtUnits(tokenBal, doc.decimals)} < remaining ${fmtUnits(remainingWei, doc.decimals)}`);
  if (!todo.length) { say('✓ everyone in this file is already paid'); return { mode: 'send', ok: true, sent: 0, skipped: done.length, remaining: 0, lines }; }
  const batch = Number.isFinite(maxRecipients) ? `the first ${Math.min(maxRecipients, todo.length)} of ${todo.length}` : `all ${todo.length}`;
  const typed = String(await confirm(`About to pay ${batch} remaining recipients from ${from}.\nType the first 8 characters of the manifest to confirm: `)).trim();
  if (typed !== doc.manifest.slice(0, 8)) return fail('confirmation did not match the manifest, nothing sent');

  let sent = 0; let skipped = done.length;
  const record = (r, extra) => appendJournal(jfile, { address: r.address, amount: r.amount, manifest: doc.manifest, ...extra, at: now() });
  for (const r of done) {
    const e = recovered.get(lc(r.address));
    if (e) { record(r, { txHash: e.txHash, nonce: e.nonce, status: 'confirmed', block: e.block }); say(`  ↺ ${r.address} already paid by ${e.txHash} (recovered)`); }
  }

  for (const r of todo) {
    if (sent >= maxRecipients) break;
    const amount = BigInt(r.amount);
    const prevEntry = st.get(lc(r.address));
    let reuseNonce = null;

    if (prevEntry?.status === 'pending') {
      // A tx was signed and maybe broadcast before a crash. Find out what happened to it.
      let rc = await chain.receipt(prevEntry.txHash);
      if (!rc && await chain.txKnown(prevEntry.txHash)) rc = await chain.waitReceipt(prevEntry.txHash);
      if (rc?.status === 'success') { record(r, { txHash: prevEntry.txHash, nonce: prevEntry.nonce, status: 'confirmed', block: rc.blockNumber }); say(`  ↺ ${r.address} already paid by ${prevEntry.txHash} (recovered)`); skipped++; continue; }
      if (rc?.status === 'reverted') { record(r, { txHash: prevEntry.txHash, nonce: prevEntry.nonce, status: 'failed', block: rc.blockNumber }); return { ...fail(`earlier tx ${prevEntry.txHash} to ${r.address} reverted; investigate before re-running`), sent }; }
      const latest = Number(await chain.nonce(from, 'latest'));
      if (latest > prevEntry.nonce) return { ...fail(`pending tx ${prevEntry.txHash} for ${r.address} is unknown but nonce ${prevEntry.nonce} is already used; check the treasury history by hand before re-running`), sent };
      reuseNonce = prevEntry.nonce; // same nonce: the old tx and the new one can never both be mined
    } else if (prevEntry?.status === 'failed') {
      return { ...fail(`journal shows a reverted transfer to ${r.address}; investigate, then remove that line deliberately to retry`), sent };
    }

    const nonce = reuseNonce ?? Number(await chain.nonce(from, 'pending'));
    const gasEst = await chain.estimateTransferGas(doc.token, from, r.address, amount);
    const gas = (gasEst * (100n + gasBufferPct)) / 100n;
    const { raw, hash } = await chain.signTransfer({ token: doc.token, to: r.address, amount, nonce, gas });
    record(r, { txHash: hash, nonce, status: 'pending' });
    try { await chain.sendRaw(raw); } catch (e) {
      const msg = String(e.shortMessage || e.message);
      if (!/already known|nonce too low|known transaction/i.test(msg)) throw e;
    }
    const rc = await chain.waitReceipt(hash);
    if (rc?.status !== 'success') { record(r, { txHash: hash, nonce, status: 'failed', block: rc?.blockNumber ?? null }); return { ...fail(`transfer to ${r.address} reverted (${hash}); stopping`), sent }; }
    record(r, { txHash: hash, nonce, status: 'confirmed', block: rc.blockNumber });
    sent++;
    say(`  ✓ ${r.address} ${fmtUnits(amount, doc.decimals)}  ${hash}`);
  }
  const left = todo.length - sent - (skipped - done.length);
  say(`done: sent ${sent}, skipped ${skipped} already paid, ${left} still to pay`);
  return { mode: 'send', ok: true, sent, skipped, remaining: left, lines };
}

if (isMain(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const file = args._[0];
  if (!file) { console.error('usage: node rewards/pay.mjs <payout.json> [--send] [--key-file f] [--from 0x…] [--rpc url] [--max-recipients N]'); process.exit(2); }
  try {
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    let rpc = args.rpc;
    if (!rpc) {
      try { rpc = JSON.parse(fs.readFileSync(new URL('./config.json', import.meta.url), 'utf8')).rpc; } catch { /* none */ }
    }
    if (!rpc) throw new Error('no RPC: pass --rpc');
    const key = loadKey({ keyFile: args['key-file'] });
    const account = key ? privateKeyToAccount(key) : null;
    let chain = viemChain({ rpc, chainId: Number(doc.chainId), account });
    if (!account && args.from) {
      if (!isAddr(args.from)) throw new Error('--from must be an address');
      chain = { ...chain, address: args.from };
    }
    const max = args['max-recipients'] ? Number(args['max-recipients']) : Infinity;
    if (!(max > 0)) throw new Error('--max-recipients must be a positive number');
    const r = await runPay({ file, send: !!args.send, maxRecipients: max, chain });
    process.exit(r.ok ? 0 : 1);
  } catch (e) {
    console.error(`✕ ${String(e.shortMessage || e.message).split('\n')[0]}`);
    process.exit(1);
  }
}
