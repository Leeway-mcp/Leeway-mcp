#!/usr/bin/env node
// Reconcile the agent alerts payment record after a restore (red team AP-3). Read-only: it never writes a file, never
// marks a transaction used and never extends a period. It prints what the owner has to look at.
//
//   node crew/scripts/reconcile-payments.mjs <data dir> [--other <data dir>] [--chain [--rpc <url>]]
//
//   <data dir>        the crew data directory in use (CREW_DATA_DIR: crew.db, alerts-billing/)
//   --other <dir>     another copy to compare with: the damaged or newer directory moved aside before a restore. Every
//                     payment it holds that the data dir does not is listed: made after the backup, so the restored
//                     record does not have it.
//   --chain           read each listed transaction again on Robinhood Chain (read-only: verify-burn with consume off)
//   --rpc <url>       the RPC for --chain (default CREW_RPC_URL, else the public Robinhood Chain RPC)
//
// CREW_LEDGER_KEY (from the service's crew.env, read inside the container) checks the ledger chain and the MAC of
// each used-tx record; without it, only the structure is checked. The output names Telegram user ids (needed for
// /alerts grant): keep it private and do not paste it anywhere public.
//
// What it reports, per directory: whether subscriptions.jsonl verifies; used transactions with no ledger entry (a crash
// between the two writes: the service repairs authentic ones itself at start, after reading the burn again on chain);
// ledger entries with no used-tx record; used-tx lines without a valid MAC. With --other: payments only the other copy
// has. The owner checks each on chain and gives the days back with /alerts grant <telegram id> <days>
// (docs/OPS-DEPLOY.md, "Crew backup and restore").
import { createHmac } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { RPC } from '../../burns/snapshot.mjs';
import { formatTokens, openUsedTxStore, verifyBurn } from '../../payments/verify-burn.mjs';
import { isMain } from '../../rewards/lib.mjs';
import { ledgerKeyOf, verifyLedger } from '../lib/alerts-billing.mjs';

function usage(msg) {
  if (msg) console.error(msg);
  console.error('usage: node crew/scripts/reconcile-payments.mjs <data dir> [--other <data dir>] [--chain [--rpc <url>]]');
  process.exit(2);
}

/** One directory's payment record: ledger entries by tx, used-tx records by tx, problems. */
export function readRecord(dataDir, key = null) {
  const dir = path.join(dataDir, 'alerts-billing');
  const subs = path.join(dir, 'subscriptions.jsonl');
  const usedFile = path.join(dir, 'used-txs.jsonl');
  const usedKey = key ? createHmac('sha256', key).update('leeway-used-tx-key-v1').digest() : null;
  const ledger = fs.existsSync(subs) ? verifyLedger(subs, key) : { ok: true, entries: 0, missing: true };
  const entries = [];
  if (fs.existsSync(subs)) for (const l of fs.readFileSync(subs, 'utf8').split('\n')) { if (!l.trim()) continue; try { entries.push(JSON.parse(l)); } catch { /* reported by verifyLedger */ } }
  const ledgerByTx = new Map(entries.filter((e) => e.tx).map((e) => [String(e.tx).toLowerCase(), e]));
  const used = openUsedTxStore(fs.existsSync(usedFile) ? usedFile : null, { key: usedKey });
  const usedByTx = new Map(used.all().map((u) => [u.tx, u]));
  return {
    dir: dataDir, ledger, entries, ledgerByTx, usedByTx,
    unledgered: [...usedByTx.values()].filter((u) => u.userId && !ledgerByTx.has(u.tx)),
    unused: [...ledgerByTx.values()].filter((e) => !usedByTx.has(String(e.tx).toLowerCase())),
    unauthentic: usedKey ? used.unauthentic() : [],
  };
}

