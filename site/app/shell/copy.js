// Shared English copy for the shell and its states. A screen can export its own `copy` table; ctx.t() reads that first.
// Truth rules (CONTRACT.md): no figures here, no "partner", no price or yield talk.
export const COPY = Object.freeze({
  'app.name': 'Leeway',
  'nav.back': 'Back',
  'nav.tabs': 'Sections',
  'nav.unknown': 'That page is not in the app. Here is Home.',
  'state.loading': 'Loading',
  'state.coming': 'Coming',
  'state.retry': 'Try again',
  'state.error.title': 'This screen did not open',
  'state.error.body': 'Something went wrong on our side. Try again, or open another tab.',
  'state.offline.title': 'No connection',
  'state.offline.body': 'Leeway could not reach leeway.icu. Check your connection and try again.',
  'gate.telegram.title': 'Open it in Telegram',
  'gate.telegram.body': 'This screen uses your Telegram account to sign you in. Open the Leeway app from @LeewayProBot.',
  'gate.telegram.cta': 'Open @LeewayProBot',
  'gate.auth.title': 'Signing you in',
  'gate.auth.failed.title': 'Sign-in did not work',
  'gate.auth.failed.body': 'Telegram did not confirm this session. Close the app and open it again from @LeewayProBot.',
  'toast.copied': 'Copied',
});

export const BOT_URL = 'https://t.me/LeewayProBot';
