// prepack: ships the repository CHANGELOG.md inside the npm package (server/CHANGELOG.md, git-ignored).
// Fails the pack when the changelog is missing, so a release never goes out without it.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const server = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(server, '..', 'CHANGELOG.md');
if (!fs.existsSync(src)) { console.error(`copy-changelog: ${src} not found`); process.exit(1); }
fs.copyFileSync(src, path.join(server, 'CHANGELOG.md'));
console.error('copied CHANGELOG.md into the package'); // stderr: keeps `npm pack --json` output clean

// MIT requires the licence text to ship with the package.
const lic = path.join(server, '..', 'LICENSE');
if (!fs.existsSync(lic)) { console.error(`copy-changelog: ${lic} not found`); process.exit(1); }
fs.copyFileSync(lic, path.join(server, 'LICENSE'));
console.error('copied LICENSE into the package');
