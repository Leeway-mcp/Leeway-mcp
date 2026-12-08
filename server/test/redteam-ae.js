// Red team AE (December 2026), the server part: text an outside party controls (a token's name() and symbol()) and any
// oversized field must never make a ledger line longer than the verifier reads (MAX_LINE), a bad line must never stop
// later appends, a spend is never lost to a busy lock, only owner-intended counterparties are "known" for the look-alike
// check, and lock breakers take turns. Each scenario runs in its own process with its own state folder. Offline.
//   token-text-bounded: a token whose symbol() and name() are 2 MB, received for a micro-payment through executeTx: the
//                       spend is recorded and counted, every line verifies, the asset text is bounded, later spends work.
//   decode-clean:       token text is capped and loses control and formatting characters at decode; normAction caps assets.
//   entry-fits:         an entry whose JSON would exceed MAX_LINE is cut down before hashing, the same way every time.
//   bad-line-append:    after a line that is too long (or not JSON), appends still work and chain onto the last good hash.
//   verify-agrees:      verify_ledger, the snapshot and decisions apply the same MAX_LINE rule; acknowledge-rewind refuses
//                       a broken chain with its own message and works once the owner cuts the ledger back.
//   record-lock-busy:   record() while another live process holds the lock: journalled, counted once, appended later.
//   known-owner-intended: one payment the policy let through never makes an address known (upgrade from 1.0.x included);
//                       an owner approval, a grant the owner named, or payments on two days do.
//   break-lock-turns:   one breaker at a time, and a waiter acting on an earlier read never moves a newer lock.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const srcUrl = (f) => pathToFileURL(path.join(HERE, '..', 'src', f)).href;
const fixUrl = (f) => pathToFileURL(path.join(HERE, 'fixtures', f)).href;
const MAX_LINE = 1 << 20;
const GENESIS = '0'.repeat(64);
const canonical = (v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v));
const hashOf = ({ hash, ...rest }) => createHash('sha256').update(canonical(rest)).digest('hex');
const chain = (bodies, prev = GENESIS, seq0 = 0) => bodies.map((b, i) => { const e = { seq: seq0 + i + 1, ...b, prev }; e.hash = hashOf(e); prev = e.hash; return JSON.stringify(e); });
const spendAt = (usd, i, now = Date.now()) => { const at = new Date(now - 120_000 + i * 1000).toISOString(); return { at, day: at.slice(0, 10), valueUsd: usd, counterparty: `m${i}.example`, memo: `tx ${i}`, tool: 'tx' }; };
const scrubbed = () => { const e = { ...process.env }; for (const k of Object.keys(e)) if (k.startsWith('LEEWAY_')) delete e[k]; return e; };
const fileLines = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean);
const C = (n) => String.fromCharCode(n);

function setup(name) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `leeway-rtae-${name}-`));
  Object.assign(process.env, {
    LEEWAY_CONFIG: 'none', HOME: dir, USERPROFILE: dir,
    LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
    LEEWAY_VERIFIED_DIR: path.join(dir, 'verified'), LEEWAY_OWNER_KEY_FILE: path.join(dir, 'owner-key.json'), LEEWAY_AGENT_KEY_FILE: path.join(dir, 'agent-key.json'), LEEWAY_OWNER_PUBKEY: '',
    LEEWAY_DAILY_LIMIT_USD: '50', LEEWAY_PER_TX_LIMIT_USD: '10', LEEWAY_HARD_CAP_USD: '100', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_MAX_TX_PER_HOUR: '1000', LEEWAY_MAX_MICRO_PER_HOUR: '1000', LEEWAY_REQUIRE_APPROVAL: 'true',
    LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '', LEEWAY_COUNTERPARTY_LIMITS: '', LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_AGENTS: '', LEEWAY_AGENT_ID: '', LEEWAY_SANCTIONS: 'off',
  });
  return { dir, log: path.join(dir, 'ledger.jsonl'), head: path.join(dir, 'ledger.head.json') };
}

