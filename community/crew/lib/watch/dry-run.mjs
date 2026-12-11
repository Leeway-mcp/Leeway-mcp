#!/usr/bin/env node
// Wallet Watch dry run: polls the real chain for the given addresses and prints the alerts to the terminal instead of
// sending them to Telegram. In-memory store and state, nothing written to disk. For hands-on review.
//
//   node crew/lib/watch/dry-run.mjs --chain base --address 0xabc... [--address 0xdef...] [--polls 3] [--threshold 500]
//                                   [--interval <ms>] [--ops]
// Env: CREW_WATCH_RPC_<CHAIN> to use another RPC. GoPlus and price lookups are real (public, keyless).
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createWatchEngine } from './engine.mjs';
import { memoryStateStore } from './state.mjs';

function args(argv) {
  const out = { address: [] };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i].replace(/^--/, '');
    if (k === 'ops') { out.ops = true; continue; }
    const v = argv[++i];
    if (k === 'address') out.address.push(v); else out[k] = v;
  }
  return out;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const a = args(process.argv.slice(2));
  const chain = a.chain || 'base';
  if (!a.address.length) { console.error('usage: dry-run.mjs --chain base|robinhood --address 0x... [--polls 3] [--threshold 500]'); process.exit(1); }
  const threshold = a.threshold === undefined ? 500 : Number(a.threshold);
  const watches = a.address.map((address, i) => ({ watchId: `dry-${i}`, memberId: 'dry', chatId: 'terminal', address, chain, rules: { largeOutflowUsd: threshold } }));
  const recorded = new Set();
  const store = {
    listActiveWatches: async (k) => watches.filter((w) => w.chain === k),
    recordAlert: async (x) => { const key = [x.watchId, x.kind, x.chain, x.txHash, x.logIndex].join('|'); if (recorded.has(key)) return false; recorded.add(key); return true; },
    memberChat: async () => 'terminal',
  };
  const notifier = {
    send: async (chatId, text, buttons) => {
      const plain = text.replace(/<a href="([^"]+)">([^<]*)<\/a>/g, '$2: $1').replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
      console.log(`\n--- to ${chatId} ---\n${plain}${buttons?.length ? `\n[buttons] ${buttons.flat().map((b) => `${b.text}: ${b.url}`).join(' | ')}` : ''}`);
      return { ok: true };
    },
  };
  const engine = createWatchEngine({ store, notifier, opsChatId: a.ops ? 'ops (terminal)' : null, chains: [chain], stateStore: memoryStateStore(), log: (m) => console.error(m) });
  const polls = Number(a.polls || 3);
  const interval = Number(a.interval || engine.chains[chain].pollMs);
  for (let i = 0; i < polls; i++) {
    if (i) await new Promise((r) => setTimeout(r, interval));
    const res = await engine.pollOnce(chain);
    console.error(JSON.stringify({ poll: i + 1, ...res }));
  }
  console.error(JSON.stringify(engine.status()[chain]));
}
