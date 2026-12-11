// Leeway feedback / ticket form. The "Feedback" link in every footer ([data-feedback]) opens it in
// a modal; site/feedback.html renders the same form inline (#feedbackPage).
// POST {apiBase}/tickets  {kind, message, page, rating?, contact?, website (honeypot), ts (send time)}
//   -> {id: "T-xxxxxx"}; 429 {error, scope: "network" | "global"} when rate-limited. If the API cannot be
//   reached the form says so and points to support@leeway.icu. Nothing here needs analytics consent: a
//   ticket is something the visitor chooses to send, and it carries only what they typed plus the page
//   they were on (its path, never the query string).
//   Sent without credentials (no cookie), as docs/OPS.md asks. Kinds, length (counted in characters, as
//   the service counts), contact rules and the security wording come from ops-rules.js, which a test keeps
//   equal to the service's own validation.
import { OPS, apiUrl } from './ops-config.js';
import { MESSAGE_MAX as MAX, MESSAGE_MIN as MIN, SECURITY_RESTRICTED, TICKET_KINDS, contactOk, messageLength, pagePath } from './ops-rules.js';

const LABELS = { bug: 'Bug', review: 'Review', error: 'Error on the site', question: 'Question', security: 'Security' };
const KINDS = TICKET_KINDS.map((k) => [k, LABELS[k] || k]);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
let seq = 0;

function currentPage() {
  if (location.pathname.endsWith('/feedback.html')) {
    const p = new URLSearchParams(location.search).get('page');
    if (p && /^\/[^\s]{0,200}$/.test(p)) return pagePath(p);
    try { const r = new URL(document.referrer); if (r.origin === location.origin && !r.pathname.endsWith('/feedback.html')) return pagePath(r.pathname); } catch { /* none */ }
  }
  return pagePath(location.pathname);
}

function formHtml(id, inline) {
  const kinds = KINDS.map(([v, t], i) => `<label class="lw-fb__kind"><input type="radio" name="kind" value="${v}"${i === 0 ? ' checked' : ''} /><span>${esc(t)}</span></label>`).join('');
  const stars = [1, 2, 3, 4, 5].map((n) => `<label class="lw-fb__star"><input type="radio" name="rating" value="${n}" /><span aria-hidden="true">★</span><b class="lw-sr">${n} of 5</b></label>`).join('');
  return `
  <form class="lw-fb" id="${id}" novalidate>
    <fieldset class="lw-fb__kinds">
      <legend>What is it about?</legend>
      <div class="lw-fb__kindrow">${kinds}</div>
    </fieldset>
    <div class="lw-fb__notice" id="${id}-sec" role="note" hidden>
      <b>Found a vulnerability? Please don't describe it here.</b>
      <p>Report it privately through a <a href="${OPS.advisoryUrl}" target="_blank" rel="noopener">GitHub private advisory</a> or by email to <a href="mailto:${OPS.securityEmail}?subject=SECURITY">${OPS.securityEmail}</a> (see the <a href="/break-leeway.html">bug bounty rules</a>). A Security ticket is ${SECURITY_RESTRICTED}, but this form is not a private reporting channel: use it only to tell us how to reach you or that you sent a report.</p>
    </div>
    <fieldset class="lw-fb__rating" id="${id}-rating" hidden>
      <legend>Rating <small>(optional)</small></legend>
      <div class="lw-fb__stars">${stars}<button type="button" class="lw-fb__clear" data-clear-rating>Clear</button></div>
    </fieldset>
    <div class="lw-fb__field">
      <label for="${id}-msg">Message</label>
      <textarea id="${id}-msg" name="message" rows="${inline ? 7 : 5}" maxlength="${MAX * 2}" required aria-describedby="${id}-msg-hint ${id}-msg-err"></textarea>
      <div class="lw-fb__meta"><small id="${id}-msg-hint">${MIN} to ${MAX} characters. No private keys or seed phrases, ever.</small><small class="lw-fb__count" aria-hidden="true"><span data-count>0</span> / ${MAX}</small></div>
      <p class="lw-fb__err" id="${id}-msg-err"></p>
    </div>
    <div class="lw-fb__grid">
      <div class="lw-fb__field">
        <label for="${id}-contact">Contact <small>(optional)</small></label>
        <input id="${id}-contact" name="contact" type="text" maxlength="254" autocomplete="email" inputmode="email" placeholder="email or @telegram" aria-describedby="${id}-contact-hint ${id}-contact-err" />
        <small id="${id}-contact-hint">Only if you want a reply.</small>
        <p class="lw-fb__err" id="${id}-contact-err"></p>
      </div>
      <div class="lw-fb__field">
        <label for="${id}-page">Page</label>
        <input id="${id}-page" name="page" type="text" readonly aria-describedby="${id}-page-hint" />
        <small id="${id}-page-hint">Filled in for you.</small>
      </div>
    </div>
    <div class="lw-fb__hp" aria-hidden="true"><label>Website <input name="website" type="text" tabindex="-1" autocomplete="off" /></label></div>
    <div class="lw-fb__status" role="status" aria-live="polite"></div>
    <div class="lw-fb__actions">
      <p class="lw-fb__fine">How tickets are stored and deleted: <a href="/privacy.html#tickets">privacy</a>.</p>
      <button type="submit" class="lw-btn lw-btn--gold lw-fb__send">Send</button>
    </div>
  </form>
  <div class="lw-fb__done" hidden tabindex="-1">
    <p class="lw-fb__done-t">Thanks, it's in.</p>
    <p>Your ticket number is <code data-ticket></code>. Mention it if you write to <a href="mailto:${OPS.supportEmail}">${OPS.supportEmail}</a>.</p>
    <p class="lw-fb__notice lw-fb__srvnotice" data-notice hidden></p>
    <button type="button" class="lw-btn lw-btn--ghost" data-again>Send another</button>
  </div>`;
}

