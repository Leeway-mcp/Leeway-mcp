#!/usr/bin/env node
// Break Leeway rounds, owner CLI (docs/design/break-leeway-round.md, README.md here). Holds no key, sends nothing:
//   node bounty/round.mjs build  <awards.json> [--block N] [--out rounds/round-1.json]   manifest from the private input + program.json
//   node bounty/round.mjs verify <round.json> [--owner-pubkey <base64 SPKI>]              anyone; exit 2 = valid but unsigned check
//   node bounty/round.mjs sign   <round.json> --owner-key-file ~/.leeway-mcp/owner-key.json   passphrase from the terminal only
//   node bounty/round.mjs publish                                                            site/break-leeway/rounds.json
// Options: --config bounty/config.json --program ../bounties/program.json --rpc <url>
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { isMain, parseArgs, requireTreasury, loadConfig as loadRewardsConfig } from '../rewards/lib.mjs';
import { readJson } from '../contest/lib.mjs';
import { buildRound, loadRoundConfig, loadProgram, verifyRoundFile, signRound, unlockOwnerKeyFile, sigFileOf, buildRoundsListing, stableJson, writeFileAtomic, BHERE, DEFAULT_BCONFIG } from './lib.mjs';

const SITE_FILE = path.resolve(BHERE, '..', '..', 'site', 'break-leeway', 'rounds.json');
const JOURNALS = path.resolve(BHERE, '..', 'rewards', 'payouts');

async function headBlock(url) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] }), signal: AbortSignal.timeout(20_000) });
  const j = await r.json();
  if (j.error) throw new Error(`rpc eth_blockNumber: ${j.error.message}`);
  return Number(BigInt(j.result));
}

/** Reads a passphrase from the controlling terminal without echo. Refuses when stdin is not a TTY (no scripts, no agents). */
function promptPassphrase(question) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return Promise.reject(new Error('the owner passphrase can only be typed on a terminal'));
  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    const write = rl._writeToOutput; rl._writeToOutput = (s) => { if (/[\r\n]/.test(s)) write.call(rl, s); };
    process.stdout.write(question);
    rl.question('', (a) => { rl.close(); process.stdout.write('\n'); resolve(a); });
    rl.on('error', reject);
  });
}

/** Paid transfers of a round from the pay.mjs journal (public: address, tx, status). */
function paidFromJournal(id) {
  const f = path.join(JOURNALS, `security-round-${id}.jsonl`);
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((e) => e && e.status === 'confirmed').map((e) => ({ address: e.address, amount: e.amount, txHash: e.txHash, at: e.at }));
}

if (isMain(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  const [cmd, arg] = args._;
  const say = (s) => console.log(s);
  try {
    const cfg = loadRoundConfig(args.config || DEFAULT_BCONFIG);
    const prog = loadProgram(args.program || cfg.programFile);
    if (cmd === 'build') {
      if (!arg) throw new Error('usage: build <awards.json> [--block N] [--out file]');
      const input = readJson(path.resolve(arg));
      const awardedBlock = args.block !== undefined ? Number(args.block) : await headBlock(args.rpc || prog.rpc);
      const doc = buildRound({ input, prog, cfg, awardedBlock });
      const out = path.resolve(args.out || path.join(cfg.roundsDir, `${doc.id}.json`));
      if (fs.existsSync(out) && JSON.parse(fs.readFileSync(out, 'utf8')).manifest !== doc.manifest) throw new Error(`${out} exists with a different manifest; refusing to overwrite (delete it by hand if the round was not signed or paid)`);
      writeFileAtomic(out, stableJson(doc));
      say(`✓ ${doc.id}: ${doc.recipients.length} recipient(s), ${doc.total} wei, awardedBlock ${awardedBlock}`);
      for (const r of doc.recipients) say(`  ${r.handle.padEnd(20)} ${r.address} ${r.amount}  ${r.awards.map((a) => `${a.severity}:${a.advisory}`).join(' ')}`);
      say(`  file     ${out}\n  manifest ${doc.manifest}\nnext: review it, commit it, then: node bounty/round.mjs sign ${path.relative(process.cwd(), out)} --owner-key-file <owner-key.json>`);
    } else if (cmd === 'verify') {
      if (!arg) throw new Error('usage: verify <round.json> [--owner-pubkey <base64>]');
      let treasury = null;
      try { treasury = requireTreasury(loadRewardsConfig(cfg.rewardsConfig)); } catch { treasury = null; }
      const r = verifyRoundFile(path.resolve(arg), { prog, cfg, ownerPubkey: typeof args['owner-pubkey'] === 'string' ? args['owner-pubkey'] : null, treasury });
      for (const c of r.checks) say(`${c.ok === true ? '✓' : c.ok === false ? '✕' : '–'} ${c.name}${c.detail ? `  · ${c.detail}` : ''}`);
      say(r.ok ? (r.signed === null ? 'OK (UNSIGNED CHECK: pass --owner-pubkey to verify the owner signature)' : 'OK') : 'FAILED');
      process.exit(r.ok ? (r.signed === null ? 2 : 0) : 1);
    } else if (cmd === 'sign') {
      if (!arg || typeof args['owner-key-file'] !== 'string') throw new Error('usage: sign <round.json> --owner-key-file <owner-key.json>');
      const file = path.resolve(arg);
      const doc = readJson(file);
      const pre = verifyRoundFile(file, { prog, cfg });
      if (!pre.ok) throw new Error(`refusing to sign: ${pre.checks.filter((c) => c.ok === false).map((c) => c.name).join('; ')}`);
      const key = unlockOwnerKeyFile(path.resolve(args['owner-key-file']), await promptPassphrase('Owner passphrase (signs this round manifest): '));
      const sig = signRound(doc, key);
      writeFileAtomic(sigFileOf(file), stableJson(sig));
      say(`✓ signed ${doc.id} (manifest ${doc.manifest.slice(0, 16)}…) with owner key ${sig.publicKey.slice(0, 16)}… → ${sigFileOf(file)}\nCommit the manifest and its .sig together.`);
    } else if (cmd === 'publish') {
      const listing = buildRoundsListing(cfg.roundsDir, { generatedAt: new Date().toISOString(), journals: paidFromJournal });
      writeFileAtomic(SITE_FILE, stableJson(listing));
      say(`✓ ${listing.rounds.length} round(s) → ${SITE_FILE}`);
    } else {
      console.error('usage: node bounty/round.mjs build <awards.json> [--block N] [--out f] | verify <round.json> [--owner-pubkey k] | sign <round.json> --owner-key-file f | publish');
      process.exit(2);
    }
  } catch (e) {
    console.error(`✕ ${String(e.message).split('\n')[0]}`);
    process.exit(1);
  }
}
