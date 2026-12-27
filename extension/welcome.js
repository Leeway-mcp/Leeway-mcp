// Leeway Guard · welcome page, opened once on a fresh install (background.js onInstalled, reason "install"). Static: the
// only script work is the version line and the pin instructions for this browser. No network request, nothing stored.
const api = globalThis.browser ?? globalThis.chrome;
const $ = (id) => document.getElementById(id);

const version = (() => { try { return api.runtime.getManifest().version; } catch { return null; } })();
if (version) $('version').textContent = `v${version} · local · no account`;

// Firefox serves extension pages from moz-extension://; Chrome and Edge from chrome-extension:// and extension://
const scheme = (() => { try { return new URL(api.runtime.getURL('')).protocol; } catch { return location.protocol; } })();
if (scheme === 'moz-extension:') {
  $('pinHow').textContent = 'Click the Extensions button (the puzzle piece) in the toolbar, then the gear next to Leeway Guard, and choose Pin to Toolbar.';
}
