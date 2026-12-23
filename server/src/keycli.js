// `leeway-mcp key ...`: the agent key in the OS keystore (keystore.js, docs/KEYSTORE.md). Loaded only by that command.
//
//   key status [--json]                               where the agent key comes from; the keystore entry (address,
//                                                     read back and checked); a plain key file still on disk
//   key import --from-file <path> [--delete-source]   puts the key of a key file (Leeway's agent-key.json, or a file
//                                                     holding only the hex key) in the OS keystore, reads it back and
//                                                     compares; --delete-source then overwrites and deletes the file
//   key export --to-file <path>                       owner only: writes the key in plain text to a new file (to move it
//                                                     to another machine or user); owner passphrase, or without an
//                                                     owner key the opt-out and a typed confirmation, in a terminal
//   key remove                                        owner only, the same way: deletes the keystore entry
//
// Nothing here prints the key, puts it in an argument or the environment, or logs it.
import fs from 'node:fs';
import path from 'node:path';
import {
  createKeystore, keystoreStatus, storeKeystoreKey, readKeystoreKey, removeKeystoreKey, keyFromFileBytes, wipeFile,
  readMeta, metaFileFor, KEYSTORE_ENV, KEYSTORE_DOCS, ownerOnlyAcl,
} from './keystore.js';

export const KEY_USAGE = 'key status [--json] | key import --from-file <path> [--delete-source] | key export --to-file <path> | key remove';
const MAX_KEY_FILE = 64 * 1024;
const keyUsage = () => `usage: leeway-mcp ${KEY_USAGE.split(' | ').join('\n       leeway-mcp ')}`;
const usageError = (msg) => Object.assign(new Error(msg), { usage: true });

/**
 * @param {string[]} args  what follows `key`
 * @param {{keyFile: string, keyStore: {mode: string}, env?: object, ks?: object, confirm: (what: string, word: string) => Promise<void>, out?: Function, err?: Function, platform?: string}} o
 *   confirm: the owner check (index.js: the owner passphrase, or the opt-out and a typed word, from a terminal); it
 *   throws when the owner did not confirm
 * @returns {Promise<number>} the exit code
 */
export async function runKeyCli(args, o) {
  const { keyFile, keyStore, env = process.env, confirm } = o;
  const out = o.out ?? ((s) => console.log(s));
  const err = o.err ?? ((s) => console.error(s));
  const ks = o.ks ?? createKeystore({ env });
  const sub = args[0] ?? 'status';
  const opt = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 && args[i + 1] && !args[i + 1].startsWith('--') ? args[i + 1] : null; };
  const flag = (name) => args.includes(`--${name}`);
  try {
    if (sub === 'status') return status({ keyFile, keyStore, env, ks, json: flag('json'), out });
    if (sub === 'import') return importKey({ keyFile, keyStore, ks, from: opt('from-file'), del: flag('delete-source'), out, err });
    if (sub === 'export') return await exportKey({ keyFile, ks, to: opt('to-file'), confirm, out, err, platform: o.platform ?? process.platform, acl: o.acl ?? ownerOnlyAcl });
    if (sub === 'remove') return await removeKey({ keyFile, ks, confirm, out, err });
    err(`unknown key command "${String(sub).replace(/[^\x20-\x7e]/g, '?').slice(0, 40)}"\n${keyUsage()}`);
    return 2;
  } catch (e) {
    // a missing argument is a usage error (exit 2, docs/EXIT_CODES.md); a refusal or a failure is 1
    err(`key ${sub}: ${e.message}${e.usage ? `\n${keyUsage()}` : ''}`);
    return e.usage ? 2 : 1;
  }
}

