// Setup wizard flow, pure: the steps, the fields each one owns, the stored choices read back, and the limits in words.
import * as M from './model.js';

export const STEPS = Object.freeze([
  { id: 'client', label: 'Client', title: 'Where does your agent run?' },
  { id: 'profile', label: 'Profile', title: 'What may it do?' },
  { id: 'limits', label: 'Limits', title: 'How much, without you?' },
  { id: 'install', label: 'Install', title: 'One command, in your terminal.' },
  { id: 'verify', label: 'Verify', title: 'Check that it worked.' },
  // review 18ba F10: the wizard ends on the phone: pair it as the Owner Console
  { id: 'phone', label: 'Phone', title: 'Then pair this phone.' },
].map(Object.freeze));
// the fields each step owns: Next is refused while one of them has a problem
export const STEP_FIELDS = [['client'], ['profile', 'chains'], ['daily', 'perTx', 'hard', 'chatId', 'merchants', 'budget', 'perPayment', 'maxPayments', 'hours'], ['pubkey'], [], []];

/** Stored choices, checked field by field against the defaults (a stale or edited store cannot inject anything). */
export function restore(v, base = M.defaults()) {
  const out = { ...base };
  if (!v || typeof v !== 'object') return out;
  for (const k of Object.keys(base)) {
    const x = v[k], d = base[k];
    if (Array.isArray(d)) { if (Array.isArray(x)) out[k] = [...new Set(x.filter((s) => M.MAINNETS.includes(s)))]; }
    else if (typeof d === 'boolean') { if (typeof x === 'boolean') out[k] = x; }
    else if (typeof x === 'string' || (typeof x === 'number' && Number.isFinite(x))) out[k] = typeof x === 'string' ? x.slice(0, 2000) : x;
  }
  if (!M.clientById(out.client)) out.client = base.client;
  if (!M.profileById(out.profile)) out.profile = base.profile;
  if (!M.PLATFORMS.some(([p]) => p === out.platform)) out.platform = base.platform;
  if (out.network !== 'mainnet') out.network = 'testnet';
  return out;
}
/** Dollars for reading: $50, $0.50 (the terminal answers stay plain numbers, model.js num()). */
export const usd = (x) => { const n = Number(x); return Number.isFinite(n) ? `$${Number.isInteger(n) ? n : n.toFixed(2)}` : '$?'; };
const money = usd;
/** The limits in plain words. */
export function limitsSay(c) {
  return [
    `Up to ${money(c.daily)} a day passes without you.`,
    `A single spend above ${money(c.perTx)} waits for your approval.`,
    `Above ${money(c.hard)}, Leeway refuses it, even with your approval.`,
  ];
}
export const presetOf = (c) => M.LIMIT_PRESETS.find((p) => Number(c.daily) === p.daily && Number(c.perTx) === p.perTx && Number(c.hard) === p.hard)?.id ?? 'custom';
