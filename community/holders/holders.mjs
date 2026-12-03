#!/usr/bin/env node
// Leeway holder-gated chat: owner CLI (cron-able). Prints counts only, never who is in the chat.
//
//   node holders/holders.mjs recheck [--dry-run]   re-read the $LEEWAY balance of every invited/member holder (read-only
//                                                  RPC); warn when below the minimum, remove (ban + unban = kick without
//                                                  a ban) after graceHours; every change goes to the hash-chained log
//   node holders/holders.mjs status                counts
//   node holders/holders.mjs verify-log            check the hash chain of holders/data/events.jsonl
//
// Options: --config <file> --data-dir <dir> --rpc <url>
// Env: HOLDERS_BOT_TOKEN (or CONTEST_BOT_TOKEN), HOLDERS_CHAT_ID. The token is read from env only, never printed.
// Cron example (every 6 hours): 0 */6 * * * cd /srv/leeway/community && node holders/holders.mjs recheck >> holders/data/recheck.log 2>&1
import { isMain, parseArgs } from '../rewards/lib.mjs';
import { makeTelegram, verifyEvents } from '../contest/lib.mjs';
import { DEFAULT_HCONFIG, DEFAULT_HDATA, counts, loadHoldersConfig, makeBalanceReader, openHolderStore, runRecheck } from './lib.mjs';

if (isMain(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  try {
    const cfg = loadHoldersConfig(args.config || DEFAULT_HCONFIG);
    const store = openHolderStore(args['data-dir'] || DEFAULT_HDATA);
    if (cmd === 'status') {
      const c = counts(store.load().users);
      console.log(`proven ${c.proven} · members ${c.member} · invited ${c.invited} · in grace ${c.inGrace} · left ${c.left} · removed ${c.removed}`);
    } else if (cmd === 'verify-log') {
      const v = verifyEvents(store.files.events);
      console.log(v.ok ? `✓ events log intact: ${v.entries} entries, head ${v.head}` : `✕ events log broken at line ${v.badLine}: ${v.error}`);
      process.exit(v.ok ? 0 : 1);
    } else if (cmd === 'recheck') {
      const token = process.env.HOLDERS_BOT_TOKEN || process.env.CONTEST_BOT_TOKEN;
      if (!token) throw new Error('set HOLDERS_BOT_TOKEN (or CONTEST_BOT_TOKEN); the token is read from env only');
      const api = makeTelegram(token);
      const chain = makeBalanceReader({ rpcUrl: args.rpc || cfg.rpc, token: cfg.token, chainId: cfg.chainId });
      const r = await runRecheck({ cfg, store, chain, api, dryRun: !!args['dry-run'], log: (s) => console.error(`! ${s}`) });
      console.log(`${args['dry-run'] ? '[dry run] ' : ''}checked ${r.checked}: ok ${r.ok}, newly below ${r.warned}, in grace ${r.inGrace}, removed ${r.removed}, left ${r.left}, recovered ${r.recovered}, errors ${r.errors}`);
      process.exit(r.errors ? 1 : 0);
    } else {
      console.error('usage: node holders/holders.mjs recheck [--dry-run] | status | verify-log');
      process.exit(2);
    }
  } catch (e) {
    console.error(`✕ ${String(e.message).split('\n')[0]}`);
    process.exit(1);
  }
}
