// Red team R2: the signer-level stop check (R1 P3-2 fix). Is the stop checked before EVERY signature, as STOP.md says?
//   S1  a sequential batch (cdp / privy / turnkey / Safe key signer: common.js sendSequentially; local EOA: wallet.js
//       sendCalls loop): the guard runs once at sendCalls entry; a stop written while call 1 confirms -> call 2?
//   S2  on-chain limits on (LEEWAY_ONCHAIN_LIMITS): execute.js sends through ol.send = wallet.js sendCalls, not the
//       screened signer. A funded USDC payment with the stop written during the pre-send recheck -> signed?
//   S3  wallet.js sendCalls itself while stopped (the function ol.send is in production): signs?
// Run from server/: node test/redteam-stop-r2/signer.mjs (or all of them: node test/redteam-stop-r2.js)
import fs from 'node:fs';
import path from 'node:path';
import { envFor, js, held, note, finish, SRC, ROOT } from './lib.mjs';

try {
  /* ---------- S1: sequential batch ---------- */
  {
    const env = envFor('s1', { LEEWAY_UNKEYED_OWNER: 'agent-can-approve' });
    const o = js(env, `
      const P = await import(${SRC('policy.js')});
      const S = await import(${SRC('signers/index.js')});
      const C = await import(${SRC('signers/common.js')});
      const { spawnSync } = await import('node:child_process');
      const signed = [];
      // a remote-style signer exactly as cdp.js / privy.js / turnkey.js / localKeySigner build it:
      // sendCalls = sendSequentially(<the raw signer>, ...), each sendTransaction waits for its receipt
      const raw = {
        name: 'fake-remote', capabilities: { sendTransaction: true, batch: 'sequential' },
        async sendTransaction(chain, call) {
          signed.push(call.to);
          if (signed.length === 1) {
            // while call 1 confirms (seconds on a real chain), the owner runs leeway-mcp stop in another terminal
            const r = spawnSync(process.execPath, ['src/index.js', 'stop', '--reason', 'owner hit stop mid-batch'], { env: process.env, encoding: 'utf8' });
            out.stopExit = r.status;
          }
          return { hash: '0x' + String(signed.length).padStart(64, '0'), onchain_status: 'confirmed' };
        },
      };
      raw.sendCalls = (chain, calls) => C.sendSequentially(raw, chain, calls);
      const s = S.screened(raw);
      const approve = { to: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', data: '0x095ea7b3' + '7'.repeat(64) + 'f'.repeat(64), valueWei: 0n };
      const swap = { to: '0x6131B5fae19EA4f9D964eAc0408E4408b66337b5', data: '0xe21fd0e9' + '0'.repeat(64), valueWei: 0n };
      try { out.r = await s.sendCalls('base-sepolia', [approve, swap]); } catch (e) { out.err = String(e.message).slice(0, 120); }
      out.signed = signed.length;
      out.stoppedAfter = Boolean(P.spendStop());
    `);
    held('S1', 'sequential batch: a stop written while call 1 confirms keeps call 2 from being signed', o.stopExit === 0 && o.stoppedAfter === true && o.signed === 1, `stop exit ${o.stopExit}; calls signed ${o.signed} of 2; stopped after ${o.stoppedAfter}; ${o.err ?? ''}${o.error ?? ''}`);
  }

  /* ---------- S2: on-chain limits path (execute.js ol.send) ---------- */
  {
    const dir = path.join(ROOT, 's2', 'state');
    fs.mkdirSync(dir, { recursive: true });
    const env = envFor('s2', {
      LEEWAY_ONCHAIN_LIMITS: 'spend-permissions', LEEWAY_ACCOUNT: 'eoa', LEEWAY_SP_ALLOW_EOA: '1', LEEWAY_EXECUTION_CHAINS: 'base-sepolia',
      LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'), LEEWAY_SP_FILE: path.join(dir, 'sp.json'),
      LEEWAY_SP_ACCOUNT: '', LEEWAY_OWNER_KEY_FILE: path.join(dir, 'no-owner-key.json'), LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MAX_TX_PER_HOUR: '100', LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
    });
    const o = js(env, `
      const { FIXTURE_WALLET } = await import(${JSON.stringify(new URL('../fixtures/smartWallet.js', import.meta.url).href)});
      const { simulateV1Answer } = await import(${JSON.stringify(new URL('../fixtures/sim-v1.mjs', import.meta.url).href)});
      const { privateKeyToAccount } = await import('viem/accounts');
      const { decodeFunctionData, encodeAbiParameters, pad } = await import('viem');
      process.env.LEEWAY_SP_ACCOUNT = FIXTURE_WALLET;
      const OL = await import(${SRC('onchainLimits.js')});
      const { createFunding } = await import(${SRC('onchainFunding.js')});
      const X = await import(${SRC('execute.js')});
      const P = await import(${SRC('policy.js')});
      const { CHAINS } = await import(${SRC('data.js')});
      const agent = privateKeyToAccount(process.env.LEEWAY_AGENT_KEY).address;
      const cfg = OL.spConfig(process.env);
      const USDC = cfg.tokenAddress.toLowerCase(), MANAGER = OL.SPEND_PERMISSION_MANAGER.toLowerCase();
      const T_TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
      const MERCHANT = '0x2222222222222222222222222222222222222222';
      const NOW = Math.floor(Date.now() / 1000);
      const perm = OL.permissionFromPolicy({ policy: P.policy, chain: 'base-sepolia', account: FIXTURE_WALLET, spender: agent, period: 86400, days: 7, now: NOW, salt: 1n });
      OL.writeStore(process.env.LEEWAY_SP_FILE, OL.serializePermission(perm, { chain: 'base-sepolia', signature: '0x' + '11'.repeat(65) }));
      const chain = { spent: 0n };
      const adapter = {
        async readStatus(p) { const period = OL.currentPeriod(p, NOW); period.spend = chain.spent; const remaining = p.allowance - chain.spent;
          return { ok: true, reason: null, chainId: cfg.chainId, blockTimestamp: NOW, hash: OL.permissionHash(p, cfg.chainId), hashMatches: true, approved: true, revoked: false, accountDeployed: true, managerIsOwner: true, period, allowance: p.allowance, remaining, accountBalance: 10n ** 12n, spendable: remaining, exposure: OL.worstCaseExposure(p, NOW, period) }; },
        async simulatePull() { return { ok: true }; },
      };
      // stand-in for wallet.js sendCalls (the production ol.send, see S3): records what it was asked to sign
      const sent = [];
      const send = async (c, calls) => { sent.push(calls.map((x) => x.data.slice(0, 10))); return calls.map((x, i) => ({ account: 'eoa', hash: '0x' + String(i + 1).padStart(64, '0'), onchain_status: 'confirmed' })); };
      const base = createFunding({ cfg, adapter, send, policy: P.policy, ledgerEntries: () => P.ledgerEntries({ days: 2 }), now: () => NOW });
      // the stop lands while the executor re-plans the pull right before sending (an RPC round trip; seconds on a slow node)
      const funding = { ...base, recheck: async (...a) => { out.stopWritten = P.stopSpending({ by: 'cli', reason: 'owner hit stop' }).seq; return base.recheck(...a); } };
      const word = (n) => '0x' + BigInt(n).toString(16).padStart(64, '0');
      let agentUsdc = 0n;
      const rpc = async (c, method, params) => {
        if (method === 'eth_simulateV1') {
          let bal = agentUsdc;
          const logsFor = (x) => { const to = x.to.toLowerCase();
            if (to === MANAGER && x.data.startsWith('0x415a9735')) { const v = decodeFunctionData({ abi: OL.MANAGER_ABI, data: x.data }).args[1]; bal += v; return [{ address: USDC, topics: [T_TRANSFER, pad(FIXTURE_WALLET.toLowerCase()), pad(x.from)], data: word(v) }]; }
            if (to === MANAGER) return [];
            if (to === USDC && x.data.startsWith('0xa9059cbb')) { const rcpt = '0x' + x.data.slice(34, 74), v = BigInt('0x' + x.data.slice(74, 138)); bal -= v; return [{ address: USDC, topics: [T_TRANSFER, pad(x.from), pad(rcpt)], data: word(v) }]; }
            return []; };
          return simulateV1Answer(params, logsFor, { start: (a, t) => (a === agent.toLowerCase() && t === USDC ? agentUsdc : 10n ** 30n) });
        }
        if (method === 'eth_getCode') return params[0].toLowerCase() === USDC ? '0x6080' : '0x';
        if (method === 'eth_gasPrice') return '0x1';
        if (method === 'eth_call') { const sel = params[0].data.slice(0, 10); if (sel === '0x313ce567') return word(6); if (sel === '0x95d89b41') return encodeAbiParameters([{ type: 'string' }], ['USDC']); return '0x'; }
        throw new Error('mock rpc: ' + method);
      };
      // the screened signer is ALSO given: with on-chain limits on it is never asked
      const signerAsked = [];
      const signer = { name: 'local', capabilities: { sendTransaction: true, batch: 'sequential', swaps: true }, getAddress: async () => agent, sendTransaction: async () => { signerAsked.push('tx'); return {}; }, sendCalls: async () => { signerAsked.push('calls'); return []; } };
      const ctx = { CHAINS, rpc, getJSON: async () => ({}), tokenSecurity: async () => null, addressSecurity: async () => ({}), evaluate: P.evaluate, onchainFunding: funding, signer };
      const transfer = '0xa9059cbb' + MERCHANT.slice(2).padStart(64, '0') + (5_000_000n).toString(16).padStart(64, '0');
      const r = await X.executeTx(ctx, { chain: 'base-sepolia', to: cfg.tokenAddress, data: transfer, valueWei: 0n });
      out.status = r.status; out.reason = r.reason ?? null;
      out.sent = sent; out.signerAsked = signerAsked;
      out.stoppedNow = Boolean(P.spendStop());
    `);
    const paid = (o.sent ?? []).some((b) => b.includes('0xa9059cbb'));
    if (o.error) note('S2', `inconclusive: ${o.error}`); else held('S2', 'on-chain limits: a stop written between the gate and the send keeps the funded payment from being signed', o.stopWritten != null && o.stoppedNow === true && !paid, `stop seq ${o.stopWritten}; executeTx status ${o.status}; batches sent ${JSON.stringify(o.sent)}; screened signer asked ${JSON.stringify(o.signerAsked)}; ${o.error ?? ''}`);
  }

  /* ---------- S3: wallet.js sendCalls (production ol.send) while stopped ---------- */
  {
    const log = path.join(ROOT, 's3-stub.jsonl');
    const env = envFor('s3', { LEEWAY_UNKEYED_OWNER: 'agent-can-approve', STUB_LOG: log });
    const o = js(env, `
      const P = await import(${SRC('policy.js')});
      const W = await import(${SRC('wallet.js')});
      const F = await import(${SRC('onchainFunding.js')});
      out.prodSendIsWalletSendCalls = /send: sendCalls/.test((await import('node:fs')).readFileSync(${JSON.stringify(path.join(process.cwd(), 'src', 'onchainFunding.js'))}, 'utf8'));
      P.stopSpending({ by: 'cli', reason: 'incident' });
      out.stopped = Boolean(P.spendStop());
      try { out.r = await W.sendCalls('base-sepolia', [{ to: '0x2222222222222222222222222222222222222222', data: '0x', valueWei: 1000n }]); } catch (e) { out.err = String(e.message).slice(0, 160); }
    `, { chain: true });
    let signedTx = false;
    try { signedTx = fs.readFileSync(log, 'utf8').includes('BROADCAST_ATTEMPT_REFUSED'); } catch { /* none */ }
    held('S3', 'wallet.js sendCalls (what ol.send is) refuses to sign a payment while stopped', o.stopped === true && !signedTx, `stopped ${o.stopped}; chain stub saw a signed eth_sendRawTransaction: ${signedTx}; ${o.err ?? ''}`);
    note('S3', `execute.js:554/720 send with "ol?.send ?? signer.sendCalls"; onchainFunding.js:182 builds ol.send from wallet.js sendCalls (source check: ${o.prodSendIsWalletSendCalls}); x402 funded path (execute.js:1343) pulls through ol.send before the screened payer signs`);
  }
} finally {
  finish('rt2-signer');
}
