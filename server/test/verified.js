// Leeway Verified: issue, show, verify (statements; v0 of the 0.9 preview still verifies). Offline: the on-chain check runs against a mocked RPC.
//   tampered fields, an expired statement and a wrong key are refused; an on-chain mismatch is detected; a statement
//   that discloses nothing carries no address; an untrusted config file cannot influence what is issued.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-verified-'));
const ownerFile = path.join(dir, 'owner-key.json');
const vdir = path.join(dir, 'verified');
const spFile = path.join(dir, 'spend-permission.json');
const ENV = {
  LEEWAY_CONFIG: 'none', LEEWAY_LEDGER: path.join(dir, 'ledger.json'), LEEWAY_APPROVALS: path.join(dir, 'approvals.json'),
  LEEWAY_GRANTS: path.join(dir, 'grants.json'), LEEWAY_SESSIONS: path.join(dir, 'sessions.json'), LEEWAY_INTENTS: path.join(dir, 'intents.json'),
  LEEWAY_OWNER_KEY_FILE: ownerFile, LEEWAY_OWNER_PUBKEY: '', LEEWAY_VERIFIED_DIR: vdir,
  LEEWAY_TELEGRAM_BOT_TOKEN: '', LEEWAY_TELEGRAM_CHAT_ID: '', LEEWAY_APPROVAL_WEBHOOK: '', LEEWAY_ALLOWLIST: '', LEEWAY_DENYLIST: '',
  LEEWAY_EXECUTION: 'off', LEEWAY_AGENT_KEY: '', LEEWAY_AGENT_KEY_FILE: path.join(dir, 'agent-key.json'), LEEWAY_ONCHAIN_LIMITS: 'off',
  LEEWAY_SP_FILE: spFile, LEEWAY_PROFILE: '', LEEWAY_TOOLS: '', LEEWAY_RADAR: 'off',
};
Object.assign(process.env, ENV);
for (const k of ['LEEWAY_LEDGER_LOG', 'LEEWAY_DAILY_LIMIT_USD', 'LEEWAY_PER_TX_LIMIT_USD', 'LEEWAY_HARD_CAP_USD', 'LEEWAY_GRANT_MAX_USD', 'LEEWAY_REQUIRE_APPROVAL', 'LEEWAY_MICRO_ALLOWANCE_USD', 'LEEWAY_POLICY_FILE', 'LEEWAY_AGENTS', 'LEEWAY_AGENTS_FILE', 'LEEWAY_AGENT_ID', 'LEEWAY_ACCOUNT', 'LEEWAY_MAX_TX_PER_HOUR', 'LEEWAY_MAX_MICRO_PER_HOUR']) delete process.env[k];

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra ? `  · ${extra}` : ''}`); if (!cond) failed++; };
const rejects = async (p, re) => { try { await p; return false; } catch (e) { return re.test(e.message); } };
const clone = (x) => JSON.parse(JSON.stringify(x));
const status = (r, id) => r.checks.find((c) => c.id === id)?.status;

const PASS = 'correct horse battery staple';
const owner = await import('../src/owner.js');
const policy = await import('../src/policy.js');
const V = await import('../src/verified.js');
const core = await import('../src/verified-core.js');
const { verify, formatResult } = await import('../src/verified-verify.js');
const { initWallet } = await import('../src/wallet.js');

/* ---------------- before an owner key: nothing can be issued ---------------- */
check('no owner key: building a statement is refused', await rejects(V.buildStatement({}), /needs an owner key/));
const { publicKey } = owner.initOwnerKey(PASS);
const ownerKey = owner.unlockOwnerKey(PASS);
const FP = owner.ownerKeyFingerprint(publicKey);
check('issueStatement without the unlocked owner key is refused and writes nothing', await rejects(V.issueStatement({}), /needs the owner key/) && !fs.existsSync(vdir));

/* ---------------- the MCP tool before any statement ---------------- */
const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
const { createServer } = await import('../src/tools.js');
const { READ_TOOLS, PROFILES } = await import('../src/profiles.js');
async function callTool(name, args = {}, tools) {
  const [a, b] = InMemoryTransport.createLinkedPair();
  const server = createServer(tools ? { tools } : {});
  await server.connect(b);
  const c = new Client({ name: 'verified-test', version: '0.0.1' });
  await c.connect(a);
  const list = await c.listTools();
  const r = await c.callTool({ name, arguments: args });
  await c.close();
  return { list, r, json: r.isError ? null : JSON.parse(r.content[0].text) };
}
check('verified_statement is a READ tool in every profile', READ_TOOLS.includes('verified_statement') && ['readonly', 'payments', 'full'].every((p) => PROFILES[p].includes('verified_statement')));
const t0 = await callTool('verified_statement', {}, PROFILES.readonly);
const vt = t0.list.tools.find((t) => t.name === 'verified_statement');
check('readonly profile: the tool is listed, read-only, and says no statement exists yet', vt?.annotations?.readOnlyHint === true && t0.json?.present === false && /verified issue/.test(t0.json.note));

/* ---------------- issue ---------------- */
initWallet();
const wallet = JSON.parse(fs.readFileSync(ENV.LEEWAY_AGENT_KEY_FILE, 'utf8'));
const { privateKeyToAccount } = await import('viem/accounts');
const walletAddr = privateKeyToAccount(wallet.privateKey).address;
policy.record({ valueUsd: 0.5, counterparty: 'api.example.com', memo: 'one' });
policy.record({ valueUsd: 0.25, counterparty: 'api.example.com', memo: 'two' });
const head = policy.verifyLedger();
const issued = await V.issueStatement({ signer: ownerKey, expires: '7d', disclose: '' });
const env1 = issued.envelope, p1 = env1.payload;
check('issue writes the statement to LEEWAY_VERIFIED_DIR/<agent>.json', issued.file === path.join(vdir, 'default.json') && fs.existsSync(issued.file));
check('it carries the default limits, approval rule and the ledger head at issue time',
  p1.limits.daily_usd === 50 && p1.limits.per_tx_usd === 25 && p1.limits.hard_cap_usd === 500 && p1.limits.velocity.max_tx_per_hour === 20
  && p1.approval.mode === 'above-micro-allowance' && p1.approval.required_above_usd === 1 && p1.ledger.seq === head.entries && p1.ledger.head === head.head && head.entries === 2,
  `${core.summarize(p1)}`);
{
  // a micro-allowance above the per-transaction limit: the threshold attested is the per-transaction limit (fuzzer F2)
  process.env.LEEWAY_MICRO_ALLOWANCE_USD = '30';
  let b = null;
  try { b = (await V.buildStatement({})).payload; } finally { delete process.env.LEEWAY_MICRO_ALLOWANCE_USD; }
  check('F2: micro-allowance $30 above the $25 per-transaction limit: approval is attested above $25 (above-per-tx-limit), not $30', b?.approval.mode === 'above-per-tx-limit' && b.approval.required_above_usd === 25 && b.limits.micro_allowance_usd === 30, JSON.stringify(b?.approval));
}
check('issuer is the owner key (base64 SPKI, same fingerprint as owner-key show)', p1.issuer.public_key === publicKey && p1.issuer.fingerprint === FP);
check('default expiry is 7 days', Date.parse(p1.expires_at) - Date.parse(p1.issued_at) === 7 * 864e5);
check('policy defaults match the trusted-env reader (no drift between policy.js and verified.js)', (() => { const L = V.limitsFromEnv(process.env); return ['dailyLimitUsd', 'perTxLimitUsd', 'hardCapUsd', 'microAllowanceUsd', 'maxTxPerHour', 'maxMicroPerHour', 'requireApproval', 'grantMaxUsd', 'grantMaxHours', 'sessionDailyCapUsd', 'intentDailyCapUsd'].every((k) => L[k] === policy.policy[k]); })());
check('--expires is bounded (1h to 90d) and --disclose names only known items', [() => V.parseExpires('30m'), () => V.parseExpires('91d'), () => V.parseExpires('soon'), () => V.parseDisclose('onchain,secrets')].every((f) => { try { f(); return false; } catch { return true; } }) && V.parseDisclose('all').length === 4);

/* ---------------- nothing disclosed: no address anywhere in the payload ---------------- */
const payloadText = JSON.stringify(p1);
check('nothing disclosed: the payload holds no 0x address, no list entries, no rule text, no on-chain struct',
  !/0x[0-9a-fA-F]{40}/.test(payloadText) && p1.disclosed.length === 0 && !('allowlist' in p1.lists) && p1.onchain === null && p1.policy_file === null && !p1.subject.wallets && p1.subject.wallet_commitments.length === 1);
const r1 = await verify(env1, { offline: true });
check('verify: valid with a warning when no key is pinned (anyone can make a key)', r1.ok && r1.verdict === 'valid-with-warnings' && status(r1, 'issuer') === 'warn' && status(r1, 'signature') === 'pass' && status(r1, 'onchain') === 'skip');
const r2 = await verify(env1, { offline: true, key: FP.replace(/:/g, '').toLowerCase() });
check('verify with the owner fingerprint pinned: valid', r2.verdict === 'valid' && status(r2, 'issuer') === 'pass', r2.summary);
const r2b = await verify(JSON.stringify(env1), { offline: true, key: publicKey });
check('verify accepts the statement as JSON text and the pin as the base64 public key', r2b.verdict === 'valid');
check('the report says what is and is not proven', /does not prove that the agent has no other wallet/.test(formatResult(r2)));

/* ---------------- tampering ---------------- */
const tamper = async (fn, key = FP) => { const e = clone(env1); fn(e); return verify(e, { offline: true, key }); };
const tampers = {
  'daily limit raised': (e) => { e.payload.limits.daily_usd = 5000; },
  'per-tx limit changed': (e) => { e.payload.limits.per_tx_usd = 0.01; },
  'approval threshold changed': (e) => { e.payload.approval.required_above_usd = 1; e.payload.approval.mode = 'above-micro-allowance'; e.payload.limits.micro_allowance_usd = 1; e.payload.approval.channels.push('telegram'); },
  'expiry extended': (e) => { e.payload.expires_at = new Date(Date.parse(e.payload.expires_at) + 864e5).toISOString(); },
  'ledger head swapped': (e) => { e.payload.ledger.head = 'f'.repeat(64); },
  'agent id changed': (e) => { e.payload.subject.agent_id = 'someone-else'; },
  'on-chain claim added': (e) => { e.payload.onchain = { mechanism: 'coinbase-spend-permissions', chain: 'base', chain_id: 8453, manager: core.SPEND_PERMISSION_MANAGER, token: 'USDC', token_address: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', decimals: 6, allowance_units: '1000000', period_seconds: 86400, start: 0, end: 4102444800, permission_hash: '0x' + 'ab'.repeat(32), disclosed: false }; },
  'signature value flipped': (e) => { const b = Buffer.from(e.signature.value, 'base64'); b[5] ^= 1; e.signature.value = b.toString('base64'); },
};
const tamperResults = await Promise.all(Object.entries(tampers).map(async ([n, fn]) => [n, await tamper(fn)]));
const missed = tamperResults.filter(([, r]) => r.ok || status(r, 'signature') !== 'fail').map(([n]) => n);
check(`every tampered field is refused (${Object.keys(tampers).length} cases: signature fails)`, !missed.length, missed.join(', ') || 'all refused');
const unk = await tamper((e) => { e.payload.trusted_by = 'Visa'; });
check('an unknown payload field is refused as malformed (a v0 verifier never shows fields it cannot explain)', !unk.ok && status(unk, 'format') === 'fail');
const keyInSig = await tamper((e) => { e.signature.public_key = crypto.generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' }).toString('base64'); });
check('a signature.public_key that differs from the payload issuer is refused', !keyInSig.ok && status(keyInSig, 'signature') === 'fail');

/* ---------------- expired ---------------- */
const late = await verify(env1, { offline: true, key: FP, now: Date.parse(p1.expires_at) + 1000 });
check('an expired statement is refused', !late.ok && status(late, 'time') === 'fail' && /expired/.test(late.checks.find((c) => c.id === 'time').detail));
const future = await verify(env1, { offline: true, key: FP, now: Date.parse(p1.issued_at) - 3600_000 });
check('a statement issued in the future (verifier clock or forged time) is refused', !future.ok && status(future, 'time') === 'fail');
// a statement the owner really signed but with more than 90 days of validity
const longP = { ...clone(p1), expires_at: new Date(Date.parse(p1.issued_at) + 120 * 864e5).toISOString() };
const longR = await verify({ payload: longP, signature: V.signStatement(longP, ownerKey) }, { offline: true, key: FP });
check('validity over 90 days is refused even when signed', !longR.ok && /90 days/.test(longR.checks.find((c) => c.id === 'time').detail));

/* ---------------- wrong key ---------------- */
const other = crypto.generateKeyPairSync('ed25519');
const otherPub = other.publicKey.export({ format: 'der', type: 'spki' }).toString('base64');
const wrongPin = await verify(env1, { offline: true, key: owner.ownerKeyFingerprint(otherPub) });
check('the owner\'s statement checked against another pinned key is refused', !wrongPin.ok && status(wrongPin, 'issuer') === 'fail');
// an attacker re-signs a looser copy with their own key, keeping the payload self-consistent
const forged = clone(p1);
forged.limits.daily_usd = 10000;
forged.issuer = { alg: 'Ed25519', public_key: otherPub, fingerprint: owner.ownerKeyFingerprint(otherPub), role: 'owner' };
const forgedEnv = { payload: forged, signature: { alg: 'Ed25519', public_key: otherPub, value: crypto.sign(null, Buffer.from(core.signingBytes(forged)), other.privateKey).toString('base64') } };
const fr = await verify(forgedEnv, { offline: true, key: FP });
check('a statement re-signed with another key is refused against the pinned owner key', !fr.ok && status(fr, 'signature') === 'pass' && status(fr, 'issuer') === 'fail');
const frNoPin = await verify(forgedEnv, { offline: true });
check('...and without a pin it is never "valid": only valid-with-warnings, naming the unpinned key', frNoPin.verdict === 'valid-with-warnings' && /No key was pinned/.test(frNoPin.checks.find((c) => c.id === 'issuer').detail));
check('signStatement refuses a key that is not the issuer in the payload', (() => { try { V.signStatement(p1, other.privateKey); return false; } catch (e) { return /does not match/.test(e.message); } })());
const badFp = clone(forged); badFp.issuer.fingerprint = FP;
const bfr = await verify({ payload: badFp, signature: { alg: 'Ed25519', public_key: otherPub, value: crypto.sign(null, Buffer.from(core.signingBytes(badFp)), other.privateKey).toString('base64') } }, { offline: true, key: FP });
check('a payload that claims the owner fingerprint for another key is refused', !bfr.ok && status(bfr, 'issuer') === 'fail');

/* ---------------- WebCrypto path (what site/verify.html runs) ---------------- */
const wc = core.webCryptoAdapters(globalThis.crypto.subtle);
const wv = await core.verifyStatement(env1, { pinnedKey: FP, ...wc });
const wt = await core.verifyStatement(clone({ ...env1, payload: { ...env1.payload, limits: { ...env1.payload.limits, daily_usd: 1e6 } } }), { pinnedKey: FP, ...wc });
check('WebCrypto Ed25519 + SHA-256 (browser verifier): the real statement verifies, a tampered one does not', wv.verdict === 'valid' && !wt.ok && status(wt, 'signature') === 'fail');
const siteCore = fs.readFileSync(path.join(root, '..', 'site', 'js', 'verified-core.js'), 'utf8');
check('site/js/verified-core.js is the generated copy of server/src/verified-core.js', siteCore.endsWith(fs.readFileSync(path.join(root, 'src', 'verified-core.js'), 'utf8')));
const page = fs.readFileSync(path.join(root, '..', 'site', 'verify.html'), 'utf8');
const nav = fs.readFileSync(path.join(root, '..', 'site', 'index.html'), 'utf8');
check('site/verify.html loads only same-site scripts (CSP script-src self) and is not linked from the nav yet', /script-src 'self'/.test(page) && /js\/verify\.js/.test(page) && !/verify\.html/.test(nav) && /noindex/.test(page));

/* ---------------- ledger export ---------------- */
const ledgerFile = policy.verifyLedger().file;
const ledgerText = fs.readFileSync(ledgerFile, 'utf8');
const lv = await verify(env1, { offline: true, key: FP, ledger: ledgerText });
check('a ledger export whose entry at the stated seq has the stated hash: pass', lv.verdict === 'valid' && status(lv, 'ledger') === 'pass');
policy.record({ valueUsd: 0.1, counterparty: 'api.example.com', memo: 'after issue' });
const lv2 = await verify(env1, { offline: true, key: FP, ledger: fs.readFileSync(ledgerFile, 'utf8') });
// the first later entry is the verified_issued record of this statement (written when it was issued)
check('the ledger grew after issue: still a pass (later entries chain correctly)', status(lv2, 'ledger') === 'pass' && /2 later entries/.test(lv2.checks.find((c) => c.id === 'ledger').detail));
const lines = ledgerText.trim().split('\n');
const edited = lines.map((l, i) => (i === 0 ? l.replace('"memo":"one"', '"memo":"ONE"') : l)).join('\n');
const lv3 = await verify(env1, { offline: true, key: FP, ledger: edited });
check('an edited ledger export is refused', status(lv3, 'ledger') === 'fail' && /edited/.test(lv3.checks.find((c) => c.id === 'ledger').detail));
const lv4 = await verify(env1, { offline: true, key: FP, ledger: lines[0] });
check('a truncated ledger export (shorter than the stated head) is refused', status(lv4, 'ledger') === 'fail');

/* ---------------- wallet binding ---------------- */
const proof1 = issued.walletProof;
check('the stored statement holds no address; the wallet salts live in a separate proof file', !/0x[0-9a-fA-F]{40}/.test(fs.readFileSync(issued.file, 'utf8')) && !('disclosures' in env1) && proof1?.statement_id === p1.id && proof1.wallets[0].address === walletAddr.toLowerCase() && fs.existsSync(issued.file.replace(/\.json$/, '.wallet-proof.json')));
const wb = await verify({ ...env1, disclosures: { wallets: proof1.wallets } }, { offline: true, key: FP, wallet: walletAddr });
check('the agent wallet opens the signed commitment (the salt attached as disclosures)', status(wb, 'wallet') === 'pass' && wb.verdict === 'valid');
const wbs = await verify(env1, { offline: true, key: FP, wallet: walletAddr, walletSalt: proof1.wallets[0].salt });
check('...or passed separately (--salt)', status(wbs, 'wallet') === 'pass');
const wb2 = await verify(env1, { offline: true, key: FP, wallet: '0x' + '12'.repeat(20) });
check('another address is refused: the statement may belong to another agent', !wb2.ok && status(wb2, 'wallet') === 'fail');
const swapped = { ...clone(env1), disclosures: { wallets: [{ ...proof1.wallets[0], address: '0x' + '12'.repeat(20) }] } };
const wb3 = await verify(swapped, { offline: true, key: FP, wallet: '0x' + '12'.repeat(20) });
check('editing the (unsigned) disclosure to another address does not bind it', !wb3.ok && status(wb3, 'wallet') === 'fail');

/* ---------------- disclosed statement: policy file, lists, wallet, on-chain ---------------- */
const { buildPermission, permissionHash, typedData } = await import('../src/onchainLimits.js');
const { encodeFunctionData, parseAbi, hashTypedData } = await import('viem');
const now = Math.floor(Date.now() / 1000);
const start = now - (now % 86400);
const perm = buildPermission({ account: '0x' + 'a1'.repeat(20), spender: walletAddr, token: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', allowance: 20_000_000n, period: 86400, start, end: start + 7 * 86400, salt: 7n });
fs.writeFileSync(spFile, JSON.stringify({ chain: 'base-sepolia', signature: '0x' + '11'.repeat(65), permission: { ...perm, allowance: perm.allowance.toString(), salt: perm.salt.toString() } }));
process.env.LEEWAY_ONCHAIN_LIMITS = 'spend-permissions';
const issued2 = await V.issueStatement({ signer: ownerKey, expires: '48h', disclose: 'onchain,lists,wallet' });
const p2 = issued2.envelope.payload;
check('--disclose onchain: the full permission struct and its EIP-712 hash are signed in', p2.onchain?.disclosed === true && p2.onchain.permission.spender === walletAddr && p2.onchain.permission_hash === permissionHash(perm, 84532) && p2.onchain.allowance_units === '20000000');
check('--disclose wallet: the address itself is in the payload; lists show entries', p2.subject.wallets?.[0] === walletAddr.toLowerCase() && Array.isArray(p2.lists.allowlist) && p2.disclosed.join() === 'onchain,lists,wallet');
check('the summary names the on-chain limit', /on-chain limit 20 USDC\/day via Coinbase Spend Permissions on base-sepolia/.test(core.summarize(p2)));
// ABI encoding of the browser/CLI verifier equals viem's
const SP_ABI = parseAbi(['struct SpendPermission { address account; address spender; address token; uint160 allowance; uint48 period; uint48 start; uint48 end; uint256 salt; bytes extraData; }', 'function getHash(SpendPermission p) view returns (bytes32)', 'function isApproved(SpendPermission p) view returns (bool)', 'function isRevoked(SpendPermission p) view returns (bool)']);
const encOk = ['getHash', 'isApproved', 'isRevoked'].every((f) => core.encodePermissionCall(core.SELECTORS[f], p2.onchain.permission) === encodeFunctionData({ abi: SP_ABI, functionName: f, args: [perm] }));
const perm2 = { ...p2.onchain.permission, extraData: '0x' + 'cd'.repeat(33) };
const encOk2 = core.encodePermissionCall(core.SELECTORS.getHash, perm2) === encodeFunctionData({ abi: SP_ABI, functionName: 'getHash', args: [{ ...perm, extraData: perm2.extraData }] });
check('the verifier\'s hand-written ABI encoding equals viem (selectors and the dynamic tuple, empty and non-empty extraData)', encOk && encOk2);

// mocked RPC: a chain whose state we choose
const word = (b) => '0x' + (b ? 1n : 0n).toString(16).padStart(64, '0');
function mockRpc({ chainId = 84532, code = '0x6080', hash = permissionHash(perm, 84532), approved = true, revoked = false, ts = now } = {}) {
  const calls = [];
  const fn = async (method, params) => {
    calls.push(method);
    if (method === 'eth_chainId') return '0x' + chainId.toString(16);
    if (method === 'eth_getCode') return code;
    if (method === 'eth_getBlockByNumber') return { timestamp: '0x' + ts.toString(16) };
    if (method === 'eth_call') {
      const sel = params[0].data.slice(0, 10);
      if (params[0].to !== p2.onchain.manager) throw new Error('wrong contract');
      if (sel === core.SELECTORS.getHash) return hash.padEnd(66, '0');
      if (sel === core.SELECTORS.isApproved) return word(approved);
      if (sel === core.SELECTORS.isRevoked) return word(revoked);
    }
    throw new Error(`unexpected ${method}`);
  };
  fn.calls = calls;
  return fn;
}
const env2 = issued2.envelope;
const okRpc = mockRpc();
const oc1 = await verify(env2, { key: FP, rpc: okRpc });
check('on-chain: approved, not revoked, same hash on the right chain: pass', oc1.verdict === 'valid' && status(oc1, 'onchain') === 'pass' && status(oc1, 'consistency') === 'pass', oc1.checks.find((c) => c.id === 'onchain').detail);
check('the verifier only makes read-only RPC calls', okRpc.calls.every((m) => ['eth_chainId', 'eth_getCode', 'eth_call', 'eth_getBlockByNumber'].includes(m)));
const cases = {
  'manager hashes the permission differently (wrong chain domain / other struct)': [{ hash: '0x' + '99'.repeat(32) }, 'fail', /MISMATCH/],
  'permission revoked on chain': [{ revoked: true }, 'fail', /revoked/],
  'RPC on another chain': [{ chainId: 8453 }, 'fail', /chain 8453/],
  'no manager contract at the address': [{ code: '0x' }, 'fail', /no SpendPermissionManager/],
  'permission ended on chain': [{ ts: start + 8 * 86400 }, 'fail', /ended/],
  'signed but not yet registered on chain': [{ approved: false }, 'warn', /not registered/],
};
for (const [name, [state, want, re]] of Object.entries(cases)) {
  const r = await verify(env2, { key: FP, rpc: mockRpc(state) });
  const c = r.checks.find((x) => x.id === 'onchain');
  check(`on-chain mismatch detected: ${name} → ${want}`, c.status === want && re.test(c.detail) && (want === 'fail' ? !r.ok : r.verdict === 'valid-with-warnings'), c.detail);
}
const down = await verify(env2, { key: FP, rpc: async () => { throw new Error('ECONNREFUSED'); } });
check('an unreachable RPC is a warning, never a pass', status(down, 'onchain') === 'warn' && down.verdict === 'valid-with-warnings');
const off = await verify(env2, { key: FP, offline: true });
check('--offline skips the chain and says so', status(off, 'onchain') === 'skip');
// consistency between the signed summary and the disclosed struct (a buggy or malicious issuer)
const incP = clone(p2); incP.onchain.allowance_units = '2000000';
const inc = await verify({ payload: incP, signature: V.signStatement(incP, ownerKey) }, { key: FP, rpc: mockRpc() });
check('a signed statement whose on-chain summary differs from the disclosed struct is refused', !inc.ok && status(inc, 'consistency') === 'fail');
const bigP = clone(p2); bigP.onchain.allowance_units = bigP.onchain.permission.allowance = '900000000';
const big = await verify({ payload: bigP, signature: V.signStatement(bigP, ownerKey) }, { key: FP, rpc: mockRpc() });
check('an on-chain allowance above the stated daily limit is refused as inconsistent', !big.ok && /above min\(daily limit, hard cap\)/.test(big.checks.find((c) => c.id === 'consistency').detail));
check('local EIP-712 hash (viem) agrees with the stated permission_hash', hashTypedData(typedData(perm, 84532)) === p2.onchain.permission_hash);
// undisclosed on-chain claim: summary only, nothing to check on chain
const issued3 = await V.issueStatement({ signer: ownerKey, expires: '1h', disclose: 'none' });
const p3 = issued3.envelope.payload;
check('on-chain limits on but not disclosed: allowance and hash only, no account or spender address', p3.onchain?.disclosed === false && !p3.onchain.permission && !/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/.test(JSON.stringify({ ...p3, onchain: { ...p3.onchain, manager: '', token_address: '' } })));
const r3 = await verify(issued3.envelope, { key: FP, rpc: mockRpc() });
check('...and the verifier skips the chain check, explaining why', status(r3, 'onchain') === 'skip' && /not disclosed/.test(r3.checks.find((c) => c.id === 'onchain').detail) && r3.verdict === 'valid');
process.env.LEEWAY_ONCHAIN_LIMITS = 'off';

/* ---------------- the MCP tool and `verified show` ---------------- */
const t1 = await callTool('verified_statement', {}, PROFILES.readonly);
check('verified_statement returns the latest statement with a local check against the pinned owner key, and the wallet proof apart from it', t1.json?.wallet_proof?.wallets?.length === 1 && !('disclosures' in t1.json.statement) && t1.json?.present === true && t1.json.statement.payload.id === p3.id && t1.json.verdict === 'valid' && t1.json.checks.some((c) => c.id === 'issuer' && c.status === 'pass') && /verified verify/.test(t1.json.how_to_verify));
const fileBefore = fs.readFileSync(issued3.file, 'utf8');
const t2 = await callTool('verified_statement', {});
check('calling the tool changes nothing on disk', fs.readFileSync(issued3.file, 'utf8') === fileBefore && t2.json?.present === true);
// the agent edits the stored statement: the tool reports it as invalid instead of presenting it as good
const stored = JSON.parse(fileBefore); stored.payload.limits.daily_usd = 1;
fs.writeFileSync(issued3.file, JSON.stringify(stored));
const t3 = await callTool('verified_statement', {});
check('a statement edited on disk shows up as invalid in the tool', t3.json?.verdict === 'invalid' && t3.json.checks.some((c) => c.id === 'signature' && c.status === 'fail'));
fs.writeFileSync(issued3.file, fileBefore);

/* ---------------- CLI: owner-only issue, standalone verify ---------------- */
const cli = (args, extraEnv = {}, input = `${PASS}\n`) => spawnSync(process.execPath, ['src/index.js', ...args], { cwd: root, env: { ...process.env, ...extraEnv }, encoding: 'utf8', input, timeout: 60000 });
const before = fs.readdirSync(vdir).join();
const piped = cli(['verified', 'issue', '--expires', '2d']);
check('`verified issue` with piped stdin (no terminal) is refused and writes nothing', piped.status === 1 && /terminal/.test(piped.stderr) && fs.readdirSync(vdir).join() === before && fs.readFileSync(issued3.file, 'utf8') === fileBefore, piped.stderr.trim().split('\n').at(-1));
const noKey = cli(['verified', 'issue'], { LEEWAY_OWNER_KEY_FILE: path.join(dir, 'missing-owner.json') });
check('`verified issue` without an owner key is refused', noKey.status === 1 && /needs an owner key/.test(noKey.stderr));
const shown = cli(['verified', 'show']);
check('`verified show` prints the statement and its checks', shown.status === 0 && /VALID/.test(shown.stdout) && /is guarded/.test(shown.stdout), shown.stdout.split('\n')[0]);
const stmtFile = path.join(dir, 'statement.json');
fs.writeFileSync(stmtFile, JSON.stringify(env1));
const vcli = cli(['verified', 'verify', stmtFile, '--key', FP, '--ledger', ledgerFile, '--wallet', walletAddr, '--salt', proof1.wallets[0].salt, '--offline'], { LEEWAY_CONFIG: path.join(dir, 'broken.env'), LEEWAY_DAILY_LIMIT_USD: 'abc' });
check('`verified verify` runs even where the local configuration is broken (it needs none), exit 0 when valid', vcli.status === 0 && /VALID/.test(vcli.stdout) && /✓ ledger/.test(vcli.stdout) && /✓ wallet/.test(vcli.stdout), vcli.stdout.split('\n')[0] + vcli.stderr.slice(0, 200));
const tamperedFile = path.join(dir, 'tampered.json');
fs.writeFileSync(tamperedFile, JSON.stringify({ ...env1, payload: { ...env1.payload, limits: { ...env1.payload.limits, daily_usd: 9999 } } }));
const vbad = spawnSync(process.execPath, ['src/verified-verify.js', tamperedFile, '--offline', '--json'], { cwd: root, encoding: 'utf8', timeout: 60000, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot ?? '' } });
check('the standalone verifier (node src/verified-verify.js) refuses a tampered statement, exit 1, JSON output', vbad.status === 1 && JSON.parse(vbad.stdout).verdict === 'invalid');
const usage = cli(['verified', 'verify']);
check('`verified verify` without a file prints usage, exit 2', usage.status === 2 && /usage/.test(usage.stderr));

/* ---------------- an untrusted config file cannot influence what is issued ---------------- */
const cfg = path.join(dir, 'config.env');
const otherDir = path.join(dir, 'agent-chosen');
fs.writeFileSync(cfg, [
  'LEEWAY_DAILY_LIMIT_USD=5', // tighter: applies to the live policy, but the agent can delete it at any time
  'LEEWAY_PER_TX_LIMIT_USD=1000', // looser: never applied
  'LEEWAY_REQUIRE_APPROVAL=true',
  `LEEWAY_VERIFIED_DIR=${otherDir}`, // env-only: ignored
  'LEEWAY_MAX_TX_PER_HOUR=2',
].join('\n') + '\n', { mode: 0o600 });
const child = path.join(dir, 'issue-child.mjs');
const src = (f) => JSON.stringify(pathToFileURL(path.join(root, 'src', f)).href);
fs.writeFileSync(child, `
import ${src('load-config.js')};
const owner = await import(${src('owner.js')});
const { policy } = await import(${src('policy.js')});
const V = await import(${src('verified.js')});
const { loaded } = await import(${src('configfile.js')});
const r = await V.issueStatement({ signer: owner.unlockOwnerKey(process.env.PASS), expires: '2h' });
console.log(JSON.stringify({ file: r.file, limits: r.envelope.payload.limits, approval: r.envelope.payload.approval, live: { daily: policy.dailyLimitUsd, perTx: policy.perTxLimitUsd, maxTx: policy.maxTxPerHour }, notes: r.notes, applied: loaded.status.applied, ignored: loaded.status.ignored.map((x) => x.key) }));
`);
const cr = spawnSync(process.execPath, [child], { cwd: root, env: { ...process.env, LEEWAY_CONFIG: cfg, PASS }, encoding: 'utf8', timeout: 60000 });
let out = null;
try { out = JSON.parse(cr.stdout.trim().split('\n').at(-1)); } catch { /* reported */ }
check('the untrusted file did tighten the live policy (daily $5, 2 tx/h) and could not raise per-tx', out?.live.daily === 5 && out.live.maxTx === 2 && out.live.perTx === 25, cr.stderr.slice(0, 300));
check('...but the statement attests the limits without it (daily $50, per-tx $25, 20 tx/h): the bound that holds even after the agent deletes the file', out?.limits.daily_usd === 50 && out.limits.per_tx_usd === 25 && out.limits.velocity.max_tx_per_hour === 20 && /not trusted/.test(out.notes.join()), JSON.stringify(out?.limits));
check('...and LEEWAY_VERIFIED_DIR from the file is ignored: the statement goes to the env folder', out?.file === path.join(vdir, 'default.json') && !fs.existsSync(otherDir) && out.ignored.includes('LEEWAY_VERIFIED_DIR'));
const pinCfg = path.join(dir, 'config-pin.env');
fs.writeFileSync(pinCfg, `LEEWAY_OWNER_PUBKEY=${otherPub}\n`, { mode: 0o600 });
const pinTry = cli(['verified', 'show'], { LEEWAY_CONFIG: pinCfg });
check('a config file that tries to swap the owner key (the issuer) stops the CLI', pinTry.status === 1 && /LEEWAY_OWNER_PUBKEY is not allowed/.test(pinTry.stderr));
const { mergeConfig, ENV_ONLY } = await import('../src/configfile.js');
const m = mergeConfig({}, { LEEWAY_VERIFIED_DIR: '/tmp/x' }, { trusted: true });
check('LEEWAY_VERIFIED_DIR is classified env-only (even a trusted file cannot set it)', Boolean(ENV_ONLY.LEEWAY_VERIFIED_DIR) && m.ignored.some((x) => x.key === 'LEEWAY_VERIFIED_DIR'));

/* ---------------- a broken ledger blocks issuing ---------------- */
const lf = fs.readFileSync(ledgerFile, 'utf8');
fs.writeFileSync(ledgerFile, lf.replace('"memo":"two"', '"memo":"TWO"'));
check('no statement is issued on a ledger whose hash chain does not verify', await rejects(V.issueStatement({ signer: ownerKey }), /ledger does not verify/));
fs.writeFileSync(ledgerFile, lf);

/* ---------------- multi-agent mode: one statement per registered agent ---------------- */
process.env.LEEWAY_AGENTS_FILE = path.join(dir, 'agents.json');
const { addAgent, getAgent } = await import('../src/agents.js');
addAgent('research', { profile: 'readonly', daily: 10, perTx: 5, hardCap: 9999 }, { signer: ownerKey });
check('multi-agent: a statement without --agent is refused', await rejects(V.issueStatement({ signer: ownerKey }), /pass --agent/));
check('multi-agent: an unknown agent is refused', await rejects(V.issueStatement({ signer: ownerKey, agent: 'ghost' }), /not an active registered agent/));
const ma = await V.issueStatement({ signer: ownerKey, agent: 'research', expires: '1h' });
const L = ma.envelope.payload.limits;
check('multi-agent: the agent\'s own limits, clamped by the global ones, plus the shared treasury cap', ma.envelope.payload.subject.agent_id === 'research' && ma.envelope.payload.subject.mode === 'multi-agent' && L.daily_usd === 10 && L.per_tx_usd === 5 && L.hard_cap_usd === 500 && L.treasury?.daily_usd === 50 && ma.file === path.join(vdir, 'research.json'), JSON.stringify(L));
const [ra, rb] = InMemoryTransport.createLinkedPair();
const agentServer = createServer({ agent: getAgent('research') });
await agentServer.connect(rb);
const rc = new Client({ name: 'verified-test', version: '0.0.1' });
await rc.connect(ra);
const mine = JSON.parse((await rc.callTool({ name: 'verified_statement', arguments: {} })).content[0].text);
await rc.close();
check('multi-agent: verified_statement returns the calling agent\'s own statement', mine.present && mine.agent_id === 'research' && mine.statement.payload.id === ma.envelope.payload.id, JSON.stringify(mine).slice(0, 200));
/* ---------------- owner decisions (0.9 integration): ledger record, environment limits only, expiry ---------------- */
{
  const ledgerLines = () => fs.readFileSync(process.env.LEEWAY_LEDGER_LOG || ENV.LEEWAY_LEDGER.replace(/\.json$/, '.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const before = policy.verifyLedger();
  const iss = await V.issueStatement({ signer: ownerKey, agent: 'research', expires: '2d' });
  const p = iss.envelope.payload;
  const e = ledgerLines().find((x) => x.kind === 'verified_issued' && x.statement === p.id);
  check('issue: a verified_issued ledger entry records the statement id and hash, right after the head it attests', e && e.statementHash === V.statementHash(p) && e.seq === p.ledger.seq + 1 && p.ledger.seq === before.entries && e.attestedSeq === p.ledger.seq && e.expiresAt === p.expires_at && e.issuer === p.issuer.fingerprint, JSON.stringify(e));
  check('issue: the entry carries the agent the statement is for (agentId on every entry)', e?.agentId === 'research');
  check('issue: the statement hash is the SHA-256 of what the owner signs', V.statementHash(p) === crypto.createHash('sha256').update(Buffer.from(core.signingBytes(p))).digest('hex'));
  check('issue: the ledger still verifies with the new entry', policy.verifyLedger().ok);
  const cur = await V.currentStatement({ agent: 'research' });
  check('show: the local check finds the ledger record, nothing appended since', cur.checks.some((c) => c.id === 'ledger_record' && c.status === 'pass') && cur.ledger_now.entries_since_issue === 0 && cur.ledger_now.recorded_at === e.seq, JSON.stringify(cur.ledger_now));
  check('the ledger record cannot be written for a head the statement does not attest (another process appended)', (() => { try { policy.recordVerifiedIssued({ statement: 'lv_test', statementHash: '0'.repeat(64), expiresAt: p.expires_at, issuer: 'x', attestedSeq: 1 }); return false; } catch (err) { return /ledger moved/.test(err.message); } })());
  check('expiry: default 7 days, at most 90 (owner decision)', V.parseExpires() === 7 * 86400 && V.parseExpires('90d') === 90 * 86400 && (() => { try { V.parseExpires('91d'); return false; } catch { return true; } })() && core.MAX_VALIDITY_SECONDS === 90 * 86400);

  // environment limits only: a trusted (root-owned) config file that sets an attested setting blocks issuing
  const { loaded } = await import('../src/configfile.js');
  const saved = { status: loaded.status, envBefore: loaded.envBefore };
  loaded.envBefore = { ...process.env, LEEWAY_DAILY_LIMIT_USD: '30' };
  loaded.status = { file: '/etc/leeway/config.env', exists: true, trusted: true, applied: ['LEEWAY_DAILY_LIMIT_USD'], tightened: [], overridden: [], ignored: [], errors: [], warnings: [] };
  check('environment limits only: a trusted config file setting an attested limit blocks issuing', await rejects(V.buildStatement({ agent: 'research' }), /attests environment limits only: the trusted config file .* sets LEEWAY_DAILY_LIMIT_USD/));
  loaded.status = { ...loaded.status, applied: ['LEEWAY_RADAR_SPIKE_FACTOR'] };
  check('environment limits only: the statement is built from the environment before any config file, trusted or not', V.trustedEnv().LEEWAY_DAILY_LIMIT_USD === '30' && (await V.buildStatement({ agent: 'research' })).payload.limits.treasury.daily_usd === 30);
  loaded.status = saved.status; loaded.envBefore = saved.envBefore;

  // rewind detection covers verified_issued: an emptied ledger next to a stored statement is a rewind, and the first
  // start does not write a fresh head marker for it
  const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-verified-rw-'));
  const vd = path.join(fresh, 'verified');
  fs.mkdirSync(vd);
  fs.copyFileSync(iss.file, path.join(vd, 'research.json'));
  const child = `const P = await import(process.argv[1]); console.log(JSON.stringify(P.ledgerRewind()));`;
  const cenv = { ...process.env, LEEWAY_LEDGER: path.join(fresh, 'ledger.json'), LEEWAY_LEDGER_LOG: path.join(fresh, 'ledger.jsonl'), LEEWAY_GRANTS: path.join(fresh, 'g.json'), LEEWAY_SESSIONS: path.join(fresh, 's.json'), LEEWAY_INTENTS: path.join(fresh, 'i.json'), LEEWAY_APPROVALS: path.join(fresh, 'a.json'), LEEWAY_VERIFIED_DIR: vd, LEEWAY_AGENTS_FILE: '', LEEWAY_AGENTS: '' };
  const cr = spawnSync(process.execPath, ['--input-type=module', '-e', child, pathToFileURL(path.join(root, 'src', 'policy.js')).href], { env: cenv, encoding: 'utf8' });
  const rw = (() => { try { return JSON.parse(cr.stdout.trim().split('\n').at(-1)); } catch { return null; } })();
  check('rewind: an empty ledger next to a stored, unexpired statement reads as emptied', rw?.rewound === true && rw.kind === 'emptied' && /Leeway Verified statement/.test(rw.detail), cr.stdout.trim() || cr.stderr.trim());
  check('rewind: the first start writes no head marker for that ledger', !fs.existsSync(path.join(fresh, 'ledger.head.json')));
  fs.rmSync(path.join(vd, 'research.json'));
  const cr2 = spawnSync(process.execPath, ['--input-type=module', '-e', child, pathToFileURL(path.join(root, 'src', 'policy.js')).href], { env: cenv, encoding: 'utf8' });
  check('rewind: without a stored statement the same empty ledger is a first start', /"rewound":false/.test(cr2.stdout) && fs.existsSync(path.join(fresh, 'ledger.head.json')), cr2.stdout.trim());
  fs.rmSync(fresh, { recursive: true, force: true });
}

delete process.env.LEEWAY_AGENTS_FILE;

/* ---------------- the example in the spec verifies ---------------- */
const ex = JSON.parse(fs.readFileSync(path.join(root, '..', 'docs', 'spec', 'examples', 'leeway-verified-v0.json'), 'utf8'));
const exr = await verify(ex, { offline: true, now: Date.parse('2026-12-05T00:00:00Z'), key: ex.payload.issuer.fingerprint });
check('docs/spec/examples/leeway-verified-v0.json verifies (as of 2026-12-05, offline)', exr.verdict === 'valid', exr.checks.filter((c) => c.status !== 'pass' && c.status !== 'skip').map((c) => c.detail).join('; '));

fs.rmSync(dir, { recursive: true, force: true });
console.log(failed ? `\n${failed} Leeway Verified check(s) FAILED` : '\nall Leeway Verified checks passed');
process.exit(failed ? 1 : 0);
