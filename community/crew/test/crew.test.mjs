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
import { ANTI_PHISHING, LinkError, SIWE, buildMessage, codeHashOf, createLinker, makeSignatureVerifier, statementFor } from '../lib/link.mjs';
import { evaluateMember, passView, runRecheck, transition } from '../lib/recheck.mjs';
import { DAY, RETENTION, RETENTION_EVERY_MS, openStore } from '../lib/store.mjs';
import { LIMITS, createCrewApi, reusedBotToken } from '../server.mjs';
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
const mkCfg = (over = {}) => normalizeCrewConfig({ ...RAW, deployBlock: 100, confirmations: 5, thresholdTokens: '1000', exclusionsFile: exclFile, ...over }, HERE, {});

function world({ cfgOver = {}, dbFile = ':memory:', cacheDir = null } = {}) {
  const chain = makeChain();
  const cfg = mkCfg(cfgOver);
  const now = () => chain.nowMs();
  const store = openStore(dbFile, { cfg, now });
  const exclusions = makeExclusions(cfg);
  const holding = createHolding({ rpc: { request: chain.request }, cfg, cacheDir, now, snapshotMaxAgeMs: 0 });
  const verifier = makeSignatureVerifier({ rpcUrl: 'http://rpc.test', fetchImpl: chain.fetch });
  const logs = [];
  const log = (s) => logs.push(String(s));
  const linker = createLinker({ store, cfg, verifier, exclusions, now, log });
  const tg = makeTelegramFake();
  const bot = createCrewBot({ token: BOT_TOKEN, store, cfg, linker, holding, exclusions, now, log, fetchImpl: tg.fetch, ownerId: OWNER });
  const evaluate = (memberId, reason) => evaluateMember({ store, holding, cfg, exclusions, memberId, reason, now, log, notify: reason === 'link' ? null : bot.notify });
  const recheck = () => runRecheck({ store, holding, cfg, exclusions, notify: bot.notify, now, log, sleep: async () => {} });
  let uid = 0;
  const say = async (from, text, { type = 'private', tick = true } = {}) => { if (tick) chain.head++; return bot.handleUpdate({ update_id: ++uid, message: { message_id: uid, chat: { id: from, type }, from: { id: from }, text } }); };
  /** /crew-style link: code -> nonce -> personal_sign -> link -> immediate evaluation (as the API does). */
  async function link(tgId, account, { evaluateNow = true } = {}) {
    const { code } = linker.issueCode(tgId, tgId);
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
  check('expired nonce refused (410 nonce_expired)', eExp?.status === 410 && eExp.code === 'nonce_expired');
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

  // one wallet backs one member; re-link moves it with a fresh signature
  const before = w.store.walletOwner(A.address);
  const moved = await w.link(1011, A, { evaluateNow: false });
  check('one wallet backs one member: linking it from another account (fresh signature) moves it', moved.movedFrom === before && w.store.walletOwner(A.address) === moved.memberId && w.store.walletsOf(before).length === 0);
  const again = await w.link(1011, A, { evaluateNow: false });
  check('re-linking the same wallet to the same account is a no-op', again.already === true && !again.movedFrom);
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
  await w4.holding.measure([W1]);
  check('log cache: Transfer logs are written to the indexer cache on disk', fs.readdirSync(cacheDir).some((d) => fs.existsSync(path.join(cacheDir, d, 'logs.json'))));
  const firstFrom = w4.chain.calls.filter((c) => c.method === 'eth_getLogs').map((c) => Number(BigInt(c.params[0].fromBlock)));
  w4.chain.calls.length = 0; w4.chain.advanceHours(1);
  const h2 = createHolding({ rpc: { request: w4.chain.request }, cfg: w4.cfg, cacheDir, now: w4.now, snapshotMaxAgeMs: 0 });
  const m2 = await h2.measure([W1]);
  const froms = w4.chain.calls.filter((c) => c.method === 'eth_getLogs').map((c) => Number(BigInt(c.params[0].fromBlock)));
  check('log cache: a restart fetches only blocks after the cached ones (not from the deploy block)', firstFrom.includes(100) && froms.length >= 1 && froms.every((f) => f > 100) && m2.eligible);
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

  // moving the WALLET (fresh signature) instead of the tokens: the old account pauses at once
  const m = world();
  const E = acct(35);
  m.chain.transfer(ZERO, E.address, 1500); m.chain.advanceHours(73);
  await m.link(3005, E);
  check('(setup) member 3005 active with wallet E', m.state(3005) === 'active');
  let overlap = 0;
  for (let i = 0; i < 6; i++) {
    const toTg = i % 2 === 0 ? 3006 : 3005; const fromTg = i % 2 === 0 ? 3005 : 3006;
    await m.link(toTg, E);
    if (m.store.isCrew(m.store.getMemberByTg(toTg)) && m.store.isCrew(m.store.getMemberByTg(fromTg))) overlap++;
    check(`wallet moved ${i + 1}: the new account is active, the old one loses the pass at once (no grace)`, m.state(toTg) === 'active' && (m.state(fromTg) === 'none' || m.state(fromTg) === 'paused') && !m.store.isCrew(m.store.getMemberByTg(fromTg)));
    m.chain.advanceHours(1); await m.recheck();
  }
  check('moving one wallet back and forth never gives two accounts crew perks at the same time', overlap === 0);

  // crash between the move and the old member's evaluation: the removal is persisted, so the next re-check pauses at once
  const k = world();
  const F = acct(36); const G = acct(37);
  k.chain.transfer(ZERO, F.address, 1500); k.chain.transfer(ZERO, G.address, 10); k.chain.advanceHours(73);
  await k.link(3007, F); await k.link(3007, G);
  check('(setup) member 3007 active with wallets F (bag) and G (dust)', k.state(3007) === 'active');
  await k.link(3008, F, { evaluateNow: false }); // "the service restarted" before either member was evaluated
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
  const x1 = addr(0xa1);
  const wa = s.addWatch(free.id, x1, 'base');
  check('addWatch: returns {watchId, address, chain, rules} with the default large-outflow rule', Number.isInteger(wa.watchId) && wa.chain === 'base' && wa.rules.largeOutflowUsd === 1000);
  const code = (fn) => { try { fn(); return null; } catch (e) { return e.code; } };
  check('free tier: a second wallet is refused (LIMIT, clear message)', code(() => s.addWatch(free.id, addr(0xa2), 'base')) === 'LIMIT' && /free tier covers 1 wallet on 1 chain/.test((() => { try { s.addWatch(free.id, addr(0xa2), 'base'); } catch (e) { return e.message; } })()));
  check('free tier: the same wallet on a second chain is refused (LIMIT)', code(() => s.addWatch(free.id, x1, 'robinhood')) === 'LIMIT');
  check('errors: duplicate, unsupported chain, bad address, bad rules, unknown member', code(() => s.addWatch(free.id, x1, 'base')) === 'DUPLICATE' && code(() => s.addWatch(free.id, x1, 'solana')) === 'CHAIN'
    && code(() => s.addWatch(free.id, '0x123', 'base')) === 'ADDRESS' && code(() => s.addWatch(free.id, addr(0xa9), 'base', { largeOutflowUsd: -5 })) === 'RULES' && code(() => s.addWatch(free.id, addr(0xa9), 'base', { foo: 1 })) === 'RULES' && code(() => s.addWatch('nope', x1, 'base')) === 'NOT_FOUND');
  const crew = s.ensureMember('5002', '5002');
  s.setPass(crew.id, { state: 'active' });
  const ids = [];
  for (let i = 0; i < 10; i++) { ids.push(s.addWatch(crew.id, addr(0xb0 + i), 'base', { largeOutflowUsd: 250 }).watchId); s.addWatch(crew.id, addr(0xb0 + i), 'robinhood'); }
  check('crew (active): 10 wallets on every launch chain', s.listWatches(crew.id).length === 20 && s.listWatches(crew.id).every((x) => x.active));
  check('crew: an 11th wallet is refused (LIMIT)', code(() => s.addWatch(crew.id, addr(0xbf), 'base')) === 'LIMIT');
  let base = s.listActiveWatches('base');
  const crewBase = base.filter((x) => x.memberId === crew.id);
  check('listActiveWatches(chain): exact shape {watchId, memberId, chatId, address, chain, rules:{largeOutflowUsd}}', base.length === 11 && Object.keys(crewBase[0]).sort().join() === 'address,chain,chatId,memberId,rules,watchId' && crewBase[0].chatId === 5002 && typeof crewBase[0].chatId === 'number' && crewBase[0].rules.largeOutflowUsd === 250 && Object.keys(crewBase[0].rules).join() === 'largeOutflowUsd');
  check('listActiveWatches: per chain (robinhood has the crew watches only)', s.listActiveWatches('robinhood').length === 10 && s.listActiveWatches('ethereum').length === 0 && s.listActiveWatches('nonsense').length === 0);
  s.setPass(crew.id, { state: 'grace' });
  check('grace keeps every crew watch active', s.listActiveWatches('base').filter((x) => x.memberId === crew.id).length === 10);
  s.setPass(crew.id, { state: 'paused' });
  base = s.listActiveWatches('base').filter((x) => x.memberId === crew.id);
  check('paused: only the oldest watch within the free tier stays active; the rest are excluded, not deleted', base.length === 1 && base[0].watchId === ids[0] && s.listActiveWatches('robinhood').filter((x) => x.memberId === crew.id).length === 0 && s.listWatches(crew.id).length === 20 && s.listWatches(crew.id).filter((x) => x.active).length === 1);
  check('paused: adding a watch beyond the free tier is refused with a clear note that the others are kept', /kept; any beyond the free tier are paused, not deleted/.test((() => { try { s.addWatch(crew.id, addr(0xcc), 'base'); } catch (e) { return e.message; } })()));
  s.setPass(crew.id, { state: 'active' });
  check('active again: all watches back', s.listActiveWatches('base').filter((x) => x.memberId === crew.id).length === 10);
  const closedStore = openStore(':memory:', { cfg: mkCfg({ thresholdTokens: null }), now: w.now });
  const cm = closedStore.ensureMember('5003', '5003'); closedStore.setPass(cm.id, { state: 'active' });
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
  check('recordAlert: a native key must name the same chain, have from < to and logIndex 0', code(() => s.recordAlert({ ...nat, chain: 'robinhood' })) === 'INPUT' && code(() => s.recordAlert({ ...nat, txHash: 'native:base:9-9' })) === 'INPUT' && code(() => s.recordAlert({ ...nat, logIndex: 1 })) === 'INPUT' && code(() => s.recordAlert({ ...nat, txHash: 'native:base:1-2;DROP' })) === 'INPUT');
  check('setBotBlocked: a member who blocked the bot is left out of listActiveWatches (watches kept, marked paused)', s.setBotBlocked(crew.id, true) === true && s.setBotBlocked(crew.id, true) === false && s.listActiveWatches('base').every((x) => x.memberId !== crew.id) && s.listWatches(crew.id).length > 0 && s.listWatches(crew.id).every((x) => !x.active && (x.pausedBy === 'blocked' || x.pausedBy === 'tier')) && s.stats().botBlocked === 1);
  check('setBotBlocked(false): back in listActiveWatches; by chat id works too', s.setBotBlocked(crew.id, false) === true && s.listActiveWatches('base').some((x) => x.memberId === crew.id) && s.setBotBlockedByChat(5002, true) === true && s.setBotBlockedByChat(5002, false) === true && s.setBotBlockedByChat(1, true) === false);
  check('memberChat: the chat id as a number; unknown member null', s.memberChat(crew.id) === 5002 && s.memberChat('nope') === null);
  const t0 = w.now();
  check('retention: alert text younger than 7 days minus one retention interval stays', s.runRetention(t0 + 7 * DAY - RETENTION_EVERY_MS - 1).alerts === 0 && s.db.prepare('SELECT COUNT(*) AS n FROM alerts').get().n === 6);
  check('retention: an hourly run deletes alert text that would pass 7 days before the next run (never older than 7 days)', s.runRetention(t0 + 7 * DAY - RETENTION_EVERY_MS).alerts === 6 && RETENTION.alertDays === 7 && RETENTION_EVERY_MS === 3600_000);
  w.chain.advanceHours(24 * 8);
  const ret = s.runRetention(w.now());
  check('retention: alert text older than 7 days is deleted', ret.alerts === 0 && s.db.prepare('SELECT COUNT(*) AS n FROM alerts').get().n === 0);
  check('stats: counts only', s.stats().watchedWallets === 11 && s.stats().members === 2);
}

/* ================= the bot ================= */
{
  const w = world();
  const me = 6001; const a = acct(41);
  let out = await w.say(me, '/help');
  check('/help: lists the menu commands and the anti-phishing line', ['/crew', '/status', '/wallets', '/unlink', '/watch', '/watches', '/unwatch', '/privacy', '/delete'].every((c) => out.includes(c)) && out.includes(ANTI_PHISHING));
  check('/start answers like /help', (await w.say(me, '/start')).includes('/crew'));
  check('COMMANDS matches the bot menu exactly (M4 /alerts and M5 /profile included)', COMMANDS.join(' ') === '/crew /status /watch /watches /unwatch /alerts /profile /wallets /unlink /privacy /delete /help');
  out = await w.say(me, '/status');
  check('/status before linking: "No Crew Pass yet"', /No Crew Pass yet/.test(out));
  out = await w.say(me, '/crew');
  const code = /join\.html\?c=([A-Za-z0-9_-]{24})/.exec(out)?.[1];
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
  check('/wallets: masked list', out.includes(masked) && !out.toLowerCase().includes(a.address.toLowerCase()));
  check('/unlink: needs a full address; an unknown wallet is refused', /full wallet address/.test(await w.say(me, '/unlink 0x12')) && /not linked/.test(await w.say(me, `/unlink ${acct(42).address}`)));
  const target = '0x' + '5a'.repeat(20);
  out = await w.say(me, `/watch ${target}`);
  check('/watch without a chain on the free tier: asks to pick the chain', /free tier covers 1 chain/.test(out) && w.store.listWatches(r.memberId).length === 0);
  out = await w.say(me, `/watch ${target} base`);
  const wid = Number(/id <b>(\d+)<\/b>/.exec(out)?.[1]);
  check('/watch 0x… base: saved with an id; says what Base covers (curated tokens and Permit2 on the public RPC) and where alerts arrive', wid > 0
    && /Base covers: approvals, look-alike and blocklisted transfers of USDC, WETH, cbBTC, DAI, AERO and Permit2 only/.test(out)
    && /Approvals of other tokens and NFTs are not seen on Base yet: the public Base RPC answers log queries only for named contracts/.test(out)
    && out.includes('worth more than $1,000') && /Alerts arrive in this chat/.test(out) && !/not sent yet/.test(out), out);
  check('/watch: a second wallet on the free tier is refused with the limit message', /free tier covers 1 wallet on 1 chain/.test(await w.say(me, `/watch ${'0x' + '5b'.repeat(20)} base`)));
  check('/watch: unknown chain and bad address get clear answers', /Unsupported chain/.test(await w.say(me, `/watch ${target} solana`)) && /not a valid wallet address/.test(await w.say(me, '/watch 0xnope base')));
  out = await w.say(me, '/watches');
  check('/watches: id, masked address, chain, rule', out.includes(`id <b>${wid}</b>`) && out.includes('Base') && /above \$1,000/.test(out));
  // crew: no chain = every launch chain
  w.chain.advanceHours(73); await w.recheck();
  check('(setup) the member is crew now', w.state(me) === 'active');
  out = await w.say(me, `/watch ${'0x' + '5c'.repeat(20)}`);
  check('/watch without a chain for crew: every launch chain', (out.match(/Watching/g) || []).length === 2 && /Base/.test(out) && /Robinhood Chain/.test(out));
  check('/watch: Robinhood Chain covers every token and NFT approval (full scope on its own RPC)', out.includes('Robinhood Chain covers: every token and NFT approval (Permit2 too), look-alike and blocklisted transfers, and outgoing WETH and ETH worth more than $1,000.'), out);
  check('/unwatch <id>: removed; unknown id refused', /Stopped watching/.test(await w.say(me, `/unwatch ${wid}`)) && /No watch with that id/.test(await w.say(me, `/unwatch ${wid}`)));
  out = await w.say(me, '/privacy');
  check('/privacy: what is stored, never published, 7 days for alert text, /delete', /Telegram user id/.test(out) && /Never published/.test(out) && /7 days/.test(out) && /\/delete/.test(out));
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
  check('rate limit: 8 commands a minute per user, one "too many" notice', answered === 8 && w.tg.to(spam).filter((m) => /Too many messages/.test(m.text)).length === 1);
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
  const { code } = w.linker.issueCode(8001, 8001);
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
  // moving a wallet to another account over HTTP: the old member keeps a small wallet, pauses at once and is told
  const small = acct(62); w.chain.transfer(ZERO, small.address, 10);
  await w.link(8001, small);
  const { code: c2 } = w.linker.issueCode(8002, 8002);
  const n2 = (await req(PORT, 'POST', '/api/crew/nonce', { body: { code: c2, address: a.address }, headers: SITE })).body;
  res = await req(PORT, 'POST', '/api/crew/link', { body: { code: c2, address: a.address, message: n2.message, signature: await a.signMessage({ message: n2.message }) }, headers: SITE });
  await api.flush();
  check('moving a wallet over HTTP: the new account is active at once (the wallet\'s own history counts)', res.status === 200 && res.body.pass.state === 'active');
  check('moving a wallet: the old account pauses at once (no grace) and is told, with a hint about compromised keys', w.state(8001) === 'paused' && notices.some((x) => String(x.chat) === '8001' && /linked to another Telegram account/.test(x.text) && /compromised/.test(x.text)));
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

console.log(failed ? `\n${failed} crew check(s) failed, ${passed} passed` : `\ncrew: all ${passed} checks passed`);
process.exit(failed ? 1 : 0);