function mount(container, { inline = false } = {}) {
  const id = `lwfb${++seq}`;
  container.innerHTML = formHtml(id, inline);
  const form = container.querySelector('form');
  const done = container.querySelector('.lw-fb__done');
  const status = form.querySelector('.lw-fb__status');
  const msg = form.querySelector('textarea');
  const contact = form.elements.contact;
  const send = form.querySelector('.lw-fb__send');
  let busy = false;

  const kind = () => form.querySelector('input[name="kind"]:checked')?.value || 'bug';
  const syncKind = () => {
    const k = kind();
    form.querySelector(`#${id}-sec`).hidden = k !== 'security';
    const rating = form.querySelector(`#${id}-rating`);
    rating.hidden = k !== 'review';
    if (k !== 'review') rating.querySelectorAll('input').forEach((r) => { r.checked = false; });
  };
  const setErr = (input, text) => {
    const err = form.querySelector(`#${input.id}-err`);
    err.textContent = text;
    input.setAttribute('aria-invalid', text ? 'true' : 'false');
  };
  const setStatus = (html, tone = '') => { status.className = `lw-fb__status${tone ? ` is-${tone}` : ''}`; status.innerHTML = html; };
  const reset = () => {
    form.reset();
    form.elements.page.value = currentPage();
    syncCount();
    setErr(msg, ''); setErr(contact, ''); setStatus('');
    syncKind();
  };

  form.addEventListener('change', (e) => { if (e.target.name === 'kind') syncKind(); });
  form.querySelector('[data-clear-rating]').addEventListener('click', () => form.querySelectorAll('input[name="rating"]').forEach((r) => { r.checked = false; }));
  // The counter counts characters the way the service does (an emoji is one, surrounding spaces do not count).
  const syncCount = () => {
    const n = messageLength(msg.value);
    const out = form.querySelector('[data-count]');
    out.textContent = String(n);
    out.parentElement.classList.toggle('is-over', n > MAX);
    return n;
  };
  msg.addEventListener('input', () => {
    const n = syncCount();
    if (msg.getAttribute('aria-invalid') === 'true' && n >= MIN && n <= MAX) setErr(msg, '');
  });
  contact.addEventListener('input', () => { if (contact.getAttribute('aria-invalid') === 'true') setErr(contact, ''); });
  done.querySelector('[data-again]').addEventListener('click', () => { done.hidden = true; form.hidden = false; reset(); msg.focus(); });

  const validate = () => {
    let first = null;
    const n = messageLength(msg.value);
    if (n < MIN) { setErr(msg, `Please write at least ${MIN} characters.`); first ||= msg; }
    else if (n > MAX) { setErr(msg, `Please keep it under ${MAX} characters.`); first ||= msg; }
    else setErr(msg, '');
    if (!contactOk(contact.value)) { setErr(contact, 'Use an email address or a Telegram handle like @name, or leave it empty.'); first ||= contact; }
    else setErr(contact, '');
    return first;
  };

  const fallback = (lead) => {
    const subject = encodeURIComponent(`Leeway ${kind()} (from the site form)`);
    const body = kind() === 'security' ? '' : encodeURIComponent(`${msg.value.trim().slice(0, 1500)}\n\nPage: ${form.elements.page.value}`);
    return `${lead} <a href="mailto:${OPS.supportEmail}?subject=${subject}${body ? `&body=${body}` : ''}">Email ${OPS.supportEmail}</a> instead.`;
  };

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (busy) return;
    const bad = validate();
    if (bad) { setStatus('Please fix the highlighted field.', 'err'); bad.focus(); return; }
    // ts: this device's clock when the ticket is sent (the service compares it with its own to spot bad clocks).
    const body = { kind: kind(), message: msg.value.trim(), page: form.elements.page.value || currentPage(), website: form.elements.website.value, ts: Date.now() };
    const r = form.querySelector('input[name="rating"]:checked');
    if (body.kind === 'review' && r) body.rating = Number(r.value);
    const c = contact.value.trim();
    if (c) body.contact = c;

    busy = true; send.setAttribute('aria-disabled', 'true'); send.textContent = 'Sending…'; // not .disabled: that would drop keyboard focus
    setStatus('Sending…');
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), OPS.requestTimeoutMs);
    try {
      const res = await fetch(apiUrl('tickets'), { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' }, body: JSON.stringify(body), signal: ctl.signal, credentials: 'omit' });
      let data = null;
      try { data = await res.json(); } catch { /* not JSON */ }
      if (res.status === 429) {
        const wait = Number(res.headers.get('Retry-After'));
        const when = Number.isFinite(wait) && wait > 0 ? (wait < 90 ? `in ${Math.ceil(wait)} seconds` : `in about ${Math.ceil(wait / 60)} minutes`) : 'in a few minutes';
        const lead = data && data.scope === 'global'
          ? 'We are receiving too many tickets from everyone right now (this is not about you).'
          : 'Too many tickets from your network right now.';
        setStatus(`${lead} Please try again ${when}, or <a href="mailto:${OPS.supportEmail}">email ${OPS.supportEmail}</a>.`, 'err');
        return;
      }
      if (res.ok && data && typeof data.id === 'string' && /^T-[A-Za-z0-9]{3,24}$/.test(data.id)) {
        done.querySelector('[data-ticket]').textContent = data.id;
        const note = done.querySelector('[data-notice]');
        note.textContent = typeof data.notice === 'string' ? data.notice.slice(0, 600) : '';
        note.hidden = !note.textContent;
        form.hidden = true; done.hidden = false; setStatus('');
        done.focus();
        return;
      }
      if (res.status === 400 || res.status === 413 || res.status === 422) {
        const why = data && typeof data.error === 'string' ? esc(data.error.slice(0, 300)) : "The server couldn't accept this ticket.";
        setStatus(`${why} ${fallback('Fix it and try again, or')}`, 'err');
        return;
      }
      setStatus(fallback("Couldn't send right now."), 'err');
    } catch {
      setStatus(fallback("Couldn't send: our ticket service is unreachable."), 'err');
    } finally {
      clearTimeout(timer);
      busy = false; send.removeAttribute('aria-disabled'); send.textContent = 'Send';
    }
  });

  reset();
  return { form, msg, reset };
}