function status({ keyFile, keyStore, env, ks, json, out }) {
  const s = keystoreStatus({ keyFile, ks });
  const envKey = Boolean(String(env.LEEWAY_AGENT_KEY ?? '').trim());
  const source = keyStore.mode === 'os' ? 'os' : envKey ? 'env' : s.plainKeyFile ? 'file' : 'none';
  const problems = [];
  if (keyStore.mode === 'os' && !s.available.ok) problems.push(`the OS keystore cannot be reached: ${s.available.why}`);
  if (keyStore.mode === 'os' && !s.entry) problems.push('no agent key in the OS keystore for this folder: run `leeway-mcp key import --from-file <key file>` or `leeway-mcp init-wallet`');
  if (s.entry && !s.entry.ok) problems.push(s.entry.error);
  const notes = [];
  if (s.plainKeyFile && (keyStore.mode === 'os' || s.entry?.ok)) notes.push(`a plain key file is still on disk: ${s.plainKeyFile}. Once the keystore entry checks out, delete it (or import again with --delete-source)`);
  if (keyStore.mode !== 'os' && (envKey || s.plainKeyFile) && s.available.ok) notes.push(`the agent key is in plain text (${envKey ? 'LEEWAY_AGENT_KEY' : s.plainKeyFile}): move it into the OS keystore with \`leeway-mcp key import --from-file <key file> --delete-source\`, then set ${KEYSTORE_ENV}=os in the MCP client config env (${KEYSTORE_DOCS})`);
  if (keyStore.mode !== 'os' && s.entry?.ok) notes.push(`the OS keystore holds an agent key, but Leeway reads it only with ${KEYSTORE_ENV}=os: set it in the MCP client config env`);
  if (json) {
    out(JSON.stringify({ setting: keyStore.mode, source, keystore: { backend: s.backend, label: s.label, available: s.available.ok, why: s.available.why ?? null }, entry: s.entry, referenceFile: s.metaFile, plainKeyFile: s.plainKeyFile, leewayAgentKeyEnv: envKey, problems, notes }, null, 2));
  } else {
    out(`agent key source   ${source === 'os' ? `OS keystore (${KEYSTORE_ENV}=os)` : source === 'env' ? 'LEEWAY_AGENT_KEY (plain text in the environment)' : source === 'file' ? `key file ${s.plainKeyFile} (plain text)` : 'none yet'}`);
    out(`OS keystore        ${s.label}${s.available.ok ? '' : ` · not available: ${s.available.why}`}`);
    out(`keystore entry     ${s.entry ? (s.entry.ok ? `${s.entry.address}${s.entry.verified ? ' · read back, address matches' : ''}` : `problem: ${s.entry.error}`) : 'none'} · reference ${s.metaFile}`);
    for (const p of problems.filter((x) => x !== s.entry?.error)) out(`problem            ${p}`);
    if (s.entry?.backend === 'dpapi') out(`note               on Windows ${s.metaFile} holds the key itself, encrypted for your Windows user (read-only): deleting it deletes the key; \`leeway-mcp key remove\` is the way to take it away`);
    for (const n of notes) out(`note               ${n}`);
  }
  return problems.length && keyStore.mode === 'os' ? 1 : 0;
}

function importKey({ keyFile, keyStore, ks, from, del, out, err }) {
  if (!from) throw usageError(`--from-file <path> is required (Leeway's own key file is ${keyFile})`);
  const src = path.resolve(from);
  let st;
  try { st = fs.lstatSync(src); } catch (e) { throw new Error(`${src}: ${e.code === 'ENOENT' ? 'no such file' : e.code || e.message}`); }
  if (st.isSymbolicLink()) throw new Error(`${src} is a symbolic link: name the file itself`);
  if (!st.isFile()) throw new Error(`${src} is not a regular file`);
  if (st.size > MAX_KEY_FILE) throw new Error(`${src} is larger than ${MAX_KEY_FILE / 1024} KB: not a key file`);
  const bytes = fs.readFileSync(src);
  let key;
  try { key = keyFromFileBytes(bytes); } finally { bytes.fill(0); }
  if (!key) throw new Error(`${src} does not hold a key Leeway can read: Leeway's agent-key.json ({"privateKey": "0x…"}) or a file with only the 64-hex key`);
  let r;
  try { r = storeKeystoreKey({ key, keyFile, ks }); } finally { key.fill(0); }
  out(`${r.already ? 'Already in' : 'Stored in'} the OS keystore: ${r.label}`);
  out(`  address    ${r.address}  (read back and compared)`);
  out(r.backend === 'dpapi'
    ? `  reference  ${r.metaFile}  (read-only: it IS the key, encrypted for your Windows user; deleting it deletes the key, so back the key up with \`leeway-mcp key export\` before the wallet holds funds)`
    : `  reference  ${r.metaFile}  (where the key is; no secret in it)`);
  if (del) {
    wipeFile(src);
    out(`  source     ${src} overwritten with zeros and deleted`);
  } else err(`warning: ${src} still holds the key in plain text. Delete it once \`leeway-mcp key status\` checks out, or run this again with --delete-source`);
  if (keyStore.mode !== 'os') out(`\nNext: set ${KEYSTORE_ENV}=os in the MCP client config env (and remove LEEWAY_AGENT_KEY if it is there), then restart the client. Until then Leeway keeps reading the plain key file or LEEWAY_AGENT_KEY.`);
  out('A key that sat in plain text may have been copied (backups, sync, an agent with file access): for real funds, consider moving them to a new key made with `leeway-mcp init-wallet` while ' + `${KEYSTORE_ENV}=os is set (${KEYSTORE_DOCS}).`);
  return 0;
}

