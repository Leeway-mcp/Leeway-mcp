// Crew Pass test (offline): config and exclusions (fail closed), the EIP-4361 message, join codes and nonces (single
// use, expiry, cross-account), EOA and ERC-1271 signatures (mock), one wallet per member and moving a wallet, the
// window minimum from Transfer logs (per-transaction netting, own-wallet transfers, the log cache), pass states
// (pending countdown, grace, pause, resume, removal), the pass-the-bag attack, Wallet Watch allowance in the store
// (the M2 interface), the bot commands, /delete wiping every byte, the HTTP API (validation, CORS, rate limits,
// trusted proxy) and the bot token never logged. Fake Telegram, fake JSON-RPC; one real local HTTP listen.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { hashMessage } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { createSiweMessage, parseSiweMessage } from 'viem/siwe';
import { createCrewBot, COMMANDS } from '../bot.mjs';
import { HERE, loadCrewConfig, makeExclusions, normalizeCrewConfig } from '../lib/config.mjs';
import { createHolding } from '../lib/holding.mjs';
import { ANTI_PHISHING, LinkError, SIWE, accountLabel, buildMessage, codeHashOf, createLinker, makeSignatureVerifier, statementFor } from '../lib/link.mjs';
import { createRecheckMonitor, createRecheckWatchdog, eventMessage, evaluateMember, passView, runDue, runRecheck, transition } from '../lib/recheck.mjs';
import { classify } from '../lib/watch/rpc.mjs';
import { DAY, RETENTION, RETENTION_EVERY_MS, openStore } from '../lib/store.mjs';
import { LIMITS, createCrewApi, handoverOffset, makeLaunchSwitch, reusedBotToken } from '../server.mjs';
import { ZERO, makeChain, makeTelegramFake, tok } from './fixtures.mjs';

let failed = 0; let passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) passed++; else failed++; };
const tmp = fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'leeway-crew-'));
const BOT_TOKEN = '987654321:CREW-SECRET-BOT-TOKEN-never-log';
const OWNER = '4242';
const key = (n) => '0x' + n.toString(16).padStart(64, '0');
const acct = (n) => privateKeyToAccount(key(0xc0de00 + n));
const SINK = '0x000000000000000000000000000000000000a11c';
const err = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };
const RAW = JSON.parse(fs.readFileSync(path.join(HERE, 'config.json'), 'utf8'));
const exclFile = path.join(tmp, 'excluded.json');
fs.writeFileSync(exclFile, JSON.stringify({ addresses: [] }));
// The state-machine simulations below predate the two-read activation rule (red team AO P2-2) and check other things;
// they run with activationConfirmMs 0 (only possible on the in-memory object: config.json cannot go below 15 minutes).
// The rule itself is tested with the real value ("AO P2-2" below): pass { confirm: true }.
const mkCfg = ({ confirm = false, ...over } = {}) => { const c = normalizeCrewConfig({ ...RAW, deployBlock: 100, confirmations: 5, thresholdTokens: '1000', exclusionsFile: exclFile, ...over }, HERE, {}); return confirm ? c : { ...c, activationConfirmMs: 0 }; };

function world({ cfgOver = {}, dbFile = ':memory:', cacheDir = null, launched = () => true } = {}) {
  const chain = makeChain();
  const cfg = mkCfg(cfgOver);
  const now = () => chain.nowMs();
  const store = openStore(dbFile, { cfg, now });
  const exclusions = makeExclusions(cfg);
  const holding = createHolding({ rpc: { request: (x) => chain.request(x) }, cfg, cacheDir, now, snapshotMaxAgeMs: 0 });
  const verifier = makeSignatureVerifier({ rpcUrl: 'http://rpc.test', fetchImpl: chain.fetch });
  const logs = [];
  const log = (s) => logs.push(String(s));
  const linker = createLinker({ store, cfg, verifier, exclusions, now, log });
  const tg = makeTelegramFake();
  const bot = createCrewBot({ token: BOT_TOKEN, store, cfg, linker, holding, exclusions, now, log, fetchImpl: tg.fetch, ownerId: OWNER, launched });
  const evaluate = (memberId, reason) => evaluateMember({ store, holding, cfg, exclusions, memberId, reason, now, log, notify: reason === 'link' ? null : bot.notify });
  const recheck = () => runRecheck({ store, holding, cfg, exclusions, notify: bot.notify, now, log, sleep: async () => {} });
  let uid = 0;
  const say = async (from, text, { type = 'private', tick = true } = {}) => { if (tick) chain.head++; return bot.handleUpdate({ update_id: ++uid, message: { message_id: uid, chat: { id: from, type }, from: { id: from }, text } }); };
  /** /crew-style link: code -> nonce -> personal_sign -> link -> immediate evaluation (as the API does). */
  async function link(tgId, account, { evaluateNow = true, label = `@user${tgId}` } = {}) {
    const { code } = linker.issueCode(tgId, tgId, label);
    const n = linker.nonce({ code, address: account.address });
    const signature = await account.signMessage({ message: n.message });
    const r = await linker.link({ code, address: account.address, message: n.message, signature });
    if (evaluateNow) { await evaluate(r.memberId, 'link'); if (r.movedFrom) await evaluate(r.movedFrom, 'moved'); }
    return r;
  }
  const state = (tgId) => store.getMemberByTg(tgId)?.state;
  return { chain, cfg, now, store, exclusions, holding, verifier, linker, tg, logs, bot, evaluate, recheck, say, link, state };
}

/* ================= config ================= */
{
  const shipped = loadCrewConfig(path.join(HERE, 'config.json'), {});
  check('config.json: owner values (threshold 500,000 $LEEWAY, window 72 h, grace 48 h, free 1 wallet / 1 chain, crew 10, Base + Robinhood, @LeewayProBot)',
    shipped.thresholdTokens === '500000' && shipped.thresholdWei === tok(500000) && shipped.windowHours === 72 && shipped.graceHours === 48
    && shipped.freeTier.wallets === 1 && shipped.freeTier.chains === 1 && shipped.crewTier.wallets === 10 && shipped.launchChains.join() === 'base,robinhood' && shipped.botUsername === 'LeewayProBot');
  const devDefaults = normalizeCrewConfig({ token: RAW.token, chainId: 4663, decimals: 18, launchChains: ['base', 'robinhood'] }, HERE, {});
  check('defaults for dev and tests: threshold null (not open), window 72 h, grace 48 h, free 1/1, crew 10', devDefaults.thresholdWei === null && devDefaults.windowHours === 72 && devDefaults.graceHours === 48 && devDefaults.freeTier.wallets === 1 && devDefaults.freeTier.chains === 1 && devDefaults.crewTier.wallets === 10);
  const bad = (over) => { try { normalizeCrewConfig({ ...RAW, ...over }, HERE, {}); return false; } catch { return true; } };
  check('config: grace not shorter than the window is refused (pass-the-bag safety)', bad({ graceHours: 72 }) && bad({ graceHours: 100 }));
  check('config: fractional / zero / text thresholds, wrong token, unknown chain, bad bot username refused',
    bad({ thresholdTokens: '1.5' }) && bad({ thresholdTokens: 0 }) && bad({ thresholdTokens: 'lots' }) && bad({ token: '0x' + '1'.repeat(40) }) && bad({ launchChains: ['solana'] }) && bad({ botUsername: 'LeewayPro' }) && bad({ crewTier: { wallets: 0 } }));
  check('config: env CREW_BOT_USERNAME sets the bot username', normalizeCrewConfig({ ...RAW, botUsername: null }, HERE, { CREW_BOT_USERNAME: 'LeewayProBot' }).botUsername === 'LeewayProBot');
  check('reusedBotToken: the Crew bot may not be another Leeway bot', reusedBotToken('111:a', { RADAR_BOT_TOKEN: '111:b' }) === 'RADAR_BOT_TOKEN' && reusedBotToken('111:a', { RADAR_BOT_TOKEN: '222:b' }) === null);
}

/* ================= exclusions: fail closed ================= */
{
  const f = path.join(tmp, 'excl-test.json');
  const cfg = mkCfg({ exclusionsFile: f, excludedAddresses: [] });
  const ex = makeExclusions(cfg);
  const base = ex();
  check('exclusions: no file -> zero, 0x…dEaD and the token are still excluded', base.has(ZERO) && base.has('0x000000000000000000000000000000000000dead') && base.has(RAW.token));
  const listed = '0x' + '7e'.repeat(20);
  fs.writeFileSync(f, JSON.stringify({ addresses: [{ address: listed, label: 'Team vesting', reason: 'locked', source: 'https://example.org/lock' }] }));
  check('exclusions: community/supply/excluded.json entries are excluded', ex().has(listed));
  fs.writeFileSync(f, '{ not json'); fs.utimesSync(f, new Date(), new Date(Date.now() + 5000));
  check('exclusions: a malformed file throws (fail closed)', (() => { try { ex(); return false; } catch (e) { return /invalid/.test(e.message); } })());
  fs.writeFileSync(f, JSON.stringify({ addresses: [{ address: listed, label: 'x', reason: 'y' }] })); fs.utimesSync(f, new Date(), new Date(Date.now() + 10_000));
  check('exclusions: an entry without a public source throws (fail closed)', (() => { try { ex(); return false; } catch { return true; } })());
  fs.writeFileSync(f, JSON.stringify({ addresses: [] })); fs.utimesSync(f, new Date(), new Date(Date.now() + 15_000));
  check('exclusions: a fixed file is picked up without a restart', ex().size === base.size);
  check('exclusions: the shipped community/supply/excluded.json validates', makeExclusions(loadCrewConfig(path.join(HERE, 'config.json'), {}))().size >= 4);
}

/* ================= the signed message (EIP-4361) ================= */
{
  const a = acct(1);
  const issuedAt = Date.parse('2027-01-10T10:00:00Z');
  const msg = buildMessage({ address: a.address.toLowerCase(), tgUserId: '123456789', nonce: 'AbC123xyzAbC123xyzAbC123xyzAbC12', issuedAt, expiresAt: issuedAt + 600_000 });
  const lines = msg.split('\n');
  const p = parseSiweMessage(msg);
  check('message: EIP-4361 header for leeway.icu, checksummed address', lines[0] === 'leeway.icu wants you to sign in with your Ethereum account:' && lines[1] === a.address);
  check('message: statement binds the Telegram account and says it is not a transaction', lines[3] === statementFor('123456789') && /Telegram account 123456789/.test(lines[3]) && /not a transaction and cannot move funds/.test(lines[3]));
  check('message: URI https://leeway.icu/crew, version 1, chain 4663, nonce, issued and expiration (+10 min)', p.uri === 'https://leeway.icu/crew' && p.version === '1' && p.chainId === 4663 && p.nonce === 'AbC123xyzAbC123xyzAbC123xyzAbC12' && p.issuedAt.toISOString() === '2027-01-10T10:00:00.000Z' && p.expirationTime.toISOString() === '2027-01-10T10:10:00.000Z');
  check('message: SIWE constants are fixed (domain, URI, chain)', SIWE.domain === 'leeway.icu' && SIWE.uri === 'https://leeway.icu/crew' && SIWE.chainId === 4663);
  check('anti-phishing sentence is exact', ANTI_PHISHING === 'Leeway never asks you to send tokens, approve tokens or sign a transaction to join. Only one sign-in message.');
}

