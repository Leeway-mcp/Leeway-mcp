// Wraps a screen of the first app (ui/home.js, ui/play.js, ui/burns.js, ui/about.js: mountX(el, { tg, go, toast }) ->
// { enter?, leave? }) as a shell screen module, without touching it. The game files stay owned by their own branch.
//   - tg: the screen's ctx.tg plus the names those screens use (isTelegram, firstName); the main button is Telegram's
//     only (those screens show their own in-page button when it is not native).
//   - go('home') is Back (the old Home is gone; Back returns to the tab the screen lives under); go(x) is ctx.nav(x).
//   - enter/leave run when the kept screen is shown/hidden.
//   - opts.sounds: { <haptic type>: <sound name> } plays ctx.sound for those haptics (haptic:false, the haptic itself still
//     fires as before). Haptics that follow a share play sparkle / error / tap in place of the mapped sound.
export function legacy(mountFn, opts = {}) {
  const sounds = opts.sounds || null;
  return function mount(root, ctx) {
    let sharing = false;
    const sfx = (k) => {
      const n = sounds && Object.prototype.hasOwnProperty.call(sounds, k) ? sounds[k] : null;
      if (!n || !ctx.sound) return;
      try { ctx.sound.play(sharing ? (k === 'success' ? 'sparkle' : k === 'error' ? 'error' : 'tap') : n, { haptic: false }); } catch { /* sound is optional */ }
    };
    const extra = sounds ? {
      haptic: (k) => { ctx.tg.haptic?.(k); sfx(k); },
      share: (...a) => {
        sharing = true;
        const done = () => { setTimeout(() => { sharing = false; }, 0); };
        return Promise.resolve(ctx.tg.share?.(...a)).then((r) => { done(); return r; }, (e) => { done(); throw e; });
      },
    } : {};
    const tg = Object.freeze({
      ...ctx.tg,
      ...extra,
      isTelegram: ctx.tg.inTelegram,
      firstName: ctx.tg.user?.firstName || '',
      mainButton: (o = {}) => (ctx.tg.inTelegram ? ctx.tg.mainButton(o) : { native: false }),
    });
    const go = (n) => { if (n === 'home') ctx.nav.back(); else ctx.nav(`#/${n}`); };
    const toast = (msg) => ctx.ui?.toast?.(msg);
    const c = mountFn(root, { tg, go, toast }) || {};
    return {
      show() { c.enter?.(); },
      hide() { c.leave?.(); },
      unmount() { c.leave?.(); root.replaceChildren(); },
    };
  };
}
