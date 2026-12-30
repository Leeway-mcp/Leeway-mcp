// Health: your doctor output, scored, with the fixes (screen.js). The parser and the scorecard load when the screen
// first opens, not with the app.
export const meta = { id: 'health', title: 'Health', icon: 'shield', order: 15, needs: [], parent: 'more', kicker: 'Health' };

export async function mount(root, ctx) {
  const m = await import('./screen.js');
  return m.mount(root, ctx);
}
