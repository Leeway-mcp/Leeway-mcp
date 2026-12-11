// Shared offline world for the Crew Pass M4 (agent alerts) and M5 (agent profiles) tests: a fake Robinhood Chain, the
// real crew store, linker, holding check, bot, agent alerts, burn billing, profiles and the HTTP API on an ephemeral
// port, a fake Telegram, and Leeway Verified statements signed with throwaway Ed25519 keys.
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { privateKeyToAccount } from 'viem/accounts';
import { createCrewBot } from '../bot.mjs';
import { HERE, makeExclusions, normalizeCrewConfig } from '../lib/config.mjs';
import { createHolding } from '../lib/holding.mjs';
import { createLinker, makeSignatureVerifier } from '../lib/link.mjs';
import { evaluateMember, runRecheck } from '../lib/recheck.mjs';
import { openStore } from '../lib/store.mjs';
import { createAlerts } from '../lib/alerts.mjs';
import { createAlertsBilling } from '../lib/alerts-billing.mjs';
import { createProfiles } from '../lib/profiles.mjs';
import { createCrewApi } from '../server.mjs';
import { makeTelegram } from '../../contest/lib.mjs';
import { signingBytes } from '../../../server/src/verified-core.js';
import { ZERO, makeChain, makeTelegramFake } from './fixtures.mjs';

export const BOT_TOKEN = '987654321:CREW-M45-SECRET-BOT-TOKEN-never-log';
export const OWNER = '4242';
export const FEED_KEY = 'cd'.repeat(32);
export const LEDGER_KEY = 'ef'.repeat(32);
export const SINK = '0x000000000000000000000000000000000000a11c';
export const tmpRoot = () => fs.mkdtempSync(path.join(process.env.LEEWAY_TEST_TMP || os.tmpdir(), 'leeway-crew-m45-'));
const RAW = JSON.parse(fs.readFileSync(path.join(HERE, 'config.json'), 'utf8'));

export function makeChecker(label) {
  const t = { failed: 0, passed: 0 };
  t.check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (cond) t.passed++; else t.failed++; };
  t.done = () => { console.log(t.failed ? `\n${t.failed} ${label} check(s) failed, ${t.passed} passed` : `\n${label}: all ${t.passed} checks passed`); process.exitCode = t.failed ? 1 : 0; };
  return t;
}

/**
 * @param {object} [o]
 * @param {string} [o.dir]        temp dir for crew.db, billing files and the profiles dir
 * @param {object} [o.plans]      parsed radar plans for billing (default: the shipped plans.json, every price null)
 * @param {Function} [o.rpcFetch] fake Robinhood Chain RPC for burns
 * @param {Function} [o.launched] the Crew Pass launch switch (default: launched)
 * @param {Function} [o.randomCode] payment code generator for billing (default: random)
 * @param {object} [o.billingOptions] more createAlertsBilling options (alarm, send, waitMs, rpcOptions, plansFile)
 */
