// Setup's Verify step: does the doctor output you pasted show what you chose in this wizard? Pure.
//
// Two doctors can be pasted, and they see different settings (configfile.js splitForUntrustedFile):
//   - the one `setup` runs at its end, with the env of the client entry it wrote: every setting you chose;
//   - `leeway-mcp doctor` in a plain terminal: ~/.leeway-mcp/config.env only, which holds a setting only when it is at or
//     below Leeway's default. A looser limit lives in the client config, so this doctor shows the default for it.
// Both are right; the check says which one it matched.
import { rowsOf, limitsOf } from '../health/doctor.js';
import { configEnvFile, DEFAULT_LIMITS, profileById } from './model.js';
import { usd } from './flow.js';

const KEYS = [['daily', 'LEEWAY_DAILY_LIMIT_USD'], ['perTx', 'LEEWAY_PER_TX_LIMIT_USD'], ['hard', 'LEEWAY_HARD_CAP_USD']];
const same = (a, b) => KEYS.every(([k]) => a[k] != null && b[k] != null && Number(a[k]) === Number(b[k]));
const line = (l) => `${usd(l.daily)} a day · ${usd(l.perTx)} per spend · ${usd(l.hard)} cap`;

/** What a plain-terminal doctor shows for these choices: config.env's limits, Leeway's defaults for the rest. */
export function shellLimits(c) {
  const f = configEnvFile(c);
  return Object.fromEntries(KEYS.map(([k, env]) => [k, f[env] != null ? Number(f[env]) : DEFAULT_LIMITS[k]]));
}

/**
 * -> [{id, title, status: 'ok'|'warn'|'unknown', say}] for the profile and the limits. 'warn' when doctor shows other
 * settings than the ones chosen here (a different run of setup, or answers that differed from the plan).
 */
export function planMatch(doc, c) {
  const out = [];
  const tp = rowsOf(doc, 'tool profile')[0];
  if (!tp) out.push({ id: 'profile', title: 'Profile', status: 'unknown', say: 'Doctor did not print the tool profile.' });
  else {
    const seen = /^([a-z]+)/.exec(tp.detail)?.[1] ?? '';
    const want = profileById(c.profile);
    out.push(seen === c.profile
      ? { id: 'profile', title: 'Profile', status: 'ok', say: `${want.title}, as you chose.` }
      : { id: 'profile', title: 'Profile', status: 'warn', say: `Doctor sees ${seen || 'another profile'}, you chose ${c.profile}. Run setup again and answer ${c.profile}.` });
  }
  const pl = rowsOf(doc, 'policy limits')[0];
  const L = pl ? limitsOf(pl.detail) : null;
  if (!L || L.daily == null) out.push({ id: 'limits', title: 'Limits', status: 'unknown', say: 'Doctor did not print the policy limits.' });
  else {
    const chosen = { daily: c.daily, perTx: c.perTx, hard: c.hard };
    if (same(L, chosen)) out.push({ id: 'limits', title: 'Limits', status: 'ok', say: `${line(L)}, as you chose.` });
    else if (same(L, shellLimits(c))) out.push({ id: 'limits', title: 'Limits', status: 'ok', say: `${line(L)}: a doctor run in a plain terminal reads config.env, which keeps only limits at or below the defaults. Your client starts Leeway with ${line(chosen)}.` });
    else out.push({ id: 'limits', title: 'Limits', status: 'warn', say: `Doctor sees ${line(L)}; you chose ${line(chosen)}. Run setup again with the answers in step 4.` });
  }
  return out;
}