async function exportKey({ keyFile, ks, to, confirm, out, err, platform, acl }) {
  if (!to) throw usageError('--to-file <path> is required (a new file: an existing one is never overwritten)');
  const dst = path.resolve(to);
  if (fs.existsSync(dst)) throw new Error(`${dst} exists: name a new file`);
  const meta = readMeta(metaFileFor(keyFile));
  if (!meta) throw new Error('no agent key in the OS keystore for this folder');
  err(`Export the agent key of ${meta.address} in PLAIN TEXT to ${dst}. Anyone who can read that file can spend from the wallet.`);
  await confirm('export the agent key in plain text', 'EXPORT');
  const r = readKeystoreKey({ keyFile, ks });
  if (!r) throw new Error('no agent key in the OS keystore for this folder');
  const doc = Buffer.from(`${JSON.stringify({ privateKey: r.hex, address: r.address, exportedAt: new Date().toISOString(), note: 'Leeway agent key exported from the OS keystore: plain text. Import it with `leeway-mcp key import --from-file <this file> --delete-source`, then delete this file.' }, null, 2)}\n`);
  // the file is created empty (wx: never over an existing one), made readable by this user only, and only then gets the key.
  // On Windows the mode is ignored and the file would inherit the folder's ACL: an owner-only ACL first (F, hands-on review
  // 1.9.0); when that cannot be set the empty file is removed and nothing is written
  let fd;
  try {
    fd = fs.openSync(dst, 'wx', 0o600);
    if (platform === 'win32') {
      const a = acl(dst);
      if (!a.ok) throw new Error(`${dst} could not be made readable by your Windows user only (${a.why}): the key was not written, and the empty file is removed`);
    }
    fs.writeSync(fd, doc);
    fs.fsyncSync(fd);
  } catch (e) {
    if (fd != null) { try { fs.closeSync(fd); } catch { /* closed */ } fd = null; try { fs.rmSync(dst, { force: true }); } catch { /* gone */ } }
    throw e;
  } finally { if (fd != null) fs.closeSync(fd); doc.fill(0); }
  out(`Wrote the agent key of ${r.address} to ${dst} (plain text, readable by your OS user only: ${platform === 'win32' ? 'an owner-only ACL' : 'mode 0600'}).`);
  out('Move it where you need it, import it there, and delete this file.');
  return 0;
}

async function removeKey({ keyFile, ks, confirm, out, err }) {
  const meta = readMeta(metaFileFor(keyFile));
  if (!meta) { out('No agent key in the OS keystore for this folder: nothing to remove.'); return 0; }
  err(`Remove the agent key of ${meta.address} from the OS keystore. If that wallet holds funds and you have no export of the key, they are lost.`);
  await confirm('remove the agent key from the OS keystore', 'REMOVE');
  const a = removeKeystoreKey({ keyFile, ks });
  out(`Removed the agent key of ${a} from the OS keystore.`);
  return 0;
}
