// 1.7.0 review fixes (Circle preview, LEEWAY_CIRCLE=preview):
//  - a Circle Gateway payment is recorded in the ledger before its authorization is sent (write-ahead), and a Gateway
//    reservation that lapses with no recorded outcome is recorded as a spend, never released: a process that dies while
//    the merchant (or Circle) holds the authorization cannot give the budget back to a multi-day session;
//  - the circle signer: a 2xx answer with no usable signature is "outcome unknown", only a 4xx means nothing was signed;
//  - a config file's LEEWAY_CIRCLE=off also removes the Arc chains and pins (and a file still cannot turn the preview on).
// Offline: the crash scenarios run in child processes (test/circle-170-review/crash-child.mjs) that are killed with
// SIGKILL at the chosen point and restarted with the clock moved forward.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'leeway-circle170r-'));
let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 600)}` : ''}`); if (cond) passed++; else failed++; };
const child = path.join(here, 'circle-170-review', 'crash-child.mjs');
// the child sets HOME and every LEEWAY_* path to its own folder; nothing from this environment leaks in but PATH and temp
const baseEnv = () => {
  const env = {};
  for (const k of ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'npm_config_cache']) if (process.env[k] != null) env[k] = process.env[k];
  return env;
};
const run = (dir, mode, shiftMs = 0) => {
  const r = spawnSync(process.execPath, [child, dir, mode], { env: { ...baseEnv(), ...(shiftMs && { CRASH_SHIFT_MS: String(shiftMs) }) }, encoding: 'utf8', timeout: 120_000 });
  let out = null;
  try { out = JSON.parse(String(r.stdout).trim().split('\n').at(-1)); } catch { /* none: killed */ }
  return { status: r.status, signal: r.signal, out, stderr: String(r.stderr ?? '').slice(-800) };
};
const rows = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const HOUR = 3_600_000;

/* ---------------- a merchant that holds the paid request while the process dies ---------------- */
{
  const dir = path.join(root, 'send');
  fs.mkdirSync(dir);
  const k = run(dir, 'crash-send');
  const sid = fs.readFileSync(path.join(dir, 'session.id'), 'utf8');
  const atSend = rows(path.join(dir, 'ledger-at-send.json')) ?? [];
  const opened = atSend.find((e) => e.kind === 'reservation_opened' && e.protocol === 'x402-gateway');
  const spend = atSend.find((e) => typeof e.valueUsd === 'number' && e.valueUsd > 0);
  check('crash after sending: the process was killed while the merchant held the PAYMENT-SIGNATURE request', !k.out?.unreached && fs.existsSync(path.join(dir, 'sent-authorization.json')), JSON.stringify(k));
  check('…when the authorization reached the merchant, the ledger already had the spend: $0.004, settling the Gateway reservation, charged to the 72 h session', opened && spend?.valueUsd === 0.004 && spend.reservation === opened.reservation && spend.reservationFinal === true && spend.session === sid && /recorded before sending/.test(spend.memo ?? ''), JSON.stringify(atSend.map((e) => e.kind ?? `${e.valueUsd} ${e.memo}`)));
  const auth = JSON.parse(fs.readFileSync(path.join(dir, 'sent-authorization.json'), 'utf8'));
  for (const [label, shift] of [['1 h', HOUR], ['25 h', 25 * HOUR]]) {
    const copy = path.join(root, `send-${shift}`);
    fs.cpSync(dir, copy, { recursive: true });
    const a = run(copy, 'after', shift);
    const o = a.out;
    if (shift > 24 * HOUR) check('…25 h later the authorization the merchant holds is still valid (days)', Number(auth.validBefore) - Math.floor((Date.now() + shift) / 1000) > 4 * 86400, auth.validBefore);
    check(`restart ${label} later: the session has $0 left`, o?.state.sessionLeftUsd === 0, JSON.stringify(o?.state ?? a));
    check(`restart ${label} later: a second $0.004 payment to the same merchant is not paid by the session (the owner is asked)`, o && o.again.status === 'pending_approval' && !o.again.session && o.sessionLeftAfterUsd === 0, JSON.stringify(o?.again ?? a.stderr));
    check(`restart ${label} later (and after another Gateway payment): nothing was released and no second spend to the merchant was recorded; the ledger verifies`, o && !o.ledgerAfter.some((e) => e.kind === 'reservation_released') && o.other === 'paid' && !o.ledgerAfter.some((e) => typeof e.valueUsd === 'number' && e.valueUsd > 0 && e.counterparty === 'crash.example') && o.verified === true, JSON.stringify(o?.ledgerAfter?.map((e) => e.kind ?? `${e.valueUsd} ${e.memo}`)));
  }
}

