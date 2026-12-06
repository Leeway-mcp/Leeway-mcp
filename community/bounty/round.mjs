#!/usr/bin/env node
// Break Leeway Round 1 (a ranked contest), owner CLI. Holds no key, sends nothing. Private inputs live in the gitignored
// data/; only owner-signed files reach rounds/ (program, redacted scoreboard, top-3 payout manifest).
//
//   node bounty/round.mjs status                                     where the round stands (draft, signed files, status label)
//   node bounty/round.mjs program build                              program.json (prizes set; dates once decided)
//                                                                    -> data/round-1-program.json
//   node bounty/round.mjs score add <id> --advisory <GHSA|ref> --handle @h --severity <critical|high|medium|low|info>
//                                   --reported-at <ISO UTC> [--status pending|valid|duplicate|out_of_scope|invalid] [--final]
//                                   [--quality-bonus] [--fixed] [--duplicate-of <id>] [--update]      triage, private
//   node bounty/round.mjs score disqualify @handle | score list      private
//   node bounty/round.mjs score board [--final] [--at <ISO UTC>]     redacted standings -> data/round-1-scoreboard.json
//   node bounty/round.mjs build [--block N]                          top 3 of the final signed scoreboard + data/round-1.wallets.json
//                                                                    -> data/round-1.json (the payout manifest)
//   node bounty/round.mjs sign <data/file.json> --owner-key-file f   verifies, signs (passphrase on the terminal), moves the pair
//                                                                    into rounds/  (`score sign` is the same command)
//   node bounty/round.mjs verify <rounds/file.json> [--owner-pubkey k]   anyone
//   node bounty/round.mjs publish                                    verified files -> site/break-leeway/round-1.json
//                                                                    (`score publish` is the same command)
// Options: --config bounty/config.json --rpc <url>
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { isMain, parseArgs } from '../rewards/lib.mjs';
import { readJson } from '../contest/lib.mjs';
import {
  BHERE, DEFAULT_BCONFIG, KIND, KIND_BOARD, KIND_PROGRAM, NOT_PINNED, boardFileOf, buildProgram, buildScoreboard, buildSiteRound, buildWinners, checkProgram, checkScoreboard, checkRound, hasWindow, programReplaceProblem,
  loadContest, loadProgram, loadRoundConfig, manifestOf, normHandle, normalizeFindings, programFileOf, readSigned, roundStatus, scoreFindings, sigFileOf, signDoc, stableJson, unlockOwnerKeyFile,
  verifyRoundFile, verifyRoundSignature, winnersFileOf, writeFileAtomic,
} from './lib.mjs';

const SITE_DIR = path.resolve(BHERE, '..', '..', 'site', 'break-leeway');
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
function paidFromJournal(id) {
  const f = path.join(JOURNALS, `${KIND}-${id}.jsonl`);
  if (!fs.existsSync(f)) return [];
  return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((e) => e && e.status === 'confirmed').map((e) => ({ address: e.address, amount: e.amount, txHash: e.txHash }));
}
const DEST = { [KIND_PROGRAM]: programFileOf, [KIND_BOARD]: boardFileOf, [KIND]: winnersFileOf };

