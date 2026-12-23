// Allowance alerts (allowancealerts.js, LEEWAY_ALLOWANCE_ALERTS): a new risky allowance of the agent wallet gets one
// Telegram card with a Revoke button; the press runs the revoke_allowance path through the signing gate.
// Fully offline. The allowance reads come from a scripted chain (the same model as test/allowance-watch.js); the revoke's
// simulation and signing run against test/fixtures/chain-stub.mjs (every signed transaction recorded and refused, nothing
// broadcast); Telegram is test/fixtures/tg-mock.mjs with a made-up token. Every case runs in a child process with its
// own scratch HOME, USERPROFILE, APPDATA, LOCALAPPDATA, TEMP, TMP and LEEWAY_* paths.
import { spawnSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SELF = fileURLToPath(import.meta.url);
const child = process.argv[2] === '--child' ? process.argv[3] : null;

/* ====================== the parent: scratch folders, one child per case ====================== */
if (!child) {
  const { generatePrivateKey } = await import('viem/accounts');
  const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-allow-alerts-'));
  let failed = 0;
  const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
  const base = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && !k.startsWith('STUB_') && k !== 'TG_MOCK_STATE'));
  const run = (name, extra = {}) => {
    const h = path.join(ROOT, name);
    for (const d of ['home', 'appdata', 'local', 'tmp', 'state']) fs.mkdirSync(path.join(h, d), { recursive: true });
    const mock = path.join(h, 'tg-mock.json');
    fs.writeFileSync(mock, JSON.stringify({ down: false, pinned: null, messages: {}, nextId: 100, calls: [] }));
    const st = path.join(h, 'state');
    const env = {
      ...base, HOME: path.join(h, 'home'), USERPROFILE: path.join(h, 'home'), APPDATA: path.join(h, 'appdata'), LOCALAPPDATA: path.join(h, 'local'), TEMP: path.join(h, 'tmp'), TMP: path.join(h, 'tmp'),
      LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(st, 'ledger.json'), LEEWAY_GRANTS: path.join(st, 'grants.json'), LEEWAY_SESSIONS: path.join(st, 'sessions.json'),
      LEEWAY_APPROVALS: path.join(st, 'approvals.json'), LEEWAY_INTENTS: path.join(st, 'intents.json'), LEEWAY_OWNER_KEY_FILE: path.join(st, 'no-owner-key.json'), LEEWAY_OWNER_PUBKEY: '',
      LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_EXECUTION: 'on', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_ACCOUNT: 'eoa',
      LEEWAY_TELEGRAM_BOT_TOKEN: '123456:TEST-made-up-token-not-a-bot', LEEWAY_TELEGRAM_CHAT_ID: '4242', TG_MOCK_STATE: mock, STUB_LOG: path.join(h, 'stub.jsonl'), STUB_ALLOWANCE: '5000000',
      LEEWAY_ALLOWANCE_ALERTS: 'on', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_DENYLIST: '0xdddddddddddddddddddddddddddddddddddddddd', LEEWAY_REQUIRE_APPROVAL: 'true',
      ...extra,
    };
    const r = spawnSync(process.execPath, ['--import', pathToFileURL(path.join(HERE, 'fixtures', 'chain-tg-mock.mjs')).href, SELF, '--child', name], { env, encoding: 'utf8', timeout: 120_000, cwd: path.join(HERE, '..') });
    let out;
    try { out = JSON.parse(r.stdout.trim().split('\n').at(-1)); } catch { out = { error: `${r.stdout}\n${r.stderr}`.slice(-1500) }; }
    return out;
  };

  /* ---- 1. pure parts, in a child too (the module reads its settings at import) ---- */
  const p = run('pure', { LEEWAY_ALLOWANCE_ALERTS: '' });
  check('LEEWAY_ALLOWANCE_ALERTS is off by default; on / off parse; a bad value is a configuration error', p.defaultOff === true && p.on === true && p.badError === true && p.badNumError === true, JSON.stringify(p).slice(0, 300));
  check('a new pair, unlimited now, a bigger amount, a new risk flag or a newer approval is a change; the same row is not', p.changed === 'T,T,T,T,T,F,F', p.changed);
  check('only the risky flags alert: unlimited to Permit2, stale and long expiry do not', p.risky === 'T,T,T,F,F', p.risky);
  check('the alert text escapes what the chain answered (a token symbol with HTML)', p.escaped === true, p.text?.slice(0, 200));
  check('ERC-20 card: one Revoke button bound to the card (rv:<id>:<tag>, under 64 bytes); Permit2 card: no button', p.buttons === true, JSON.stringify(p.kb));
  check('a card on a token Leeway does not know: no button, "unknown token, verify the contract", its symbol marked unverified', p.unknown === true, p.text?.slice(0, 100));
  check('after the revoke: "✓ Nothing to revoke" when the allowance was already 0, "✅ Revoked" when it was sent', p.doneText === '✓ Nothing to revoke|✅ Revoked', p.doneText);

  /* ---- 2. the main flow: baseline, one alert, no duplicate, presses ---- */
  const m = run('main', { LEEWAY_MAX_TX_PER_HOUR: '1' });
  if (m.error) console.log(m.error);
  check('first pass records a baseline and sends nothing', m.baseline?.sent === 0 && m.baseline?.baselined === true, JSON.stringify(m.baseline));
  check('a new unlimited approval to an unknown spender: exactly one Telegram card with a Revoke button', m.first?.cards === 1 && m.first?.button === true && /unlimited/.test(m.first?.text ?? '') && m.first?.queued === 1, JSON.stringify(m.first).slice(0, 300));
  check('the same approval on the next pass: no duplicate card', m.again?.cards === 0 && m.again?.queued === 0, JSON.stringify(m.again));
  check('a pass within the interval is skipped (the cadence is shared through the state file)', m.recent === 'checked recently', m.recent);
  check('a press from another chat is ignored: not authorised, nothing created or signed', m.stranger?.note === 'Not authorised' && m.stranger?.approvals === 0 && m.stranger?.signed === 0, JSON.stringify(m.stranger));
  check('a press with a forged tag is refused', /does not match/.test(m.forged ?? ''), m.forged);
  check('the owner press runs revoke_allowance through the gate: parked for approval (the policy asks), approve(spender, 0) on the token, nothing signed', m.press?.note?.startsWith('⏳') && m.press?.status === 'pending_approval' && m.press?.approvalKind === 'tx' && m.press?.bound === true && m.press?.signed === 0, JSON.stringify(m.press).slice(0, 400));
  check('... the normal approval card follows, the alert says it waits, and its button becomes "Send the approved revoke"', m.press?.approvalCard === true && m.press?.waitsMsg === true && m.press?.edited === '▶ Send the approved revoke', JSON.stringify(m.press).slice(0, 400));
  check('after the owner approves it, the second press passes the approval id to the same path: the revoke is signed (stub refused the broadcast)', m.second?.approved === '✅ Approved' && m.second?.signed === 1 && m.second?.signedTo === m.token && m.second?.signedData === m.revokeData, JSON.stringify(m.second).slice(0, 400));
  check('... and the approval is single-use: it is marked used in the ledger', m.second?.used === true, JSON.stringify(m.second?.approval));

  const d = run('allowed');
  if (d.error) console.log(d.error);
  check('when the policy allows the revoke, one press signs approve(spender, 0) at once (the stub refused the broadcast, and the alert says so)', d.note?.startsWith('⏳') && d.status === 'failed' && d.signed === 1 && d.signedTo === d.token && d.signedData === d.revokeData && d.notSent === true, JSON.stringify(d).slice(0, 400));
  check('... the revoke is in the ledger like any agent revoke would be: no approval was created', d.approvals === 0, String(d.approvals));
  check('Revoke press while alerts are off in the process: a note, nothing runs', d.offNote?.startsWith('Allowance alerts are off'), d.offNote);

  // ALLOWANCE_ALERTS_PRINT=1 prints what the owner chat received in the main flow (the demo)
  if (process.env.ALLOWANCE_ALERTS_PRINT === '1') for (const t of m.chat ?? []) console.log(`\n--- owner chat ---\n${t.text}${t.buttons ? `\n[ ${t.buttons} ]` : ''}`);

  /* ---- 3. RPC failures: no false alert ---- */
  const f = run('rpcfail');
  if (f.error) console.log(f.error);
  check('RPC down on the first pass: no baseline, nothing sent', f.down?.baselined === false && f.down?.sent === 0, JSON.stringify(f.down));
  check('RPC back with a risky allowance that was already open: baseline only (one summary line, no card)', f.back?.cards === 0 && f.back?.summary === 1 && f.back?.baselined === true, JSON.stringify(f.back));
  check('after the baseline, a pass whose reads fail sends no alert', f.flaky?.cards === 0 && f.flaky?.complete === false, JSON.stringify(f.flaky));
  check('... and the allowance readable again (unchanged) sends no alert either', f.again?.cards === 0, JSON.stringify(f.again));

  /* ---- 4. rate limit, critical, Permit2 ---- */
  const q = run('ratelimit');
  if (q.error) console.log(q.error);
  check('rate limit: 2 cards an hour, the rest wait in the queue; a denylisted spender (critical) is never held back', q.first?.sent === 3 && q.first?.critical === 1 && q.first?.held === 2, JSON.stringify(q.first));
  check('a Permit2 alert has no button and says its revoke needs the owner\'s approval', q.permit2?.button === false && /always asks for your approval/.test(q.permit2?.text ?? ''), JSON.stringify(q.permit2).slice(0, 200));
  check('the held cards follow an hour later', q.later?.sent === 2 && q.later?.held === 0, JSON.stringify(q.later));
  check('Telegram off: Slack/Discord/email/webhook still get the text (the notify path), no card', q.noTg === true, String(q.noTg));

  // the shared state lives next to each case's scratch ledger, and no case wrote a default state folder in its scratch home
  check('the alert state is allowance-alerts.json next to the ledger (scratch), never in a home folder', ['main', 'allowed', 'rpcfail', 'ratelimit'].every((c) => fs.existsSync(path.join(ROOT, c, 'state', 'allowance-alerts.json')) && !fs.existsSync(path.join(ROOT, c, 'home', '.leeway-mcp', 'allowance-alerts.json'))));
  fs.rmSync(ROOT, { recursive: true, force: true });
  console.log(failed ? `\n${failed} FAILED` : '\nall allowance-alerts checks passed');
  process.exit(failed ? 1 : 0);
}