/* ---------------- the process dies while the circle signer's request is at Circle ---------------- */
{
  const dir = path.join(root, 'sign');
  fs.mkdirSync(dir);
  const k = run(dir, 'crash-sign');
  const sid = fs.readFileSync(path.join(dir, 'session.id'), 'utf8');
  const atSend = rows(path.join(dir, 'ledger-at-send.json')) ?? [];
  const opened = atSend.find((e) => e.kind === 'reservation_opened' && e.protocol === 'x402-gateway');
  check('crash while Circle signs: killed with only the Gateway reservation in the ledger (Circle may hold a signature)', !k.out?.unreached && opened && opened.session === sid && !atSend.some((e) => typeof e.valueUsd === 'number' && e.valueUsd > 0), JSON.stringify({ k, kinds: atSend.map((e) => e.kind ?? e.memo) }));
  for (const [label, shift] of [['1 h', HOUR], ['25 h', 25 * HOUR]]) {
    const copy = path.join(root, `sign-${shift}`);
    fs.cpSync(dir, copy, { recursive: true });
    const o = run(copy, 'after', shift).out;
    check(`restart ${label} later: the session still counts the reservation ($0 left) and the second payment is not paid by it`, o && o.state.sessionLeftUsd === 0 && o.again.status === 'pending_approval' && !o.again.session, JSON.stringify(o?.state) + JSON.stringify(o?.again));
    if (shift > 24 * HOUR) {
      const booked = o?.ledgerAfter.find((e) => e.reservation === opened?.reservation);
      check('restart 25 h later: the lapsed Gateway reservation is recorded as a final spend of $0.004, never released', booked && booked.valueUsd === 0.004 && booked.reservationFinal === true && /lapsed with no recorded outcome/.test(booked.memo) && !o.ledgerAfter.some((e) => e.kind === 'reservation_released'), JSON.stringify(o?.ledgerAfter));
      check('…dated when the reservation was opened and charged to the same session; the ledger verifies', booked && booked.at === opened.at && booked.session === sid && o.verified === true, JSON.stringify(booked));
    } else {
      check('restart 1 h later: nothing recorded or released for it yet (the reservation is still open)', o && o.other === 'paid' && !o.ledgerAfter.some((e) => e.reservation === opened?.reservation), JSON.stringify(o?.ledgerAfter));
    }
  }
}

/* ---------------- quote and pay name the same option; approvals bind the validity; facilitator screening ---------------- */
{
  const dir = path.join(root, 'misc');
  fs.mkdirSync(dir);
  const r = run(dir, 'misc');
  const o = r.out;
  const OTHER = '0x3333333333333333333333333333333333333333';
  check('low Gateway balance next to a plain exact option: x402_quote names the exact option x402_pay settles, and both say the Gateway option was skipped', o && o.fallback.quote.settles?.pay_to === OTHER && o.fallback.quote.settles.amount_usd === 0.0019 && !o.fallback.quote.settles.rail && /Gateway balance/.test(o.fallback.quote.gateway_skipped ?? '') && o.fallback.pay.status === 'paid' && o.fallback.pay.pay_to === OTHER && o.fallback.pay.amount_usd === 0.0019 && /Gateway balance/.test(o.fallback.pay.gateway_skipped ?? ''), JSON.stringify(o?.fallback ?? r.stderr));
  check('low Gateway balance, no other option: x402_quote settles nothing and says why, x402_pay refuses, nothing sent', o && !o.gwOnly.quote.settles && /Gateway balance/.test(o.gwOnly.quote.reason ?? '') && o.gwOnly.quote.policy === null && o.gwOnly.pay.status === 'blocked' && /Gateway balance/.test(o.gwOnly.pay.reason) && o.gwOnly.sent === 0, JSON.stringify(o?.gwOnly));
  check('an owner approval of a 604900 s Gateway authorization does not cover the same payment once the merchant asks for 605300 s', o && o.validity.first.status === 'pending_approval' && o.validity.changed.status === 'blocked' && /different parameters/.test(o.validity.changed.reason), JSON.stringify(o?.validity));
  check('…an approval of the unchanged request pays, signed for the validity the owner was shown', o && o.validity.same.status === 'paid' && o.validity.sent.length === 1 && o.validity.sent[0] === 605300 + 30, JSON.stringify(o?.validity));
  check('an exact option whose extra.facilitatorAddress is on the OFAC list is refused before the owner is asked (as in 1.6.0), nothing sent', o && o.facilitator.pay.status === 'blocked' && /sanctioned address/.test(o.facilitator.pay.reason) && o.facilitator.sent === 0, JSON.stringify(o?.facilitator));
}

