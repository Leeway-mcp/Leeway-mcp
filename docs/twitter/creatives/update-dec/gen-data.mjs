// Builds update-data.js from a burns.json snapshot (community/burns/snapshot.mjs --out <file>).
// Usage: node gen-data.mjs <burns.json>
import fs from 'node:fs';
const j = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const W = 10n ** 18n, b = BigInt(j.burned), sup = BigInt(j.totalSupply);
const whole = b / W, frac = Number((b % W) / 10n ** 15n);
const pct = Number((b * 10000n) / sup) / 100;
const data = { whole: whole.toString(), frac, pct, count: j.count, updatedAt: j.updatedAt, headBlock: j.headBlock,
  amounts: j.burns.map((x) => Number(BigInt(x.amount) / W)) };
fs.writeFileSync(new URL('./update-data.js', import.meta.url), 'window.BURN = ' + JSON.stringify(data) + ';\n');
console.log(data);
