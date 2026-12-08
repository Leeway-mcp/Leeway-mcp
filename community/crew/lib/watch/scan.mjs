// Batched chain reads for Wallet Watch: eth_getLogs with many watched addresses per filter, and native balances for
// many addresses per eth_call. The number of requests depends on how many addresses are watched and how many blocks
// passed, never on how many events happened (see callBudget and WATCH.md, "RPC cost").
import { RpcError } from './rpc.mjs';
import { INCOMING_TOPICS0, OWNER_TOPICS0 } from './topics.mjs';

const hex = (n) => '0x' + BigInt(n).toString(16);
export const padTopic = (a) => '0x' + String(a).toLowerCase().replace(/^0x/, '').padStart(64, '0');
const chunk = (xs, n) => { const out = []; for (let i = 0; i < xs.length; i += n) out.push(xs.slice(i, i + n)); return out; };

/** The two filters for one batch of addresses: owner/sender in topic1, recipient in topic2. */
export function filtersFor(addresses, { scope, contracts }) {
  const topics = addresses.map(padTopic);
  const address = scope === 'curated' ? contracts : undefined;
  return [
    { name: 'owner', ...(address && { address }), topics: [OWNER_TOPICS0, topics] },
    { name: 'incoming', ...(address && { address }), topics: [INCOMING_TOPICS0, null, topics] },
  ];
}

/**
 * Requests per poll for A watched addresses and a window of W blocks (new blocks + rescan):
 *   getLogs  = 2 x ceil(A / addressesPerFilter) x ceil(W / maxBlockRange)
 *   balances = ceil(A / balancesPerCall)   (only addresses with native outflow alerts on)
 *   + 1 eth_blockNumber
 * Enrichment for alerts (token metadata, spender code, the sender of a large outflow) is extra and bounded by the
 * alert caps.
 */
export function callBudget({ addresses, windowBlocks, addressesPerFilter, maxBlockRange, balancesPerCall, nativeAddresses = addresses }) {
  const batches = Math.ceil(addresses / addressesPerFilter);
  const ranges = Math.max(1, Math.ceil(windowBlocks / maxBlockRange));
  const getLogs = addresses ? 2 * batches * ranges : 0;
  const balances = nativeAddresses ? Math.ceil(nativeAddresses / balancesPerCall) : 0;
  return { getLogs, balances, blockNumber: 1, total: getLogs + balances + 1 };
}

/**
 * Reads every log of the two filters for `addresses` in [fromBlock, toBlock]. Address batches and block ranges are
 * chunked up front; a node that answers "too many results / range too large" gets the range halved, a node that
 * refuses the number of topic values gets the address batch halved. `tuning` ({maxBlockRange, addressesPerFilter})
 * remembers what the node accepted, so the next poll starts there.
 * @returns {Promise<{logs:object[], requests:number}>}
 */
export async function fetchLogs(rpc, { addresses, fromBlock, toBlock, scope = 'full', contracts = [], tuning, log = () => {} }) {
  const out = new Map();
  let requests = 0;
  const minRange = 1;

  async function run(filter, addrs, from, to) {
    const [f] = filtersFor(addrs, { scope, contracts }).filter((x) => x.name === filter);
    const params = { ...(f.address && { address: f.address }), topics: f.topics, fromBlock: hex(from), toBlock: hex(to) };
    try {
      requests++;
      let logs;
      if (tuning.headCheck !== false && typeof rpc.batch === 'function') {
        // eth_getLogs and eth_blockNumber in one batch reach the same node: a node whose head is behind toBlock (a
        // lagging log node behind a load balancer) would answer [] for blocks it does not have, so its answer is not
        // trusted and the poll is retried (L6). A node without batches falls back to plain calls.
        let pair = null;
        try { pair = await rpc.batch([{ method: 'eth_getLogs', params: [params] }, { method: 'eth_blockNumber', params: [] }]); } catch (e) {
          if (!(e instanceof RpcError) || e.kind !== 'malformed') throw e;
          tuning.headCheck = false;
          log('getLogs: the node refuses JSON-RPC batches, so the head check is off');
        }
        if (pair) {
          const nodeHead = Number(BigInt(pair[1]));
          if (Number.isFinite(nodeHead) && nodeHead < to) throw new RpcError('lagging', `the node answering eth_getLogs is at block ${nodeHead}, behind ${to}`);
          logs = pair[0];
        } else logs = await rpc.call('eth_getLogs', [params]);
      } else logs = await rpc.call('eth_getLogs', [params]);
      if (!Array.isArray(logs)) throw new RpcError('malformed', 'eth_getLogs answer is not a list');
      for (const l of logs) {
        if (!l || l.removed) continue;
        const key = `${String(l.transactionHash).toLowerCase()}:${Number(l.logIndex)}`;
        if (!out.has(key)) out.set(key, l);
      }
    } catch (e) {
      if (!(e instanceof RpcError)) throw e;
      if (e.kind === 'too_many_selectors' && addrs.length > 1) {
        tuning.addressesPerFilter = Math.max(1, Math.min(tuning.addressesPerFilter, Math.ceil(addrs.length / 2)));
        log(`getLogs: node refused ${addrs.length} topic values, batch -> ${tuning.addressesPerFilter}`);
        for (const part of chunk(addrs, Math.ceil(addrs.length / 2))) await run(filter, part, from, to);
        return;
      }
      if (e.kind === 'too_large' && to > from) {
        const span = to - from + 1;
        const half = Math.max(minRange, Math.floor(span / 2));
        tuning.maxBlockRange = Math.max(minRange, Math.min(tuning.maxBlockRange, half));
        log(`getLogs: node refused ${span} blocks, range -> ${tuning.maxBlockRange}`);
        await run(filter, addrs, from, from + half - 1);
        await run(filter, addrs, from + half, to);
        return;
      }
      if (e.kind === 'too_large' && addrs.length > 1) {
        for (const part of chunk(addrs, Math.ceil(addrs.length / 2))) await run(filter, part, from, to);
        return;
      }
      throw e;
    }
  }

  for (const addrs of chunk(addresses, tuning.addressesPerFilter)) {
    for (let from = fromBlock; from <= toBlock;) {
      const to = Math.min(toBlock, from + tuning.maxBlockRange - 1);
      await run('owner', addrs, from, to);
      await run('incoming', addrs, from, to);
      from = to + 1;
    }
  }
  const logs = [...out.values()].sort((a, b) => Number(a.blockNumber) - Number(b.blockNumber) || Number(a.logIndex) - Number(b.logIndex));
  return { logs, requests };
}