/* ---------------- a config file's LEEWAY_CIRCLE=off removes the Arc chains and pins too ---------------- */
{
  const src = (f) => JSON.stringify(pathToFileURL(path.join(here, '..', 'src', f)).href);
  // what a process sees after load-config.js applied the file (as index.js does first), then the chain tables
  const probe = (fileText, envCircle, { dataFirst = false } = {}) => {
    const d = fs.mkdtempSync(path.join(root, 'cfg-'));
    const cfg = path.join(d, 'config.env');
    fs.writeFileSync(cfg, fileText);
    const code = `${dataFirst ? `await import(${src('data.js')});` : ''}
const c = await import(${src('circle.js')});
await import(${src('load-config.js')});
const built = c.arcTables.builtWith;
const { configErrors } = await import(${src('config.js')});
const d = await import(${src('data.js')});
const n = await import(${src('x402-networks.js')});
const { loaded } = await import(${src('configfile.js')});
console.log(JSON.stringify({ builtBeforeData: built, env: process.env.LEEWAY_CIRCLE ?? null, on: c.circleOn(), tightened: loaded.status?.tightened ?? [], arc: Boolean(d.CHAINS.arc), arcT: Boolean(d.CHAINS['arc-testnet']), usdc: Boolean(d.X402_USDC.arc || d.X402_USDC['arc-testnet']), net: n.X402_NETWORKS['eip155:5042002'] ?? null, errors: configErrors.filter((e) => /LEEWAY_CIRCLE/.test(e)) }));`;
    const env = { ...baseEnv(), HOME: d, USERPROFILE: d, LEEWAY_CONFIG: cfg, ...(envCircle != null && { LEEWAY_CIRCLE: envCircle }) };
    return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8', timeout: 60_000 }).trim().split('\n').at(-1));
  };
  const off = probe('LEEWAY_CIRCLE=off\n', 'preview');
  check('env preview, config file LEEWAY_CIRCLE=off: the file applies (preview off)', off.env === 'off' && off.on === false && off.tightened.includes('LEEWAY_CIRCLE'), JSON.stringify(off));
  check('…and the chain tables honour it: no arc / arc-testnet, no Arc USDC pin, eip155:5042002 maps to nothing, no configuration error', !off.arc && !off.arcT && !off.usdc && off.net === null && off.errors.length === 0, JSON.stringify(off));
  check('…load-config.js loads no module that builds the chain tables (data.js is first imported after the file applied)', off.builtBeforeData === null, JSON.stringify(off));
  const on = probe('LEEWAY_DAILY_LIMIT_USD=1\n', 'preview');
  check('env preview, a config file that does not name it: the Arc chains and pins are there', on.on === true && on.arc && on.arcT && on.usdc && on.net === 'arc-testnet' && on.errors.length === 0, JSON.stringify(on));
  const fileOn = probe('LEEWAY_CIRCLE=preview\n', null);
  check('a config file cannot turn the preview on: no Arc chain, no pin', fileOn.on === false && !fileOn.arc && !fileOn.arcT && !fileOn.usdc && fileOn.net === null, JSON.stringify(fileOn));
  const mixed = probe('LEEWAY_CIRCLE=off\n', 'preview', { dataFirst: true });
  check('tables built before the file turned the preview off (a module order that loads data.js first): a configuration error, the server refuses to start', mixed.on === false && mixed.arc === true && mixed.errors.some((e) => /built with the Circle preview on before the config file set it off/.test(e)), JSON.stringify(mixed));
}

fs.rmSync(root, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