// ---------- modal ----------
let modal = null;
let inst = null;
let opener = null;

function buildModal() {
  modal = document.createElement('div');
  modal.className = 'lw-modal';
  modal.hidden = true;
  modal.innerHTML = `
    <div class="lw-modal__backdrop" data-close></div>
    <div class="lw-modal__box" role="dialog" aria-modal="true" aria-labelledby="lwfbTitle">
      <div class="lw-modal__head">
        <p class="lw-modal__label">[ Feedback ]</p>
        <h2 class="lw-modal__title" id="lwfbTitle">Tell us what happened</h2>
        <button type="button" class="lw-modal__x" data-close aria-label="Close feedback">×</button>
      </div>
      <div class="lw-modal__content"></div>
    </div>`;
  document.body.appendChild(modal);
  inst = mount(modal.querySelector('.lw-modal__content'));
  modal.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) closeModal(); });
  // Escape and the focus trap listen on the document, so they work even if focus slipped out.
  document.addEventListener('focusin', (e) => {
    if (!modal.hidden && !modal.contains(e.target)) modal.querySelector('.lw-modal__x').focus();
  });
  document.addEventListener('keydown', (e) => {
    if (modal.hidden) return;
    if (e.key === 'Escape') { e.preventDefault(); closeModal(); return; }
    if (e.key !== 'Tab') return;
    const f = [...modal.querySelectorAll('a[href], button:not([disabled]), input:not([disabled]):not([tabindex="-1"]), textarea, select, [tabindex="0"]')].filter((n) => n.offsetParent !== null || n === document.activeElement);
    if (!f.length) return;
    const first = f[0], last = f[f.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });
}

