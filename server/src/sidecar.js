// `leeway-mcp doctor --sidecar` (1.14, docs/SIDECAR.md): is the bot's key behind Leeway? Run on the Docker host, it reads
// the running sidecar (deploy/sidecar: containers labelled io.leeway.sidecar.role = firewall | signer | bot) with
// `docker inspect` and `docker network inspect` and reports the lock in three parts:
//   key        the key volume is mounted by the signer only: no bot mounts it, no bot shares its host folder, the
//              firewall holds no key either; a bot environment that carries a private key of its own is named
//   network    every network a bot is on is `internal` (no route out), and the only other container on it is the
//              firewall: the bot reaches neither the signer nor the internet
//   isolation  the firewall and the signer run hardened (non-root, read-only root filesystem, every capability dropped,
//              not privileged, no Docker socket), and no bot has the Docker socket or the host's network
// plus the firewall's own state (running, healthy, its upstream is the signer service). These are what Docker says, not
// proof: whoever can use Docker on this host can change all of it, so the bot must never reach the Docker daemon
// (THREAT_MODEL L2 / L18). Every outside effect goes through `run` (test/sidecar.js passes recorded inspect output).
import { spawnSync } from 'node:child_process';

export const ROLE_LABEL = 'io.leeway.sidecar.role';
const PROJECT_LABEL = 'com.docker.compose.project';
const SERVICE_LABEL = 'com.docker.compose.service';
const SOCKETS = ['/var/run/docker.sock', '/run/docker.sock'];
// environment names and values that look like a private key or a seed (names only are ever printed)
const KEY_NAME = /(PRIVATE_?KEY|SECRET_?KEY|MNEMONIC|SEED_?PHRASE|^LEEWAY_AGENT_KEY$|WALLET_KEY|SIGNER_KEY)/i;
const KEY_VALUE = /^(0x)?[0-9a-fA-F]{64}$/;
const printable = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '?').slice(0, 200);