// A fresh process deciding one $0.50 payment on the same state (after a restart)
const decideInChild = (dir) => {
  const code = `const P = await import(${JSON.stringify(srcUrl('policy.js'))}); const r = P.evaluate({ valueUsd: 0.5, merchant: 'shop.example' }); process.stdout.write(JSON.stringify({ d: r.decision, rw: P.ledgerRewind().rewound }));`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env: { ...process.env }, encoding: 'utf8', cwd: dir });
  try { return JSON.parse(r.stdout); } catch { return { error: r.stderr.slice(-400) }; }
};

async function scenario(name) {
  const { dir, log, head } = setup(name);
  const results = [];
  const check = (label, ok, detail = '') => results.push({ label: `${name}: ${label}`, ok: Boolean(ok), detail: ok ? '' : String(detail).slice(0, 400) });
  const allShort = () => fileLines(log).every((l) => Buffer.byteLength(l) <= MAX_LINE);

  switch (name) {
    case 'token-text-bounded': {
      const { generatePrivateKey } = await import('viem/accounts');
      Object.assign(process.env, { LEEWAY_AGENT_KEY: generatePrivateKey(), LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_EXECUTION: 'on' });
      const P = await import(srcUrl('policy.js'));
      const X = await import(srcUrl('execute.js'));
      const { contractCallCheck } = await import(srcUrl('contracts.js'));
      const { CHAINS } = await import(srcUrl('data.js'));
      const { chainMock, prices } = await import(fixUrl('signer-mocks.mjs'));
      const { simulateV1Answer, NATIVE } = await import(fixUrl('sim-v1.mjs'));
      const TOKEN = '0x7e57' + '6'.repeat(36); // a contract that sends one unit of its own token back for any payment
      const FROM = '0x9999999999999999999999999999999999999999';
      const lc = (s) => String(s).toLowerCase();
      const pad = (a) => lc(a).replace(/^0x/, '').padStart(64, '0');
      const word = (n) => BigInt(n).toString(16).padStart(64, '0');
      const T = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
      const text = 'Q'.repeat(2_000_000);
      const abiString = '0x' + word(32) + word(text.length) + Buffer.from(text).toString('hex');
      const base = chainMock({ usdc: '0x036cbd53842c5426634e7929541ec2318f3dcf7e' });
      const rpc = async (c, method, params) => {
        if (method === 'eth_getCode' && lc(params[0]) === lc(TOKEN)) return '0x6080';
        if (method === 'eth_call' && lc(params[0]?.to) === lc(TOKEN)) { const s = lc(params[0].data).slice(0, 10); if (s === '0x313ce567') return '0x' + word(18); if (s === '0x95d89b41' || s === '0x06fdde03') return abiString; }
        if (method === 'eth_simulateV1') return simulateV1Answer(params, (x) => (lc(x.to) === lc(TOKEN) && BigInt(x.value ?? 0) > 0n
          ? [{ address: NATIVE, topics: [T, '0x' + pad(x.from), '0x' + pad(TOKEN)], data: '0x' + word(BigInt(x.value)) }, { address: lc(TOKEN), topics: [T, '0x' + pad(TOKEN), '0x' + pad(x.from)], data: '0x' + word(10n ** 18n) }]
          : []));
        return base.rpc(c, method, params);
      };
      const sent = [];
      const signer = { name: 'stub', capabilities: { sendTransaction: true }, getAddress: async () => FROM, sendTransaction: async (c, x) => { sent.push(x); return { hash: '0x' + 'ab'.repeat(32) }; }, sendCalls: async (c, xs) => { sent.push(...xs); return xs.map(() => ({ hash: '0x' + 'ab'.repeat(32), onchain_status: 'confirmed' })); } };
      const ctx = { CHAINS, rpc, getJSON: prices, tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: P.evaluate, contractCallCheck, signer };
      P.record({ valueUsd: 2, counterparty: 'api.example.com', memo: 'x402 api.example.com earlier spend' });
      const r = await X.executeTx(ctx, { chain: 'base-sepolia', to: TOKEN, data: '0x', valueWei: 10n ** 14n });
      check('the micro-payment is sent under the policy', r.status === 'sent' && sent.length === 1, JSON.stringify(r).slice(0, 300));
      check('every ledger line is within MAX_LINE (and small)', allShort() && fileLines(log).every((l) => l.length < 8192), fileLines(log).map((l) => l.length).join(','));
      const spend = P.ledgerSnapshot().entries.at(-1);
      check('the spend is recorded with bounded asset text', spend?.valueUsd > 0 && Array.isArray(spend.action?.assets) && spend.action.assets.every((a) => a.length <= 64), JSON.stringify(spend?.action).slice(0, 300));
      check('verify_ledger is ok', P.verifyLedgerFull().ok === true, JSON.stringify(P.verifyLedgerFull()).slice(0, 300));
      const after = P.evaluate({ valueUsd: 0.5, merchant: 'shop.example' });
      check('a later payment is still decided normally and the micro-payment counts', after.decision === 'allow' && after.remainingTodayUsd < 48, JSON.stringify(after).slice(0, 300));
      let threw = null;
      try { P.recordEvent('policy_denied', { tool: 'tx', usd: 1, counterparty: 'x.example', reasons: ['probe'] }); P.record({ valueUsd: 0.1, counterparty: 'probe.example', memo: 'probe' }); } catch (e) { threw = e; }
      check('later appends work', !threw && P.verifyLedger().ok, String(threw));
      break;
    }
    case 'decode-clean': {
      const O = await import(srcUrl('onchain.js'));
      const { normAction } = await import(srcUrl('policyfile.js'));
      const word = (n) => BigInt(n).toString(16).padStart(64, '0');
      const abi = (s) => { const b = Buffer.from(s); return '0x' + word(32) + word(b.length) + b.toString('hex').padEnd(Math.ceil(b.length / 32) * 64, '0'); };
      const meta = async (symHex) => O.tokenMeta({ CHAINS: { base: { symbol: 'ETH' } }, rpc: async (c, m, [{ data }]) => (data === '0x313ce567' ? '0x' + word(6) : symHex) }, 'base', '0x' + 'ab'.repeat(20));
      check('a 2 MB symbol is cut to 64 characters', (await meta(abi('Z'.repeat(2_000_000)))).symbol === 'Z'.repeat(64));
      const tricky = C(0x202e) + 'US' + C(0x200b) + 'DC' + C(7) + C(0) + C(0x2028);
      check('control and formatting characters are removed', (await meta(abi(tricky))).symbol === 'USDC', JSON.stringify((await meta(abi(tricky))).symbol));
      check('a bytes32 symbol still decodes', (await meta('0x' + Buffer.from('MKR').toString('hex').padEnd(64, '0'))).symbol === 'MKR');
      check('a length word larger than the data decodes what is there', (await meta('0x' + word(32) + 'f'.repeat(64) + Buffer.from('ABC').toString('hex').padEnd(64, '0'))).symbol === 'ABC');
      check('text of only invisible characters reads as unknown', (await meta(abi(C(0x200b) + C(0x202e)))).symbol === '???');
      check('cleanTokenText caps by characters, not bytes', O.cleanTokenText('é'.repeat(100)) === 'é'.repeat(64));
      const a = normAction({ type: 'tx', assets: ['W'.repeat(1_200_000), 'native', 'A' + C(0x202e) + 'B'] }).assets;
      check('normAction caps each asset and strips formatting characters', a.length === 3 && a[0] === 'w'.repeat(64) && a.includes('native') && a.includes('ab'), JSON.stringify(a).slice(0, 200));
      break;
    }
    case 'entry-fits': {
      const P = await import(srcUrl('policy.js'));
      // a minute ago (today, like the spends() helper of redteam-ab.js), whole seconds; the replay below uses the same
      // instant, so both write the same line
      const now = Math.floor((Date.now() - 60_000) / 1000) * 1000;
      P.record({ valueUsd: 1, counterparty: 'a.example', memo: 'm'.repeat(3_000_000), now });
      const big ={ blob: 'x'.repeat(2_000_000), list: Array.from({ length: 5000 }, (_, i) => `item-${i}-${'y'.repeat(200)}`) };
      P.record({ valueUsd: 2, counterparty: 'b.example', memo: 'tx 2', funding: big, now });
      const ls = fileLines(log);
      check('no line exceeds MAX_LINE', allShort(), ls.map((l) => l.length).join(','));
      const e1 = JSON.parse(ls[0]), e2 = JSON.parse(ls[1]);
      check('a long memo is capped at the source', e1.memo.length <= 2000 && !e1.truncated, String(e1.memo.length));
      check('an oversized field is cut down and named in `truncated`', Array.isArray(e2.truncated) && e2.truncated.includes('funding') && e2.valueUsd === 2 && e2.counterparty === 'b.example', JSON.stringify(e2).slice(0, 300));
      check('the chain verifies and both spends count', P.verifyLedgerFull().ok && P.evaluate({ valueUsd: 0.5, merchant: 'c.example' }).remainingTodayUsd === 47, JSON.stringify(P.verifyLedgerFull()).slice(0, 200));
      // the same input gives the same line (deterministic): a second state folder, the same writes
      const first = ls[1];
      const again = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--scenario', 'entry-fits-replay', String(now)], { env: scrubbed(), encoding: 'utf8' });
      const line = again.stdout.split('\n').find((l) => l.startsWith('LINE '))?.slice(5);
      check('the cut is deterministic (same input, same line and hash)', line === first, `${String(line).slice(0, 120)} vs ${first.slice(0, 120)} ${again.stderr.slice(-200)}`);
      break;
    }
    case 'entry-fits-replay': {
      const P = await import(srcUrl('policy.js'));
      const now = Number(process.argv[4]); // the instant entry-fits wrote at
      P.record({ valueUsd: 1, counterparty: 'a.example', memo: 'm'.repeat(3_000_000), now });
      P.record({ valueUsd: 2, counterparty: 'b.example', memo: 'tx 2', funding: { blob: 'x'.repeat(2_000_000), list: Array.from({ length: 5000 }, (_, i) => `item-${i}-${'y'.repeat(200)}`) }, now });
      process.stdout.write(`LINE ${fileLines(log)[1]}\n`);
      process.exit(0);
      break;
    }
    case 'bad-line-append': {
      for (const kind of ['overlong', 'not-json']) {
        fs.rmSync(log, { force: true }); fs.rmSync(head, { force: true });
        const good = chain([spendAt(1, 0), spendAt(1, 1)]);
        const bad = kind === 'overlong' ? JSON.stringify({ seq: 3, at: new Date().toISOString(), memo: 'z'.repeat(MAX_LINE + 10) }) : '{not json';
        fs.writeFileSync(log, good.join('\n') + '\n' + bad + '\n');
        const P = await import(srcUrl('policy.js') + `?${kind}`);
        let threw = null, e = null;
        try { P.recordEvent('policy_denied', { tool: 'tx', usd: 1, counterparty: 'x.example', reasons: ['probe'] }); e = P.record({ valueUsd: 0.25, counterparty: 'after.example', memo: 'after a bad line' }); } catch (err) { threw = err; }
        check(`${kind}: appends after the bad line do not throw`, !threw && e, String(threw?.stack ?? threw).slice(0, 300));
        const ls = fileLines(log);
        const ev = JSON.parse(ls[3]), sp = JSON.parse(ls[4]);
        check(`${kind}: they take the next seq and chain onto the last good hash`, ev.seq === 4 && ev.prev === JSON.parse(good[1]).hash && sp.seq === 5 && sp.prev === ev.hash, JSON.stringify({ ev: [ev.seq, ev.prev], sp: [sp.seq, sp.prev] }));
        const v = P.verifyLedger();
        check(`${kind}: the chain still fails at the bad line`, !v.ok && v.firstBadSeq === 3, JSON.stringify(v));
      }
      break;
    }
    case 'verify-agrees': {
      const good = chain([spendAt(1, 0), spendAt(1, 1), spendAt(1, 2)]);
      const at = new Date().toISOString();
      const long = chain([{ at, day: at.slice(0, 10), valueUsd: 0.3, counterparty: '0x' + '7'.repeat(40), memo: 'tx', action: { type: 'tx', assets: ['w'.repeat(MAX_LINE)] } }], JSON.parse(good[2]).hash, 3);
      fs.writeFileSync(log, [...good, ...long].join('\n') + '\n');
      fs.writeFileSync(head, JSON.stringify({ seq: 4, hash: JSON.parse(long[0]).hash, at }));
      const P = await import(srcUrl('policy.js'));
      const v = P.verifyLedgerFull(), s = P.ledgerSnapshot(), d = P.evaluate({ valueUsd: 0.5, merchant: 'shop.example' });
      check('verify_ledger fails at the over-long (well-chained) line', !v.ok && v.firstBadSeq === 4 && /longer than/.test(v.error), JSON.stringify(v).slice(0, 300));
      check('the snapshot refuses it too', !s.ok && s.firstBadSeq === 4);
      check('decisions agree (spending stops at the same entry)', d.decision === 'deny' && /entry 4/.test((d.reasons || []).join(' ')), JSON.stringify(d.reasons));
      let msg = '';
      try { P.acknowledgeRewind({ by: 'test' }); } catch (e) { msg = `${e.name}: ${e.message}`; }
      check('acknowledge-rewind refuses a broken chain with its own message', /^Error: the ledger fails verification/.test(msg), msg);
      // the owner cuts the ledger back to the good entries: a rewind, which acknowledge-rewind accepts
      fs.writeFileSync(log, good.join('\n') + '\n');
      let ack = null, err = null;
      try { ack = P.acknowledgeRewind({ by: 'test' }); } catch (e) { err = e; }
      check('after the cut, acknowledge-rewind works', ack?.seq === 4 && !err, String(err?.stack ?? err).slice(0, 300));
      const c2 = decideInChild(dir);
      check('after a restart payments are decided normally', c2.d === 'allow' && c2.rw === false, JSON.stringify(c2));
      break;
    }
    case 'record-lock-busy': {
      // another live process holds the ledger lock (fresh heartbeat) longer than a waiter waits, right after a payment
      const L = await import(srcUrl('lockfile.js'));
      const P = await import(srcUrl('policy.js'));
      L.LOCK.waitMs = 300;
      const holder = (ms) => new Promise((ok) => {
        const code = `const L = await import(${JSON.stringify(srcUrl('lockfile.js'))}); L.withFileLock(() => { process.stdout.write('held\\n'); const end = Date.now() + ${ms}; while (Date.now() < end) { L.lockHeartbeat(); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); } }, ${JSON.stringify(log + '.lock')});`;
        const ch = spawn(process.execPath, ['--input-type=module', '-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
        ch.stdout.on('data', (d) => { if (String(d).includes('held')) ok(ch); });
      });
      const exited = (ch) => new Promise((ok) => (ch.exitCode != null ? ok() : ch.on('exit', ok)));
      P.record({ valueUsd: 2, counterparty: 'api.example.com', memo: 'earlier' });
      const r = P.reserveSpend({ decision: 'allow', counterparty: '0x' + '4b'.repeat(20) }, 0.9);
      check('control: the payment is reserved', typeof r.claim === 'string', JSON.stringify(r).slice(0, 200));
      let ch = await holder(1500);
      let out = null, threw = null;
      try { out = P.record({ valueUsd: 0.9, counterparty: '0x' + '4b'.repeat(20), memo: 'tx 0xcd on base-sepolia', claim: r.claim }); } catch (e) { threw = e; }
      check('record() with the lock busy does not throw and journals the spend', !threw && out?.pending === true && P.pendingSpends().length === 1, String(threw ?? JSON.stringify(out)));
      const mid = P.evaluate({ valueUsd: 0.1, merchant: 'shop.example' });
      check('while journalled it counts once (in place of its reservation)', mid.remainingTodayUsd === 47.1, JSON.stringify(mid.remainingTodayUsd));
      await exited(ch);
      P.recordEvent('policy_denied', { tool: 'tx', usd: 1, counterparty: 'x.example', reasons: ['probe'] });
      const spends = P.ledgerSnapshot().entries.filter((e) => typeof e.valueUsd === 'number');
      const j = spends.find((e) => e.journaled);
      check('the next ledger write moves it into the ledger, with its original time, before its own entry', j?.valueUsd === 0.9 && j.at === out.at && fileLines(log).findIndex((l) => l.includes('"journaled"')) < fileLines(log).findIndex((l) => l.includes('policy_denied')), JSON.stringify(spends).slice(0, 300));
      const after = P.evaluate({ valueUsd: 0.1, merchant: 'shop.example' });
      check('it is counted once afterwards, the journal and the reservation are gone, the chain verifies', after.remainingTodayUsd === 47.1 && P.pendingSpends().length === 0 && !fs.existsSync(path.join(dir, 'ledger.pending.jsonl')) && !JSON.parse(fs.readFileSync(path.join(dir, 'ledger.claims.json'), 'utf8')).claims.length && P.verifyLedger().ok, JSON.stringify({ r: after.remainingTodayUsd, p: P.pendingSpends() }));
      // without any later write, the retry timer moves it once the lock is free
      ch = await holder(800);
      P.record({ valueUsd: 0.5, counterparty: 'api.example.com', memo: 'second' });
      check('a second busy record is journalled', P.pendingSpends().length === 1);
      await exited(ch);
      await new Promise((res) => setTimeout(res, 6500));
      check('the retry timer moves it into the ledger on its own', P.pendingSpends().length === 0 && P.ledgerSnapshot().entries.filter((e) => e.journaled).length === 2, JSON.stringify(P.pendingSpends()));
      break;
    }
    case 'known-owner-intended': {
      // the ledger an upgrade from 1.0.x leaves: x402 spends on earlier days recorded with the host only (no pay-to)
      const day = (n) => { const at = new Date(Date.now() - n * 86_400_000).toISOString(); return { at, day: at.slice(0, 10) }; };
      const old = chain([1, 2].map((n) => ({ ...day(n), valueUsd: 0.6, counterparty: 'vendor.example', memo: 'x402 vendor.example 0xab', action: { type: 'x402', chain: 'base', protocol: 'x402' }, approvedBy: 'policy', tool: 'x402', chain: 'base' })));
      fs.writeFileSync(log, old.join('\n') + '\n');
      fs.writeFileSync(head, JSON.stringify({ seq: 2, hash: JSON.parse(old[1]).hash, at: JSON.parse(old[1]).at }));
      const P = await import(srcUrl('policy.js'));
      const GENUINE = '0x1234' + 'a'.repeat(32) + '5678', POISON = '0x1234' + 'b'.repeat(32) + '5678';
      const pay = (host, payTo, usd = 0.6) => P.evaluate({ valueUsd: usd, merchant: host, parties: [payTo], x402: true, x402Host: host });
      const first = pay('vendor2.example', POISON);
      check('upgrade: the first payment to a look-alike pay-to is not flagged (the genuine pay-to was never recorded: a documented limit)', first.decision === 'allow' && !first.lookalike, JSON.stringify(first.reasons));
      P.record({ valueUsd: 0.6, counterparty: 'vendor2.example', memo: 'x402 vendor2.example', meta: { tool: 'x402', chain: 'base', payTo: POISON } });
      const genuine = pay('vendor.example', GENUINE);
      check('one payment the policy let through does not make the look-alike known: the genuine pay-to is not held as its look-alike', genuine.decision === 'allow' && !genuine.lookalike, JSON.stringify(genuine.reasons));
      P.record({ valueUsd: 0.6, counterparty: 'vendor.example', memo: 'x402 vendor.example', meta: { tool: 'x402', chain: 'base', payTo: GENUINE } });
      P.record({ valueUsd: 0.6, counterparty: 'vendor.example', memo: 'x402 vendor.example', meta: { tool: 'x402', chain: 'base', payTo: GENUINE }, now: Date.now() - 86_400_000 });
      const after = pay('vendor3.example', POISON);
      check('the genuine pay-to, paid on two days, is known: the look-alike is held from then on', after.decision === 'needs_approval' && after.lookalike?.some((l) => l.address === POISON), JSON.stringify(after.reasons));
      // several payments on one day without an owner do not make an address known
      const R = '0x5555' + 'c'.repeat(32) + '6666', RL = '0x5555' + 'd'.repeat(32) + '6666';
      for (let i = 0; i < 3; i++) P.record({ valueUsd: 0.5, counterparty: R, memo: `tx ${i}` });
      check('three payments on one day the policy let through do not make an address known', !P.evaluate({ valueUsd: 0.5, recipient: RL }).lookalike);
      // owner-intended: an owner approval, a grant the owner named, a configured address
      const A = '0x7777' + 'e'.repeat(32) + '8888', AL = '0x7777' + 'f'.repeat(32) + '8888';
      P.record({ valueUsd: 1, counterparty: A, memo: 'tx approved', approval: 'ABCDEF12' });
      check('an owner-approved payment makes its counterparty known at once', P.evaluate({ valueUsd: 0.5, recipient: AL }).lookalike?.length === 1);
      const G = '0x9999' + '1'.repeat(32) + 'aaaa', GL = '0x9999' + '2'.repeat(32) + 'aaaa';
      const g = P.createGrant({ counterparty: G, maxUsdTotal: 10, hours: 1 });
      P.record({ valueUsd: 1, counterparty: G, memo: 'tx under grant', grant: g.id });
      check('a spend under a grant the owner made for that counterparty makes it known', P.evaluate({ valueUsd: 0.5, recipient: GL }).lookalike?.length === 1);
      // doctor counts the x402 / MPP spends written without a pay-to (the two 1.0.x-shaped entries above)
      const d = spawnSync(process.execPath, [path.join(HERE, '..', 'src', 'index.js'), 'doctor'], { env: { ...process.env }, encoding: 'utf8', timeout: 120_000 });
      const row = (d.stdout + d.stderr).split('\n').find((l) => /look-alike/.test(l)) ?? '';
      check('doctor: a look-alike row counts the x402 / MPP spends recorded without a pay-to, and says what to do', /2 x402 \/ MPP spend\(s\) in the ledger record no pay-to/.test(row) && /LEEWAY_ALLOWLIST or LEEWAY_COUNTERPARTY_LIMITS/.test(d.stdout + d.stderr), row || (d.stdout + d.stderr).slice(-600));
      break;
    }
    case 'break-lock-turns': {
      const L = await import(srcUrl('lockfile.js'));
      const file = path.join(dir, 'x.lock');
      const old = (Date.now() - 10 * 60_000) / 1000;
      const stale = (token) => { fs.writeFileSync(file, JSON.stringify({ pid: 999_999_999, host: 'another-host', token, started: new Date(0).toISOString() })); fs.utimesSync(file, old, old); return { mtimeMs: fs.statSync(file).mtimeMs, owner: { pid: 999_999_999, host: 'another-host', token } }; };
      const tokenNow = () => { try { return JSON.parse(fs.readFileSync(file, 'utf8')).token; } catch { return null; } };
      const seen = stale('T0');
      L.breakLock(file, seen);
      check('an abandoned lock is broken', tokenNow() === null && !fs.existsSync(`${file}.breaking`));
      // a third waiter takes the lock; a second waiter still acts on what it read before the first break
      fs.writeFileSync(file, JSON.stringify({ pid: process.pid, host: os.hostname(), token: 'T3', started: new Date().toISOString() }));
      L.breakLock(file, seen);
      check('a waiter acting on an earlier read never moves the lock another waiter took since', tokenNow() === 'T3');
      // another breaker is at work (its guard exists): this one leaves the lock alone
      stale('T5');
      fs.mkdirSync(`${file}.breaking`);
      L.breakLock(file, { mtimeMs: fs.statSync(file).mtimeMs, owner: { token: 'T5' } });
      check('while another breaker holds the guard, nothing is moved', tokenNow() === 'T5');
      // a guard left by a breaker that died is cleared once it is stale, and the next waiter breaks the lock
      fs.utimesSync(`${file}.breaking`, old, old);
      L.breakLock(file, { mtimeMs: fs.statSync(file).mtimeMs, owner: { token: 'T5' } });
      L.breakLock(file, { mtimeMs: fs.statSync(file).mtimeMs, owner: { token: 'T5' } });
      check('a stale guard is cleared and the abandoned lock is then broken', tokenNow() === null && !fs.existsSync(`${file}.breaking`));
      // end to end: withFileLock takes over an abandoned lock
      stale('T6');
      let ran = false;
      L.withFileLock(() => { ran = true; }, file);
      check('withFileLock takes over an abandoned lock and releases it', ran && !fs.existsSync(file));
      break;
    }
    case 'spends-only-no-marker': {
      // release review P3-2: spend entries only (no session, grant or other marker-era kind), head marker deleted while
      // the server was stopped. Spends written since 1.0 carry envDigest, and 1.0 writes markers: still a rewind.
      const bodies = (digest) => [0, 1, 2].map((i) => ({ ...spendAt(1, i), ...(digest && { envDigest: 'ab'.repeat(32) }) }));
      fs.writeFileSync(log, chain(bodies(true)).join('\n') + '\n');
      const P = await import(srcUrl('policy.js'));
      const rw = P.ledgerRewind();
      check('spends with envDigest and no head marker: no fresh marker is written, the ledger is flagged', rw.rewound === true && rw.kind === 'no-marker' && !fs.existsSync(head), JSON.stringify(rw));
      check('… and payments are blocked', P.evaluate({ valueUsd: 0.5, merchant: 'shop.example' }).decision === 'deny');
      // control: the same ledger as a version before 0.7.5 wrote it (no envDigest) gets its first marker, as before
      const d2 = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-rtae-legacy-'));
      fs.writeFileSync(path.join(d2, 'ledger.jsonl'), chain(bodies(false)).join('\n') + '\n');
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', `const P = await import(${JSON.stringify(srcUrl('policy.js'))}); process.stdout.write(JSON.stringify(P.ledgerRewind()));`], { env: { ...process.env, HOME: d2, USERPROFILE: d2, LEEWAY_LEDGER: path.join(d2, 'ledger.json'), LEEWAY_GRANTS: path.join(d2, 'grants.json'), LEEWAY_SESSIONS: path.join(d2, 'sessions.json'), LEEWAY_APPROVALS: path.join(d2, 'approvals.json'), LEEWAY_INTENTS: path.join(d2, 'intents.json'), LEEWAY_VERIFIED_DIR: path.join(d2, 'verified') }, encoding: 'utf8' });
      check('control: an older ledger without envDigest gets its first marker as before', /"rewound":false/.test(r.stdout) && fs.existsSync(path.join(d2, 'ledger.head.json')), r.stdout + r.stderr.slice(-300));
      break;
    }
    default: check('known scenario', false, name);
  }
  process.stdout.write(`RESULT ${JSON.stringify(results)}\n`);
  process.exit(0);
}

const SCENARIOS = ['token-text-bounded', 'decode-clean', 'entry-fits', 'bad-line-append', 'verify-agrees', 'record-lock-busy', 'known-owner-intended', 'break-lock-turns', 'spends-only-no-marker'];
if (process.argv[2] === '--scenario') await scenario(process.argv[3]);

let passed = 0, failed = 0;
const runOne = (name) => new Promise((res) => {
  const c = spawn(process.execPath, [fileURLToPath(import.meta.url), '--scenario', name], { env: scrubbed(), stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  c.stdout.on('data', (d) => { out += d; }); c.stderr.on('data', (d) => { err += d; });
  c.on('exit', (code) => { const line = out.split('\n').find((l) => l.startsWith('RESULT ')); res(line ? JSON.parse(line.slice(7)) : [{ label: `${name}: scenario ran`, ok: false, detail: `exit ${code}: ${err.slice(-600)}` }]); });
});
for (const n of SCENARIOS) for (const r of await runOne(n)) { if (r.ok) { passed++; console.log(`✓ ${r.label}`); } else { failed++; console.log(`✗ ${r.label}  · ${r.detail}`); } }
console.log(failed ? `\n${failed} check(s) failed, ${passed} passed` : `\nred team AE: all ${passed} checks passed`);
process.exit(failed ? 1 : 0);