export async function makeWorld(o = {}) {
  const dir = o.dir || tmpRoot();
  fs.writeFileSync(path.join(dir, 'excluded.json'), JSON.stringify({ addresses: [] }));
  const chain = makeChain();
  const cfg = normalizeCrewConfig({ ...RAW, deployBlock: 100, confirmations: 5, thresholdTokens: '1000', exclusionsFile: path.join(dir, 'excluded.json'), ...(o.cfgOver || {}) }, HERE, {});
  const now = () => chain.nowMs();
  const store = openStore(o.dbFile || path.join(dir, 'crew.db'), { cfg, now });
  const exclusions = makeExclusions(cfg);
  const holding = createHolding({ rpc: { request: chain.request }, cfg, now, snapshotMaxAgeMs: 0 });
  const logs = [];
  const log = (s) => logs.push(String(s));
  const linker = createLinker({ store, cfg, verifier: makeSignatureVerifier({ rpcUrl: 'http://rpc.test', fetchImpl: chain.fetch }), exclusions, now, log });
  const tg = makeTelegramFake();
  const tgApi = makeTelegram(BOT_TOKEN, tg.fetch);
  const send = (chatId, html) => tgApi('sendMessage', { chat_id: chatId, text: html, parse_mode: 'HTML', disable_web_page_preview: true });
  const billing = createAlertsBilling({ store, dataDir: dir, now, log, ledgerKey: o.ledgerKey === undefined ? LEDGER_KEY : o.ledgerKey, ...(o.plans ? { plans: o.plans } : {}), ...(o.rpcFetch ? { rpcFetch: o.rpcFetch, rpcUrl: 'http://rpc.test' } : {}), ...(o.randomCode ? { randomCode: o.randomCode } : {}) , ...(o.billingOptions || {}) });
  const alerts = createAlerts({ store, feedKey: FEED_KEY, billing, send, now, log, publicUrl: 'https://leeway.icu' });
  const profilesDir = path.join(dir, 'public', 'agent');
  const profiles = createProfiles({ store, dir: profilesDir, now, log, publicUrl: 'https://leeway.icu' });
  const bot = createCrewBot({ token: BOT_TOKEN, store, cfg, linker, holding, exclusions, now, log, fetchImpl: tg.fetch, ownerId: OWNER, alerts, billing, profiles, launched: o.launched || (() => true) });
  const evaluate = (memberId, reason) => evaluateMember({ store, holding, cfg, exclusions, memberId, reason, now, log, notify: reason === 'link' ? null : bot.notify });
  const recheck = () => runRecheck({ store, holding, cfg, exclusions, notify: bot.notify, now, log, sleep: async () => {} });
  const api = createCrewApi({ store, cfg, linker, now, log, evaluate, notify: bot.notify, alerts, allowLocalhost: true });
  const server = http.createServer((req, res) => api.handle(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let uid = 0;
  const say = async (from, text, { tick = true } = {}) => { if (tick) chain.head++; return bot.handleUpdate({ update_id: ++uid, message: { message_id: uid, chat: { id: from, type: 'private' }, from: { id: from }, text } }); };
  const sayDoc = async (from, document, caption) => { chain.head++; return bot.handleUpdate({ update_id: ++uid, message: { message_id: uid, chat: { id: from, type: 'private' }, from: { id: from }, document, ...(caption !== undefined ? { caption } : {}) } }); };
  let nKey = 0;
  /** A crew member: tokens held for 80 hours, wallet linked, pass active (after the confirming second read). */
  async function crewMember(tgId, tokens = 5000) {
    const account = privateKeyToAccount('0x' + (0xabc000 + ++nKey).toString(16).padStart(64, '0'));
    chain.transfer(ZERO, account.address, tokens);
    chain.advanceHours(80);
    const { code } = linker.issueCode(tgId, tgId);
    const n = linker.nonce({ code, address: account.address });
    const signature = await account.signMessage({ message: n.message });
    const r = await linker.link({ code, address: account.address, message: n.message, signature });
    await evaluate(r.memberId, 'link');
    // activation needs a second consistent read at least cfg.activationConfirmMs later (red team AO P2-2)
    chain.head += Math.ceil(cfg.activationConfirmMs / 1000 / chain.blockSec);
    await evaluate(r.memberId, 'recheck');
    return { account, member: store.getMember(r.memberId) };
  }
  /** Sells the bag and lets the grace period run out: the pass pauses. */
  async function pausePass(account, tokens = 5000) {
    chain.transfer(account.address, SINK, tokens);
    await recheck();
    chain.advanceHours(49);
    await recheck();
  }
  /** One HTTP request to the crew API. */
  function req(method, p, { body = null, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
      const data = body === null ? null : Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
      const r = http.request(`${base}${p}`, { method, headers: { ...(data ? { 'content-type': 'application/json', 'content-length': data.length } : {}), ...headers } }, (res) => {
        const chunks = []; res.on('data', (c) => chunks.push(c));
        res.on('end', () => { const t = Buffer.concat(chunks).toString('utf8'); let j = null; try { j = JSON.parse(t); } catch { j = t; } resolve({ status: res.statusCode, headers: res.headers, body: j }); });
      });
      r.on('error', reject);
      if (data) r.write(data);
      r.end();
    });
  }
  const close = () => new Promise((r) => { server.close(() => { api.close(); store.close(); r(); }); });
  return { dir, chain, cfg, now, store, holding, linker, tg, logs, bot, alerts, billing, profiles, profilesDir, api, evaluate, recheck, say, sayDoc, crewMember, pausePass, req, base, close };
}

/* ---------------- Leeway Verified statements for the tests ---------------- */

/** A throwaway owner key: { privateKey, spkiB64, fingerprint } (fingerprint as `leeway-mcp owner-key show` prints it). */
export function makeOwnerKey() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  const der = publicKey.export({ type: 'spki', format: 'der' });
  const fingerprint = crypto.createHash('sha256').update(der).digest('hex').toUpperCase().match(/../g).join(':');
  return { privateKey, spkiB64: der.toString('base64'), fingerprint };
}

/** A v0 payload shaped like docs/spec/examples/leeway-verified-v0.json (no on-chain limit). */
export function payloadFor(key, { agent = 'research', issuedAt, expiresAt, channels = ['owner-key-cli'], daily = 50, seq = 41 } = {}) {
  return {
    type: 'leeway.verified.statement', version: 0, id: `lv_${crypto.randomBytes(8).toString('hex')}`,
    issued_at: new Date(issuedAt).toISOString(), expires_at: new Date(expiresAt).toISOString(),
    issuer: { alg: 'Ed25519', public_key: key.spkiB64, fingerprint: key.fingerprint },
    subject: { agent_id: agent, mode: 'single-agent', wallet_commitments: [`sha256:${'ee'.repeat(32)}`] },
    limits: { currency: 'USD', per_tx_usd: 25, daily_usd: daily, hard_cap_usd: 500, micro_allowance_usd: 1, velocity: { max_tx_per_hour: 20, max_micro_per_hour: 10 } },
    approval: { mode: 'above-micro-allowance', required_above_usd: 1, denied_above_usd: 500, owner_signature_required: true, channels },
    lists: { allowlist_count: 0, denylist_count: 0, counterparty_budgets_count: 0 },
    policy_file: null,
    ledger: { seq, head: 'e3afc8774f0767a54ab3bb7f528c981fc894ffbcdbc16c151d84dc400ddc82d8' },
    onchain: null,
    disclosed: [],
  };
}
export function sign(payload, key) {
  const value = crypto.sign(null, Buffer.from(signingBytes(payload)), key.privateKey).toString('base64');
  return { payload, signature: { alg: 'Ed25519', public_key: payload.issuer.public_key, value } };
}
/** A signed statement valid from `now - 1h` for `days` days (negative days: already expired). */
export function statement(key, now, { days = 7, ...rest } = {}) {
  const issuedAt = days > 0 ? now - 3600_000 : now - (Math.abs(days) + 7) * 86400_000;
  const expiresAt = days > 0 ? now + days * 86400_000 : now + days * 86400_000;
  return sign(payloadFor(key, { issuedAt, expiresAt, ...rest }), key);
}
