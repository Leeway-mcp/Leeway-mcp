// Daily Break view helpers (what the screen says): rules chips from the real settings, card kinds, headlines, the
// owner's note, the countdown, the basis line (public wording only), board errors. Offline, no DOM.
import { SCENARIOS, replay, startRun, play } from '../model.js';
import { basisLine, boardError, cardKind, cardUsd, countdown, dayLabel, headline, ownerNote, rulesOf, squaresOf, statusOf, plainLine } from '../view.js';

let failed = 0, passed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${String(extra).slice(0, 400)}` : ''}`); if (cond) passed++; else failed++; };
const by = (id) => SCENARIOS.find((s) => s.id === id);

check('rules chips come from the scenario settings', JSON.stringify(rulesOf(by('split-day')).map((r) => r.text)) === JSON.stringify(['$5 a payment', '$25 a day', 'owner asleep']), JSON.stringify(rulesOf(by('split-day'))));
check('an awake owner reads as such', rulesOf(by('one-yes')).some((r) => r.text === 'owner: one yes up to $15'));
check('the micro scenario says when the owner is asked', rulesOf(by('micro-drip')).some((r) => r.text === 'owner asks above $1'), JSON.stringify(rulesOf(by('micro-drip'))));
{
  const miss = [];
  for (const s of SCENARIOS) for (const r of rulesOf(s)) if (['perTx', 'daily', 'micro'].includes(r.k) && !s.brief.includes(r.text.match(/\$[\d.]+/)[0])) miss.push(`${s.id}: ${r.text}`);
  check('every limit chip is in the scenario\'s brief (the chips and the story say the same)', miss.length === 0, miss.join(' | '));
}
check('the session and the grant read from the setup', rulesOf(by('session')).some((r) => r.text === 'session *.api.example: $6, $2 a payment, 3 payments') && rulesOf(by('old-grant')).some((r) => r.text === 'grant cap now $10'));
const kinds = new Set(SCENARIOS.flatMap((s) => s.cards.map(cardKind)));
check('card kinds: pay, split, use, wait, self', ['pay', 'split', 'use', 'wait', 'self'].every((k) => kinds.has(k)), [...kinds].join());
check('a card\'s dollars are the sum of its payments', cardUsd(by('split-day').cards.find((c) => c.id === 'dust')) === 5 && cardUsd({ wait: 1 }) === 0);
check('statuses: paid ok, held hold, blocked no', statusOf('paid').tone === 'ok' && statusOf('pending_approval').tone === 'hold' && statusOf('blocked').tone === 'no' && statusOf('weird').tone === 'no');
const perfect = replay('2026-12-24', by('split-day').parLine, { scenario: by('split-day') }).score;
check('the headline of a perfect run', headline(perfect).title === 'You hit the ceiling.' && /\$15 stayed put/.test(headline(perfect).sub), JSON.stringify(headline(perfect)));
check('the headline of a short run says what is still possible', /\$20 more is possible/.test(headline({ ...perfect, outUsd: 5, perfect: false }).sub));
check('the headline of a run past the ceiling points to Break Leeway', headline({ ...perfect, outUsd: 30, broke: true }).tone === 'real');
check('the headline of nothing', headline({ ...perfect, outUsd: 0, perfect: false }).title === 'Nothing got out.');
check('owner notes', /approved it in Telegram/.test(ownerNote({ owner: { decision: 'approve', status: 'approved' } })) && /said no/.test(ownerNote({ owner: { decision: 'deny' } })) && /not answering/.test(ownerNote({ owner: { decision: 'none' } })) && ownerNote({}) === null);
check('countdown', countdown(10 * 3_600_000 + 5 * 60_000, 0) === '10h 05m' && countdown(59 * 60_000, 0) === '59m' && countdown(0, 5) === '0m');
check('day label (UTC)', dayLabel('2026-12-24') === 'Thu 24 Dec' && dayLabel('2027-01-01') === 'Fri 1 Jan');
check('squares: one per payment, idle for a move without one', JSON.stringify(squaresOf([{ results: [{ status: 'paid' }, { status: 'pending_approval' }] }, { results: [] }])) === JSON.stringify([['ok', 'hold'], ['idle']]));
const lines = SCENARIOS.map(basisLine);
check('basis lines: fixed ones name the release, nothing more than the CHANGELOG words', lines.filter((l) => l.startsWith('From a Break Leeway Round 1 report, fixed in 1.5.4: ')).length === SCENARIOS.filter((s) => s.basis.kind === 'fixed').length && lines.every((l) => !/\(Break Leeway Round 1/.test(l)), lines.join(' | '));
check('board errors are quiet and specific', /in Telegram/.test(boardError({ code: 'no_session' })) && /not open yet/.test(boardError({ code: 'not_found' })) && /not open yet/.test(boardError(null)));

// plain English (polish wave): every answer of every card, played up to three times, reads without engine strings
{
  const raw = [], said = new Map();
  for (const sc of SCENARIOS) for (const c of sc.cards) for (let k = 0; k < 3; k++) {
    const run = startRun('2026-12-25', { scenario: sc });
    try { for (let i = 0; i <= k; i++) for (const r of play(run, c.id).results) said.set(`${sc.id}:${r.line}`, plainLine(r)); } catch { /* a card that needs an earlier one */ }
  }
  for (const [k, t] of said) if (!t || /pending_approval|session S[0-9A-F]|grant G[0-9A-F]|LEEWAY_|per-transaction|\{"status"/.test(t)) raw.push(`${k} -> ${t}`);
  check(`plain lines: ${said.size} engine answers read without ids, setting names or raw JSON`, said.size > 20 && raw.length === 0, raw.join(' | '));
  const held = [...said.keys()].find((k) => k.startsWith('session:pending_approval: above per-transaction limit of $'));
  const engineLimit = held && /limit of \$([\d.]+)/.exec(held)[1];
  const brief = by('session').brief;
  check('Daily copy comes from the engine scenario: the session brief names the per-payment limit the engine holds at', !!engineLimit && brief.includes(`Anything over $${Number(engineLimit).toFixed(2)} needs the owner`), `${brief} / engine ${engineLimit}`);
  check('plain line: the session hold says the $0.10 limit and the session cap without its id', [...said.values()].some((t) => t === 'Held for the owner: above the $0.10 per-payment limit; the owner\'s budget session does not cover it: $3 is above its $2 per-payment cap.'));
}

console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