function defaultRun(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'] });
  return { status: r.error ? null : r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error ?? null };
}
const json = (r) => { try { return JSON.parse(r.stdout); } catch { return null; } };
const nameOf = (c) => printable(c.Config?.Labels?.[SERVICE_LABEL] || String(c.Name ?? '').replace(/^\//, '') || String(c.Id ?? '').slice(0, 12));
const roleOf = (c) => String(c.Config?.Labels?.[ROLE_LABEL] ?? '').trim().toLowerCase();
// "signer", or "signer (my-signer)" when the service has another name
const who = (c) => { const r = roleOf(c) || 'container', n = nameOf(c); return n === r ? r : `${r} (${n})`; };
const networksOf = (c) => Object.keys(c.NetworkSettings?.Networks ?? {});
const mountsOf = (c) => (Array.isArray(c.Mounts) ? c.Mounts : []);
const hasSocket = (c) => mountsOf(c).some((m) => SOCKETS.includes(String(m.Source ?? '')) || SOCKETS.includes(String(m.Destination ?? '')));
const rootUser = (c) => { const u = String(c.Config?.User ?? '').split(':')[0].trim(); return u === '' || u === '0' || u === 'root'; };
const capsDropped = (c) => (c.HostConfig?.CapDrop ?? []).some((x) => /^(CAP_)?ALL$/i.test(String(x))) && !(c.HostConfig?.CapAdd ?? []).length;
const noNewPrivs = (c) => (c.HostConfig?.SecurityOpt ?? []).some((x) => /^no-new-privileges(:true|=true)?$/i.test(String(x)));
const envOf = (c) => (Array.isArray(c.Config?.Env) ? c.Config.Env : []).map((e) => { const i = String(e).indexOf('='); return i > 0 ? [e.slice(0, i), e.slice(i + 1)] : [String(e), '']; });

/** The hardening a Leeway container is expected to run with; [] when all of it holds. */
export function hardeningGaps(c) {
  const gaps = [];
  if (rootUser(c)) gaps.push('runs as root');
  if (!c.HostConfig?.ReadonlyRootfs) gaps.push('root filesystem writable');
  if (!capsDropped(c)) gaps.push('capabilities not all dropped');
  if (!noNewPrivs(c)) gaps.push('no-new-privileges not set');
  if (c.HostConfig?.Privileged) gaps.push('privileged');
  if (hasSocket(c)) gaps.push('Docker socket mounted');
  if (String(c.HostConfig?.NetworkMode ?? '') === 'host') gaps.push('host network');
  if (String(c.HostConfig?.PidMode ?? '') === 'host') gaps.push('host pid namespace');
  return gaps;
}

/**
 * The lock, from inspect data: `containers` (docker inspect output, an array) and `networks` (docker network inspect
 * output). Returns { rows: [[mark, label, detail, fix?]], locked }. Pure: test/sidecar.js calls it with fixtures.
 */
export function evaluateLock(containers, networks, { project = null } = {}) {
  const rows = [];
  const ok = (l, d) => rows.push(['✓', l, d]);
  const warn = (l, d, f) => rows.push(['!', l, d, f]);
  const bad = (l, d, f) => rows.push(['✗', l, d, f]);
  const running = (containers ?? []).filter((c) => c?.State?.Running !== false && roleOf(c));
  const by = (role) => running.filter((c) => roleOf(c) === role);
  const firewalls = by('firewall'), signers = by('signer'), bots = by('bot');
  const where = project ? ` in compose project ${printable(project)}` : '';
  const reasons = [];
  if (!running.length) {
    bad('sidecar', `no running container labelled ${ROLE_LABEL}${where}`, 'start the sidecar: cd deploy/sidecar && docker compose up -d (docs/SIDECAR.md), then run this again');
    return { rows, locked: false, reasons: ['no sidecar running'] };
  }
  const listNames = (cs) => cs.map(nameOf).join(', ');
  if (firewalls.length !== 1) { bad('lock: firewall', firewalls.length ? `${firewalls.length} firewall containers (${listNames(firewalls)}): expected one` : `no firewall container${where}`, 'docker compose up -d firewall'); reasons.push('firewall'); }
  if (signers.length !== 1) { bad('lock: key', signers.length ? `${signers.length} signer containers (${listNames(signers)}): expected one` : `no signer container${where}: nothing holds the key behind the firewall`, 'docker compose up -d signer'); reasons.push('signer'); }
  if (!bots.length) warn('lock: bot', `no bot container labelled ${ROLE_LABEL}=bot${where}: the network and key checks below have no bot to check`, `label your bot service with ${ROLE_LABEL}: bot (deploy/sidecar/docker-compose.yml shows how)`);
  const fw = firewalls[0], sg = signers[0];
  const netByName = new Map((networks ?? []).map((n) => [n.Name, n]));

  // ---- key: the signer's /data volume is the key's home; nobody else may mount it or its host folder
  if (sg) {
    const keyMount = mountsOf(sg).find((m) => m.Destination === '/data') ?? null;
    if (!keyMount) { bad('lock: key', `the ${who(sg)} has no volume on /data: its key would be lost with the container, or it lives somewhere this check cannot see`, 'mount a named volume on /data in the signer service (deploy/sidecar)'); reasons.push('key volume'); }
    else {
      const same = (m) => (keyMount.Name && m.Name === keyMount.Name) || (keyMount.Source && m.Source && m.Source === keyMount.Source);
      const sharers = running.filter((c) => c !== sg && mountsOf(c).some(same));
      const botSharers = sharers.filter((c) => roleOf(c) === 'bot');
      if (botSharers.length) { bad('lock: key', `the key volume ${printable(keyMount.Name || keyMount.Source)} is mounted by ${botSharers.map((c) => `the ${who(c)}`).join(', ')}: the bot can read the wallet key`, 'remove that volume from the bot service: only the signer mounts it'); reasons.push('bot mounts the key'); }
      else if (sharers.length) { bad('lock: key', `the key volume ${printable(keyMount.Name || keyMount.Source)} is also mounted by ${listNames(sharers)}`, 'only the signer mounts the key volume (the owner CLI never needs it)'); reasons.push('key volume shared'); }
      else ok('lock: key', `the wallet key lives in volume ${printable(keyMount.Name || keyMount.Source)}, mounted by the ${who(sg)} only: no bot can read it${keyMount.Type === 'bind' ? ' (a host folder: keep it out of reach of the bot\'s host user too)' : ''}`);
    }
  }
  for (const b of bots) {
    const keyEnv = envOf(b).filter(([k, v]) => KEY_NAME.test(k) || KEY_VALUE.test(v.trim())).map(([k]) => printable(k));
    if (keyEnv.length) { warn('lock: key', `the ${who(b)} has ${keyEnv.join(', ')} in its environment, which looks like a private key of its own: it can sign without the signer (the firewall still checks what it sends, but the key is not behind Leeway)`, 'remove the key from the bot; it sends eth_sendTransaction with the address from eth_accounts and the signer signs'); reasons.push('bot holds a key'); }
  }

  // ---- network: each bot only on internal networks, where the only other container is the firewall
  const fwNets = new Set(fw ? networksOf(fw) : []);
  const sgNets = new Set(sg ? networksOf(sg) : []);
  for (const b of bots) {
    const mode = String(b.HostConfig?.NetworkMode ?? '');
    if (mode === 'host') { bad('lock: network', `the ${who(b)} uses the host network: it reaches the internet and every port on this host`, 'put the bot on the internal network only (deploy/sidecar: networks: [bot-net])'); reasons.push('bot on host network'); continue; }
    if (/^container:/.test(mode)) { bad('lock: network', `the ${who(b)} shares another container's network (${printable(mode)})`, 'give the bot its own network namespace on the internal network'); reasons.push('bot shares a namespace'); continue; }
    const nets = networksOf(b);
    if (!nets.length) { warn('lock: network', `the ${who(b)} is on no network: it cannot reach the firewall`, 'attach it to the network it shares with the firewall'); continue; }
    const problems = [];
    let reachesFw = false;
    for (const n of nets) {
      const info = netByName.get(n);
      if (!info) { problems.push(`network ${printable(n)} could not be inspected`); continue; }
      if (!info.Internal) problems.push(`network ${printable(n)} is not internal (it has a route out)`);
      const members = Object.entries(info.Containers ?? {}).map(([id, v]) => running.find((c) => c.Id === id) ?? { Id: id, Name: v?.Name ?? id, Config: { Labels: {} } });
      const others = members.filter((c) => c.Id !== b.Id && roleOf(c) !== 'bot');
      for (const o of others) if (roleOf(o) !== 'firewall') problems.push(`${roleOf(o) === 'signer' ? 'the signer' : printable(nameOf(o))} is on network ${printable(n)} too${roleOf(o) === 'signer' ? ': the bot could reach the key holder without the firewall' : ''}`);
      if (fwNets.has(n)) reachesFw = true;
      if (sgNets.has(n) && !others.some((o) => roleOf(o) === 'signer')) problems.push(`the signer is on network ${printable(n)} too`);
    }
    if (!reachesFw && fw) problems.push('it shares no network with the firewall');
    if (problems.length) { bad('lock: network', `the ${who(b)}: ${[...new Set(problems)].join('; ')}`, 'the bot\'s only network is an internal one it shares with the firewall alone (deploy/sidecar: bot-net, internal: true)'); reasons.push('bot network'); }
    else ok('lock: network', `the ${who(b)} is on ${nets.map(printable).join(', ')} (internal, no route out) with the firewall only: its one way to the chain is the firewall`);
  }

  // ---- isolation: the firewall and the signer hardened; no bot with the Docker socket
  for (const c of [fw, sg].filter(Boolean)) {
    const g = hardeningGaps(c);
    if (g.length) { bad('lock: isolation', `the ${who(c)}: ${g.join(', ')}`, 'run it with the hardening of deploy/sidecar (read_only, cap_drop ALL, no-new-privileges, user 65532, no Docker socket)'); reasons.push(`${roleOf(c)} hardening`); }
  }
  for (const b of bots) {
    const g = [];
    if (hasSocket(b)) g.push('the Docker socket is mounted: the bot controls every container on this host, the signer included');
    if (b.HostConfig?.Privileged) g.push('privileged');
    if (String(b.HostConfig?.PidMode ?? '') === 'host') g.push('host pid namespace');
    if (g.length) { bad('lock: isolation', `the ${who(b)}: ${g.join('; ')}`, 'remove these from the bot service: the lock holds only while the bot cannot reach the Docker daemon'); reasons.push('bot isolation'); }
  }
  if (![fw, sg].filter(Boolean).some((c) => hardeningGaps(c).length) && !bots.some((b) => hasSocket(b) || b.HostConfig?.Privileged || String(b.HostConfig?.PidMode ?? '') === 'host') && (fw || sg)) {
    ok('lock: isolation', `${`the ${[fw, sg].filter(Boolean).map(who).join(' and the ')}`}: non-root, read-only root filesystem, every capability dropped, no Docker socket${bots.length ? '; no bot has the Docker socket' : ''}`);
  }

  // ---- the firewall: running, healthy, forwarding to the signer
  if (fw) {
    const health = fw.State?.Health?.Status ?? null;
    const up = envOf(fw).find(([k]) => k === 'LEEWAY_PROXY_UPSTREAM')?.[1] ?? '';
    let upHost = null; try { upHost = new URL(up).hostname; } catch { /* below */ }
    const sgNames = sg ? new Set([sg.Config?.Labels?.[SERVICE_LABEL], String(sg.Name ?? '').replace(/^\//, ''), sg.Config?.Hostname, ...Object.values(sg.NetworkSettings?.Networks ?? {}).flatMap((n) => [...(n.Aliases ?? []), ...(n.DNSNames ?? []), n.IPAddress])].filter(Boolean).map(String)) : new Set();
    const toSigner = upHost && sgNames.has(upHost);
    const shares = sg && [...fwNets].some((n) => sgNets.has(n));
    if (health && health !== 'healthy') { (health === 'starting' ? warn : bad)('lock: firewall', `the ${who(fw)} is ${printable(health)}`, `docker compose logs ${nameOf(fw)}`); if (health !== 'starting') reasons.push('firewall health'); }
    else if (!toSigner) { bad('lock: firewall', `the ${who(fw)} forwards to ${upHost ? printable(upHost) : 'no valid upstream'}, not to the signer: signed requests would go to a node that does not hold the key${upHost ? ', or to one that holds it outside this check' : ''}`, 'set LEEWAY_PROXY_UPSTREAM=http://signer:8546/<signer token> in the firewall env'); reasons.push('firewall upstream'); }
    else if (!shares) { bad('lock: firewall', `the ${who(fw)} shares no network with the signer`, 'put both on the signer network (deploy/sidecar: signer-net)'); reasons.push('firewall-signer network'); }
    else ok('lock: firewall', `the ${who(fw)} is ${health ? 'healthy' : 'running (no healthcheck)'} and forwards to the ${who(sg)} (the token in its URL is not shown)`);
  }

  const locked = !reasons.length && bots.length > 0;
  if (locked) ok('sidecar lock', `LOCKED${where}: the key is behind Leeway (signer only), the bot's only route is the firewall, isolation on. Docker's view, not proof: it holds while the bot cannot reach the Docker daemon (docs/SIDECAR.md)`);
  else bad('sidecar lock', `NOT LOCKED${where}: ${reasons.length ? [...new Set(reasons)].join(', ') : 'no bot to check'}`, 'fix the rows above; docs/SIDECAR.md');
  return { rows, locked, reasons };
}

/** Reads the sidecar from Docker and evaluates it. Resolves to { rows, locked }. */
export async function sidecarLock({ run = defaultRun, project = null } = {}) {
  const filters = ['--filter', `label=${ROLE_LABEL}`, ...(project ? ['--filter', `label=${PROJECT_LABEL}=${project}`] : [])];
  const ps = run('docker', ['ps', '-q', '--no-trunc', ...filters]);
  if (ps.error || ps.status == null) return { rows: [['!', 'sidecar', 'docker is not on the PATH or does not answer: the lock cannot be read from here', 'run `leeway-mcp doctor --sidecar` on the Docker host, as a user that may use Docker (never the bot)']], locked: false, reasons: ['no docker'] };
  if (ps.status !== 0) return { rows: [['✗', 'sidecar', `docker ps failed: ${printable(ps.stderr.split('\n')[0])}`, 'is the Docker daemon running, and may this user use it?']], locked: false, reasons: ['docker ps failed'] };
  const ids = ps.stdout.split(/\s+/).filter(Boolean);
  if (!ids.length) return evaluateLock([], [], { project });
  const ins = run('docker', ['inspect', ...ids]);
  const containers = ins.status === 0 ? json(ins) : null;
  if (!Array.isArray(containers)) return { rows: [['✗', 'sidecar', `docker inspect failed: ${printable(ins.stderr.split('\n')[0])}`, 'run it again; a container may have stopped']], locked: false, reasons: ['docker inspect failed'] };
  const netNames = [...new Set(containers.flatMap(networksOf))];
  const nets = netNames.length ? run('docker', ['network', 'inspect', ...netNames]) : { status: 0, stdout: '[]' };
  const networks = nets.status === 0 ? json(nets) : null;
  return evaluateLock(containers, Array.isArray(networks) ? networks : [], { project });
}

/** Prints the rows the way doctor does and resolves to the exit code: 0 when locked, 1 otherwise. */
export async function sidecarDoctor({ run, project = null, out = console.log, version = '' } = {}) {
  const r = await sidecarLock({ run, project });
  out(`Leeway doctor --sidecar${version ? ` · v${version}` : ''}`);
  for (const [mark, label, detail, fix] of r.rows) {
    out(`  ${mark} ${label.padEnd(20)} ${detail}`);
    if (fix) out(`      fix: ${fix}`);
  }
  out(`\n${r.locked ? 'LOCKED' : 'NOT LOCKED'}`);
  return r.locked ? 0 : 1;
}