/* ---------- native balances ---------- */

// Deployless balance reader: an eth_call with no `to` runs this init code, which reads the 32-byte address words
// appended to it and returns BALANCE of each one. No contract has to exist on the chain.
//   0x00 PUSH1 0x24            i = 36 (code length of this prefix)
//   0x02 JUMPDEST              loop: if !(CODESIZE > i) goto end
//        DUP1 CODESIZE GT ISZERO PUSH1 0x1c JUMPI
//   0x0a PUSH1 32 DUP2 PUSH1 0 CODECOPY      mem[0..32) = code[i..i+32)
//        PUSH1 0 MLOAD BALANCE DUP2 MSTORE   mem[i..i+32) = balance(address word)
//        PUSH1 32 ADD PUSH1 0x02 JUMP        i += 32
//   0x1c JUMPDEST PUSH1 0x24 DUP1 CODESIZE SUB SWAP1 RETURN   return mem[36..CODESIZE)
// The returned bytes count as "deployed code" for the call, so one call stays under the 24,576-byte code size limit
// (at most 768 addresses); 500 per call is the default. Checked against eth_getBalance on Base and Robinhood Chain.
export const BALANCE_READER_PREFIX = '0x60245b80381115601c576020816000396000513181526020016002565b602480380390f3';

export const balanceReaderData = (addresses) => BALANCE_READER_PREFIX + addresses.map((a) => String(a).toLowerCase().replace(/^0x/, '').padStart(64, '0')).join('');

/**
 * Native balances of `addresses` at `block`: deployless reader first (one eth_call per `perCall` addresses), JSON-RPC
 * batches of eth_getBalance when a node refuses it.
 * @returns {Promise<Map<string, bigint>>}
 */
export async function readBalances(rpc, addresses, block, { perCall = 500, perBatch = 100, log = () => {} } = {}) {
  const out = new Map();
  const tag = hex(block);
  for (const part of chunk(addresses, perCall)) {
    let words = null;
    try {
      const r = await rpc.call('eth_call', [{ data: balanceReaderData(part) }, tag]);
      if (typeof r === 'string' && /^0x[0-9a-fA-F]*$/.test(r) && r.length === 2 + 64 * part.length) words = r.slice(2).match(/.{64}/g) || [];
      else log(`balances: reader answer has the wrong length, using eth_getBalance batches`);
    } catch (e) {
      if (!(e instanceof RpcError) || e.kind === 'rate_limit' || e.kind === 'network') throw e;
      log(`balances: reader refused (${e.kind}), using eth_getBalance batches`);
    }
    if (words) { part.forEach((a, i) => out.set(a, BigInt('0x' + words[i]))); continue; }
    for (const sub of chunk(part, perBatch)) {
      const res = await rpc.batch(sub.map((a) => ({ method: 'eth_getBalance', params: [a, tag] })));
      sub.forEach((a, i) => out.set(a, BigInt(res[i])));
    }
  }
  return out;
}