/** Payments the other copy has that this one does not (by transaction). */
export function onlyIn(other, mine) {
  const out = new Map();
  for (const [tx, u] of other.usedByTx) if (!mine.usedByTx.has(tx) && !mine.ledgerByTx.has(tx)) out.set(tx, { tx, userId: u.userId, days: u.days, plan: u.plan, amount: u.amount, code: u.code, authentic: u.authentic, source: 'used-txs' });
  for (const [tx, e] of other.ledgerByTx) if (!mine.usedByTx.has(tx) && !mine.ledgerByTx.has(tx) && !out.has(tx)) out.set(tx, { tx, userId: e.userId, days: e.days, plan: e.plan, amount: e.amount, source: 'ledger' });
  return [...out.values()];
}

function show(label, rec) {
  console.log(`\n== ${label}: ${rec.dir}`);
  console.log(rec.ledger.missing ? '   subscriptions.jsonl: none yet' : rec.ledger.ok ? `   subscriptions.jsonl verifies (${rec.ledger.entries} entries)` : `   subscriptions.jsonl FAILS at line ${rec.ledger.badLine} (${rec.ledger.error})`);
  console.log(`   used transactions: ${rec.usedByTx.size}; with no ledger entry: ${rec.unledgered.length}; ledger entries with no used record: ${rec.unused.length}; used lines without a valid MAC: ${rec.unauthentic.length}`);
  for (const u of rec.unledgered) console.log(`   - used, not in the ledger: ${u.tx} user ${u.userId} ${u.days} days${u.authentic ? '' : ' (NO VALID MAC: never credit it)'}`);
  for (const e of rec.unused) console.log(`   - in the ledger, no used record: ${e.tx} user ${e.userId}`);
}

async function main() {
  const a = process.argv.slice(2);
  const opt = (k) => { const i = a.indexOf(k); return i >= 0 ? a[i + 1] : undefined; };
  const dataDir = a[0];
  if (!dataDir || dataDir.startsWith('--')) usage();
  if (!fs.existsSync(dataDir)) usage(`no such directory: ${dataDir}`);
  let key = null;
  try { key = ledgerKeyOf(process.env.CREW_LEDGER_KEY || null); } catch (e) { usage(e.message); }
  if (!key) console.log('CREW_LEDGER_KEY is not set: the ledger chain and the used-tx MACs are not checked (run this inside the container).');
  const mine = readRecord(dataDir, key);
  show('in use', mine);
  let todo = [...mine.unledgered.filter((u) => u.authentic)];
  if (opt('--other')) {
    const other = readRecord(opt('--other'), key);
    show('other copy', other);
    const extra = onlyIn(other, mine);
    console.log(`\n== payments only the other copy has (made after the backup): ${extra.length}`);
    for (const x of extra) console.log(`   - ${x.tx} user ${x.userId} ${x.days ?? '?'} days (${x.source}${x.authentic === false ? ', NO VALID MAC' : ''})`);
    todo = [...todo, ...extra.filter((x) => x.authentic !== false)];
  }
  if (a.includes('--chain') && todo.length) {
    const rpcUrl = opt('--rpc') || process.env.CREW_RPC_URL || RPC;
    console.log(`\n== on chain (read-only, ${todo.length} transaction(s))`);
    for (const x of todo) {
      let r;
      try { r = await verifyBurn({ tx: x.tx, minAmount: 1n, consume: false, maxAgeSec: 3650 * 86400, minConfirmations: 1, rpcUrl, rpcOptions: { timeoutMs: 15_000, retries429: 2 } }); } catch (e) { console.log(`   - ${x.tx}: chain unreadable (${String(e.message).slice(0, 80)})`); continue; }
      const same = r.ok && (!x.amount || r.amount.toString() === String(x.amount));
      console.log(`   - ${x.tx}: ${r.ok ? `burned ${formatTokens(r.amount)} $LEEWAY${same ? ', matches the record' : ', DOES NOT match the record'}` : `refused (${r.reason})`}${same ? `  -> /alerts grant ${x.userId} ${x.days}` : ''}`);
    }
  }
  console.log('\nNothing was changed. Give paid days back only for burns that match on chain: /alerts grant <telegram id> <days>.');
}

if (isMain(import.meta.url)) main().catch((e) => { console.error(e.message); process.exit(1); });