/* ====================== the child ====================== */
const { encodeAbiParameters, decodeFunctionData, keccak256, toBytes } = await import('viem');
const { privateKeyToAccount } = await import('viem/accounts');
const AA = await import('../src/allowancealerts.js');
const TG = await import('../src/telegram.js');
const W = await import('../src/allowancewatch.js');
const lc = (s) => String(s ?? '').toLowerCase();
const out = (o) => { console.log(JSON.stringify(o)); process.exit(0); };
const tg = () => JSON.parse(fs.readFileSync(process.env.TG_MOCK_STATE, 'utf8'));
const tgSends = (from = 0) => tg().calls.slice(from).filter((c) => c.method === 'sendMessage');
const signedTx = () => { try { return fs.readFileSync(process.env.STUB_LOG, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((x) => x.kind === 'BROADCAST_ATTEMPT_REFUSED'); } catch { return []; } };

// the scripted chain (allowance reads only): head, block times, Approval logs, allowance(), getCode
const A = (c) => `0x${c.repeat(40)}`;
const USDC = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';
const OWNER = lc(privateKeyToAccount(process.env.LEEWAY_AGENT_KEY ?? `0x${'1'.repeat(64)}`).address);
const MAX = 2n ** 256n - 1n;
const LATEST = 3_000_000, SPB = 2;
const NOW0 = Date.UTC(2026, 11, 22, 12);
const word = (v) => BigInt(v).toString(16).padStart(64, '0');
const pad = (a) => `0x${'0'.repeat(24)}${lc(a).slice(2)}`;
const ERC20_ABI = [
  { type: 'function', name: 'allowance', inputs: [{ type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint256' }] },
  { type: 'function', name: 'decimals', inputs: [], outputs: [{ type: 'uint8' }] },
  { type: 'function', name: 'symbol', inputs: [], outputs: [{ type: 'string' }] },
];
const P2_ABI = [{ type: 'function', name: 'allowance', inputs: [{ type: 'address' }, { type: 'address' }, { type: 'address' }], outputs: [{ type: 'uint160' }, { type: 'uint48' }, { type: 'uint48' }] }];
const chainState = { erc20: {}, p2: {}, logs: [], codes: {}, down: false, failCall: new Set() };
const rpc = async (_c, method, params = []) => {
  if (chainState.down) throw Object.assign(new Error('RPC error: fetch failed'), { status: 502 });
  if (method === 'eth_blockNumber') return `0x${LATEST.toString(16)}`;
  if (method === 'eth_getBlockByNumber') { const n = Number(BigInt(params[0])); return { number: params[0], timestamp: `0x${(Math.floor(NOW0 / 1000) - (LATEST - n) * SPB).toString(16)}` }; }
  if (method === 'eth_getCode') return chainState.codes[lc(params[0])] ?? '0x6080604052';
  if (method === 'eth_getLogs') { const f = params[0], from = Number(BigInt(f.fromBlock)), to = Number(BigInt(f.toBlock)); return chainState.logs.filter((l) => { const b = Number(BigInt(l.blockNumber)); return b >= from && b <= to && f.topics[0].includes(l.topics[0]) && l.topics[1] === f.topics[1]; }); }
  if (method === 'eth_call') {
    const { to, data } = params[0]; const t = lc(to);
    if (t === W.PERMIT2) { const { args } = decodeFunctionData({ abi: P2_ABI, data }); const k = `${lc(args[1])}:${lc(args[2])}`; const v = chainState.p2[k] ?? { amount: 0n, expiration: 0 }; return `0x${word(v.amount)}${word(v.expiration)}${word(0)}`; }
    const { functionName, args } = decodeFunctionData({ abi: ERC20_ABI, data });
    if (functionName === 'decimals') return `0x${word(t === USDC ? 6 : 18)}`;
    if (functionName === 'symbol') return encodeAbiParameters([{ type: 'string' }], [t === USDC ? 'USDC' : '<b>JUNK</b>']);
    const k = `${t}:${lc(args[1])}`;
    if (chainState.failCall.has(k)) throw new Error('RPC error: internal error');
    return `0x${word(chainState.erc20[k] ?? 0n)}`;
  }
  throw new Error(`RPC error: method ${method} not scripted`);
};
const approve = (token, spender, amount, block) => { chainState.erc20[`${lc(token)}:${lc(spender)}`] = amount; chainState.logs.push({ address: lc(token), blockNumber: `0x${block.toString(16)}`, topics: [W.TOPICS.approval, pad(OWNER), pad(spender)], data: `0x${word(amount)}` }); };
const approveP2 = (token, spender, amount, expiration, block) => { chainState.p2[`${lc(token)}:${lc(spender)}`] = { amount, expiration }; chainState.logs.push({ address: W.PERMIT2, blockNumber: `0x${block.toString(16)}`, topics: [W.TOPICS.p2Approval, pad(OWNER), pad(token), pad(spender)], data: `0x${word(amount)}${word(expiration)}` }); };
const cfg = (o = {}) => ({ ...AA.alertConfig, enabled: true, ...o });
const pass = (o = {}) => AA.checkAllowances({ rpc, chains: ['base-sepolia'], force: true, now: NOW0, cfg: cfg(), owners: async () => OWNER, ...o });

if (child === 'pure') {
  const L = AA.loadAlertConfig;
  const s = (row) => ({ unlimited: false, raw: '5', codes: ['unknown_spender'], severity: 'low', block: 10, ...row });
  const changed = [
    AA.isChanged(null, s()), AA.isChanged(s(), s({ unlimited: true })), AA.isChanged(s(), s({ raw: '6' })), AA.isChanged(s(), s({ codes: ['spender_eoa', 'unknown_spender'] })), AA.isChanged(s(), s({ block: 11 })),
    AA.isChanged(s(), s()), AA.isChanged(s({ unlimited: true, raw: String(MAX) }), s({ unlimited: true, raw: String(MAX - 7n) })),
  ].map((x) => (x ? 'T' : 'F')).join(',');
  const row = (codes) => ({ flags: codes.map((code) => ({ code })) });
  const risky = [row(['unlimited_unknown_spender']), row(['spender_eoa']), row(['denylisted']), row(['unlimited_permit2', 'stale']), row(['long_expiry'])].map((r) => (AA.isRisky(r) ? 'T' : 'F')).join(',');
  const card = { id: 'a1b2c3d4e5f6', tag: '0123456789abcdef', chain: 'base-sepolia', owner: OWNER, kind: 'erc20', token: A('7'), symbol: '<b>x</b>&', tokenKnown: true, symbolSource: 'curated', spender: A('a'), severity: 'high', reasons: ['unlimited allowance to a spender Leeway does not know'], amount: 'unlimited' };
  const text = AA.alertText(card);
  const kb = AA.cardButtons(card), kb2 = AA.cardButtons({ ...card, kind: 'permit2' }), kb3 = AA.cardButtons({ ...card, tokenKnown: false });
  const unk = AA.alertText({ ...card, tokenKnown: false });
  const done = AA.cardButtons({ ...card, status: 'done', result: { status: 'nothing_to_revoke' } })[0]?.[0]?.text, done2 = AA.cardButtons({ ...card, status: 'done', result: { status: 'sent' } })[0]?.[0]?.text;
  out({
    defaultOff: L({}).cfg.enabled === false && AA.alertConfig.enabled === false, on: L({ LEEWAY_ALLOWANCE_ALERTS: 'on' }).cfg.enabled,
    badError: L({ LEEWAY_ALLOWANCE_ALERTS: 'maybe' }).errors.length === 1, badNumError: L({ LEEWAY_ALLOWANCE_ALERTS_INTERVAL_MIN: '1' }).errors.length === 1,
    changed, risky, text, escaped: text.includes('&lt;b&gt;x&lt;/b&gt;&amp;') && !text.includes('<b>x</b>'),
    kb, buttons: kb.length === 1 && kb[0][0].callback_data === 'rv:a1b2c3d4e5f6:0123456789abcdef' && Buffer.byteLength(kb[0][0].callback_data) <= 64 && kb2.length === 0,
    unknown: kb3.length === 0 && /unknown token, verify the contract/.test(unk) && /calls itself “&lt;b&gt;x&lt;\/b&gt;&amp;”: unverified/.test(unk) && /no one-tap revoke/.test(unk),
    doneText: `${done}|${done2}`,
  });
}

if (child === 'main') {
  const { getApproval, callbackTag, hashParams } = await import('../src/approvals.js');
  const S_UNL = A('a');
  // a limited approval to a pinned spender (Permit2) that is not risky, open before alerts start
  approve(USDC, W.PERMIT2, 10n ** 6n, LATEST - 5000);
  const r0 = await pass();
  const st0 = AA.allowanceAlertState();
  const baseline = { sent: tgSends().length, baselined: Boolean(st0.chains[`base-sepolia:${OWNER}`]?.baselined), rows: r0.chains[0]?.rows };
  approve(USDC, S_UNL, MAX, LATEST - 10);
  const n1 = tg().calls.length;
  const r1 = await pass({ now: NOW0 + 60_000 });
  const s1 = tgSends(n1);
  const first = { cards: s1.length, queued: r1.queued.length, button: Boolean(s1[0]?.body?.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data?.startsWith('rv:')), text: s1[0]?.body?.text };
  const n2 = tg().calls.length;
  const r2 = await pass({ now: NOW0 + 120_000 });
  const again = { cards: tgSends(n2).length, queued: r2.queued.length };
  const r3 = await pass({ now: NOW0 + 180_000, force: false });
  const recent = r3.chains[0]?.skipped ?? null;

  const data = s1[0]?.body?.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data ?? '';
  const mid = s1[0] ? Object.values(tg().messages).find((x) => x.text === s1[0].body.text)?.message_id : null;
  const approvalsCount = () => { try { return JSON.parse(fs.readFileSync(process.env.LEEWAY_APPROVALS, 'utf8')).items?.length ?? 0; } catch { return 0; } };
  const off = TG.handleCallback({ from: { id: 4242 }, message: { message_id: mid, chat: { id: 4242 } }, data });
  TG.onRevokePress((p) => AA.handleRevokePress(p));
  const strangerNote = TG.handleCallback({ from: { id: 999, username: 'mallory' }, message: { message_id: mid, chat: { id: 999 } }, data });
  await AA.pendingRevokes();
  const stranger = { note: strangerNote, approvals: approvalsCount(), signed: signedTx().length, offNote: off };
  const forged = TG.handleCallback({ from: { id: 4242 }, message: { message_id: mid, chat: { id: 4242 } }, data: data.replace(/:[0-9a-f]{16}$/, ':ffffffffffffffff') });

  // one $0 transaction already this hour and LEEWAY_MAX_TX_PER_HOUR=1: the policy asks for a human (velocity)
  (await import('../src/policy.js')).record({ valueUsd: 0, counterparty: A('9'), memo: 'tx seed on base-sepolia' });
  const n3 = tg().calls.length;
  const note = TG.handleCallback({ from: { id: 4242, username: 'owner' }, message: { message_id: mid, chat: { id: 4242 } }, data });
  const [res] = await AA.pendingRevokes();
  const after = tg().calls.slice(n3);
  const card = Object.values(AA.allowanceAlertState().cards)[0];
  const ap = card?.approvalId ? getApproval(card.approvalId) : null;
  const rec = (() => { try { return JSON.parse(fs.readFileSync(process.env.LEEWAY_APPROVALS, 'utf8')).items.find((x) => x.id === card?.approvalId); } catch { return null; } })();
  const press = {
    // the parked request is bound to exactly this call: a transaction to the token with approve(spender, 0) and no value
    note, status: res?.status, approvalKind: ap?.kind, bound: rec?.paramsHash === hashParams({ kind: 'tx', chain: 'base-sepolia', to: USDC, data: lc(W.erc20RevokeData(S_UNL)), value: '0' }), signed: signedTx().length,
    approvalCard: after.some((c) => c.method === 'sendMessage' && /approval needed/.test(c.body.text) && JSON.stringify(c.body.reply_markup ?? {}).includes(`ap:${card?.approvalId}`)),
    waitsMsg: after.some((c) => c.method === 'sendMessage' && /waits for your approval/.test(c.body.text)),
    edited: after.find((c) => c.method === 'editMessageReplyMarkup')?.body?.reply_markup?.inline_keyboard?.[0]?.[0]?.text ?? null,
    reason: res?.result?.reason ?? res?.result?.error ?? null,
  };
  const approved = card?.approvalId ? TG.handleCallback({ from: { id: 4242, username: 'owner' }, message: { message_id: 999, chat: { id: 4242 } }, data: `ap:${card.approvalId}:${callbackTag(card.approvalId, 'ap')}` }) : null;
  const note2 = TG.handleCallback({ from: { id: 4242, username: 'owner' }, message: { message_id: mid, chat: { id: 4242 } }, data });
  const [res2] = await AA.pendingRevokes();
  const sig = signedTx();
  const signedTo = lc(sig[0]?.tx?.to), signedData = lc(sig[0]?.tx?.data);
  const ap2 = card?.approvalId ? getApproval(card.approvalId) : null;
  const second = { approved, note: note2, status: res2?.status, signed: sig.length, signedTo, signedData, used: Boolean(ap2?.used), approval: ap2 && { status: ap2.status, used: ap2.used }, reason: res2?.result?.reason ?? null, stub: JSON.stringify(sig[0] ?? null).slice(0, 200) };
  const chat = tg().calls.filter((c) => c.method === 'sendMessage' || c.method === 'editMessageReplyMarkup').map((c) => ({ text: c.body.text ?? '(buttons edited)', buttons: (c.body.reply_markup?.inline_keyboard ?? []).flat().map((x) => x.text).join(' | ') }));
  out({ baseline, first, again, recent, stranger, forged, press, second, token: USDC, revokeData: lc(W.erc20RevokeData(S_UNL)), chat });
}

if (child === 'allowed') {
  await pass();
  const S = A('a');
  approve(USDC, S, MAX, LATEST - 10);
  await pass({ now: NOW0 + 60_000 });
  const sent = tgSends().find((c) => c.body.reply_markup);
  const data = sent?.body?.reply_markup?.inline_keyboard?.[0]?.[0]?.callback_data ?? '';
  const offNote = TG.handleCallback({ from: { id: 4242 }, message: { message_id: 100, chat: { id: 4242 } }, data });
  TG.onRevokePress((p) => AA.handleRevokePress(p));
  const n = tg().calls.length;
  const note = TG.handleCallback({ from: { id: 4242, username: 'owner' }, message: { message_id: 100, chat: { id: 4242 } }, data });
  const [res] = await AA.pendingRevokes();
  const sig = signedTx();
  let approvals = 0;
  try { approvals = JSON.parse(fs.readFileSync(process.env.LEEWAY_APPROVALS, 'utf8')).items?.length ?? 0; } catch { approvals = 0; }
  out({ note, offNote, status: res?.status, signed: sig.length, signedTo: lc(sig[0]?.tx?.to), signedData: lc(sig[0]?.tx?.data), approvals, notSent: tgSends(n).some((c) => /Signed but not sent/.test(c.body.text)), token: USDC, revokeData: lc(W.erc20RevokeData(S)) });
}

if (child === 'rpcfail') {
  const S_EOA = A('5');
  chainState.codes[S_EOA] = '0x'; // a wallet
  approve(USDC, S_EOA, MAX, LATEST - 100); // risky, open before alerts start
  chainState.down = true;
  const r0 = await pass();
  const st0 = AA.allowanceAlertState();
  const down = { baselined: Boolean(st0.chains[`base-sepolia:${OWNER}`]?.baselined), sent: tgSends().length, err: r0.chains[0] };
  chainState.down = false;
  const n1 = tg().calls.length;
  const r1 = await pass({ now: NOW0 + 60_000 });
  const s1 = tgSends(n1);
  const back = { cards: s1.filter((c) => c.body.reply_markup).length, summary: s1.filter((c) => /already open/.test(c.body.text)).length, baselined: Boolean(AA.allowanceAlertState().chains[`base-sepolia:${OWNER}`]?.baselined), r: r1.chains[0] };
  chainState.failCall.add(`${USDC}:${S_EOA}`);
  const n2 = tg().calls.length;
  const r2 = await pass({ now: NOW0 + 120_000 });
  const flaky = { cards: tgSends(n2).length, complete: r2.chains[0]?.complete };
  chainState.failCall.clear();
  const n3 = tg().calls.length;
  await pass({ now: NOW0 + 180_000 });
  out({ down, back, flaky, again: { cards: tgSends(n3).length } });
}

if (child === 'ratelimit') {
  await pass(); // baseline (nothing open)
  approve(USDC, A('a'), MAX, LATEST - 40);
  approve(USDC, A('b'), MAX, LATEST - 30);
  approve(USDC, A('c'), MAX, LATEST - 20);
  approve(USDC, A('d'), 5n, LATEST - 10); // denylisted spender (LEEWAY_DENYLIST): critical
  approveP2(USDC, A('6'), (1n << 160n) - 1n, Math.floor(NOW0 / 1000) + 86_400 * 10, LATEST - 5);
  const n1 = tg().calls.length;
  const r1 = await pass({ now: NOW0 + 60_000, cfg: cfg({ maxPerHour: 2 }) });
  const s1 = tgSends(n1);
  const first = { sent: s1.length, critical: s1.filter((c) => /\[critical\]/.test(c.body.text)).length, held: r1.held, queued: r1.queued.length };
  const p2msg = Object.values(AA.allowanceAlertState().cards).find((c) => c.kind === 'permit2');
  const n2 = tg().calls.length;
  const r2 = await AA.deliverQueued({ now: NOW0 + 60_000 + 3_600_001, cfg: cfg({ maxPerHour: 2 }) });
  const later = { sent: tgSends(n2).length, held: r2.held };
  const p2sent = [...tg().calls].reverse().find((c) => c.method === 'sendMessage' && /Permit2 allowance/.test(c.body.text));
  // with no Telegram card sent (send returns null), the text still goes to the other channels through notify
  const seen = [];
  approve(USDC, A('e'), MAX, LATEST - 1);
  await pass({ now: NOW0 + 2 * 3_600_000, send: async () => null, notify: async (m) => { seen.push(m); return ['webhook']; } });
  const noTg = seen.some((m) => m.telegram === false && m.webhook?.type === 'allowance_alert' && /new risky allowance/.test(m.html));
  out({ first, permit2: { button: Boolean(p2sent?.body?.reply_markup), text: p2sent?.body?.text ?? (p2msg ? AA.alertText(p2msg) : null) }, later, noTg });
}
out({ error: `unknown case ${child}` });
