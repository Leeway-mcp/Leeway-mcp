// Setup: protect your agent in 2 minutes (screen.js). The wizard, its model and the QR encoder load when the screen
// first opens, not with the app.
export const meta = { id: 'setup', title: 'Setup', icon: 'spark', order: 5, needs: [], parent: 'more', kicker: 'Setup' };

export async function mount(root, ctx) {
  const m = await import('./screen.js');
  return m.mount(root, ctx);
}
