// Red team R1, section A (allowance alerts): the PoC cases (D:\leeway-review\redteam-alerts-keystore-isolate-1223\pocs\
// poc-a-alerts.mjs) as regression tests against the fixed code.
//   A-1  an Approval-event flood naming the agent wallet must not push a real pair out of view; the owner hears once
//        that a pass was incomplete; `leeway-mcp allowances` shows the real row; the skipped junk is read in later passes
//   A-2  junk tokens answering an unlimited allowance must not starve a real card: one summary, real cards first
//   A-3  no one-tap Revoke on a token Leeway does not know; its self-reported symbol is never shown as trusted
//   A-4  a card being sent when its process dies is sent again by the next process, once
//   A-5  after "nothing to revoke" the button says so (not "Revoked")
//   A-6  seen records and delivery times dated in the future are ignored
// Fully offline: a scripted chain, injected send/notify/revoke. Every case runs in a child process with its own scratch
// HOME, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP, TMP and LEEWAY_* paths.
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SELF = fileURLToPath(import.meta.url);
const HERE = path.dirname(SELF);
const child = process.argv[2] === '--child' ? process.argv[3] : null;

if (!child) {
  const { generatePrivateKey } = await import('viem/accounts');
  const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rt-alerts-r1-'));
  let failed = 0;
  const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && !k.startsWith('STUB_') && k !== 'TG_MOCK_STATE'));
  const key = generatePrivateKey();
  const run = (name, dir = name) => {
    const h = path.join(ROOT, dir);
    for (const d of ['home', 'appdata', 'local', 'tmp', 'state']) fs.mkdirSync(path.join(h, d), { recursive: true });
    const st = path.join(h, 'state');
    const env = {
      ...base, HOME: path.join(h, 'home'), USERPROFILE: path.join(h, 'home'), APPDATA: path.join(h, 'appdata'), LOCALAPPDATA: path.join(h, 'local'), TEMP: path.join(h, 'tmp'), TMP: path.join(h, 'tmp'),
      LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(st, 'ledger.json'), LEEWAY_GRANTS: path.join(st, 'grants.json'), LEEWAY_SESSIONS: path.join(st, 'sessions.json'),
      LEEWAY_APPROVALS: path.join(st, 'approvals.json'), LEEWAY_INTENTS: path.join(st, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(st, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
      LEEWAY_AGENT_KEY: key, LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
      LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_ALLOWANCE_ALERTS: 'on',
    };
    const r = spawnSync(process.execPath, [SELF, '--child', name], { env, encoding: 'utf8', timeout: 120_000, cwd: path.join(HERE, '..') });
    try { return JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { return { error: `${r.stdout}\n${r.stderr}`.slice(-1500) }; }
  };

  const a1 = run('a1');
  if (a1.error) console.log(a1.error);
  check('A-1 control: without junk, the drainer approval gets one card', a1.control?.cards === 1, JSON.stringify(a1.control));
  check('A-1 300 junk Approval events newer than the drainer approval: the drainer still gets its card (pairs on known tokens are always read)', a1.attack?.drainerCard === true && a1.attack?.trusted === true, JSON.stringify(a1.attack));
  check('A-1 ... and the owner is told once that the pass skipped pairs on unknown tokens ("partly blind")', a1.attack?.blind === 1 && /partly blind/.test(a1.attack?.blindText ?? '') && /were not read this pass/.test(a1.attack?.blindText ?? ''), JSON.stringify(a1.attack).slice(0, 300));
  check('A-1 ... no second blind notice within the day', a1.later?.blind === 0, JSON.stringify(a1.later));
  check('A-1 `leeway-mcp allowances` (the same reads) shows the drainer row and says how many junk pairs it did not read', a1.cli?.drainerRowShown === true && /pair\(s\) on unknown tokens not read this time/.test(a1.cli?.text ?? '') && a1.cli?.skipped > 0, JSON.stringify(a1.cli).slice(0, 300));
  check('A-1 the skipped junk pairs rotate: within a few passes every one of them has been read', a1.rotate?.allSeen === true, JSON.stringify(a1.rotate));
  check('A-1 one junk contract emitting newer Approval events for 400 spenders cannot crowd out ten other unknown tokens (5 per contract first)', a1.emitter?.othersRead === 10 && a1.emitter?.drainerRow === true && a1.emitter?.skipped > 0, JSON.stringify(a1.emitter));

  const a2 = run('a2');
  if (a2.error) console.log(a2.error);
  check('A-2 60 junk tokens answering unlimited to wallets: no card per junk token, one summary without a button', a2.junk?.cards === 0 && a2.junk?.summaries === 1 && a2.junk?.summaryButtons === 0 && /60 new allowance\(s\) on tokens Leeway does not know/.test(a2.junk?.summaryText ?? '') && /and 52 more/.test(a2.junk?.summaryText ?? ''), (a2.junk?.summaryText ?? JSON.stringify(a2)).split('\n').filter((l) => /more|does not know</.test(l)).join(' / ').slice(0, 300));
  check('A-2 the real drainer card right after is sent at once, with its Revoke button (known tokens go first, own budget)', a2.real?.sent === 1 && a2.real?.button === true && a2.real?.queue === 0, JSON.stringify(a2.real));
  check('A-2 more junk within the hour folds into one waiting summary (no new message)', a2.more?.sent === 0 && a2.more?.queuedSummaries === 1 && a2.more?.total === 70, JSON.stringify(a2.more));

  check('A-3 the summary shows "unknown token" and "calls itself “USDC”", never "Token: USDC"', a2.a3?.unknownWord === true && a2.a3?.callsItself === true && a2.a3?.trustedSymbol === false, JSON.stringify(a2.a3));
  check('A-3 a single card on an unknown token (made before this fix): no button, and a press is refused without running a revoke', a2.a3?.legacyButtons === 0 && /Unknown token/.test(a2.a3?.legacyNote ?? '') && a2.a3?.revokeCalls === 0, JSON.stringify(a2.a3));

  const h = run('a4-hang', 'a4');
  if (h.error) console.log(h.error);
  check('A-4 a send that never returns leaves the card "sending" and out of the queue (the process then dies)', h.status === 'sending' && h.inQueue === false, JSON.stringify(h));
  const n = run('a4-next', 'a4');
  if (n.error) console.log(n.error);
  check('A-4 the next process leaves a fresh "sending" card alone (another process may be sending it)', n.fresh === 0, JSON.stringify(n));
  check('A-4 ... and re-sends it once it is older than two minutes, then never again', n.resent === 1 && n.sameId === true && n.again === 0 && n.status === 'sent', JSON.stringify(n));

  const b = run('a5');
  if (b.error) console.log(b.error);
  check('A-5 after "nothing to revoke" the card button reads "✓ Nothing to revoke"; a second press says so', b.button === '✓ Nothing to revoke' && /Nothing to revoke/.test(b.note2 ?? ''), JSON.stringify(b));

  const c = run('a6');
  if (c.error) console.log(c.error);
  check('A-6 a seen record dated in the future does not silence the pair: the drainer gets its card', c.cards === 1 && c.seenAt === c.now, JSON.stringify(c));
  check('A-6 delivery times dated in the future do not use up the hourly budget', c.budgetOk === true, JSON.stringify(c));

  // red team 1.9.0 pass 3, L-1: a token that reached the ledger (the agent swapped into it once) counts as known; its
  // contract emitting 400 Approval events naming the wallet must not be read without a cap, fill the card queue, or hold
  // back a real card on USDC
  const l1 = run('l1');
  if (l1.error) console.log(l1.error);
  check('L-1 a token in a ledger spend (action.assets) is a candidate with source "ledger"', l1.source === 'ledger', JSON.stringify(l1).slice(0, 200));
  check('L-1 its 400 Approval events: at most 300 pairs read in a pass (no uncapped trusted tier), the rest rotate', l1.pairsRead <= 300 && l1.skipped > 0, JSON.stringify(l1));
  check('L-1 at most 20 cards on it wait in the queue, and they use at most half the hourly budget', l1.junkQueued + l1.junkSent <= 20 && l1.junkSent <= 3, JSON.stringify(l1));
  check('L-1 the real drainer approval on USDC right after is sent at once, with its Revoke button', l1.drainerAtOnce === true, JSON.stringify(l1));

  fs.rmSync(ROOT, { recursive: true, force: true });
  console.log(failed ? `\n${failed} FAILED` : '\nall red team R1 allowance-alerts checks passed');
  process.exit(failed ? 1 : 0);
}

/* ====================== the child ====================== */
const AA = await import('../src/allowancealerts.js');
const W = await import('../src/allowancewatch.js');
const lc = (s) => String(s).toLowerCase();
const out = (o) => { console.log(JSON.stringify(o)); process.exit(0); };
const OWNER = `0x${'1'.repeat(40)}`;
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const DRAINER = `0x${'d0'.repeat(20)}`; // a wallet (getCode 0x)
const MAX = 2n ** 256n - 1n, LATEST = 3_000_000, SPB = 2, NOW0 = Date.UTC(2026, 11, 22, 12);
const word = (v) => BigInt(v).toString(16).padStart(64, '0');
const pad = (a) => `0x${'0'.repeat(24)}${lc(a).slice(2)}`;
const strAbi = (s) => `0x${word(32)}${word(s.length)}${Buffer.from(s).toString('hex').padEnd(64, '0')}`;
const mk = () => ({ erc20: {}, logs: [], eoa: new Set([DRAINER]), junkAnswer: 0n, junk: new Set() });
let S = mk();
const rpc = async (_c, method, params = []) => {
  if (method === 'eth_blockNumber') return `0x${LATEST.toString(16)}`;
  if (method === 'eth_getBlockByNumber') { const n = Number(BigInt(params[0])); return { number: params[0], timestamp: `0x${(Math.floor(NOW0 / 1000) - (LATEST - n) * SPB).toString(16)}` }; }
  if (method === 'eth_getCode') return S.eoa.has(lc(params[0])) || lc(params[0]).startsWith('0x00000000000000000000000000000000000ee') ? '0x' : '0x6080604052';
  if (method === 'eth_getLogs') { const f = params[0], from = Number(BigInt(f.fromBlock)), to = Number(BigInt(f.toBlock)); return S.logs.filter((l) => { const b = Number(BigInt(l.blockNumber)); return b >= from && b <= to && f.topics[0].includes(l.topics[0]) && l.topics[1] === f.topics[1] && (!f.address || f.address.includes(l.address)); }); }
  if (method === 'eth_call') {
    const { to, data } = params[0]; const t = lc(to); const sel = data.slice(0, 10);
    if (t === W.PERMIT2 && sel === '0x927da105') return `0x${word(0)}${word(0)}${word(0)}`;
    if (sel === '0x313ce567') return `0x${word(t === USDC ? 6 : 18)}`;
    if (sel === '0x95d89b41') return strAbi('USDC'); // the junk tokens call themselves USDC too
    if (sel === '0xdd62ed3e') { const sp = `0x${data.slice(10 + 64 + 24, 10 + 128)}`; if (S.junk.has(t)) return `0x${word(S.junkAnswer)}`; return `0x${word(S.erc20[`${t}:${lc(sp)}`] ?? 0n)}`; }
  }
  throw new Error(`RPC error: ${method} not scripted`);
};
const approve = (token, spender, amount, block) => { S.erc20[`${lc(token)}:${lc(spender)}`] = amount; S.logs.push({ address: lc(token), blockNumber: `0x${block.toString(16)}`, topics: [W.TOPICS.approval, pad(OWNER), pad(spender)], data: `0x${word(amount)}` }); };
// the attacker: its own contract(s) emitting Approval(owner = the agent wallet, spender, value)
const flood = (n, block, { eoaSpenders = false, offset = 0, emitter = null } = {}) => {
  for (let i = offset; i < offset + n; i++) {
    const tok = emitter ?? `0x${(0x5000000 + i).toString(16).padStart(40, 'a').slice(-40)}`;
    const sp = eoaSpenders ? `0x00000000000000000000000000000000000ee${i.toString(16).padStart(3, '0')}` : `0x${(0x7000000 + i).toString(16).padStart(40, 'b').slice(-40)}`;
    S.junk.add(lc(tok));
    S.logs.push({ address: lc(tok), blockNumber: `0x${(block + (i % 40)).toString(16)}`, topics: [W.TOPICS.approval, pad(OWNER), pad(sp)], data: `0x${word(0)}` });
  }
};
const sent = [], notes = [];
const send = async (html, kb) => { sent.push({ html, kb }); return 1000 + sent.length; };
const notify = async (m) => { notes.push(m); return []; };
const cfg = { ...AA.alertConfig, enabled: true };
const TOKENS = [{ address: USDC, symbol: 'USDC', decimals: 6, source: 'curated' }];
const SPENDERS = [{ address: W.PERMIT2, label: 'Permit2', kinds: ['erc20'] }];
const pass = (now, o = {}) => AA.checkAllowances({ rpc, chains: ['base-sepolia'], force: true, now, cfg, owners: async () => OWNER, send, notify, inputs: () => ({ tokens: TOKENS, spenders: SPENDERS }), ...o });
const reset = () => { fs.rmSync(AA.allowanceAlertsFile, { force: true }); S = mk(); sent.length = 0; notes.length = 0; };
const drainerCards = () => sent.filter((x) => x.kb?.[0]?.[0]?.callback_data?.startsWith('rv:') && x.html.includes(DRAINER) && x.html.includes(USDC));
const blinds = () => notes.filter((m) => m.webhook?.type === 'allowance_alerts_blind');

if (child === 'a1') {
  reset(); await pass(NOW0);
  approve(USDC, DRAINER, MAX, LATEST - 300);
  await pass(NOW0 + 60_000);
  const control = { cards: drainerCards().length };

  reset(); await pass(NOW0);
  approve(USDC, DRAINER, MAX, LATEST - 300);
  flood(300, LATEST - 200);
  let r = await pass(NOW0 + 60_000);
  const attack = { drainerCard: drainerCards().length === 1, trusted: r.chains[0].trusted, complete: r.chains[0].complete, skipped: r.chains[0].skipped, blind: blinds().length, blindText: blinds()[0]?.html };
  r = await pass(NOW0 + 3_600_000);
  const later = { blind: blinds().length - attack.blind, cards: sent.length };

  const report = await W.watchAllowances({ chain: 'base-sepolia', chainId: 84532, owner: OWNER, rpc, now: NOW0, days: 90, tokens: TOKENS, spenders: SPENDERS, agentWallet: true, sleep: async () => {} });
  const cli = { drainerRowShown: report.allowances.some((a) => a.spender.address === DRAINER), skipped: report.scanned.untrusted_skipped ?? 0, text: W.formatAllowanceReport(report).split('\n').slice(0, 3).join('\n') };

  // rotation: 400 junk pairs answering a limited allowance to contracts (low risk: unknown_spender, so they are recorded)
  reset(); S.junkAnswer = 5n; await pass(NOW0);
  flood(400, LATEST - 900);
  const seen = () => Object.keys(AA.allowanceAlertState().seen).filter((k) => !k.includes(USDC)).length;
  const counts = [];
  for (let i = 1; i <= 4; i++) { await pass(NOW0 + i * 3_600_000); counts.push(seen()); }
  const rotate = { counts, allSeen: counts.at(-1) === 400 };

  // one junk contract nominating 400 spenders, plus a few other junk tokens: per emitter at most 5 in the first round
  // (its events are newer: by age alone they would fill every slot and push the ten other tokens out)
  reset(); S.junkAnswer = 5n;
  approve(USDC, DRAINER, MAX, LATEST - 300);
  const ONE = `0x${'5e'.repeat(20)}`;
  flood(10, LATEST - 800, { offset: 1000 });
  const others = [...S.junk];
  flood(400, LATEST - 200, { emitter: ONE });
  const rep2 = await W.watchAllowances({ chain: 'base-sepolia', owner: OWNER, rpc, now: NOW0, days: 90, tokens: TOKENS, spenders: SPENDERS, sleep: async () => {} });
  const emitter = { drainerRow: rep2.allowances.some((a) => a.spender.address === DRAINER), othersRead: rep2.allowances.filter((a) => others.includes(a.token.address)).length, fromOne: rep2.allowances.filter((a) => a.token.address === ONE).length, pairsRead: rep2.scanned.pairs_read, skipped: rep2.scanned.untrusted_skipped };
  out({ control, attack: { ...attack, blindText: attack.blindText?.slice(0, 400) }, later, cli, rotate, emitter });
}

if (child === 'a2') {
  reset(); await pass(NOW0);
  S.junkAnswer = MAX; flood(60, LATEST - 500, { eoaSpenders: true });
  await pass(NOW0 + 60_000);
  const summaries = sent.filter((x) => /on tokens Leeway does not know/.test(x.html));
  const junk = { cards: sent.filter((x) => /new risky allowance/.test(x.html)).length, summaries: summaries.length, summaryButtons: summaries.filter((x) => x.kb?.length).length, summaryText: summaries[0]?.html };
  const a3 = { unknownWord: /unknown token/.test(summaries[0]?.html ?? ''), callsItself: /calls itself “USDC”/.test(summaries[0]?.html ?? ''), trustedSymbol: /Token: USDC/.test(summaries[0]?.html ?? '') };
  const n0 = sent.length;
  approve(USDC, DRAINER, MAX, LATEST - 100);
  await pass(NOW0 + 120_000);
  const st = AA.allowanceAlertState();
  const real = { sent: sent.length - n0, button: drainerCards().length === 1, queue: st.queue.length };
  // ten more junk tokens within the hour: they join the summary waiting in the queue
  const n1 = sent.length;
  flood(10, LATEST - 50, { eoaSpenders: true, offset: 100 });
  await pass(NOW0 + 180_000);
  const st2 = AA.allowanceAlertState();
  const qs = st2.queue.map((id) => st2.cards[id]).filter((c) => c?.kind === 'summary');
  const more = { sent: sent.length - n1, queuedSummaries: qs.length, total: (qs[0]?.total ?? 0) + 60 };
  // a single card on an unknown token, as the code before this fix made them: no button, a press is refused
  const fs2 = JSON.parse(fs.readFileSync(AA.allowanceAlertsFile, 'utf8'));
  const legacy = { id: 'abcdefabcdef', chain: 'base-sepolia', owner: OWNER, kind: 'erc20', token: `0x${'5a'.repeat(20)}`, symbol: 'USDC', tokenKnown: false, spender: `0x${'ee'.repeat(20)}`, severity: 'high', status: 'sent', createdAt: NOW0, attempts: 1 };
  const { createHash } = await import('node:crypto');
  legacy.tag = createHash('sha256').update(JSON.stringify(['leeway-allowance-revoke', legacy.id, legacy.chain, legacy.owner, legacy.kind, legacy.token, legacy.spender])).digest('hex').slice(0, 16);
  fs2.cards[legacy.id] = legacy;
  fs.writeFileSync(AA.allowanceAlertsFile, JSON.stringify(fs2));
  let revokeCalls = 0;
  const legacyNote = AA.handleRevokePress({ id: legacy.id, tag: legacy.tag, revoke: async () => { revokeCalls++; return { status: 'sent' }; }, message: async () => {}, edit: async () => {} });
  await AA.pendingRevokes();
  Object.assign(a3, { legacyButtons: AA.cardButtons(legacy).length, legacyNote, revokeCalls });
  out({ junk: { ...junk, summaryText: junk.summaryText }, real, more, a3 });
}

if (child === 'a4-hang') {
  reset(); await pass(NOW0);
  approve(USDC, DRAINER, MAX, LATEST - 300);
  void pass(NOW0 + 60_000, { send: () => new Promise(() => {}) });
  await new Promise((ok) => setTimeout(ok, 1500));
  const s = AA.allowanceAlertState();
  const c = Object.values(s.cards).find((x) => x.spender === DRAINER);
  fs.writeFileSync(`${AA.allowanceAlertsFile}.card-id`, c?.id ?? '');
  out({ status: c?.status, inQueue: s.queue.includes(c?.id) }); // exits while the send still hangs
}

if (child === 'a4-next') {
  const id = fs.readFileSync(`${AA.allowanceAlertsFile}.card-id`, 'utf8');
  const fresh = (await AA.deliverQueued({ now: NOW0 + 60_000 + 30_000, cfg, send, notify })).delivered.length;
  const d = await AA.deliverQueued({ now: NOW0 + 60_000 + 3 * 60_000, cfg, send, notify });
  const again = (await AA.deliverQueued({ now: NOW0 + 60_000 + 10 * 60_000, cfg, send, notify })).delivered.length;
  out({ fresh, resent: d.delivered.length, sameId: d.delivered[0]?.id === id, again, status: AA.allowanceAlertState().cards[id]?.status });
}

if (child === 'a5') {
  reset(); await pass(NOW0);
  approve(USDC, DRAINER, MAX, LATEST - 300);
  await pass(NOW0 + 60_000);
  const card = Object.values(AA.allowanceAlertState().cards).find((x) => x.spender === DRAINER);
  const edits = [];
  AA.handleRevokePress({ id: card.id, tag: card.tag, messageId: 1001, revoke: async () => ({ status: 'nothing_to_revoke' }), message: async () => {}, edit: async (_m, kb) => { edits.push(kb); } });
  await AA.pendingRevokes();
  const note2 = AA.handleRevokePress({ id: card.id, tag: card.tag, revoke: async () => ({ status: 'sent' }), message: async () => {}, edit: async () => {} });
  out({ button: edits[0]?.[0]?.[0]?.text ?? null, note2 });
}

if (child === 'a6') {
  reset(); await pass(NOW0);
  const s = JSON.parse(fs.readFileSync(AA.allowanceAlertsFile, 'utf8'));
  s.seen[`base-sepolia:${OWNER}:erc20:${USDC}:${DRAINER}`] = { unlimited: true, raw: String(MAX), codes: [...AA.ALERT_FLAGS], severity: 'critical', block: null, at: 9e15 };
  s.deliveries = Array(60).fill(9e15);
  fs.writeFileSync(AA.allowanceAlertsFile, JSON.stringify(s));
  approve(USDC, DRAINER, MAX, LATEST - 300);
  const now = NOW0 + 60_000;
  await pass(now);
  const st = AA.allowanceAlertState();
  out({ cards: drainerCards().length, now, seenAt: st.seen[`base-sepolia:${OWNER}:erc20:${USDC}:${DRAINER}`]?.at, budgetOk: drainerCards().length === 1 && !st.deliveries.some((t) => t > now) });
}
if (child === 'l1') {
  const CLI = await import('../src/allowancescli.js');
  const JUNK = `0x${'6b'.repeat(20)}`;
  const inputs = CLI.chainInputs('base-sepolia', { ledgerEntries: [{ valueUsd: 1, action: { type: 'swap', chain: 'base-sepolia', assets: [USDC, 'usdc', JUNK, 'junk'] } }] });
  const source = inputs.tokens.find((t) => t.address === JUNK)?.source;
  const lpass = (now) => AA.checkAllowances({ rpc, chains: ['base-sepolia'], force: true, now, cfg, owners: async () => OWNER, send, notify, inputs: () => inputs });
  reset(); S.junk.add(JUNK); S.junkAnswer = MAX;
  await lpass(NOW0);
  for (let i = 0; i < 400; i++) S.logs.push({ address: JUNK, blockNumber: `0x${(LATEST - 600 + (i % 40)).toString(16)}`, topics: [W.TOPICS.approval, pad(OWNER), pad(`0x00000000000000000000000000000000000ee${i.toString(16).padStart(3, '0')}`)], data: `0x${word(MAX)}` });
  const r = await lpass(NOW0 + 60_000);
  const st = AA.allowanceAlertState();
  const junkQueued = st.queue.map((id) => st.cards[id]).filter((c) => c?.kind === 'erc20' && c.token === JUNK).length;
  const junkSent = sent.filter((x) => x.html.includes(JUNK) && x.kb?.[0]?.[0]?.callback_data?.startsWith('rv:')).length;
  const n0 = sent.length;
  approve(USDC, DRAINER, MAX, LATEST - 100);
  await lpass(NOW0 + 120_000);
  const drainerAtOnce = sent.slice(n0).some((x) => x.html.includes(DRAINER) && x.kb?.[0]?.[0]?.callback_data?.startsWith('rv:'));
  out({ source, pairsRead: r.chains[0].rows, skipped: r.chains[0].skipped ?? 0, junkQueued, junkSent, drainerAtOnce, rows: r.chains[0].rows });
}
out({ error: `unknown case ${child}` });