export function openFeedback(trigger = null, preset = {}) {
  if (!modal) buildModal();
  opener = trigger || document.activeElement;
  if (preset.kind) { const r = inst.form.querySelector(`input[name="kind"][value="${preset.kind}"]`); if (r) { r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); } }
  inst.form.elements.page.value = currentPage();
  const sbw = window.innerWidth - document.documentElement.clientWidth;
  document.documentElement.style.setProperty('--lw-sbw', `${sbw}px`);
  document.documentElement.classList.add('lw-modal-open');
  modal.hidden = false;
  requestAnimationFrame(() => modal.classList.add('is-in'));
  const done = modal.querySelector('.lw-fb__done');
  (done.hidden ? inst.form.querySelector('input[name="kind"]:checked') : done).focus();
}

function closeModal() {
  if (!modal || modal.hidden) return;
  modal.classList.remove('is-in');
  modal.hidden = true;
  document.documentElement.classList.remove('lw-modal-open');
  if (opener && document.contains(opener)) opener.focus();
  opener = null;
}

function init() {
  const page = document.getElementById('feedbackPage');
  if (page) {
    const m = mount(page, { inline: true });
    const k = new URLSearchParams(location.search).get('kind');
    if (k && KINDS.some(([v]) => v === k)) { const r = m.form.querySelector(`input[value="${k}"]`); r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); }
  }
  document.addEventListener('click', (e) => {
    const t = e.target instanceof Element ? e.target.closest('[data-feedback]') : null;
    if (!t || e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    e.preventDefault();
    if (page) { page.scrollIntoView({ behavior: 'smooth', block: 'start' }); page.querySelector('textarea')?.focus({ preventScroll: true }); return; }
    openFeedback(t);
  });
}

window.leewayFeedback = { open: openFeedback };
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
else init();
