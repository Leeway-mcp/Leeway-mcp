// The pull request comment (and job summary): one verdict, then per policy file what the change does to spending, the
// `policy check` and `policy test` results and, with a ledger, the replay before and after. Everything that comes from
// the repository (paths, rule names, hosts, case names, CLI output) is escaped: no mention pings, no HTML, no markdown
// that breaks out of its table cell or code block.

export const MAX_COMMENT = 60000; // GitHub refuses comments above 65536 characters
const MAX_FINDINGS = 60;
const MAX_OUTPUT = 6000;

const html = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/@/g, '&#64;').replace(/\|/g, '&#124;');
/** Inline code for an untrusted value. */
export const code = (s) => `<code>${html(s)}</code>`;
/** Plain text for an untrusted value: HTML and markdown punctuation escaped, mentions defused. */
// markdown punctuation first, then HTML: the entities html() writes (&#124;, &#64;) must stay intact
export const text = (s) => html(String(s).replace(/([\\`*_[\]#~])/g, '\\$1').replace(/\r?\n/g, ' '));
/** A block of CLI output: a tilde fence the content cannot close. */
const block = (s) => {
  let t = String(s).replace(/~{3,}/g, (m) => '-'.repeat(m.length));
  if (t.length > MAX_OUTPUT) t = `${t.slice(0, MAX_OUTPUT)}\n… (${t.length - MAX_OUTPUT} more characters in the job log)`;
  return `~~~~text\n${t}\n~~~~`;
};
const short = (sha) => (sha ? String(sha).slice(0, 12) : '-');
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const signed = (n) => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0');

const VERDICT = {
  'no-change': 'no policy file changed',
  pass: 'passed',
  approved: 'passed, the loosening is approved',
  blocked: 'blocked, this change loosens spending',
  failed: 'failed',
};

/** The markdown of the comment for one run. */
export function renderComment(r) {
  const out = [r.marker, `### Leeway policy check: ${VERDICT[r.result] ?? r.result}`, ''];
  const loosening = r.policies.filter((p) => p.diff?.loosens);
  if (r.result === 'blocked') out.push(`${plural(loosening.length, 'policy file')} ${loosening.length === 1 ? 'loosens' : 'loosen'} spending (below). Once a reviewer accepts it, add the ${code(r.label)} label: the check runs again and passes.`, '');
  if (r.result === 'approved') out.push(`The change loosens spending and carries the ${code(r.label)} label.`, '');
  if (r.result === 'failed') out.push(`${r.failures.map(text).join('; ')}.`, '');
  if (r.result === 'no-change') out.push('No policy file this check watches was changed, and no case file or ledger of one.', '');
  if (r.policies.length) {
    out.push('| Policy file | Change | `policy check` | `policy test` | Loosening changes | Tightening changes |', '|---|---|---|---|---|---|');
    for (const p of r.policies) {
      const c = p.diff?.counts ?? { loosen: 0, review: 0, tighten: 0 };
      out.push(`| ${code(p.path)} | ${p.status} | ${checkCell(p)} | ${testCell(p)} | ${c.loosen + c.review} | ${c.tighten} |`);
    }
    out.push('');
  }
  for (const p of r.policies) out.push(...policySection(p, r), '');
  for (const n of r.notes ?? []) out.push(`> ${text(n)}`, '');
  out.push('---', `<sub>leeway-mcp ${text(r.leewayVersion ?? '?')} · base ${code(short(r.baseSha))} → head ${code(short(r.headSha))}${r.worktree ? ' + working tree' : ''} · loosening label ${code(r.label)} · rules are compared in the canonical form of <code>policy check</code>, so a reformat, reorder or respelt host is not a change · this comment is updated on every run</sub>`);
  let body = out.join('\n');
  if (body.length > MAX_COMMENT) body = `${body.slice(0, MAX_COMMENT - 200)}\n\n… the comment was cut at ${MAX_COMMENT} characters; the full report is in the job summary.`;
  return body;
}

function checkCell(p) {
  if (p.status === 'deleted') return 'file deleted';
  if (!p.head?.ok) return '**invalid**';
  return `valid · v${p.head.doc.version} · ${plural(p.head.doc.rules.length, 'rule')}${p.head.warnings.length ? ` · ${plural(p.head.warnings.length, 'warning')}` : ''}`;
}
function testCell(p) {
  if (p.status === 'deleted') return '-';
  if (!p.tests.length) return p.testsNote ? 'no case files' : '-';
  const total = p.tests.reduce((s, t) => s + t.total, 0), passed = p.tests.reduce((s, t) => s + t.passed, 0);
  const bad = p.tests.filter((t) => t.status !== 0).length;
  return bad ? `**${plural(total - passed, 'case')} failed** of ${total}` : `${passed}/${total} passed`;
}

function policySection(p, r) {
  const out = [`#### ${code(p.path)}`];
  const meta = [];
  if (p.base?.sha256 || p.head?.sha256) meta.push(`sha256 ${code(short(p.base?.sha256) || 'none')} → ${code(short(p.head?.sha256) || 'none')}`);
  if (p.diff) meta.push(`${p.diff.rules.base} → ${p.diff.rules.head} rules`);
  if (meta.length) out.push(meta.join(' · '), '');
  if (p.head && !p.head.ok) out.push('**`policy check` failed:**', block(p.head.errors.join('\n')), '');
  if (p.head?.warnings?.length) out.push('<details><summary><code>policy check</code> warnings</summary>', '', block(p.head.warnings.join('\n')), '', '</details>', '');
  if (p.diff) {
    const groups = [
      ['loosen', '**Loosens spending**'],
      ['review', `**Direction depends on the actions** (gated like a loosening)`],
      ['tighten', '**Tightens spending**'],
      ['info', '**No effect on decisions**'],
    ];
    let any = false;
    for (const [kind, title] of groups) {
      const fs = p.diff.findings.filter((f) => f.kind === kind);
      if (!fs.length) continue;
      any = true;
      out.push(title);
      for (const f of fs.slice(0, MAX_FINDINGS)) out.push(`- ${f.rule ? `${code(f.rule)}: ` : ''}${text(f.text)}`);
      if (fs.length > MAX_FINDINGS) out.push(`- … and ${fs.length - MAX_FINDINGS} more`);
      out.push('');
    }
    if (!any && p.head?.ok) out.push(p.diff.changed ? 'The canonical form changed without a change to any rule.' : 'The rules are unchanged in canonical form (formatting, order of keys or respelt hosts only).', '');
  }
  for (const t of p.tests) {
    if (t.status === 0) continue;
    out.push(`<details open><summary><code>policy test ${html(t.dir)}</code>: ${t.failed} mismatch(es), ${t.invalid} invalid</summary>`, '', block(t.output), '', '</details>', '');
  }
  if (p.testsNote) out.push(`<sub>${text(p.testsNote)}</sub>`, '');
  if (p.replay) out.push(...replaySection(p.replay));
  return out;
}

function replaySection(x) {
  if (x.error) return [`**Replay** of ${code(x.ledger)} could not run:`, block(x.error), ''];
  const b = x.base, h = x.head;
  const out = [`**Replay** of ${code(x.ledger)}: ${plural(h.entries, 'spend')}, $${h.usd.toFixed(2)}, each re-evaluated as if the environment policy allowed it${x.chainOk ? '' : ' (the hash chain does not verify; fine for a sample, replayed as read)'}`, ''];
  out.push('| | before | after | change |', '|---|---|---|---|');
  for (const [k, label] of [['allow', 'would allow'], ['needs_approval', 'would park for approval'], ['deny', 'would deny']]) out.push(`| ${label} | ${b[k]} | ${h[k]} | ${signed(h[k] - b[k])} |`);
  out.push('');
  out.push(`${plural(x.looser, 'spend')} would be decided more loosely, ${x.stricter} more strictly.`, '');
  if (x.examples.length) {
    out.push('<details><summary>Spends decided differently</summary>', '', '| # | time (UTC) | USD | counterparty | type | before → after |', '|---|---|---|---|---|---|');
    for (const e of x.examples) out.push(`| ${e.seq} | ${text(String(e.at ?? '').slice(0, 16).replace('T', ' '))} | $${Number(e.valueUsd).toFixed(2)} | ${code(e.counterparty || '-')} | ${text(e.type ?? '?')} | ${e.before} → ${e.after} |`);
    if (x.more) out.push(`| … | ${x.more} more | | | | |`);
    out.push('', '</details>', '');
  }
  return out;
}
