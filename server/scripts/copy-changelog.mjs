// prepack: ships the repository CHANGELOG.md inside the npm package (server/CHANGELOG.md, git-ignored), the LICENSE and
// the example policies (server/examples/policies, git-ignored).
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

// the example policy files and their test cases (docs/POLICY.md), so `leeway-mcp policy test` works from an install too
const ex = path.join(server, '..', 'examples', 'policies');
if (!fs.existsSync(ex)) { console.error(`copy-changelog: ${ex} not found`); process.exit(1); }
fs.rmSync(path.join(server, 'examples'), { recursive: true, force: true });
fs.cpSync(ex, path.join(server, 'examples', 'policies'), { recursive: true });
console.error('copied examples/policies into the package');