/* ================= linking: codes, nonces, signatures ================= */
{
  const closed = world({ cfgOver: { thresholdTokens: null } });
  const e1 = await err(() => closed.linker.issueCode(500, 500));
  check('closed (threshold null): no join codes (503 closed)', e1 instanceof LinkError && e1.status === 503 && e1.code === 'closed');

  const w = world();
  const A = acct(1); const B = acct(2); const C = acct(3);
  // happy path
  const { code, url, expiresAt } = w.linker.issueCode(1001, 1001);
  check('join code: 24 URL-safe characters, link to leeway.icu/crew/join.html?c=, valid 10 minutes, stored hashed only', /^[A-Za-z0-9_-]{24}$/.test(code) && url === `https://leeway.icu/crew/join.html?c=${code}` && expiresAt - w.now() === 600_000 && !w.store.db.prepare('SELECT code_hash FROM codes').all().some((r) => r.code_hash.includes(code)) && w.store.getCode(codeHashOf(code)));
  const n = w.linker.nonce({ code, address: A.address });
  check('nonce: SIWE parameters plus the exact message, 32-char alphanumeric nonce, expires in 10 minutes', n.domain === 'leeway.icu' && n.chainId === 4663 && /^[A-Za-z0-9]{32}$/.test(n.nonce) && Date.parse(n.expirationTime) - Date.parse(n.issuedAt) === 600_000 && n.message.includes(`Nonce: ${n.nonce}`) && n.statement === statementFor('1001'));
  const noAddr = w.linker.nonce({ code });
  check('nonce without an address: parameters only (no message)', noAddr.address === null && !noAddr.message && noAddr.nonce !== n.nonce);
  const sig = await A.signMessage({ message: n.message });
  const r = await w.linker.link({ code, address: A.address, message: n.message, signature: sig });
  check('link: EOA signature recovered locally, wallet linked to the Telegram account', r.kind === 'eoa' && r.tgUserId === '1001' && w.store.walletOwner(A.address) === r.memberId && !r.movedFrom);
  const reuse = await err(() => w.linker.nonce({ code, address: A.address }));
  check('join code is single use: a used code gets no new nonce (410 code_used)', reuse?.status === 410 && reuse.code === 'code_used');

  // wrong domain / wrong chain, and the nonce survives these refusals
  const { code: c2 } = w.linker.issueCode(1002, 1002);
  const n2 = w.linker.nonce({ code: c2, address: B.address });
  const forge = (over) => createSiweMessage({ domain: 'leeway.icu', address: B.address, statement: n2.statement, uri: n2.uri, version: '1', chainId: 4663, nonce: n2.nonce, issuedAt: new Date(n2.issuedAt), expirationTime: new Date(n2.expirationTime), ...over });
  const evil = forge({ domain: 'leeway-crew.example' });
  const eDom = await err(() => w.linker.link({ code: c2, address: B.address, message: evil, signature: '0x' }));
  check('wrong domain refused (400 wrong_domain), before the nonce is spent', eDom?.code === 'wrong_domain' && !w.store.getNonce(n2.nonce).usedAt);
  const eChain = await err(async () => w.linker.link({ code: c2, address: B.address, message: forge({ chainId: 1 }), signature: await B.signMessage({ message: forge({ chainId: 1 }) }) }));
  check('wrong chain refused (400 wrong_chain)', eChain?.code === 'wrong_chain');
  const eUri = await err(async () => w.linker.link({ code: c2, address: B.address, message: forge({ uri: 'https://leeway.icu/other' }), signature: '0x' }));
  check('wrong URI refused', eUri?.code === 'wrong_uri');
  const otherTg = forge({ statement: statementFor('9999') });
  const eStmt = await err(async () => w.linker.link({ code: c2, address: B.address, message: otherTg, signature: await B.signMessage({ message: otherTg }) }));
  check('a message naming another Telegram account is refused (message_mismatch)', eStmt?.code === 'message_mismatch');
  const extra = forge({ resources: ['https://evil.example/x'] });
  check('a message with extra lines is refused (exact match)', (await err(async () => w.linker.link({ code: c2, address: B.address, message: extra, signature: await B.signMessage({ message: extra }) })))?.code === 'message_mismatch');
  const eWrongAddr = await err(async () => w.linker.link({ code: c2, address: C.address, message: n2.message, signature: await C.signMessage({ message: n2.message }) }));
  check('a message made for another wallet is refused (wrong_address)', eWrongAddr?.code === 'wrong_address');

  // bad signature spends the nonce; reusing it fails
  const eSig = await err(async () => w.linker.link({ code: c2, address: B.address, message: n2.message, signature: await C.signMessage({ message: n2.message }) }));
  check('a signature from another key is refused (401 bad_signature)', eSig?.status === 401 && eSig.code === 'bad_signature');
  const eReuse = await err(async () => w.linker.link({ code: c2, address: B.address, message: n2.message, signature: await B.signMessage({ message: n2.message }) }));
  check('reused nonce refused (409 nonce_used): each sign-in request works once', eReuse?.status === 409 && eReuse.code === 'nonce_used');

  // cross-account nonce
  const { code: cA } = w.linker.issueCode(1003, 1003); const { code: cB } = w.linker.issueCode(1004, 1004);
  const nA = w.linker.nonce({ code: cA, address: C.address });
  const sA = await C.signMessage({ message: nA.message });
  const eCross = await err(() => w.linker.link({ code: cB, address: C.address, message: nA.message, signature: sA }));
  check('cross-account nonce refused (403 nonce_other_account): a request made for one Telegram account cannot link another', eCross?.status === 403 && eCross.code === 'nonce_other_account' && !w.store.walletOwner(C.address));

  // expiry
  const nExp = w.linker.nonce({ code: cA, address: C.address });
  const sExp = await C.signMessage({ message: nExp.message });
  w.chain.head += 55; // 11 minutes
  const eExp = await err(() => w.linker.link({ code: cA, address: C.address, message: nExp.message, signature: sExp }));
  check('a signature sent after the join link expired is refused (410 code_expired: link() checks the code, not only the nonce)', eExp?.status === 410 && eExp.code === 'code_expired');
  check('a refused attempt leaves no wallet address in the nonce row', w.store.getNonce(nExp.nonce).address === null && w.store.getNonce(n2.nonce).address === null);
  { // a nonce fetched late never outlives its join code
    const { code: cL } = w.linker.issueCode(1012, 1012);
    w.chain.head += 45; // 9 minutes
    const nL = w.linker.nonce({ code: cL, address: C.address });
    check('a nonce fetched at minute 9 expires with the join code at minute 10 (not 10 minutes later)', Date.parse(nL.expirationTime) <= w.store.getCode(codeHashOf(cL)).expiresAt);
  }
  const eCodeExp = await err(() => w.linker.nonce({ code: cA, address: C.address }));
  check('expired join code gets no nonce (410 code_expired)', eCodeExp?.code === 'code_expired');

  // replaced codes, limits, exclusions, bad input
  const first = w.linker.issueCode(1005, 1005).code; w.linker.issueCode(1005, 1005);
  check('a newer join link replaces the older one (410 code_replaced)', (await err(() => w.linker.nonce({ code: first })))?.code === 'code_replaced');
  for (let i = 0; i < 3; i++) w.linker.issueCode(1005, 1005);
  check('at most 5 join links per hour per account (429)', (await err(() => w.linker.issueCode(1005, 1005)))?.status === 429);
  const { code: cN } = w.linker.issueCode(1006, 1006);
  for (let i = 0; i < 5; i++) w.linker.nonce({ code: cN });
  check('at most 5 sign-in requests per join link (429)', (await err(() => w.linker.nonce({ code: cN })))?.status === 429);
  const { code: cX } = w.linker.issueCode(1007, 1007);
  check('excluded addresses (0x…dEaD) get no message (403 excluded)', (await err(() => w.linker.nonce({ code: cX, address: '0x000000000000000000000000000000000000dEaD' })))?.code === 'excluded');
  check('unknown code 404, malformed code 400', (await err(() => w.linker.nonce({ code: 'A'.repeat(24) })))?.status === 404 && (await err(() => w.linker.nonce({ code: 'short' })))?.status === 400);

  // ERC-1271 contract wallet via mock
  const SAFE = '0x00000000000000000000000000000000005afe01';
  const GOOD = '0x' + 'ab'.repeat(100);
  w.chain.code.set(SAFE, '0x6080604052');
  let expectedHash = null;
  w.chain.erc1271.set(SAFE, (hash, s) => s === GOOD && hash === expectedHash);
  const { code: cS } = w.linker.issueCode(1008, 1008);
  const nS = w.linker.nonce({ code: cS, address: SAFE });
  expectedHash = hashMessage(nS.message);
  const eBad1271 = await err(() => w.linker.link({ code: cS, address: SAFE, message: nS.message, signature: '0x' + 'cd'.repeat(100) }));
  check('ERC-1271: isValidSignature without the magic value is refused', eBad1271?.code === 'bad_signature');
  const nS2 = w.linker.nonce({ code: cS, address: SAFE });
  expectedHash = hashMessage(nS2.message);
  const r1271 = await w.linker.link({ code: cS, address: SAFE, message: nS2.message, signature: GOOD });
  check('ERC-1271: a contract wallet that returns 0x1626ba7e for the EIP-191 hash is linked (read-only eth_call)', r1271.kind === 'erc1271' && w.chain.calls.some((c) => c.method === 'eth_call' && c.params[0].to === SAFE));
  const REV = '0x00000000000000000000000000000000005afe02';
  w.chain.code.set(REV, '0x60'); w.chain.erc1271.set(REV, () => 'revert');
  const { code: cR } = w.linker.issueCode(1009, 1009); const nR = w.linker.nonce({ code: cR, address: REV });
  check('ERC-1271: a contract that reverts (pools, exchanges) cannot be linked', (await err(() => w.linker.link({ code: cR, address: REV, message: nR.message, signature: GOOD })))?.code === 'bad_signature');
  w.chain.failMethods.add('eth_getCode');
  const nR2 = w.linker.nonce({ code: cR, address: REV });
  const eDown = await err(() => w.linker.link({ code: cR, address: REV, message: nR2.message, signature: GOOD }));
  check('ERC-1271: chain unreadable -> 503 chain_unavailable, nothing linked', eDown?.status === 503 && eDown.code === 'chain_unavailable' && !w.store.walletOwner(REV));
  w.chain.failMethods.clear();
  const NOCODE = acct(9);
  const { code: cE } = w.linker.issueCode(1010, 1010); const nE = w.linker.nonce({ code: cE, address: NOCODE.address });
  check('a non-65-byte signature for a wallet without code is refused', (await err(() => w.linker.link({ code: cE, address: NOCODE.address, message: nE.message, signature: GOOD })))?.code === 'bad_signature');

  // one wallet backs one member; another account signing for it starts a move with a notice period (M3)
  const before = w.store.walletOwner(A.address);
  const moved = await w.link(1011, A, { evaluateNow: false });
  check('one wallet backs one member: another account signing for it only starts a move; the wallet stays with its member for the notice period (= the window)', !moved.movedFrom && moved.pendingMove?.from === before && moved.pendingMove.effectiveAt - w.now() === w.cfg.windowMs && w.store.walletOwner(A.address) === before && w.store.walletsOf(moved.memberId).length === 0);
  const twice = await w.link(1011, A, { evaluateNow: false });
  check('signing again from the account it would move to changes nothing', twice.already === true && twice.pendingMove && w.store.walletOwner(A.address) === before);
  w.chain.advanceHours(71);
  check('before the notice period ends nothing moves', w.store.processDueMoves().length === 0 && w.store.walletOwner(A.address) === before);
  w.chain.advanceHours(1.1);
  const done = w.store.processDueMoves();
  check('after the notice period the wallet moves, and the member it left is marked to pause at once', done.length === 1 && done[0].from === before && w.store.walletOwner(A.address) === moved.memberId && w.store.walletsOf(before).length === 0 && w.store.getMember(before).removalPending === 1);
  const again = await w.link(1011, A, { evaluateNow: false });
  check('re-linking the same wallet to the same account is a no-op', again.already === true && !again.movedFrom && !again.pendingMove);
  const audits = w.store.auditList().map((x) => x.action);
  w.chain.advanceHours(2.2);
  const ret = w.store.runRetention(w.now());
  check('retention: expired join codes and nonces are gone within two hours (the privacy page says so)', ret.codes > 0 && ret.nonces > 0 && w.store.db.prepare('SELECT COUNT(*) AS n FROM codes').get().n === 0 && w.store.db.prepare('SELECT COUNT(*) AS n FROM nonces').get().n === 0);
  check('audit: link, move and relink recorded with the opaque member id only', audits.includes('wallet.link') && audits.includes('wallet.moved_away') && audits.includes('wallet.relink') && !w.store.auditList().some((x) => /0x[0-9a-f]{40}|1011/.test(`${x.subject} ${x.detail}`)));
}

/* ================= holding: window minimum from Transfer logs ================= */
{
  const w = world();
  const W1 = acct(11).address; const W2 = acct(12).address;
  w.chain.transfer(ZERO, W1, 1500);
  w.chain.advanceHours(80);
  let m = await w.holding.measure([W1]);
  check('window minimum: a wallet that held 1,500 for 80 hours has windowMin 1,500 (eligible)', m.current === tok(1500) && m.windowMin === tok(1500) && m.eligible && m.heldSince === null);
  w.chain.transfer(W1, SINK, 600); w.chain.advanceHours(1); w.chain.transfer(SINK, W1, 600);
  m = await w.holding.measure([W1]);
  check('window minimum: a dip to 900 inside the window counts even after topping up (windowMin 900, not eligible)', m.current === tok(1500) && m.windowMin === tok(900) && !m.eligible && m.heldSince !== null);
  const topUp = w.chain.timeOf(w.chain.head) * 1000;
  check('heldSince = when the balance went back above the threshold (the countdown starts there)', m.heldSince === topUp);
  // per-transaction netting: out and back in one transaction is not a dip
  const w2 = world();
  w2.chain.transfer(ZERO, W1, 1500); w2.chain.advanceHours(80);
  w2.chain.transfer(W1, SINK, 1500); w2.chain.transfer(SINK, W1, 1500, { sameTx: true });
  m = await w2.holding.measure([W1]);
  check('per-transaction netting: tokens taken and given back in one transaction (a router) are not a dip', m.windowMin === tok(1500) && m.eligible);
  // own wallets: a transfer between two linked wallets changes nothing; balances add up
  w2.chain.transfer(ZERO, W2, 100); w2.chain.advanceHours(80);
  w2.chain.transfer(W1, W2, 1000);
  m = await w2.holding.measure([W1, W2]);
  check('two linked wallets add up, and moving tokens between them is not a dip', m.current === tok(1600) && m.windowMin === tok(1600) && m.eligible);
  m = await w2.holding.measure([W1]);
  check('...but for one of them alone it is', m.windowMin === tok(500) && !m.eligible);
  m = await w2.holding.measure([W1, W2], { excluded: new Set([W1.toLowerCase()]) });
  check('an excluded wallet counts as zero', m.current === tok(1100) && !m.eligible);
  // new holder: bought now, held 0 before
  const w3 = world();
  w3.chain.advanceHours(100); w3.chain.transfer(ZERO, W1, 5000);
  m = await w3.holding.measure([W1]);
  check('a new holder has windowMin 0 until the window has passed', m.windowMin === 0n && !m.eligible && m.heldSince === w3.chain.timeOf(w3.chain.head) * 1000);
  // the head must be fresh
  w3.chain.lagSeconds = 3600;
  check('a stale chain head (RPC an hour behind) fails the snapshot', (await err(() => w3.holding.snapshot({ maxAgeMs: 0 })))?.message?.includes('stale'));
  // the Transfer-log cache: a second service start reads cached logs and fetches only new blocks
  const cacheDir = path.join(tmp, 'cache');
  const w4 = world({ cacheDir });
  w4.chain.transfer(ZERO, W1, 1500); w4.chain.advanceHours(80);
  const m4 = await w4.holding.measure([W1]);
  check('log cache: per-wallet Transfer logs are kept in SQLite (holding.db in the cache directory)', fs.existsSync(path.join(cacheDir, 'holding.db')) && w4.holding.cacheStats().wallets === 1 && m4.eligible);
  const getLogs = (c) => c.calls.filter((x) => x.method === 'eth_getLogs').map((x) => x.params[0]);
  const first = getLogs(w4.chain);
  const windowBlocks = (72 * 3600) / 12;
  check('holding reads only the member\'s wallets: every eth_getLogs names the wallet in topic1 or topic2, never the whole token history', first.length > 0 && first.every((f) => JSON.stringify(f.topics).includes(W1.slice(2).toLowerCase())));
  check('holding reads from the window start minus a margin, not from the deploy block', first.every((f) => Number(BigInt(f.fromBlock)) > 100 && Number(BigInt(f.fromBlock)) >= w4.chain.head - windowBlocks - 400));
  w4.chain.calls.length = 0; w4.chain.advanceHours(1);
  const h2 = createHolding({ rpc: { request: w4.chain.request }, cfg: w4.cfg, cacheDir, now: w4.now, snapshotMaxAgeMs: 0 });
  const headBefore = w4.chain.head - 300;
  const m2 = await h2.measure([W1]);
  const froms = getLogs(w4.chain).map((f) => Number(BigInt(f.fromBlock)));
  // the cache ends 15 minutes (75 blocks here) before the head: those newest blocks are read again (red team AO P2-2)
  check('log cache: a restart fetches only blocks after the cached ones', froms.length >= 1 && froms.every((f) => f > headBefore - 100) && m2.eligible, JSON.stringify(froms));
  h2.close(); w4.holding.close();
}

/* ================= holding: transfer spam, pruning, memory (H1) ================= */
{
  const w = world();
  const W1 = acct(13).address; const X = acct(14).address; const SPAMMER = '0x' + '5a'.repeat(20);
  w.chain.transfer(ZERO, W1, 1500);
  for (let i = 0; i < 200; i++) w.chain.transfer(SPAMMER, X, 0n); // zero-value spam aimed at the token, not at members
  for (let i = 0; i < 50; i++) w.chain.transfer(SPAMMER, W1, 0n); // and at a member wallet
  w.chain.transfer(W1, W1, 100); // to oneself
  w.chain.advanceHours(80);
  w.chain.transfer(SINK, W1, 1n); // one real 1-wei transfer in the window
  w.chain.advanceHours(1);
  const m = await w.holding.measure([W1]);
  check('zero-value and from == to transfers are never stored; transfers of other wallets are never fetched', w.holding.cacheStats().rows === 1 && m.windowMin === tok(1500) && m.eligible && m.logs === 1, JSON.stringify(w.holding.cacheStats()));
  // pruning: rows older than the window plus the margin go
  w.chain.advanceHours(80);
  w.chain.transfer(SINK, W1, 2n); w.chain.advanceHours(1);
  await w.holding.snapshot({ maxAgeMs: 0, wallets: [W1] });
  await w.holding.measure([W1]);
  check('rows older than the window plus one hour are pruned (only the new transfer is left)', w.holding.cacheStats().rows === 1);
  check('forget(): a wallet nobody links any more leaves the cache', w.holding.forget(new Set()) === 1 && w.holding.cacheStats().rows === 0 && w.holding.cacheStats().wallets === 0);
  // dipAt: the moment the balance first fell below the threshold (grace is anchored to it)
  const d = world();
  d.chain.transfer(ZERO, W1, 1500); d.chain.advanceHours(80);
  d.chain.transfer(W1, SINK, 1000); const dipT = d.chain.timeOf(d.chain.head) * 1000;
  d.chain.advanceHours(5); d.chain.transfer(W1, SINK, 100);
  const md = await d.holding.measure([W1]);
  check('dipAt is the first moment inside the window the balance was below the threshold', md.dipAt === dipT && !md.eligible);
  // the alarm: a wallet flooded with real (1-wei) transfers inside the window
  const alarms = [];
  const a = world();
  const ha = createHolding({ rpc: { request: a.chain.request }, cfg: a.cfg, now: a.now, snapshotMaxAgeMs: 0, alarm: (t) => alarms.push(t), limits: { alarmLogsPerWallet: 20, alarmTotalLogs: 1_000_000 } });
  a.chain.transfer(ZERO, W1, 1500); a.chain.advanceHours(80);
  for (let i = 0; i < 30; i++) a.chain.transfer(SPAMMER, W1, 1n);
  a.chain.advanceHours(1); // only blocks older than 15 minutes are cached (red team AO P2-2), and the alarm counts the cache
  const ma = await ha.measure([W1]);
  check('a wallet flooded with real transfers stays correct and raises one owner alarm (counts only, no address)', ma.eligible && alarms.length === 1 && !/0x[0-9a-f]{40}/i.test(alarms[0]), alarms.join(' | '));
  // the unconfirmed tail is read live and never cached
  const u = world();
  u.chain.transfer(ZERO, W1, 1500); u.chain.advanceHours(80);
  u.chain.transfer(W1, SINK, 1000); // inside the last 5 (unconfirmed) blocks
  const mu = await u.holding.measure([W1]);
  check('the unconfirmed tail counts (a fresh dip is seen) but is not cached', !mu.eligible && u.holding.cacheStats().rows === 0);
  // a node that refuses big ranges or many topic values: halved and remembered
  const r = world();
  r.chain.transfer(ZERO, W1, 1500); r.chain.advanceHours(80); r.chain.transfer(W1, SINK, 600);
  const req = r.chain.request; let refused = 0;
  const hr = createHolding({ rpc: { request: async (x) => { if (x.method === 'eth_getLogs') { const f = x.params[0]; if (Number(BigInt(f.toBlock)) - Number(BigInt(f.fromBlock)) > 5000) { refused++; throw new Error('query returned more than 10000 results'); } } return req(x); } }, cfg: r.cfg, now: r.now, snapshotMaxAgeMs: 0 });
  const mr = await hr.measure([W1]);
  check('a node that refuses a query for too many logs: that one wallet\'s range is halved and remembered for it, the shared range stays (red team AO P1-1); the result is the same', refused > 0 && mr.windowMin === tok(900) && hr.stats.splits > 0 && hr.tuning.maxRange === 5_000_000, JSON.stringify({ splits: hr.stats.splits, max: hr.tuning.maxRange }));
}