if (isMain(import.meta.url)) {
  const args = parseArgs(process.argv.slice(2));
  let [cmd, sub, arg] = args._;
  if (cmd === 'score' && (sub === 'sign' || sub === 'publish')) { cmd = sub; sub = arg; }
  const say = (s) => console.log(s);
  try {
    const cfg = loadRoundConfig(args.config || DEFAULT_BCONFIG);
    const prog = loadProgram(cfg.programFile);
    const contest = loadContest(cfg.contestFile);
    const id = contest.round;
    const pinned = typeof args['owner-pubkey'] === 'string' ? args['owner-pubkey'] : cfg.ownerPublicKey;
    const findingsFile = path.join(cfg.dataDir, `${id}.findings.json`);
    const needKey = () => { if (!pinned) throw new Error(NOT_PINNED); return pinned; };
    const signedProgram = () => { const p = readSigned(programFileOf(cfg.roundsDir, id), { kind: KIND_PROGRAM, id, ownerPubkey: needKey() }); if (!p) throw new Error(`no signed program yet: run program build, then sign data/${id}-program.json`); return p; };
    const loadFindings = () => normalizeFindings(readJson(findingsFile, { findings: [], disqualified: [] }), { maintainers: cfg.maintainers });
    const out = (name, doc) => { const f = path.join(cfg.dataDir, name); writeFileAtomic(f, stableJson(doc)); return f; };

    if (cmd === 'status') {
      const program = pinned ? readSigned(programFileOf(cfg.roundsDir, id), { kind: KIND_PROGRAM, id, ownerPubkey: pinned }) : null;
      const board = pinned && program ? readSigned(boardFileOf(cfg.roundsDir, id), { kind: KIND_BOARD, id, ownerPubkey: pinned }) : null;
      const winners = pinned && program ? readSigned(winnersFileOf(cfg.roundsDir, id), { kind: KIND, id, ownerPubkey: pinned }) : null;
      say(`${id}: ${roundStatus({ program, winners }).label}`);
      say(`  owner key   ${pinned ? 'pinned' : 'NOT pinned (config.json ownerPublicKey)'}`);
      say(`  draft       dates ${contest.start ? `${contest.start} → ${contest.end}` : 'not set'} · prizes ${contest.prizes.first ? 'set' : 'not set'} · points ${Object.entries(contest.points).map(([k, v]) => `${k} ${v}`).join(', ')} · bonus +${contest.qualityBonusPct}%`);
      say(`  signed      program ${program ? 'yes' : 'no'} · scoreboard ${board ? `seq ${board.seq}${board.final ? ' (final)' : ''}, ${board.rows.length} hunter(s)` : 'no'} · winners ${winners ? 'yes' : 'no'}`);
    } else if (cmd === 'program' && sub === 'build') {
      const doc = buildProgram({ contest, cfg, prog });
      const f = out(`${id}-program.json`, doc);
      say(`✓ program of ${id}: ${hasWindow(doc) ? `${doc.start} → ${doc.end}` : 'no dates yet (the page keeps "dates announced at launch"; sign a dated program later)'}, prizes and points as in program.json\n  file ${f} (unsigned, gitignored)\nnext: node bounty/round.mjs sign ${path.relative(process.cwd(), f)} --owner-key-file <owner-key.json>`);
    } else if (cmd === 'score' && sub === 'add') {
      if (!arg) throw new Error('usage: score add <id> --advisory … --handle @h --severity … --reported-at <ISO> [--status …] [--final] [--quality-bonus] [--fixed] [--duplicate-of id] [--update]');
      const raw = readJson(findingsFile, { findings: [], disqualified: [] });
      const i = raw.findings.findIndex((f) => f.id === arg);
      if (i >= 0 && !args.update) throw new Error(`finding ${arg} exists: pass --update to change it`);
      const old = i >= 0 ? raw.findings[i] : {};
      const str = (k, d) => (typeof args[k] === 'string' ? args[k] : d);
      const flag = (k, d) => (args[k] === undefined ? d : args[k] !== 'false');
      const f = { id: arg, advisory: str('advisory', old.advisory), handle: normHandle(str('handle', old.handle)), severity: str('severity', old.severity), status: str('status', old.status ?? 'pending'), final: flag('final', old.final ?? false), qualityBonus: flag('quality-bonus', old.qualityBonus ?? false), reportedAt: str('reported-at', old.reportedAt), fixed: flag('fixed', old.fixed ?? false), ...((str('duplicate-of', old.duplicateOf)) && { duplicateOf: str('duplicate-of', old.duplicateOf) }) };
      if (i >= 0) raw.findings[i] = f; else raw.findings.push(f);
      normalizeFindings(raw, { maintainers: cfg.maintainers });
      writeFileAtomic(findingsFile, stableJson(raw));
      say(`✓ finding ${arg}: ${f.handle} ${f.severity} ${f.status}${f.final ? ' (final)' : ''}${f.qualityBonus ? ' +bonus' : ''}${f.fixed ? ' fixed' : ''} → ${findingsFile} (private)`);
    } else if (cmd === 'score' && sub === 'disqualify') {
      if (!arg) throw new Error('usage: score disqualify @handle');
      const raw = readJson(findingsFile, { findings: [], disqualified: [] });
      raw.disqualified = [...new Set([...(raw.disqualified || []), normHandle(arg)])];
      normalizeFindings(raw, { maintainers: cfg.maintainers });
      writeFileAtomic(findingsFile, stableJson(raw));
      say(`✓ ${normHandle(arg)} is disqualified: left out of the next scoreboard (keep the reason in the private triage notes)`);
    } else if (cmd === 'score' && sub === 'list') {
      const program = signedProgram(); const fd = loadFindings();
      for (const f of fd.findings) say(`  ${f.id.padEnd(22)} ${f.handle.padEnd(20)} ${f.severity.padEnd(8)} ${f.status.padEnd(12)} ${f.final ? 'final' : 'open '} ${f.fixed ? 'fixed  ' : 'pending'} ${f.reportedAt} ${f.advisory}`);
      for (const r of scoreFindings(fd, program)) say(`#${r.rank} ${r.handle.padEnd(20)} ${String(r.points).padStart(5)} pts`);
      if (fd.disqualified.length) say(`disqualified: ${fd.disqualified.join(', ')}`);
    } else if (cmd === 'score' && sub === 'board') {
      const program = signedProgram();
      const prev = readSigned(boardFileOf(cfg.roundsDir, id), { kind: KIND_BOARD, id, ownerPubkey: needKey() });
      const doc = buildScoreboard({ findingsDoc: loadFindings(), program, updatedAt: typeof args.at === 'string' ? args.at : new Date(Math.floor(Date.now() / 1000) * 1000).toISOString().replace('.000Z', 'Z'), final: Boolean(args.final), prev });
      const f = out(`${id}-scoreboard.json`, doc);
      say(`✓ scoreboard seq ${doc.seq}${doc.final ? ' (FINAL)' : ''}: ${doc.rows.length} hunter(s); no titles, components or details in it`);
      for (const r of doc.rows) say(`  #${r.rank} ${r.handle.padEnd(20)} ${String(r.points).padStart(5)} pts  fixed ${r.fixed} pending ${r.pending}`);
      say(`  file ${f} (unsigned, gitignored)\nnext: node bounty/round.mjs score sign ${path.relative(process.cwd(), f)} --owner-key-file <owner-key.json>`);
    } else if (cmd === 'build') {
      const program = signedProgram();
      const board = readSigned(boardFileOf(cfg.roundsDir, id), { kind: KIND_BOARD, id, ownerPubkey: needKey() });
      if (!board) throw new Error('no signed scoreboard yet');
      const wallets = readJson(path.join(cfg.dataDir, `${id}.wallets.json`), {});
      const awardedBlock = args.block !== undefined ? Number(args.block) : await headBlock(args.rpc || prog.rpc);
      const doc = buildWinners({ program, board, wallets, prog, cfg, awardedBlock });
      const f = out(`${id}.json`, doc);
      say(`✓ ${id}: top ${doc.recipients.length} of the final scoreboard, ${doc.total} wei, awardedBlock ${awardedBlock}`);
      for (const r of doc.recipients) say(`  #${r.rank} ${r.handle.padEnd(20)} ${r.points} pts  ${r.address}  ${r.amount}`);
      say(`  file ${f} (unsigned, gitignored)\n  manifest ${doc.manifest}\nnext: node bounty/round.mjs sign ${path.relative(process.cwd(), f)} --owner-key-file <owner-key.json>`);
    } else if (cmd === 'sign') {
      if (!sub || typeof args['owner-key-file'] !== 'string') throw new Error('usage: sign <data/file.json> --owner-key-file <owner-key.json>');
      if (!cfg.ownerPublicKey) throw new Error(NOT_PINNED);
      const file = path.resolve(sub);
      const doc = readJson(file);
      if (!DEST[doc?.kind]) throw new Error(`${sub} is not a program, a scoreboard or a payout manifest`);
      if (manifestOf(doc) !== doc.manifest) throw new Error('the manifest does not match the content: rebuild the file');
      const errs = doc.kind === KIND_PROGRAM ? checkProgram(doc) : doc.kind === KIND_BOARD ? checkScoreboard(doc, signedProgram()) : checkRound(doc, { prog, cfg });
      if (errs.length) throw new Error(`refusing to sign: ${errs.join('; ')}`);
      const dest = DEST[doc.kind](cfg.roundsDir, doc.id);
      if (fs.existsSync(dest) && doc.kind === KIND && readJson(dest).manifest !== doc.manifest) throw new Error(`${dest} is already signed with other content; a signed payout manifest is never replaced`);
      if (fs.existsSync(dest) && doc.kind === KIND_PROGRAM) { const why = programReplaceProblem(signedProgram(), doc); if (why) throw new Error(`refusing to sign: ${why}`); }
      if (doc.kind === KIND_BOARD && fs.existsSync(dest)) { const cur = readJson(dest); if (cur.final || doc.seq !== cur.seq + 1 || doc.prevManifest !== cur.manifest) throw new Error('this scoreboard does not follow the committed one (final, or built from an older version): build it again'); }
      const key = unlockOwnerKeyFile(path.resolve(args['owner-key-file']), await promptPassphrase(`Owner passphrase (signs the ${doc.kind} of ${doc.id}): `));
      const sig = signDoc(doc, key);
      if (!verifyRoundSignature(doc, sig, cfg.ownerPublicKey).ok) throw new Error('this owner key is not the one pinned in config.json (ownerPublicKey); nothing written');
      writeFileAtomic(dest, stableJson(doc));
      writeFileAtomic(sigFileOf(dest), stableJson(sig));
      if (path.resolve(file) !== path.resolve(dest)) { try { fs.unlinkSync(file); } catch { /* keep the copy */ } }
      say(`✓ signed ${doc.kind} of ${doc.id} with the pinned owner key → ${dest} + .sig\nCommit both, then: node bounty/round.mjs publish`);
    } else if (cmd === 'verify') {
      if (!sub) throw new Error('usage: verify <file.json> [--owner-pubkey <base64>]');
      const r = verifyRoundFile(path.resolve(sub), { prog, cfg, ownerPubkey: needKey() });
      for (const c of r.checks) say(`${c.ok === true ? '✓' : '✕'} ${c.name}${c.detail ? `  · ${c.detail}` : ''}`);
      say(r.ok ? 'OK' : 'FAILED');
      process.exit(r.ok ? 0 : 1);
    } else if (cmd === 'publish') {
      const site = buildSiteRound(id, { prog, cfg, ownerPubkey: needKey(), journals: paidFromJournal });
      const f = path.join(SITE_DIR, `${id}.json`);
      writeFileAtomic(f, stableJson(site));
      say(`✓ ${id}: program ${site.program ? 'yes' : 'no'}, scoreboard ${site.scoreboard ? `seq ${site.scoreboard.seq}` : 'no'}, winners ${site.winners ? 'yes' : 'no'} → ${f}`);
    } else {
      console.error('usage: node bounty/round.mjs status | program build | score add|disqualify|list|board|sign|publish | build | sign <file> --owner-key-file f | verify <file> | publish');
      process.exit(2);
    }
  } catch (e) {
    console.error(`✕ ${String(e.message).split('\n')[0]}`);
    process.exit(1);
  }
}