/* ================= pass states: pending, active, grace, paused, resumed ================= */
{
  const w = world();
  const a = acct(21);
  w.chain.transfer(ZERO, a.address, 1500);
  await w.link(2001, a);
  let mem = w.store.getMemberByTg(2001);
  let v = passView(mem, w.cfg, w.now());
  check('new holder: pending, countdown about 72 hours to active', mem.state === 'pending' && v.countdownMs > 71.9 * 3600_000 && v.countdownMs <= 72 * 3600_000);
  w.chain.advanceHours(71);
  await w.recheck();
  v = passView(w.store.getMemberByTg(2001), w.cfg, w.now());
  check('after 71 hours: still pending, about one hour left', w.state(2001) === 'pending' && v.countdownMs > 0 && v.countdownMs <= 3600_000);
  w.chain.advanceHours(2);
  let r = await w.recheck();
  check('after 73 hours: active, "You\'re crew." sent', w.state(2001) === 'active' && r.activated === 1 && /You're crew/.test(w.tg.last(2001)));
  w.chain.transfer(a.address, SINK, 600);
  r = await w.recheck();
  mem = w.store.getMemberByTg(2001);
  check('a dip below the threshold: grace, with a warning naming the end of grace', mem.state === 'grace' && r.grace === 1 && mem.graceEnds - w.now() <= 48 * 3600_000 && mem.graceEnds - w.now() > 47.9 * 3600_000 && /grace period/.test(w.tg.last(2001)) && /stay on until/.test(w.tg.last(2001)));
  check('grace keeps crew perks on (store.isCrew)', w.store.isCrew(mem));
  const graceEnds = mem.graceEnds;
  w.chain.advanceHours(1); w.chain.transfer(SINK, a.address, 600);
  const topUp = w.chain.timeOf(w.chain.head) * 1000;
  w.chain.advanceHours(45);
  r = await w.recheck();
  check('topped up during grace: still grace (the dip stays in the 72-hour window)', w.state(2001) === 'grace' && r.paused === 0);
  w.chain.head += Math.ceil((graceEnds - w.now()) / 12_000) + 300;
  r = await w.recheck();
  mem = w.store.getMemberByTg(2001);
  v = passView(mem, w.cfg, w.now());
  check('grace over: paused, perks off, notice says watches beyond the free tier are paused not deleted', mem.state === 'paused' && r.paused === 1 && !w.store.isCrew(mem) && /paused, not deleted/.test(w.tg.last(2001)));
  check('paused shows the countdown to resume (72 hours after the top-up)', v.activeAt === topUp + 72 * 3600_000 && v.countdownMs > 0);
  w.chain.head += Math.ceil((v.activeAt - w.now()) / 12_000) + 10;
  r = await w.recheck();
  check('back above the threshold for 72 hours: resumed automatically, notice sent', w.state(2001) === 'active' && r.resumed === 1 && /active again/.test(w.tg.last(2001)));
  const acts = w.store.auditList().map((x) => x.action);
  check('audit: activated, grace, paused, resumed and each re-check recorded', ['pass.activated', 'pass.grace', 'pass.paused', 'pass.resumed', 'recheck'].every((x) => acts.includes(x)));
  // unlink pauses at once (no grace for removing a wallet)
  const out = await w.say(2001, `/unlink ${a.address}`);
  check('/unlink of the wallet the pass needs: the pass ends at once, no grace', /Unlinked/.test(out) && w.state(2001) === 'none' && /ended/.test(out));
  // fail closed
  const w2 = world();
  const b = acct(22); w2.chain.transfer(ZERO, b.address, 1500); w2.chain.advanceHours(80);
  await w2.link(2002, b);
  check('(setup) active member', w2.state(2002) === 'active');
  w2.chain.transfer(b.address, SINK, 1500);
  w2.chain.fail = true;
  r = await w2.recheck();
  check('chain unavailable: the re-check changes nothing and sends nothing (fail closed)', r.skipped === 'chain-unavailable' && w2.state(2002) === 'active' && w2.tg.to(2002).length === 0);
  w2.chain.fail = false;
  fs.writeFileSync(exclFile, '{ broken'); fs.utimesSync(exclFile, new Date(), new Date(Date.now() + 20_000));
  r = await w2.recheck();
  check('malformed exclusions file: the re-check is skipped (fail closed)', r.skipped === 'exclusions-invalid' && w2.state(2002) === 'active');
  const eLink = await err(() => w2.linker.nonce({ code: w2.linker.issueCode(2003, 2003).code, address: acct(23).address }));
  check('malformed exclusions file: linking is stopped (503)', eLink?.status === 503 && eLink.code === 'exclusions_invalid');
  fs.writeFileSync(exclFile, JSON.stringify({ addresses: [] })); fs.utimesSync(exclFile, new Date(), new Date(Date.now() + 25_000));
  r = await w2.recheck();
  check('exclusions fixed: the next re-check runs (grace)', r.grace === 1 && w2.state(2002) === 'grace');
  const closed = world({ cfgOver: { thresholdTokens: null } });
  check('threshold null: the re-check does nothing', (await closed.recheck()).skipped === 'closed');
  // the pure transition
  const cfg = w.cfg; const t = 1e12;
  const tr = (state, eligible, reason, extra = {}) => transition({ state, stateSince: 0, graceEnds: extra.graceEnds ?? null }, { wallets: 1, eligible }, { now: t, cfg, reason });
  check('transition table: active+below -> grace; grace+expired -> paused; paused+eligible -> active; removal -> paused at once',
    tr('active', false).state === 'grace' && tr('grace', false, 'recheck', { graceEnds: t - 1 }).state === 'paused' && tr('grace', false, 'recheck', { graceEnds: t + 1 }).state === 'grace'
    && tr('paused', true).event === 'resumed' && tr('pending', true).event === 'activated' && tr('active', false, 'moved').state === 'paused' && tr('grace', false, 'unlink').state === 'paused' && tr('pending', false).state === 'pending');
  check('transition: zero grace hours pauses at once', transition({ state: 'active' }, { wallets: 1, eligible: false }, { now: t, cfg: { ...cfg, graceMs: 0 } }).state === 'paused');
}

/* ================= the pass-the-bag attack ================= */
{
  // one bag moved to another member's wallet: never two active passes, and the new member waits the full window
  const w = world();
  const A = acct(31); const B = acct(32);
  w.chain.transfer(ZERO, A.address, 1500);
  w.chain.advanceHours(73);
  await w.link(3001, A); await w.link(3002, B);
  check('(setup) A active with the bag, B linked with an empty wallet', w.state(3001) === 'active' && w.state(3002) === 'pending');
  w.chain.transfer(A.address, B.address, 1500);
  let both = 0; let bActiveAt = null; let aPausedAt = null; let crewPerksOverlapWithBActive = 0;
  for (let h = 1; h <= 24 * 7; h++) {
    w.chain.advanceHours(1);
    await w.recheck();
    const sa = w.state(3001); const sb = w.state(3002);
    if (sa === 'active' && sb === 'active') both++;
    if (sb === 'active' && bActiveAt === null) bActiveAt = h;
    if (sa === 'paused' && aPausedAt === null) aPausedAt = h;
    if (sb === 'active' && (sa === 'active' || sa === 'grace')) crewPerksOverlapWithBActive++;
  }
  check('pass-the-bag: A and B are never both active', both === 0);
  check('pass-the-bag: B becomes active only after 72 hours with the bag', bActiveAt !== null && bActiveAt >= 72, String(bActiveAt));
  check('pass-the-bag: A pauses (after its 48-hour grace) before B can become active', aPausedAt !== null && aPausedAt <= 49 && aPausedAt < bActiveAt, `${aPausedAt} / ${bActiveAt}`);
  check('pass-the-bag: never one member active while the other still has crew perks', crewPerksOverlapWithBActive === 0);

  // shuttling the bag every 24 hours keeps nobody active
  const s = world();
  const C = acct(33); const D = acct(34);
  s.chain.transfer(ZERO, C.address, 1500); s.chain.advanceHours(73);
  await s.link(3003, C); await s.link(3004, D);
  let bothS = 0; let activeLate = 0; let at = C.address; let other = D.address;
  for (let h = 1; h <= 24 * 7; h++) {
    s.chain.advanceHours(1);
    if (h % 24 === 0) { s.chain.transfer(at, other, 1500); [at, other] = [other, at]; }
    await s.recheck();
    const sc = s.state(3003); const sd = s.state(3004);
    if (sc === 'active' && sd === 'active') bothS++;
    if (h > 50 && (sc === 'active' || sd === 'active')) activeLate++;
  }
  check('shuttling the bag every 24 hours: never both active, and nobody active once the first grace ran out', bothS === 0 && activeLate === 0, `${bothS} ${activeLate}`);

  // moving the WALLET (fresh signature) instead of the tokens: a notice period first, then the old account pauses at once
  const m = world();
  const E = acct(35);
  m.chain.transfer(ZERO, E.address, 1500); m.chain.advanceHours(73);
  await m.link(3005, E);
  check('(setup) member 3005 active with wallet E', m.state(3005) === 'active');
  let overlap = 0;
  for (let i = 0; i < 3; i++) {
    const toTg = i % 2 === 0 ? 3006 : 3005; const fromTg = i % 2 === 0 ? 3005 : 3006;
    await m.link(toTg, E);
    check(`wallet move ${i + 1} requested: nothing changes during the notice period (the holder stays crew, the new account does not count it)`, m.state(fromTg) === 'active' && m.state(toTg) !== 'active');
    for (let h = 0; h < 73; h++) {
      m.chain.advanceHours(1); await m.recheck();
      if (m.store.isCrew(m.store.getMemberByTg(toTg)) && m.store.isCrew(m.store.getMemberByTg(fromTg))) overlap++;
    }
    check(`wallet move ${i + 1} done after the notice: the new account is active, the old one lost the pass at once (no grace)`, m.state(toTg) === 'active' && (m.state(fromTg) === 'none' || m.state(fromTg) === 'paused') && !m.store.isCrew(m.store.getMemberByTg(fromTg)));
  }
  check('moving one wallet back and forth never gives two accounts crew perks at the same time', overlap === 0);
  // the holder keeps the wallet: /keep, or signing for it again
  const kp = world();
  const KW = acct(39);
  kp.chain.transfer(ZERO, KW.address, 1500); kp.chain.advanceHours(73);
  await kp.link(3010, KW); await kp.link(3011, KW);
  const holder = kp.store.getMemberByTg(3010).id;
  check('cancelMove (/keep) by the holder drops the move', !!kp.store.cancelMove(holder, KW.address) && !kp.store.getMove(KW.address));
  await kp.link(3011, KW); const relink = await kp.link(3010, KW);
  check('the holder signing for the wallet again also keeps it (the waiting account is named, to be told)', relink.keptFrom === kp.store.getMemberByTg(3011).id && !kp.store.getMove(KW.address));
  kp.chain.advanceHours(80); await kp.recheck();
  check('a kept wallet never moves', kp.state(3010) === 'active' && kp.store.walletOwner(KW.address) === holder);

  // crash between the move and the old member's evaluation: the removal is persisted, so the next re-check pauses at once
  const k = world();
  const F = acct(36); const G = acct(37);
  k.chain.transfer(ZERO, F.address, 1500); k.chain.transfer(ZERO, G.address, 10); k.chain.advanceHours(73);
  await k.link(3007, F); await k.link(3007, G);
  check('(setup) member 3007 active with wallets F (bag) and G (dust)', k.state(3007) === 'active');
  await k.link(3008, F, { evaluateNow: false });
  k.chain.advanceHours(72.5);
  k.store.processDueMoves(); // the move happens; "the service restarted" before either member was evaluated
  check('the move is remembered on the member it left (removal pending)', k.store.getMemberByTg(3007).removalPending === 1);
  await k.recheck();
  check('after a restart the next re-check still pauses the old account at once (no grace), the new one is active', k.state(3007) === 'paused' && k.state(3008) === 'active' && k.store.getMemberByTg(3007).removalPending === 0);

  // the hourly job, /status and the API can evaluate the same member at once: one transition, one notice
  const c2 = world();
  const H = acct(38);
  c2.chain.transfer(ZERO, H.address, 1500); c2.chain.advanceHours(73);
  await c2.link(3009, H);
  c2.chain.transfer(H.address, SINK, 1000);
  const id = c2.store.getMemberByTg(3009).id;
  const rs = await Promise.all([c2.evaluate(id, 'recheck'), c2.evaluate(id, 'recheck'), c2.evaluate(id, 'recheck')]);
  check('concurrent evaluations of one member are serialized: one grace transition and one notice', rs.filter((x) => x.event === 'grace').length === 1 && c2.tg.to(3009).filter((m) => /grace period/.test(m.text)).length === 1);
}

/* ================= Wallet Watch allowance in the store (M2 interface) ================= */
{
  const w = world();
  const s = w.store;
  const free = s.ensureMember('5001', '5001');
  const addr = (n) => '0x' + n.toString(16).padStart(40, '0');
  const linkRaw = (memberId, a) => s.db.prepare('INSERT INTO wallets(address, member_id, kind, linked_at) VALUES (?, ?, ?, ?)').run(a, memberId, 'eoa', w.now());
  const x1 = addr(0xa1);
  const code = (fn) => { try { fn(); return null; } catch (e) { return e.code; } };
  check('free tier needs a linked wallet (owner decision): a Telegram account alone gets no watch (WALLET)', code(() => s.addWatch(free.id, x1, 'base')) === 'WALLET' && s.allowanceOf(free).needsWallet === true);
  linkRaw(free.id, addr(0xf1));
  const wa = s.addWatch(free.id, x1, 'base');
  check('addWatch: returns {watchId, address, chain, rules} with the default large-outflow rule; ids are random 6-digit numbers', Number.isInteger(wa.watchId) && wa.watchId >= 100_000 && wa.watchId < 1_000_000 && wa.chain === 'base' && wa.rules.largeOutflowUsd === 1000);
  check('free tier: a second wallet is refused (LIMIT) with the short wording', code(() => s.addWatch(free.id, addr(0xa2), 'base')) === 'LIMIT' && (() => { try { s.addWatch(free.id, addr(0xa2), 'base'); } catch (e) { return e.message; } })() === 'Not added. Free tier: 1 wallet on 1 chain. /unwatch <id> to swap, or /crew.');
  check('free tier: the same wallet on a second chain is refused (LIMIT)', code(() => s.addWatch(free.id, x1, 'robinhood')) === 'LIMIT');
  check('errors: duplicate, unsupported chain, bad address, bad rules, unknown member', code(() => s.addWatch(free.id, x1, 'base')) === 'DUPLICATE' && code(() => s.addWatch(free.id, x1, 'solana')) === 'CHAIN'
    && code(() => s.addWatch(free.id, '0x123', 'base')) === 'ADDRESS' && code(() => s.addWatch(free.id, addr(0xa9), 'base', { largeOutflowUsd: -5 })) === 'RULES' && code(() => s.addWatch(free.id, addr(0xa9), 'base', { foo: 1 })) === 'RULES' && code(() => s.addWatch('nope', x1, 'base')) === 'NOT_FOUND');
  const crew = s.ensureMember('5002', '5002');
  linkRaw(crew.id, addr(0xf2));
  s.setPass(crew.id, { state: 'active' });
  const ids = [];
  for (let i = 0; i < 10; i++) { ids.push(s.addWatch(crew.id, addr(0xb0 + i), 'base', { largeOutflowUsd: 250 }).watchId); s.addWatch(crew.id, addr(0xb0 + i), 'robinhood'); }
  check('crew (active): 10 wallets on every launch chain', s.listWatches(crew.id).length === 20 && s.listWatches(crew.id).every((x) => x.active));
  check('crew: an 11th wallet is refused (LIMIT)', code(() => s.addWatch(crew.id, addr(0xbf), 'base')) === 'LIMIT');
  check('watch ids are unique and not sequential', new Set(ids).size === 10 && ids.some((x, i) => i && x !== ids[i - 1] + 1));
  let base = s.listActiveWatches('base');
  const crewBase = base.filter((x) => x.memberId === crew.id);
  check('listActiveWatches(chain): exact shape {watchId, memberId, chatId, address, chain, rules:{largeOutflowUsd}, lang}', base.length === 11 && Object.keys(crewBase[0]).sort().join() === 'address,chain,chatId,lang,memberId,rules,watchId' && crewBase[0].lang === 'en' && crewBase[0].chatId === 5002 && typeof crewBase[0].chatId === 'number' && crewBase[0].rules.largeOutflowUsd === 250 && Object.keys(crewBase[0].rules).join() === 'largeOutflowUsd');
  check('listActiveWatches: per chain (robinhood has the crew watches only)', s.listActiveWatches('robinhood').length === 10 && s.listActiveWatches('ethereum').length === 0 && s.listActiveWatches('nonsense').length === 0);
  s.setPass(crew.id, { state: 'grace', graceEnds: w.now() + 3600_000 });
  check('grace keeps every crew watch active until graceEnds', s.listActiveWatches('base').filter((x) => x.memberId === crew.id).length === 10 && s.isCrew(s.getMember(crew.id)));
  s.setPass(crew.id, { state: 'grace', graceEnds: w.now() - 1 });
  check('grace whose graceEnds has passed gives no perks, even before a re-check runs (enforced where perks are read)', !s.isCrew(s.getMember(crew.id)) && s.listActiveWatches('base').filter((x) => x.memberId === crew.id).length === 1 && s.dueMembers().includes(crew.id));
  s.setPass(crew.id, { state: 'paused' });
  base = s.listActiveWatches('base').filter((x) => x.memberId === crew.id);
  check('paused: only the oldest watch within the free tier stays active; the rest are excluded, not deleted', base.length === 1 && base[0].watchId === ids[0] && s.listActiveWatches('robinhood').filter((x) => x.memberId === crew.id).length === 0 && s.listWatches(crew.id).length === 20 && s.listWatches(crew.id).filter((x) => x.active).length === 1);
  check('paused: adding a watch beyond the free tier is refused (Not added. Free tier …)', /^Not added\. Free tier: 1 wallet on 1 chain/.test((() => { try { s.addWatch(crew.id, addr(0xcc), 'base'); } catch (e) { return e.message; } })()));
  s.setPass(crew.id, { state: 'active' });
  check('active again: all watches back', s.listActiveWatches('base').filter((x) => x.memberId === crew.id).length === 10);
  const closedStore = openStore(':memory:', { cfg: mkCfg({ thresholdTokens: null }), now: w.now });
  const cm = closedStore.ensureMember('5003', '5003'); closedStore.setPass(cm.id, { state: 'active' });
  check('threshold null (Crew Pass closed): the free tier needs no linked wallet', !closedStore.allowanceOf(closedStore.getMember(cm.id)).needsWallet);
  closedStore.addWatch(cm.id, addr(0xd1), 'base');
  check('threshold null: nobody gets the crew allowance', closedStore.allowanceOf(closedStore.getMember(cm.id)).tier === 'free' && (() => { try { closedStore.addWatch(cm.id, addr(0xd2), 'base'); return false; } catch (e) { return e.code === 'LIMIT'; } })());
  check('removeWatch: another member\'s watch is NOT_FOUND; own watch removed', code(() => s.removeWatch(free.id, ids[1])) === 'NOT_FOUND' && s.removeWatch(crew.id, ids[1]) === true && code(() => s.removeWatch(crew.id, ids[1])) === 'NOT_FOUND');
  const tx = '0x' + 'ee'.repeat(32);
  const al = { watchId: ids[0], kind: 'approval', chain: 'base', txHash: tx, logIndex: 3, summary: 'Unlimited USDC approval to 0xabc' };
  check('recordAlert: first true, duplicate (watchId+txHash+logIndex+kind) false', s.recordAlert(al) === true && s.recordAlert(al) === false && s.recordAlert({ ...al, txHash: tx.toUpperCase().replace('0X', '0x') }) === false);
  check('recordAlert: another kind or log index is a new alert', s.recordAlert({ ...al, kind: 'large_outflow' }) === true && s.recordAlert({ ...al, logIndex: 4 }) === true);
  check('recordAlert: logIndex null is deduplicated too (stored as -1)', s.recordAlert({ ...al, logIndex: null, kind: 'native_outflow' }) === true && s.recordAlert({ ...al, logIndex: null, kind: 'native_outflow' }) === false);
  check('recordAlert: an unknown (deleted) watch returns false; malformed input throws', s.recordAlert({ ...al, watchId: 999999 }) === false && code(() => s.recordAlert({ ...al, txHash: '0x12' })) === 'INPUT' && code(() => s.recordAlert({ ...al, kind: 'Bad Kind!' })) === 'INPUT');
  const nat = { watchId: ids[0], kind: 'native_outflow', chain: 'base', txHash: 'native:base:1000-1075', logIndex: 0, summary: 'native_outflow base' };
  check('recordAlert: a native outflow key native:<chain>:<from>-<to> with logIndex 0 is stored, then deduplicated', s.recordAlert(nat) === true && s.recordAlert(nat) === false && s.recordAlert({ ...nat, txHash: 'native:base:1075-1150' }) === true);
  check('recordAlert: a native:* key is only accepted for kind native_outflow', code(() => s.recordAlert({ ...nat, kind: 'approval' })) === 'INPUT');
  check('setOutflowThreshold (/threshold): one watch or all of them; bad values refused', s.setOutflowThreshold(crew.id, ids[0], 5000) === 1 && s.listWatches(crew.id).find((x) => x.watchId === ids[0]).rules.largeOutflowUsd === 5000 && s.setOutflowThreshold(crew.id, null, 2500) === 19 && code(() => s.setOutflowThreshold(crew.id, null, -1)) === 'RULES' && code(() => s.setOutflowThreshold(free.id, ids[0], 10)) === 'NOT_FOUND');
  const busy = s.pauseBusyWatch(ids[2]);
  check('pauseBusyWatch: a too-busy watch is paused (kept), left out of listActiveWatches, shown as busy; once only', busy?.chatId === 5002 && s.pauseBusyWatch(ids[2]) === null && !s.listActiveWatches('base').some((x) => x.watchId === ids[2]) && s.listWatches(crew.id).find((x) => x.watchId === ids[2]).pausedBy === 'busy');
  check('recordAlert: a native key must name the same chain, have from < to and logIndex 0', code(() => s.recordAlert({ ...nat, chain: 'robinhood' })) === 'INPUT' && code(() => s.recordAlert({ ...nat, txHash: 'native:base:9-9' })) === 'INPUT' && code(() => s.recordAlert({ ...nat, logIndex: 1 })) === 'INPUT' && code(() => s.recordAlert({ ...nat, txHash: 'native:base:1-2;DROP' })) === 'INPUT');
  check('setBotBlocked: a member who blocked the bot is left out of listActiveWatches (watches kept, marked paused)', s.setBotBlocked(crew.id, true) === true && s.setBotBlocked(crew.id, true) === false && s.listActiveWatches('base').every((x) => x.memberId !== crew.id) && s.listWatches(crew.id).length > 0 && s.listWatches(crew.id).every((x) => !x.active && (x.pausedBy === 'blocked' || x.pausedBy === 'tier' || x.pausedBy === 'busy')) && s.stats().botBlocked === 1);
  check('setBotBlocked(false): back in listActiveWatches; by chat id works too', s.setBotBlocked(crew.id, false) === true && s.listActiveWatches('base').some((x) => x.memberId === crew.id) && s.setBotBlockedByChat(5002, true) === true && s.setBotBlockedByChat(5002, false) === true && s.setBotBlockedByChat(1, true) === false);
  check('memberChat: the chat id as a number; unknown member null', s.memberChat(crew.id) === 5002 && s.memberChat('nope') === null);
  const t0 = w.now();
  check('retention: alert text younger than 7 days minus one retention interval stays', s.runRetention(t0 + 7 * DAY - RETENTION_EVERY_MS - 1).alerts === 0 && s.db.prepare('SELECT COUNT(*) AS n FROM alerts').get().n === 6);
  check('retention: an hourly run deletes alert text that would pass 7 days before the next run (never older than 7 days)', s.runRetention(t0 + 7 * DAY - RETENTION_EVERY_MS).alerts === 6 && RETENTION.alertDays === 7 && RETENTION_EVERY_MS === 3600_000);
  w.chain.advanceHours(24 * 8);
  const ret = s.runRetention(w.now());
  check('retention: alert text older than 7 days is deleted', ret.alerts === 0 && s.db.prepare('SELECT COUNT(*) AS n FROM alerts').get().n === 0);
  check('stats: counts only', s.stats().watchedWallets === 11 && s.stats().members === 2 && s.stats().busyWatches === 1);
}

/* ================= red team J: L1 signatures, L2 grace and outages, L3 /delete races, the due sweep ================= */
{
  // L1: ERC-1271 needs a signature of at least 65 bytes; an EIP-7702 account is checked by EOA recovery only
  const w = world();
  const SAFE = '0x5afe00000000000000000000000000000000c0de'; const DEL = acct(71);
  w.chain.code.set(SAFE, '0x6080604052'); w.chain.erc1271.set(SAFE, () => true);
  w.chain.code.set(DEL.address.toLowerCase(), '0xef0100' + 'de1e9a7e'.repeat(5)); w.chain.erc1271.set(DEL.address.toLowerCase(), () => true);
  const tryLink = async (tg, address, signature) => { const { code } = w.linker.issueCode(tg, tg); const n = w.linker.nonce({ code, address }); return err(() => w.linker.link({ code, address, message: n.message, signature: typeof signature === 'function' ? signature(n.message) : signature })); };
  const calls0 = w.chain.calls.length;
  check('L1: ERC-1271 with an empty signature ("0x") is refused before any chain call', (await tryLink(7101, SAFE, '0x'))?.code === 'bad_signature' && !w.chain.calls.slice(calls0).some((c) => c.method === 'eth_call'));
  check('L1: ERC-1271 with a 64-byte signature is refused', (await tryLink(7102, SAFE, '0x' + '00'.repeat(64)))?.code === 'bad_signature');
  check('L1: a permissive EIP-7702 delegate does not let anyone link the account (EOA recovery only)', (await tryLink(7103, DEL.address, '0x' + '00'.repeat(64)))?.code === 'bad_signature' && (await tryLink(7104, DEL.address, '0x' + '11'.repeat(100)))?.code === 'bad_signature');
  const ok7702 = await (async () => { const { code } = w.linker.issueCode(7106, 7106); const n = w.linker.nonce({ code, address: DEL.address }); return w.linker.link({ code, address: DEL.address, message: n.message, signature: await DEL.signMessage({ message: n.message }) }); })().catch((e) => e);
  check('L1: an EIP-7702 account signing with its own key is linked as an EOA', ok7702.kind === 'eoa');
  check('labels: @username, else the first name without control or bidi characters, else none; the statement only carries URI-safe labels', accountLabel({ username: 'ann_k', first_name: 'Ann' }) === '@ann_k' && accountLabel({ first_name: 'An\u202en' }) === 'Ann' && accountLabel({}) === null && statementFor('5', 'Анна') === statementFor('5') && statementFor('5', '@ann_k').includes('(@ann_k)'));
  check('AO P2-3: a first name never shows in @-form and never goes into the signed statement', accountLabel({ first_name: '@victim_holder' }) === 'victim_holder' && accountLabel({ first_name: '\uFF20victim' }) === 'victim' && accountLabel({ first_name: ' @ @x' }) === 'x' && accountLabel({ first_name: '@' }) === null && statementFor('5', 'Ann') === statementFor('5') && statementFor('5', 'victim_holder') === statementFor('5'));

  // L2: grace is anchored to the dip, so an outage right after the bag moves never gives two passes
  const o = world();
  const A = acct(72); const B = acct(73);
  o.chain.transfer(ZERO, A.address, 1500); o.chain.advanceHours(80);
  await o.link(7201, A); await o.link(7202, B);
  o.chain.transfer(A.address, B.address, 1500);
  let double = 0;
  for (let h = 1; h <= 100; h++) {
    o.chain.advanceHours(1); o.chain.fail = h <= 30; await o.recheck(); o.chain.fail = false;
    if ([7201, 7202].every((t) => o.store.isCrew(o.store.getMemberByTg(t)))) double++;
  }
  check('L2: a 30-hour read outage right after the bag moved never gives two crew passes (grace counts from the dip)', double === 0);
  const g = world(); const C = acct(74);
  g.chain.transfer(ZERO, C.address, 1500); g.chain.advanceHours(80); await g.link(7203, C);
  g.chain.transfer(C.address, SINK, 1500); const dip = g.chain.timeOf(g.chain.head) * 1000; g.chain.advanceHours(1); await g.recheck();
  check('L2: graceEnds = the dip + grace (not the re-check + grace)', g.store.getMemberByTg(7203).graceEnds === dip + 48 * 3600_000);
  g.chain.fail = true; g.chain.advanceHours(60);
  check('L2: once graceEnds passed, perks are off even while every read fails', !g.store.isCrew(g.store.getMemberByTg(7203)) && g.store.allowanceOf(g.store.getMemberByTg(7203)).tier === 'free');
  g.chain.fail = false;
  // the due sweep: a countdown that ran out is evaluated within a minute, not at the next hourly re-check
  const d = world(); const D = acct(75);
  d.chain.transfer(ZERO, D.address, 1500); await d.link(7204, D);
  d.chain.advanceHours(72.1);
  const due = await runDue({ store: d.store, holding: d.holding, cfg: d.cfg, exclusions: d.exclusions, notify: d.bot.notify, now: d.now });
  check('due sweep: a finished countdown activates at once ("You\'re crew." sent)', d.state(7204) === 'active' && due.events === 1 && /You're crew/.test(d.tg.last(7204)));
  d.chain.transfer(D.address, SINK, 1000); d.chain.advanceHours(1); await d.recheck();
  d.chain.advanceHours(48);
  await runDue({ store: d.store, holding: d.holding, cfg: d.cfg, exclusions: d.exclusions, notify: d.bot.notify, now: d.now });
  check('due sweep: an ended grace period pauses at once', d.state(7204) === 'paused');
  // P1: the grace notice says when the pass pauses and when it can come back
  const gm = { ...g.store.getMemberByTg(7203), state: 'grace' };
  const txt = eventMessage('grace', gm, g.cfg, { now: g.now() });
  check('P1: grace notice: "Your pass pauses on <date>. Perks stay on until then." and "comes back by itself about 72 h after your balance recovered (earliest <date>)"', /Your pass pauses on <b>\d{4}-\d\d-\d\d \d\d:\d\d UTC<\/b>\. Perks stay on until then\. Hold at least 1,000 \$LEEWAY from now and it comes back by itself about 72 h after your balance recovered \(earliest \d{4}-\d\d-\d\d \d\d:\d\d UTC\)\./.test(txt), txt);

  // L3: /delete while the hourly re-check reads that member: no crash, no audit row, later members still checked
  const r = world(); const E = acct(76); const F = acct(77);
  r.chain.transfer(ZERO, E.address, 1500); r.chain.advanceHours(80); await r.link(7301, E);
  r.chain.transfer(ZERO, F.address, 1500); await r.link(7302, F); r.chain.advanceHours(73);
  r.chain.transfer(E.address, SINK, 1500); r.chain.advanceHours(1);
  await r.say(7301, '/delete');
  const m1 = r.store.getMemberByTg(7301).id;
  const real = r.chain.request; let release; const gate = new Promise((ok) => { release = ok; }); let stalled = false;
  r.chain.request = async (x) => { if (!stalled && x.method === 'eth_call' && x.params[0].data.toLowerCase().endsWith(E.address.slice(2).toLowerCase())) { stalled = true; await gate; } return real(x); };
  const run = r.recheck().then((v) => ({ v }), (e) => ({ e }));
  while (!stalled) await new Promise((ok) => setTimeout(ok, 1));
  await r.say(7301, '/delete confirm');
  release();
  const res = await run;
  check('L3: /delete during that member\'s evaluation: the re-check finishes, later members are checked, no audit row comes back', !res.e && r.state(7302) === 'active' && r.store.db.prepare('SELECT COUNT(*) AS n FROM audit WHERE subject = ?').get(m1).n === 0, res.e?.message);
  // the re-check monitor: the owner hears about failures after an hour, once, and about the recovery
  let t = 0; const told = [];
  const mon = createRecheckMonitor({ notifyOwner: (x) => told.push(x), now: () => t });
  mon.record({ skipped: 'chain-unavailable' }); t += 50 * 60_000; mon.record({ skipped: 'chain-unavailable' });
  const early = told.length;
  t += 15 * 60_000; mon.record({ skipped: 'chain-unavailable' }); t += 10 * 60_000; mon.record({ skipped: 'chain-unavailable' });
  t += 10 * 60_000; mon.record({ checked: 3, errors: 0 });
  check('re-check monitor: one owner alert after more than an hour of failures, one when it works again', early === 0 && told.length === 2 && /failed for 65 minutes/.test(told[0]) && /work again/.test(told[1]));
  // /delete of a member a wallet was moving away from: the wallet goes to the account that asked, nothing of the member stays
  const x = world(); const G = acct(78);
  x.chain.transfer(ZERO, G.address, 1500); await x.link(7401, G); await x.link(7402, G);
  await x.say(7401, '/delete'); await x.say(7401, '/delete confirm');
  check('/delete with a pending move away: the wallet goes to the account that asked, which is told', x.store.walletOwner(G.address) === x.store.getMemberByTg(7402).id && /now backs your Crew Pass/.test(x.tg.last(7402)) && x.store.db.prepare('SELECT COUNT(*) AS n FROM wallet_moves').get().n === 0);
}

/* ================= the bot ================= */
{
  const w = world();
  const me = 6001; const a = acct(41);
  let out = await w.say(me, '/help');
  check('/help: lists the menu commands and the anti-phishing line', ['/crew', '/status', '/wallets', '/unlink', '/watch', '/watches', '/unwatch', '/privacy', '/delete'].every((c) => out.includes(c)) && out.includes(ANTI_PHISHING));
  check('/start answers like /help', (await w.say(me, '/start')).includes('/crew'));
  check('COMMANDS matches the bot menu exactly (M4 /alerts and M5 /profile included)', COMMANDS.join(' ') === '/crew /status /watch /watches /unwatch /threshold /alerts /profile /wallets /unlink /keep /privacy /delete /help');
  out = await w.say(me, '/status');
  check('/status before linking: "No Crew Pass yet"', /No Crew Pass yet/.test(out));
  { // hands-on review P3-12: a linked wallet with nothing held over the window is the free tier, not "Pending"
    const z = acct(44); await w.link(6079, z);
    const st = await w.say(6079, '/status');
    check('/status with nothing held: "Not crew (free tier)", not "Pending"', /Not crew \(free tier\)/.test(st) && !/<b>Pending<\/b>/.test(st), st);
  }
  out = await w.bot.handleUpdate({ update_id: 777, message: { message_id: 777, chat: { id: me, type: 'private' }, from: { id: me, username: 'crew_tester', first_name: 'Ann' }, text: '/crew' } });
  const code = /join\.html\?c=([A-Za-z0-9_-]{24})/.exec(out)?.[1];
  const crewMsg = w.tg.to(me).at(-1);
  check('/crew: the link is in <code> (tap to copy) with an Open button and a Copy join link button, plus the phone hint', /<code>https:\/\/leeway\.icu\/crew\/join\.html\?c=/.test(out) && /On a phone/.test(out) && crewMsg.reply_markup?.inline_keyboard?.[0]?.[0]?.url?.endsWith(code) && crewMsg.reply_markup.inline_keyboard[1][0].copy_text?.text?.endsWith(code));
  const nl = w.linker.nonce({ code });
  check('the join code keeps the Telegram @username: the statement names it and the nonce answer carries it for the page', nl.account.label === '@crew_tester' && nl.statement.includes('Telegram account 6001 (@crew_tester)'));
  check('/crew: explains (threshold, window, tiers, nothing locked), bold anti-phishing, one-time leeway.icu link', code && out.includes('https://leeway.icu/crew/join.html?c=') && out.includes(`<b>${ANTI_PHISHING}</b>`) && /1,000 \$LEEWAY/.test(out) && /72 hours/.test(out) && /up to 10 wallets on Base and Robinhood Chain/.test(out) && /1 wallet on 1 chain/.test(out) && /Nothing is locked, staked or sent anywhere/.test(out));
  check('/crew text has no chat, polls, yield, earn or returns', !/\b(chat|polls?|yield|earn\w*|returns?)\b/i.test(out.replace(/Telegram account/g, '')));
  w.chain.transfer(ZERO, a.address, 2000);
  const n = w.linker.nonce({ code, address: a.address });
  const r = await w.linker.link({ code, address: a.address, message: n.message, signature: await a.signMessage({ message: n.message }) });
  await w.evaluate(r.memberId, 'link');
  out = await w.say(me, '/status');
  const masked = `${a.address.slice(0, 6)}…${a.address.slice(-4)}`;
  check('/status: pending, countdown, linked wallet masked (never the full address)', /Pending/.test(out) && /active in about <b>7[12] h/.test(out) && out.includes(masked) && !out.toLowerCase().includes(a.address.toLowerCase()));
  out = await w.say(me, '/wallets');
  check('/wallets: the full checksummed address (the member\'s own chat), to copy for /unlink', out.includes(a.address));
  check('/unlink: needs an address; an unknown wallet is refused', /full one \(0x \+ 40 hex characters\) or the short form/.test(await w.say(me, '/unlink 0x12')) && /not linked/.test(await w.say(me, `/unlink ${acct(42).address}`)) && /not linked/.test(await w.say(me, '/unlink 0x9999…9999')));
  const target = '0x' + '5a'.repeat(20);
  out = await w.say(me, `/watch ${target}`);
  check('/watch without a chain on the free tier: asks to pick the chain', /free tier covers 1 chain/.test(out) && w.store.listWatches(r.memberId).length === 0);
  out = await w.say(me, `/watch ${target} base`);
  const wid = Number(/id <b>(\d+)<\/b>/.exec(out)?.[1]);
  check('/watch 0x… base: saved with an id; says what Base covers (curated tokens and Permit2 on the public RPC) and where alerts arrive', wid > 0
    && /Base covers: approvals \(Permit2 included\), look-alike and blocklisted transfers of USDC, WETH, cbBTC, DAI and AERO only/.test(out)
    && /Approvals of other tokens and NFTs are not seen on Base yet: the public Base RPC answers log queries only for named contracts/.test(out)
    && out.includes('worth more than $1,000') && /Alerts arrive in this chat/.test(out) && !/not sent yet/.test(out), out);
  check('/watch: a second wallet on the free tier is refused with the short limit message', (await w.say(me, `/watch ${'0x' + '5b'.repeat(20)} base`)).includes('Not added. Free tier: 1 wallet on 1 chain. /unwatch &lt;id&gt; to swap, or /crew.'));
  check('/watch: a Telegram account without a linked wallet gets no watch (owner decision)', /needs one linked wallet first/.test(await w.say(6077, `/watch ${target} base`)) && !w.store.getMemberByTg(6077)?.id || w.store.listWatches(w.store.getMemberByTg(6077).id).length === 0);
  out = await w.say(me, '/threshold 5000');
  check('/threshold <usd>: sets the large-outflow alert level of every watch', /above \$5,000 for 1 watch/.test(out) && w.store.listWatches(r.memberId)[0].rules.largeOutflowUsd === 5000);
  out = await w.say(me, `/threshold ${w.store.listWatches(r.memberId)[0].watchId} $2,500`);
  check('/threshold <id> <usd>: one watch; nonsense refused', /above \$2,500 for watch id/.test(out) && /Send \/threshold/.test(await w.say(me, '/threshold lots')) && /between \$1/.test(await w.say(me, '/threshold 0')));
  check('/myid: the numeric Telegram id (for CREW_OWNER_ID)', (await w.say(me, '/myid')).includes(`<code>${me}</code>`));
  check('/watch: unknown chain and bad address get clear answers', /Unsupported chain/.test(await w.say(me, `/watch ${target} solana`)) && /not a valid wallet address/.test(await w.say(me, '/watch 0xnope base')));
  out = await w.say(me, '/watches');
  check('/watches: id, masked address, chain, rule', out.includes(`id <b>${wid}</b>`) && out.includes('Base') && /above \$2,500/.test(out));
  // crew: no chain = every launch chain
  w.chain.advanceHours(73); await w.recheck();
  check('(setup) the member is crew now', w.state(me) === 'active');
  out = await w.say(me, `/watch ${'0x' + '5c'.repeat(20)}`);
  check('/watch without a chain for crew: every launch chain', (out.match(/Watching/g) || []).length === 2 && /Base/.test(out) && /Robinhood Chain/.test(out));
  check('/watch: Robinhood Chain covers every token and NFT approval (full scope on its own RPC)', out.includes('Robinhood Chain covers: every token and NFT approval (Permit2 too), look-alike and blocklisted transfers, and outgoing WETH and ETH worth more than $1,000.'), out);
  check('/unwatch <id>: removed; unknown id refused', /Stopped watching/.test(await w.say(me, `/unwatch ${wid}`)) && /No watch with that id/.test(await w.say(me, `/unwatch ${wid}`)));
  out = await w.say(me, '/privacy');
  check('/privacy: what is stored (incl. Watch memory, last ETH balance, blocked time, audit log, username with the join link, nonce wallet), never published, retention, /delete', /Telegram user id/.test(out) && /Never published/.test(out) && /7 days/.test(out) && /\/delete/.test(out) && /50 addresses/.test(out) && /last ETH balance/.test(out) && /blocked the bot/.test(out) && /audit log/.test(out) && /@username or first name/.test(out) && /nonce\) names the wallet/.test(out) && !/Nothing else/.test(out));
  // masked /unlink and /keep
  const b2 = acct(43); w.chain.transfer(ZERO, b2.address, 5);
  await w.link(me, b2);
  out = await w.say(me, `/unlink ${b2.address.slice(0, 6)}…${b2.address.slice(-4)}`);
  check('/unlink accepts the short form when it matches exactly one of your wallets', /Unlinked/.test(out) && !w.store.walletOwner(b2.address));
  w.chain.transfer(ZERO, b2.address, 5); await w.link(me, b2);
  await w.link(6050, b2); // another account signs for it: a move with a notice period
  out = await w.say(me, '/wallets');
  check('/wallets shows a wallet waiting to move, with the /keep command', /waiting to move to another Telegram account/.test(out) && out.includes('/keep'));
  out = await w.say(me, `/keep ${b2.address.slice(0, 6)}...${b2.address.slice(-4)}`);
  check('/keep: the holder keeps the wallet; the other account is told', /^Kept/.test(out) && !w.store.getMove(b2.address) && /kept it, so it was not linked/.test(w.tg.last(6050)));
  out = await w.say(me, '/delete');
  check('/delete asks for confirmation and deletes nothing yet', /delete confirm/.test(out) && w.store.getMemberByTg(me));
  out = await w.say(me, '/delete confirm');
  check('/delete confirm: member, links and watches gone', /Deleted/.test(out) && !w.store.getMemberByTg(me) && !w.store.walletOwner(a.address) && w.store.listActiveWatches('base').length === 0);
  check('/delete confirm without a fresh /delete does nothing', /Send \/delete first/.test(await w.say(me, '/delete confirm')));
  check('unknown commands list the menu; groups are ignored', /I understand \/crew/.test(await w.say(me, '/foo')) && (await w.say(me, '/help', { type: 'group' })) === null);
  check('/crewstats: owner only, counts only', /counts only/.test(await w.say(Number(OWNER), '/crewstats')) && /I understand/.test(await w.say(me, '/crewstats')));
  // rate limit
  const spam = 6099; let answered = 0;
  for (let i = 0; i < 12; i++) if (await w.say(spam, '/help', { tick: false })) answered++;
  check('rate limit: 8 commands a minute per user, one clear "too many" notice that says how long to wait', answered === 8 && w.tg.to(spam).filter((m) => /Too many commands: at most 8 a minute/.test(m.text) && /Wait about \d+ s/.test(m.text)).length === 1);
  const burst = 6098; let watched = 0;
  for (let i = 0; i < 15; i++) if (await w.say(burst, `/watch 0x${(0x10 + i).toString(16).repeat(20)} base`, { tick: false })) watched++;
  check('a burst of /watch (setting up several wallets) is allowed up to 20 a minute', watched === 15);
  // closed
  const c = world({ cfgOver: { thresholdTokens: null } });
  out = await c.say(7001, '/crew');
  check('/crew while closed: "not open yet", no join link', /not open yet/.test(out) && !/join\.html\?c=/.test(out));
  // polling offset in the database
  w.tg.updates.push({ update_id: 50, message: { message_id: 1, chat: { id: 6002, type: 'private' }, from: { id: 6002 }, text: '/help' } });
  await w.bot.pollOnce({ timeout: 0 });
  check('pollOnce: handles updates and keeps the offset in the database', w.store.meta.get('tg_offset') === '51' && /\/crew/.test(w.tg.last(6002)));
  // the token is never logged or sent
  const everything = [...w.logs, ...w.tg.sent.map((m) => m.text), ...c.logs].join('\n');
  check('bot token never appears in logs or messages', !everything.includes(BOT_TOKEN) && !everything.includes('CREW-SECRET'));
}

/* ================= /delete wipes every byte ================= */
{
  const F = path.join(tmp, 'forensic', 'crew.db');
  const w = world({ dbFile: F });
  const victim = acct(51); const victim2 = acct(52); const keep = acct(53);
  const VTG = 777000919; const KTG = 777000929;
  w.chain.transfer(ZERO, victim.address, 3000); w.chain.advanceHours(80);
  await w.link(VTG, victim); await w.link(VTG, victim2); await w.link(KTG, keep);
  const vm = w.store.getMemberByTg(VTG);
  const WATCHED = ['0x' + '9a1'.padEnd(40, '7'), '0x' + '9a2'.padEnd(40, '7'), '0x' + '9a3'.padEnd(40, '7')];
  const watchIds = WATCHED.map((x) => w.store.addWatch(vm.id, x, 'base').watchId);
  const TXH = '0x' + 'f00d'.repeat(16);
  w.store.recordAlert({ watchId: watchIds[0], kind: 'approval', chain: 'base', txHash: TXH, logIndex: 1, summary: 'SECRET-ALERT-TEXT-VICTIM' });
  w.linker.issueCode(VTG, VTG); w.linker.nonce({ code: w.linker.issueCode(VTG, VTG).code, address: victim.address });
  const kw = w.store.addWatch(w.store.getMemberByTg(KTG).id, '0x' + 'b0b'.padEnd(40, '1'), 'base');
  w.store.recordAlert({ watchId: kw.watchId, kind: 'approval', chain: 'base', txHash: '0x' + 'beef'.repeat(16), logIndex: 1, summary: 'KEEP-ALERT-TEXT' });
  w.store.checkpoint();
  check('erasure: PRAGMA secure_delete is on', Number(Object.values(w.store.db.prepare('PRAGMA secure_delete').get())[0]) === 1);
  const bytes = () => Buffer.concat([fs.readFileSync(F), fs.existsSync(`${F}-wal`) ? fs.readFileSync(`${F}-wal`) : Buffer.alloc(0)]);
  const needles = [String(VTG), victim.address.toLowerCase(), victim.address, victim.address.toLowerCase().slice(2), victim2.address.toLowerCase().slice(2), ...WATCHED.map((x) => x.slice(2)), 'SECRET-ALERT-TEXT-VICTIM', TXH.slice(2), vm.id];
  const pre = needles.filter((s) => bytes().includes(Buffer.from(s)));
  check('erasure: (precondition) the victim\'s data is in the files before /delete', pre.length >= 6, String(pre.length));
  await w.say(VTG, '/delete'); const out = await w.say(VTG, '/delete confirm');
  const left = needles.filter((s) => bytes().includes(Buffer.from(s)));
  check('erasure: after /delete no Telegram id, linked wallet, watched wallet, alert text, tx hash or member id is left in crew.db or crew.db-wal', /Deleted/.test(out) && left.length === 0, left.join(', '));
  const kept = [String(KTG), keep.address.toLowerCase().slice(2), 'KEEP-ALERT-TEXT'].filter((s) => bytes().includes(Buffer.from(s)));
  check('erasure: the scan is real (the other member is still found)', kept.length === 3, kept.join(','));
  check('erasure: the WAL is truncated after the delete', !fs.existsSync(`${F}-wal`) || fs.statSync(`${F}-wal`).size === 0);
  check('erasure: the audit keeps one "member.delete" row with no subject, and no rows about the deleted member', w.store.auditList().some((x) => x.action === 'member.delete' && x.subject === null) && !w.store.auditList().some((x) => x.subject === vm.id));
  check('erasure: an audit row can never be changed (append-only trigger)', (() => { try { w.store.db.exec("UPDATE audit SET action = 'x'"); return false; } catch { return true; } })());
  w.store.close();
}

/* ================= the HTTP API ================= */
{
  const w = world();
  const notices = [];
  const mkApi = (over = {}) => createCrewApi({ store: w.store, cfg: w.cfg, linker: w.linker, now: w.now, log: (s) => w.logs.push(s), evaluate: (id, reason) => evaluateMember({ store: w.store, holding: w.holding, cfg: w.cfg, exclusions: w.exclusions, memberId: id, reason, now: w.now }), notify: async (chat, text) => { notices.push({ chat, text }); }, ...over });
  const api = mkApi();
  const proxied = mkApi({ trustProxy: true, proxySecret: 'p'.repeat(32) });
  const local = mkApi({ allowLocalhost: true });
  const servers = [];
  const listen = (a) => new Promise((ok) => { const s = http.createServer((q, r) => a.handle(q, r)); s.listen(0, '127.0.0.1', () => { servers.push(s); ok(s.address().port); }); });
  const PORT = await listen(api); const PPORT = await listen(proxied); const LPORT = await listen(local);
  const req = (port, method, p, { body = null, headers = {} } = {}) => new Promise((ok, no) => {
    const data = body === null ? null : typeof body === 'string' ? body : JSON.stringify(body);
    const r = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...(data !== null ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}), ...headers } }, (res) => {
      let b = ''; res.on('data', (c) => { b += c; }); res.on('end', () => { let j = null; try { j = JSON.parse(b); } catch { /* empty */ } ok({ status: res.statusCode, headers: res.headers, body: j }); });
    });
    r.on('error', no); if (data !== null) r.write(data); r.end();
  });
  const SITE = { origin: 'https://leeway.icu' };
  let res = await req(PORT, 'GET', '/api/crew/health');
  check('health: 200 {ok, version, open}', res.status === 200 && res.body.ok === true && res.body.open === true && res.headers['cache-control'] === 'no-store');
  res = await req(PORT, 'OPTIONS', '/api/crew/link', { headers: { ...SITE, 'access-control-request-method': 'POST' } });
  check('CORS: preflight from https://leeway.icu allowed', res.status === 204 && res.headers['access-control-allow-origin'] === 'https://leeway.icu');
  res = await req(PORT, 'OPTIONS', '/api/crew/link', { headers: { origin: 'https://evil.example' } });
  check('CORS: preflight from another origin refused (403, no allow-origin)', res.status === 403 && !res.headers['access-control-allow-origin']);
  res = await req(PORT, 'POST', '/api/crew/nonce', { body: { code: 'x' }, headers: { origin: 'https://evil.example' } });
  check('CORS: POST from another origin refused (403)', res.status === 403 && res.body.error === 'origin');
  res = await req(PORT, 'POST', '/api/crew/nonce', { body: { code: 'x' } });
  check('POST without an Origin refused (403)', res.status === 403);
  res = await req(PORT, 'POST', '/api/crew/nonce', { body: { code: 'x' }, headers: { origin: 'http://localhost:8080' } });
  const resL = await req(LPORT, 'POST', '/api/crew/nonce', { body: { code: 'A'.repeat(24) }, headers: { origin: 'http://localhost:8080' } });
  check('CORS: localhost only with allowLocalhost (tests)', res.status === 403 && resL.status === 404 && resL.headers['access-control-allow-origin'] === 'http://localhost:8080');
  res = await req(PORT, 'GET', '/api/crew/status?code=' + 'A'.repeat(24), { headers: { origin: 'https://evil.example' } });
  check('CORS: status from another origin refused', res.status === 403);
  check('validation: wrong content type 415, bad JSON 400, unknown field 400, array 400',
    (await req(PORT, 'POST', '/api/crew/nonce', { body: 'code=x', headers: { ...SITE, 'content-type': 'application/x-www-form-urlencoded' } })).status === 415
    && (await req(PORT, 'POST', '/api/crew/nonce', { body: '{nope', headers: SITE })).status === 400
    && (await req(PORT, 'POST', '/api/crew/nonce', { body: { code: 'x', admin: true }, headers: SITE })).body.error === 'bad_field'
    && (await req(PORT, 'POST', '/api/crew/nonce', { body: '[1]', headers: SITE })).status === 400);
  res = await req(PORT, 'POST', '/api/crew/link', { body: JSON.stringify({ code: 'x', message: 'y'.repeat(20_000) }), headers: SITE });
  check('validation: a body over 16 KB is refused (413)', res.status === 413);
  check('unknown path 404, wrong method 405', (await req(PORT, 'GET', '/api/crew/nope')).status === 404 && (await req(PORT, 'GET', '/api/crew/link')).status === 405);
  // full flow over HTTP
  const a = acct(61); w.chain.transfer(ZERO, a.address, 1500); w.chain.advanceHours(80);
  const { code } = w.linker.issueCode(8001, 8001, '@holder_acct');
  res = await req(PORT, 'POST', '/api/crew/nonce', { body: { code, address: a.address }, headers: SITE });
  check('POST /api/crew/nonce: SIWE parameters and message, CORS header for leeway.icu', res.status === 200 && res.body.domain === 'leeway.icu' && res.body.uri === 'https://leeway.icu/crew' && res.body.chainId === 4663 && res.body.message && res.headers['access-control-allow-origin'] === 'https://leeway.icu');
  const message = res.body.message; const signature = await a.signMessage({ message });
  res = await req(PORT, 'POST', '/api/crew/link', { body: { code, address: a.address, message, signature }, headers: SITE });
  await api.flush();
  check('POST /api/crew/link: linked, pass checked at once (active: held 80 hours), wallet masked', res.status === 200 && res.body.ok && res.body.pass.state === 'active' && res.body.wallet === `${a.address.slice(0, 6)}…${a.address.slice(-4)}` && !JSON.stringify(res.body).toLowerCase().includes(a.address.toLowerCase().slice(2)) && !JSON.stringify(res.body).includes('8001'));
  check('link: the bot confirms in Telegram ("You\'re crew.")', notices.some((x) => String(x.chat) === '8001' && /Wallet linked/.test(x.text) && /You're crew/.test(x.text)));
  res = await req(PORT, 'GET', `/api/crew/status?code=${code}`, { headers: SITE });
  check('GET /api/crew/status?code=: linked, masked wallets, pass view (no Telegram id)', res.status === 200 && res.body.linked && res.body.wallets.length === 1 && res.body.pass.state === 'active' && !JSON.stringify(res.body).includes('8001'));
  res = await req(PORT, 'POST', '/api/crew/link', { body: { code, address: a.address, message, signature }, headers: SITE });
  check('replaying the same link request: refused (410 code_used)', res.status === 410 && res.body.error === 'code_used' && typeof res.body.message === 'string');
  const st1 = await req(PORT, 'GET', `/api/crew/status?code=${code}`, { headers: SITE });
  check('GET /api/crew/status shows no balances after use (a forwarded link reveals no amounts)', st1.body.pass.current === null && st1.body.pass.windowMin === null && st1.body.code.used === true);
  // another account signs for a wallet that backs a member over HTTP: a move with a notice period, the holder is told
  const small = acct(62); w.chain.transfer(ZERO, small.address, 10);
  await w.link(8001, small);
  const { code: c2 } = w.linker.issueCode(8002, 8002, '@other_acct');
  const st2 = await req(PORT, 'GET', `/api/crew/status?code=${c2}`, { headers: SITE });
  check('GET /api/crew/status?code= before linking: the account label the join page shows, and the code expiry', st2.status === 200 && st2.body.account.label === '@other_acct' && st2.body.code.used === false && st2.body.code.expiresAt > w.now());
  const { code: c5 } = w.linker.issueCode(8005, 8005, 'victim_holder');
  const st5 = await req(PORT, 'GET', `/api/crew/status?code=${c5}`, { headers: SITE });
  check('AO P2-3: an account without a @username: the join page gets its numeric id (for /myid), and the first name is never in @-form', st5.body.account.username === false && st5.body.account.id === '8005' && st5.body.account.label === 'victim_holder' && st2.body.account.username === true && st2.body.account.id === undefined);
  const n2 = (await req(PORT, 'POST', '/api/crew/nonce', { body: { code: c2, address: a.address }, headers: SITE })).body;
  res = await req(PORT, 'POST', '/api/crew/link', { body: { code: c2, address: a.address, message: n2.message, signature: await a.signMessage({ message: n2.message }) }, headers: SITE });
  await api.flush();
  check('a wallet backing another member: linked as a pending move (the new account does not count it yet)', res.status === 200 && res.body.pendingMove?.effectiveAt > w.now() && res.body.pass.state !== 'active' && w.state(8001) === 'active');
  check('the holder is told at once: who asked (the @username), when it moves, /keep, and the hint about compromised keys', notices.some((x) => String(x.chat) === '8001' && /Wallet move requested/.test(x.text) && /@other_acct/.test(x.text) && /\/keep/.test(x.text) && /compromised/.test(x.text)));
  check('the new account is told it waits for the notice period', notices.some((x) => String(x.chat) === '8002' && /already backs another member/.test(x.text)));
  // rate limits per network, and the trusted proxy
  w.chain.head += 6; // a fresh minute
  let codes = [];
  for (let i = 0; i < LIMITS.noncePerNetworkMinute + 1; i++) codes.push((await req(PORT, 'POST', '/api/crew/nonce', { body: { code: 'B'.repeat(24) }, headers: SITE })).status);
  res = await req(PORT, 'POST', '/api/crew/nonce', { body: { code: 'B'.repeat(24) }, headers: SITE });
  check('rate limit: 20 nonce requests a minute per network, then 429 scope network with Retry-After', codes.slice(0, 20).every((s) => s === 404) && codes[20] === 429 && res.body.scope === 'network' && Number(res.headers['retry-after']) >= 1);
  const ok = await req(PPORT, 'POST', '/api/crew/nonce', { body: { code: 'B'.repeat(24) }, headers: { ...SITE, 'x-forwarded-for': '198.51.100.7', 'x-leeway-proxy': 'p'.repeat(32) } });
  codes = [];
  for (let i = 0; i < 21; i++) codes.push((await req(PPORT, 'POST', '/api/crew/nonce', { body: { code: 'B'.repeat(24) }, headers: { ...SITE, 'x-forwarded-for': `203.0.113.${i}` } })).status);
  check('trusted proxy: X-Forwarded-For without the proxy secret is ignored (all count as one network)', ok.status === 404 && codes.filter((s) => s === 429).length >= 1);
  const spread = [];
  for (let i = 0; i < 25; i++) spread.push((await req(PPORT, 'POST', '/api/crew/nonce', { body: { code: 'B'.repeat(24) }, headers: { ...SITE, 'x-forwarded-for': `192.0.2.1, 10.${i}.0.9`, 'x-leeway-proxy': 'p'.repeat(32) } })).status);
  check('trusted proxy: with the secret, the LAST X-Forwarded-For entry is the client (each network its own limit)', spread.every((s) => s === 404));
  let global = 0;
  for (let i = 0; i < LIMITS.nonceGlobalMinute + 5 && !global; i++) {
    const s = await req(PPORT, 'POST', '/api/crew/nonce', { body: { code: 'B'.repeat(24) }, headers: { ...SITE, 'x-forwarded-for': `100.${64 + Math.floor(i / 200)}.${i % 200}.1`, 'x-leeway-proxy': 'p'.repeat(32) } });
    if (s.status === 429) global = s.body.scope === 'global' ? i : -1;
  }
  check('rate limit: a global cap per minute (scope global)', global > 0);
  // closed API
  const c = world({ cfgOver: { thresholdTokens: null } });
  const capi = createCrewApi({ store: c.store, cfg: c.cfg, linker: c.linker, now: c.now, evaluate: async () => ({}) });
  const CPORT = await listen(capi);
  res = await req(CPORT, 'POST', '/api/crew/nonce', { body: { code: 'C'.repeat(24) }, headers: SITE });
  check('threshold null: the API answers 503 closed', res.status === 503 && res.body.error === 'closed' && (await req(CPORT, 'GET', '/api/crew/health')).body.open === false);
  for (const s of servers) s.close();
  check('API logs never contain a wallet address or a Telegram id', !w.logs.join('\n').match(/0x[0-9a-fA-F]{40}|8001/));
}

/* ================= the launch switch in the bot: "coming soon" until launched (owner and members excepted) ================= */
{
  check('config.json: the launch switch is on (launched: true, Crew Pass launch)', loadCrewConfig(path.join(HERE, 'config.json'), {}).launched === true);
  check('config: launched must be a boolean', (() => { try { mkCfg({ launched: 'yes' }); return false; } catch { return true; } })() && mkCfg({ launched: true }).launched === true);
  let on = false;
  const g = world({ launched: () => on });
  const gm = (tgId) => g.store.getMemberByTg(tgId);
  let n = 9110;
  for (const c of ['/crew', '/status', '/watch 0x' + '11'.repeat(20), '/watches', '/alerts', '/profile', '/wallets', '/privacy', '/delete', '/threshold 500']) {
    const id = ++n; const out = await g.say(id, c);
    check(`not launched: ${c.split(' ')[0]} from a new account answers "coming soon" and creates nothing`, /Crew Pass<\/b> is coming soon/.test(out) && !gm(id), out);
  }
  check('not launched: no member record and no join code for any new account', g.store.stats().members === 0, JSON.stringify(g.store.stats()));
  check('not launched: /myid still answers (owner setup)', /9101/.test(await g.say(9101, '/myid')));
  check('not launched: owner commands from others look unknown', /don't know that command/.test(await g.say(9102, '/queue')));
  const own = await g.say(Number(OWNER), '/crew');
  check('not launched: the owner gets the real /crew with a join link (soft-launch test)', /join\.html/.test(own), own);
  const seed = await g.say(9103, 'abandon ability able about above absent absorb abstract absurd abuse access accident', { tick: false });
  check('a private message that looks like a seed phrase gets the warning, never echoed or logged', /looks like a seed phrase/.test(seed) && !/abandon/.test(seed) && !g.logs.join('\n').includes('abandon'), seed);
  // an existing member keeps full access when the switch goes back to false (rollback)
  on = true;
  await g.link(9104, acct(41));
  check('launched: a new account links and gets the real /status', !!gm(9104) && /Your Crew Pass/.test(await g.say(9104, '/status')));
  on = false;
  check('switch back to false: an existing member still gets /status and /privacy (nobody is locked out)', /Your Crew Pass/.test(await g.say(9104, '/status')) && /Privacy/.test(await g.say(9104, '/privacy')));
  check('switch back to false: a new account sees "coming soon" again', /coming soon/.test(await g.say(9105, '/crew')));
  on = true;
  check('the switch is read on every message (no restart needed)', !/coming soon/.test(await g.say(9105, '/crew')));
}

/* ================= red team AO: holding availability (P1-1) ================= */
{
  const noop = async () => {};
  const H = acct(81); const SP = acct(82);
  const has = (x, a) => JSON.stringify(x.params[0].topics).includes(a.address.slice(2).toLowerCase());
  // (a) a node that caps matched logs, and a burst of zero-value transfers at one linked wallet
  const CAP = 20;
  const z = world();
  const zreq = z.chain.request;
  const zh = createHolding({ rpc: { request: async (x) => { const r = await zreq(x); if (x.method === 'eth_getLogs' && r.length > CAP) throw new Error(`logs matched by query exceeds limit of ${CAP}`); return r; } }, cfg: z.cfg, now: z.now, snapshotMaxAgeMs: 0, sleep: noop });
  z.chain.transfer(ZERO, H.address, 1500); z.chain.advanceHours(80);
  for (let b = 0; b < 3; b++) { z.chain.transfer(SP.address, SINK, 0n); for (let i = 0; i < CAP / 2; i++) z.chain.transfer(SP.address, SINK, 0n, { sameTx: true }); }
  z.chain.advanceHours(1);
  const zs = await zh.snapshot({ maxAgeMs: 0 });
  await zh.prepare(zs, [H.address, SP.address]);
  const r1 = zh.tuning.perWallet.get(SP.address.toLowerCase())?.range ?? Infinity;
  check('AO P1-1: a zero-value transfer burst at one wallet splits the wallet batch first; the shared range and the other wallet keep full size', zh.stats.splits > 0 && zh.tuning.maxRange === 5_000_000 && !zh.tuning.perWallet.has(H.address.toLowerCase()), JSON.stringify({ splits: zh.stats.splits, max: zh.tuning.maxRange }));
  const zm = await zh.measure([H.address], { snap: zs });
  check('AO P1-1: ...and the other member is measured as before', zm.eligible && zm.windowMin === tok(1500));
  for (let i = 0; i < 4; i++) { z.chain.advanceHours(1); await zh.measure([SP.address]); }
  const r2 = zh.tuning.perWallet.get(SP.address.toLowerCase())?.range ?? Infinity;
  check('AO P1-1: the busy wallet\'s reduced range grows back after successful pages', r1 === Infinity || r2 > r1, `${r1} -> ${r2}`);
  // (b) timeouts: retried with backoff, never "too large"
  check('AO P1-1: classify: a timeout is its own kind, a result cap stays too_large', classify({ message: 'The request took too long to respond. The request timed out.' }) === 'timeout' && classify({ message: 'request timeout' }) === 'timeout' && classify({ message: 'query returned more than 10000 results' }) === 'too_large');
  const t = world(); let tn = 0; const slept = [];
  t.chain.transfer(ZERO, H.address, 1500); t.chain.advanceHours(80);
  const treq = t.chain.request;
  const th = createHolding({ rpc: { request: async (x) => { if (x.method === 'eth_getLogs' && tn < 3) { tn++; throw Object.assign(new Error('The request took too long to respond.'), { details: 'The request timed out.', name: 'TimeoutError' }); } return treq(x); } }, cfg: t.cfg, now: t.now, snapshotMaxAgeMs: 0, sleep: async (ms) => { slept.push(ms); } });
  const tm = await th.measure([H.address]);
  check('AO P1-1: a timed-out eth_getLogs is retried with growing backoff and never split as "too large"', tm.eligible && th.stats.timeouts === 3 && th.tuning.maxRange === 5_000_000 && th.tuning.perWallet.size === 0 && slept.length === 3 && slept[0] < slept[1] && slept[1] < slept[2], JSON.stringify(slept));
  // (c) holding_ranges.to_block is saved after every page: a long fill resumes where it stopped
  const pp = world(); let reqs = 0; let failAfter = 5; const froms = [];
  pp.chain.transfer(ZERO, H.address, 1500); pp.chain.advanceHours(80);
  const preq = pp.chain.request;
  const ph = createHolding({ rpc: { request: async (x) => { if (x.method === 'eth_getLogs') { const f = x.params[0]; if (Number(BigInt(f.toBlock)) - Number(BigInt(f.fromBlock)) >= 1000) throw new Error('block range too large: only 1000 blocks are allowed'); if (++reqs > failAfter) throw new Error('upstream unavailable'); froms.push(Number(BigInt(f.fromBlock))); } return preq(x); } }, cfg: pp.cfg, now: pp.now, snapshotMaxAgeMs: 0, sleep: noop });
  const ps = await ph.snapshot({ maxAgeMs: 0 });
  const pe = await err(() => ph.measure([H.address], { snap: ps }));
  const firstFrom = froms[0]; froms.length = 0; failAfter = Infinity;
  const shrunk = ph.tuning.maxRange;
  await ph.measure([H.address], { snap: ps });
  check('AO P1-1: a fill that fails halfway keeps its pages: the next try starts after the last saved page', !!pe && firstFrom === ps.lo && froms.length > 0 && Math.min(...froms) > ps.lo, JSON.stringify({ firstFrom, lo: ps.lo, min: Math.min(...froms) }));
  check('AO P1-1: a node\'s own block-range limit shrinks the shared range (it grows back later)', shrunk < 1000, String(shrunk));
  // (d) the per-wallet request budget: the member is busy, the owner is alarmed, the others go on
  const bz = world(); const alarmsB = []; const spFroms = [];
  bz.chain.transfer(ZERO, H.address, 1500); bz.chain.transfer(ZERO, SP.address, 1500); bz.chain.advanceHours(80);
  const breq = bz.chain.request;
  const bh = createHolding({ rpc: { request: async (x) => { if (x.method === 'eth_getLogs' && has(x, SP)) { const f = x.params[0]; spFroms.push(Number(BigInt(f.fromBlock))); if (Number(BigInt(f.toBlock)) - Number(BigInt(f.fromBlock)) > 50) throw new Error('query returned more than 10000 results'); } return breq(x); } }, cfg: bz.cfg, now: bz.now, snapshotMaxAgeMs: 0, sleep: noop, alarm: (x) => alarmsB.push(x), limits: { walletRequestBudget: 40 } });
  const rH = await bz.link(8101, H, { evaluateNow: false }); const rS = await bz.link(8102, SP, { evaluateNow: false });
  const evS = await evaluateMember({ store: bz.store, holding: bh, cfg: bz.cfg, exclusions: bz.exclusions, memberId: rS.memberId, now: bz.now });
  check('AO P1-1: a wallet that uses up its request budget makes its member "busy": nothing changes, the owner is alarmed (counts only)', !evS.ok && evS.error === 'busy' && bz.store.getMember(rS.memberId).state === 'none' && alarmsB.length === 1 && /request/.test(alarmsB[0]) && !/0x[0-9a-f]{40}/i.test(alarmsB[0]) && bh.busyWallets() === 1, alarmsB.join(' | '));
  const evH = await evaluateMember({ store: bz.store, holding: bh, cfg: bz.cfg, exclusions: bz.exclusions, memberId: rH.memberId, now: bz.now });
  check('AO P1-1: ...another member is measured as usual meanwhile', evH.ok && evH.member.state === 'active');
  const before = Math.max(...spFroms); spFroms.length = 0;
  const rr = await runRecheck({ store: bz.store, holding: bh, cfg: bz.cfg, exclusions: bz.exclusions, now: bz.now, sleep: noop });
  check('AO P1-1: the next check continues from the last saved block; the re-check counts the member as busy, not as an error', Math.min(...spFroms) >= before && rr.busy === 1 && rr.errors === 0 && rr.checked === 1, JSON.stringify(rr));
  // (e) per-wallet locks: one member's long fill never holds up another member
  const lk = world();
  lk.chain.transfer(ZERO, H.address, 1500); lk.chain.transfer(ZERO, SP.address, 1500); lk.chain.advanceHours(80);
  const lreq = lk.chain.request;
  const lh = createHolding({ rpc: { request: async (x) => { if (x.method === 'eth_getLogs' && has(x, SP)) { await new Promise((r) => setTimeout(r, 15)); const f = x.params[0]; if (Number(BigInt(f.toBlock)) - Number(BigInt(f.fromBlock)) > 2000) throw new Error('query returned more than 10000 results'); } return lreq(x); } }, cfg: lk.cfg, now: lk.now, snapshotMaxAgeMs: 0, sleep: noop });
  let spDone = false;
  const pSP = lh.measure([SP.address]).then(() => { spDone = true; });
  await new Promise((r) => setTimeout(r, 30));
  const mHl = await lh.measure([H.address]);
  check('AO P1-1: a member\'s check does not wait for another wallet\'s long initial fill (locks are per wallet)', mHl.eligible && !spDone);
  await pSP;
  check('AO P1-1: ...and that fill completes', spDone);
  // (f) the re-check watchdog
  const al = []; let fire = null; let clock = 0;
  const wd = createRecheckWatchdog({ alarm: (x) => al.push(x), now: () => clock, setTimer: (fn) => { fire = fn; return {}; }, clearTimer: () => {} });
  wd.start(); clock = 5 * 60_000; wd.stop();
  check('AO P1-1: watchdog: a quick re-check raises nothing', al.length === 0);
  wd.start(); clock += 21 * 60_000; fire(); clock += 9 * 60_000; wd.stop();
  check('AO P1-1: watchdog: a re-check running over 20 minutes alarms the owner once, and again when it ends', al.length === 2 && /more than 20 minutes/.test(al[0]) && /ended after 30 minutes/.test(al[1]), al.join(' | '));
}

/* ================= red team AO: the bot never waits on the chain (P1-1) ================= */
{
  const e = world();
  const M = acct(84); e.chain.transfer(ZERO, M.address, 1500); e.chain.advanceHours(80);
  await e.link(8201, M);
  e.chain.head += 100; // the last check is 20 minutes old: /status reads again
  const hang = { measure: () => new Promise(() => {}), snapshot: () => new Promise(() => {}) };
  const tg2 = makeTelegramFake();
  const bot2 = createCrewBot({ token: BOT_TOKEN, store: e.store, cfg: e.cfg, linker: e.linker, holding: hang, exclusions: e.exclusions, now: e.now, log: () => {}, fetchImpl: tg2.fetch, ownerId: OWNER, launched: () => true, timing: { chainWaitMs: 60, loopWaitMs: 40 } });
  const t0 = Date.now();
  const st = await bot2.handleUpdate({ update_id: 1, message: { message_id: 1, chat: { id: 8201, type: 'private' }, from: { id: 8201 }, text: '/status' } });
  check('AO P1-1: /status with a black-holed RPC answers from the last check after the wait (not never)', Date.now() - t0 < 2000 && /Your Crew Pass/.test(st) && /slow right now/.test(st), st.slice(0, 120));
  tg2.updates.push(
    { update_id: 2, message: { message_id: 2, chat: { id: 8201, type: 'private' }, from: { id: 8201 }, text: '/unlink ' + M.address } },
    { update_id: 3, message: { message_id: 3, chat: { id: 8202, type: 'private' }, from: { id: 8202 }, text: '/help' } },
  );
  const t1 = Date.now();
  await bot2.pollOnce({ timeout: 0 });
  const helpAt = tg2.sent.findIndex((m) => String(m.chat_id) === '8202');
  check('AO P1-1: the update loop moves on: another user is answered while a slow /unlink is still running', helpAt >= 0 && Date.now() - t1 < 2000 && e.store.meta.get('tg_offset') === '4');
  await bot2.idle();
  check('AO P1-1: ...and the slow /unlink is answered too (unlinked; the pass update follows as a message)', tg2.sent.some((m) => String(m.chat_id) === '8201' && /Unlinked/.test(m.text) && /slow right now/.test(m.text)) && !e.store.walletOwner(M.address));
}

/* ================= red team AO: completeness (P2-2) ================= */
{
  const noop = async () => {};
  const lagRpc = (chain, state) => ({ request: async (x) => {
    if (x.method === 'eth_getLogs' && state.lagHead !== null) {
      const f = { ...x.params[0] };
      if (Number(BigInt(f.toBlock)) > state.lagHead) f.toBlock = '0x' + Math.max(state.lagHead, Number(BigInt(f.fromBlock)) - 1).toString(16);
      if (Number(BigInt(f.toBlock)) < Number(BigInt(f.fromBlock))) return [];
      return chain.request({ method: x.method, params: [f] });
    }
    if (x.method === 'eth_getLogs' && state.dropCached && Number(BigInt(x.params[0].toBlock)) <= chain.head - 75) return [];
    return chain.request(x);
  } });
  // (a) eth_getLogs a few blocks behind eth_call: the fresh purchase is missing, without an error
  const lg = world({ cfgOver: { confirm: true } }); const st = { lagHead: null }; const alarmsL = [];
  const lh = createHolding({ rpc: lagRpc(lg.chain, st), cfg: lg.cfg, now: lg.now, snapshotMaxAgeMs: 0, sleep: noop, alarm: (x) => alarmsL.push(x) });
  const B = acct(85); lg.chain.advanceHours(100); lg.chain.transfer(ZERO, B.address, 1500); const T0 = lg.chain.head; lg.chain.head += 10; st.lagHead = T0 - 1;
  const e1 = await err(() => lh.measure([B.address]));
  check('AO P2-2: a lagging eth_getLogs node (a purchase missing, no error) fails the read as a mismatch: never eligible, the owner is alarmed', e1?.kind === 'mismatch' && alarmsL.length === 1 && !/0x[0-9a-f]{40}/i.test(alarmsL[0]), e1?.message);
  st.lagHead = null;
  const e2 = await lh.measure([B.address]);
  check('AO P2-2: once the node is consistent, the purchase is seen (windowMin 0)', !e2.eligible && e2.windowMin === 0n);
  // (b) only blocks at least 15 minutes old are cached
  const dp = world();
  const D = acct(86); dp.chain.advanceHours(100); dp.chain.transfer(ZERO, D.address, 1500); dp.chain.head += 50; // 10 minutes
  await dp.holding.measure([D.address]);
  const rowsYoung = dp.holding.cacheStats().rows;
  dp.chain.head += 30; // 16 minutes
  await dp.holding.measure([D.address]);
  check('AO P2-2: a transfer younger than 15 minutes is read again for every snapshot, never cached; older, it is cached', rowsYoung === 0 && dp.holding.cacheStats().rows === 1);
  // (c) per-sync reconciliation: a later sync that misses a log never makes a pass active
  const rc = world({ cfgOver: { confirm: true } }); const st2 = { lagHead: null, dropCached: false };
  const rh = createHolding({ rpc: lagRpc(rc.chain, st2), cfg: rc.cfg, now: rc.now, snapshotMaxAgeMs: 0, sleep: noop });
  const A = acct(87); rc.chain.transfer(ZERO, A.address, 1500); rc.chain.advanceHours(80);
  const ra = await rc.link(8301, A, { evaluateNow: false });
  const ev = (reason = 'recheck') => evaluateMember({ store: rc.store, holding: rh, cfg: rc.cfg, exclusions: rc.exclusions, memberId: ra.memberId, reason, now: rc.now });
  const ev1 = await ev('link');
  check('AO P2-2: the first eligible read does not activate: pending, with a countdown to the confirming read (15 min)', ev1.ok && ev1.member.state === 'pending' && ev1.member.eligibleSince !== null && passView(ev1.member, rc.cfg, rc.now()).countdownMs > 14 * 60_000 && passView(ev1.member, rc.cfg, rc.now()).countdownMs <= 15 * 60_000);
  rc.chain.transfer(A.address, SINK, 1000); rc.chain.advanceHours(1); st2.dropCached = true; // the sale lands in the cached range, and the node misses it
  const ev2 = await ev();
  check('AO P2-2: logs that do not add up to the balance: the cache is dropped, the read fails closed, the pass stays pending and needs two fresh reads', !ev2.ok && ev2.error === 'chain-inconsistent' && rc.store.getMember(ra.memberId).state === 'pending' && rc.store.getMember(ra.memberId).eligibleSince === null && rh.cacheStats().wallets === 0, JSON.stringify(ev2));
  st2.dropCached = false;
  const ev3 = await ev();
  check('AO P2-2: the next consistent read sees the sale (not eligible, still pending)', ev3.ok && ev3.member.state === 'pending' && ev3.member.windowMin === tok(500));
  // (d) the confirming read: the due sweep activates 15 minutes after the first eligible read
  const dd = world({ cfgOver: { confirm: true } });
  const C = acct(88); dd.chain.transfer(ZERO, C.address, 1500); dd.chain.advanceHours(80);
  await dd.link(8401, C);
  const due0 = await runDue({ store: dd.store, holding: dd.holding, cfg: dd.cfg, exclusions: dd.exclusions, notify: dd.bot.notify, now: dd.now });
  check('AO P2-2: right after the first read nothing is due yet; the pass is pending', due0.evaluated === 0 && dd.state(8401) === 'pending');
  dd.chain.head += 76; // a bit over 15 minutes
  const due1 = await runDue({ store: dd.store, holding: dd.holding, cfg: dd.cfg, exclusions: dd.exclusions, notify: dd.bot.notify, now: dd.now });
  check('AO P2-2: the due sweep takes the confirming read 15 minutes later and activates ("You\'re crew." sent)', due1.events === 1 && dd.state(8401) === 'active' && /You're crew/.test(dd.tg.last(8401)));
  check('AO P2-2: config: activationConfirmMinutes defaults to 15 and cannot go lower', mkCfg({ confirm: true }).activationConfirmMs === 15 * 60_000 && (() => { try { mkCfg({ confirm: true, activationConfirmMinutes: 5 }); return false; } catch { return true; } })());
  check('AO P2-2: transition: eligible but first seen under 15 minutes ago stays pending; after that it activates', transition({ state: 'pending', eligibleSince: dd.now() - 60_000 }, { wallets: 1, eligible: true }, { now: dd.now(), cfg: dd.cfg }).state === 'pending' && transition({ state: 'pending', eligibleSince: dd.now() - 16 * 60_000 }, { wallets: 1, eligible: true }, { now: dd.now(), cfg: dd.cfg }).event === 'activated' && transition({ state: 'grace', graceEnds: dd.now() + 1000, eligibleSince: null }, { wallets: 1, eligible: true }, { now: dd.now(), cfg: dd.cfg }).state === 'grace');
}

/* ================= red team AO: labels and /keep (P2-3) ================= */
{
  const k = world();
  const KW = acct(89); k.chain.transfer(ZERO, KW.address, 1500); k.chain.advanceHours(80);
  await k.link(8501, KW, { label: 'Victim Holder' }); // linked from an account without a @username
  await k.link(8502, KW, { label: '@real_owner' });
  const out = await k.say(8501, '/keep');
  check('AO P2-3: a wallet linked from an account without a @username is not kept with /keep: only a fresh wallet signature keeps it', !/^Kept/.test(out) && /sign in with it again/.test(out) && !!k.store.getMove(KW.address), out.slice(0, 120));
  const re = await k.link(8501, KW, { label: 'Victim Holder' });
  check('AO P2-3: ...the holder signing with the wallet again keeps it', re.keptFrom === k.store.getMemberByTg(8502).id && !k.store.getMove(KW.address));
  const k2 = world(); const K2 = acct(90); k2.chain.transfer(ZERO, K2.address, 1500); k2.chain.advanceHours(80);
  await k2.link(8511, K2, { label: '@has_name' }); await k2.link(8512, K2, { label: '@other_one' });
  check('AO P2-3: a wallet linked from a @username account is still kept with /keep', /^Kept/.test(await k2.say(8511, '/keep')));
  const { code } = k.linker.issueCode(8520, 8520, 'victim_holder');
  const n = k.linker.nonce({ code, address: acct(91).address });
  check('AO P2-3: the nonce answer says the account has no @username; the statement carries the id only', n.account.username === false && n.account.id === '8520' && !/victim_holder/.test(n.statement));
}

/* ================= red team AO: launch switch, hand-over, config, rows, token (P3) ================= */
{
  // P3-1: switch back to false: codes of non-members are frozen; the API refuses non-members while not launched
  let sw = true;
  const g = world({ launched: () => sw });
  const reply = await g.say(9301, '/crew');
  const code = /c=([A-Za-z0-9_-]{24})/.exec(reply)?.[1];
  const ownerReply = await g.say(Number(OWNER), '/crew');
  const ownerCode = /c=([A-Za-z0-9_-]{24})/.exec(ownerReply)?.[1];
  const S = acct(92); g.chain.transfer(ZERO, S.address, 10);
  const n1 = g.linker.nonce({ code, address: S.address }); // the join page was opened while launched
  sw = false;
  await g.say(9302, '/help');
  const e1 = await err(async () => g.linker.link({ code, address: S.address, message: n1.message, signature: await S.signMessage({ message: n1.message }) }));
  check('AO P3-1: switch back to false: a join code a stranger got while launched no longer links (frozen)', !!code && e1?.code === 'not_launched' && !g.store.getMemberByTg(9301));
  const k1 = await err(() => g.linker.nonce({ code, address: S.address }));
  const k1b = await err(() => g.linker.nonce({ code }));
  check('K-1: a frozen join code gets no nonce (with or without the address), so the page never asks the wallet to sign', k1?.code === 'not_launched' && k1?.status === 503 && k1b?.code === 'not_launched');
  check('AO P3-1: ...the join page reports it as not valid any more', (await err(() => g.linker.memberForCode(code)))?.code === 'code_unknown');
  const O = acct(93); g.chain.transfer(ZERO, O.address, 10);
  const n2 = g.linker.nonce({ code: ownerCode, address: O.address });
  const okOwner = await g.linker.link({ code: ownerCode, address: O.address, message: n2.message, signature: await O.signMessage({ message: n2.message }) });
  check('AO P3-1: ...the owner\'s code (soft launch) still links', !!okOwner.memberId);
  const gated = createLinker({ store: g.store, cfg: g.cfg, verifier: g.verifier, exclusions: g.exclusions, now: g.now, launched: () => false, ownerId: OWNER });
  const { code: c3 } = gated.issueCode(9303, 9303, '@stranger');
  const k1c = await err(() => gated.nonce({ code: c3, address: S.address }));
  check('K-1: while not launched, a non-member\'s join code gets no nonce (refused before any signature is asked)', k1c?.code === 'not_launched' && k1c?.status === 503);
  const n3 = g.linker.nonce({ code: c3, address: S.address }); // a nonce made before the switch went off (ungated linker)
  const e3 = await err(async () => gated.link({ code: c3, address: S.address, message: n3.message, signature: await S.signMessage({ message: n3.message }) }));
  check('AO P3-1: the API linker follows the switch: a non-member cannot link while not launched', e3?.code === 'not_launched');
  const { code: c4 } = gated.issueCode(Number(OWNER), Number(OWNER), '@owner');
  const S4 = acct(94); g.chain.transfer(ZERO, S4.address, 10);
  const n4 = gated.nonce({ code: c4, address: S4.address });
  const paidOnly = g.store.ensureMember('9304', '9304'); // a row made only for a burn-paid agent alerts period
  const { code: c6 } = gated.issueCode(9304, 9304, '@paid_only');
  const k1d = await err(() => gated.nonce({ code: c6, address: S.address }));
  const n6 = g.linker.nonce({ code: c6, address: S.address });
  const e6 = await err(async () => gated.link({ code: c6, address: S.address, message: n6.message, signature: await S.signMessage({ message: n6.message }) }));
  check('AO P3-1 (Radar): a member row made only for burn-paid agent alerts does not open linking before the launch', !!paidOnly && k1d?.code === 'not_launched' && e6?.code === 'not_launched' && !g.store.isCrewMemberTg('9304') && g.store.isCrewMemberTg(String(OWNER)));
  check('AO P3-1: ...an existing member (the owner here) still can', !!(await gated.link({ code: c4, address: S4.address, message: n4.message, signature: await S4.signMessage({ message: n4.message }) })).memberId);
  const cf = path.join(tmp, 'switch.json'); fs.writeFileSync(cf, JSON.stringify({ launched: true }));
  let tclock = 0; const ls = makeLaunchSwitch(cf, false, { now: () => tclock });
  const a1 = ls(); fs.writeFileSync(cf, '{ broken'); tclock += 6000; const a2 = ls(); fs.writeFileSync(cf, JSON.stringify({ launched: false })); tclock += 6000;
  check('AO P3-1: the server\'s launch switch is read live, keeps the last value while the file does not parse', a1 === true && a2 === true && ls() === false);
  // P3-5: the polling offset of the bot-only service is taken over
  const off = path.join(tmp, 'probot-state.json'); fs.writeFileSync(off, JSON.stringify({ offset: 777 }));
  const h = world();
  const tg3 = makeTelegramFake();
  const b3 = createCrewBot({ token: BOT_TOKEN, store: h.store, cfg: h.cfg, linker: h.linker, holding: h.holding, exclusions: h.exclusions, now: h.now, log: () => {}, fetchImpl: tg3.fetch, launched: () => true, initialOffset: handoverOffset(off) });
  await b3.pollOnce({ timeout: 0 });
  check('AO P3-5: the Crew bot starts after the last update the bot-only service handled (its state.json)', handoverOffset(off) === 777 && h.store.meta.get('tg_offset') === '777' && handoverOffset(path.join(tmp, 'none.json')) === null);
  // P3-6: /crewstats says which config values need a restart
  const stats = await h.say(Number(OWNER), '/crewstats');
  check('AO P3-6: /crewstats: the launch switch is read live, every other config value at start (restart)', /Launch switch: on/.test(stats) && /restart/.test(stats));
  // P3-7: a bare /watch from someone without a linked wallet stores nothing
  const before = h.store.stats().members;
  const wout = await h.say(9311, '/watch 0x' + '22'.repeat(20) + ' base');
  check('AO P3-7: /watch without a linked wallet creates no member record', /needs one linked wallet/.test(wout) && h.store.stats().members === before && !h.store.getMemberByTg(9311));
  // P3-8: a token of another bot is refused
  const tg4 = makeTelegramFake();
  const b4 = createCrewBot({ token: BOT_TOKEN, store: h.store, cfg: { ...h.cfg, botUsername: 'OtherCrewBot' }, linker: h.linker, holding: h.holding, exclusions: h.exclusions, now: h.now, log: () => {}, fetchImpl: tg4.fetch, launched: () => true });
  const e4 = await err(() => b4.run({ signal: AbortSignal.abort() }));
  check('AO P3-8: the Crew bot refuses to run with a token of another bot (getMe is not the expected username)', /belongs to @LeewayProBot, not @OtherCrewBot/.test(e4?.message || ''), e4?.message);
}

/* ================= launch review K-2: a reply lost on the network is sent once more (never after an answer) ================= */
{
  const h = world();
  const tgk = makeTelegramFake(); const logsK = [];
  let failNext = 0; let mode = 'network'; let attempts = 0;
  const fetchK = async (url, init) => {
    if (String(url).endsWith('/sendMessage')) {
      attempts++;
      if (failNext > 0) {
        failNext--;
        if (mode === 'network') throw new TypeError('fetch failed');
        if (mode === 'timeout') throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
        if (mode === '400') return { status: 400, json: async () => ({ ok: false, description: 'Bad Request: chat not found' }) };
        if (mode === '429') return { status: 429, json: async () => ({ ok: false, description: 'Too Many Requests: retry after 3' }) };
      }
    }
    return tgk.fetch(url, init);
  };
  const bk = createCrewBot({ token: BOT_TOKEN, store: h.store, cfg: h.cfg, linker: h.linker, holding: h.holding, exclusions: h.exclusions, now: h.now, log: (m) => logsK.push(String(m)), fetchImpl: fetchK, ownerId: OWNER, launched: () => true, timing: { replyRetryMs: 5 } });
  let uk = 0;
  const sayK = (from, text) => bk.handleUpdate({ update_id: ++uk, message: { message_id: uk, chat: { id: from, type: 'private' }, from: { id: from }, text } });
  const run = async (m, n, from) => { mode = m; failNext = n; attempts = 0; await sayK(from, '/myid'); return { attempts, got: tgk.to(from).length }; };
  const r1 = await run('network', 1, 9401);
  check('K-2: a reply lost on the network is sent once more and arrives once', r1.attempts === 2 && r1.got === 1 && logsK.some((l) => /one retry in 5 ms/.test(l)), JSON.stringify(r1));
  const r2 = await run('network', 2, 9402);
  check('K-2: ...only one retry: a second network failure is logged, not retried again', r2.attempts === 2 && r2.got === 0 && logsK.some((l) => /^reply failed: telegram sendMessage: network error/.test(l)), JSON.stringify(r2));
  const r3 = await run('400', 1, 9403); const r4 = await run('429', 1, 9404);
  check('K-2: never retried on an answer from Telegram (400, 429)', r3.attempts === 1 && r3.got === 0 && r4.attempts === 1 && r4.got === 0, JSON.stringify([r3, r4]));
  tgk.blockedChats.add('9405'); const r5 = await run('none', 0, 9405);
  check('K-2: never retried on 403 (the member blocked the bot)', r5.attempts === 1 && r5.got === 0, JSON.stringify(r5));
  const r6 = await run('timeout', 1, 9406);
  check('K-2: never retried after a time-out (the first one may have been delivered)', r6.attempts === 1 && r6.got === 0, JSON.stringify(r6));
  check('K-2: the retry log carries no token', logsK.every((l) => !l.includes(BOT_TOKEN) && !l.includes('CREW-SECRET')));
}

/* ================= launch review: one launch switch reader for the gate, the front door and the API ================= */
{
  const [{ createPublicCommands }, { createSources }] = await Promise.all([import('../../probot/commands.mjs'), import('../../probot/sources.mjs')]);
  const cf = path.join(tmp, 'switch-live.json');
  const put = (v) => fs.writeFileSync(cf, JSON.stringify({ launched: v }));
  put(false);
  const tclock = 0; const ls = makeLaunchSwitch(cf, false, { now: () => tclock }); // the clock never moves: no cache may hide a flip
  const r0 = ls(); put(true); const r1 = ls(); put(false); const r2 = ls();
  check('switch readers: makeLaunchSwitch reads config.json on every call (no 5 s cache)', r0 === false && r1 === true && r2 === false, `${r0} ${r1} ${r2}`);
  const offline = async () => { throw new Error('offline'); };
  const sources = createSources({ root: path.join(HERE, '..', '..'), files: { crewConfig: path.join(tmp, 'not-read.json') }, fetchImpl: offline, readBurnsImpl: offline, rpcFetch: offline, crewLaunched: ls });
  const front = createPublicCommands({ sources });
  const h = world();
  const tgs = makeTelegramFake();
  const bs = createCrewBot({ token: BOT_TOKEN, store: h.store, cfg: h.cfg, linker: h.linker, holding: h.holding, exclusions: h.exclusions, now: h.now, log: () => {}, fetchImpl: tgs.fetch, ownerId: OWNER, front, launched: ls });
  let us = 0;
  const sayS = (from, text) => bs.handleUpdate({ update_id: ++us, message: { message_id: us, chat: { id: from, type: 'private' }, from: { id: from }, text } });
  const tap = (from) => bs.handleUpdate({ update_id: ++us, callback_query: { id: `q${us}`, from: { id: from }, data: 'pb:crew', message: { message_id: 1, chat: { id: from, type: 'private' } } } });
  check('switch readers: the front door uses the reader it is given (crewLaunched), not its own file', sources.crewLaunched() === false && (put(true), sources.crewLaunched() === true) && (put(false), sources.crewLaunched() === false));
  const agree = async (from, on) => {
    const help = await sayS(from, '/help'); const crew = await sayS(from + 1, '/crew'); const t = await tap(from + 2);
    const helpLive = /\/crew/.test(help); const crewLive = /join\.html\?c=/.test(crew); const tapLive = /join\.html\?c=/.test(String(t));
    return { ok: helpLive === on && crewLive === on && tapLive === on, helpLive, crewLive, tapLive };
  };
  const a0 = await agree(9501, false); put(true); const a1 = await agree(9511, true); put(false); const a2 = await agree(9521, false);
  check('switch readers: right after each flip (no clock tick), /help, /crew and the ⛵ button agree (off, on, off)', a0.ok && a1.ok && a2.ok, JSON.stringify([a0, a1, a2]));
}

console.log(failed ? `\n${failed} crew check(s) failed, ${passed} passed` : `\ncrew: all ${passed} checks passed`);
process.exit(failed ? 1 : 0);
