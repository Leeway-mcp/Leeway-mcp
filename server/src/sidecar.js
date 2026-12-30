// `leeway-mcp doctor --sidecar` (1.14, docs/SIDECAR.md): is the bot's key behind Leeway? Run on the Docker host, it reads
// every running container with `docker inspect` (the sidecar is the ones labelled io.leeway.sidecar.role = firewall |
// signer | bot, deploy/sidecar) and `docker network inspect`, and reports the lock in these parts:
//   key        the key volume is mounted by the signer only: no other container, labelled or not, mounts it, a host
//              folder over it, or shares the signer's pid, ipc or network namespace; a bot that carries a key of its own
//              or the signer's token is named
//   network    every network a bot is on is `internal` (no route out), and the only other container on it is the
//              firewall: the bot reaches neither the signer nor the internet
//   signer     the signer runs `signer-rpc`, publishes no port, and each of its networks holds the firewall only
//              (signer-net) or nobody else (signer-egress); it listens on its signer-net address, not everywhere
//   isolation  the firewall and the signer run hardened (non-root, read-only root filesystem, every capability dropped,
//              not privileged, no Docker socket); no bot reaches the Docker daemon (socket, DOCKER_HOST, host folders
//              that hold Docker's data or sockets), shares a host or container namespace, runs as root or as the
//              signer's user, adds a capability or a device
// plus the firewall itself (it runs `proxy`, running, healthy, its upstream - the --upstream flag over the environment -
// is the signer service). These are what Docker says, not proof: whoever can use Docker on this host can change all of
// it, so the bot must never reach the Docker daemon (THREAT_MODEL L2 / L18). Every outside effect goes through `run`
// (test/sidecar.js passes recorded inspect output).
import { spawnSync } from 'node:child_process';

export const ROLE_LABEL = 'io.leeway.sidecar.role';
const PROJECT_LABEL = 'com.docker.compose.project';
const SERVICE_LABEL = 'com.docker.compose.service';
// a Docker, Podman or containerd API socket, wherever it is mounted from (rootless: /run/user/<uid>/docker.sock)
const SOCKET = /(^|\/)(docker|podman|containerd)\.sock$/;
// host folders that hold Docker's data (every volume, the key's included), its sockets, or every process
const HOST_SENSITIVE = ['/var/lib/docker', '/var/lib/containerd', '/var/lib/containers', '/var/run', '/run', '/proc'];
const DAEMON_ENV = ['DOCKER_HOST', 'CONTAINER_HOST', 'PODMAN_HOST', 'CONTAINERD_ADDRESS'];
// environment names and values that look like a private key or a seed (names only are ever printed)
const KEY_NAME = /(PRIVATE_?KEY|SECRET_?KEY|MNEMONIC|SEED_?PHRASE|^LEEWAY_AGENT_KEY$|WALLET_KEY|SIGNER_KEY)/i;
const KEY_VALUE = /^(0x)?[0-9a-fA-F]{64}$/;
const SIGNER_UID = '65532';
const printable = (s) => String(s ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '?').slice(0, 200);

function defaultRun(cmd, args) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 20_000, stdio: ['ignore', 'pipe', 'pipe'] });
  return { status: r.error ? null : r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error ?? null };
}
const json = (r) => { try { return JSON.parse(r.stdout); } catch { return null; } };
const nameOf = (c) => printable(c.Config?.Labels?.[SERVICE_LABEL] || String(c.Name ?? '').replace(/^\//, '') || String(c.Id ?? '').slice(0, 12));
const roleOf = (c) => String(c.Config?.Labels?.[ROLE_LABEL] ?? '').trim().toLowerCase();
// "signer", or "signer (my-signer)" when the service has another name; an unlabelled container by its name
const who = (c) => { const r = roleOf(c), n = nameOf(c); return !r ? `container ${n}` : n === r ? r : `${r} (${n})`; };
const networksOf = (c) => Object.keys(c.NetworkSettings?.Networks ?? {});
const mountsOf = (c) => (Array.isArray(c.Mounts) ? c.Mounts : []);
const hasSocket = (c) => mountsOf(c).some((m) => SOCKET.test(String(m.Source ?? '')) || SOCKET.test(String(m.Destination ?? '')));
const uidOf = (c) => String(c.Config?.User ?? '').split(':')[0].trim();
const gidOf = (c) => { const p = String(c.Config?.User ?? '').split(':'); return p.length > 1 ? p[1].trim() : null; };
// a uid or gid as Docker reads it: digits only, leading zeros allowed ("00" is root, "065532" the signer: sidecar review
// R3-1), so they are compared as numbers; null for a name or anything else
const idNum = (x) => (/^\d{1,10}$/.test(String(x ?? '').trim()) ? Number(String(x).trim()) : null);
const rootUser = (c) => { const u = uidOf(c); return u === '' || u === 'root' || idNum(u) === 0; };
// a user Docker can only resolve inside the image (`leeway`) says nothing about the uid it runs as (sidecar review R2-1)
const namedUser = (c) => { const u = String(c.Config?.User ?? '').trim(); return u !== '' && !rootUser(c) && !/^\d+(:\d+)?$/.test(u); };
const capsDropped = (c) => (c.HostConfig?.CapDrop ?? []).some((x) => /^(CAP_)?ALL$/i.test(String(x))) && !(c.HostConfig?.CapAdd ?? []).length;
const noNewPrivs = (c) => (c.HostConfig?.SecurityOpt ?? []).some((x) => /^no-new-privileges(:true|=true)?$/i.test(String(x)));
const envOf = (c) => (Array.isArray(c.Config?.Env) ? c.Config.Env : []).map((e) => { const i = String(e).indexOf('='); return i > 0 ? [e.slice(0, i), e.slice(i + 1)] : [String(e), '']; });
const envGet = (c, k) => envOf(c).find(([n]) => n === k)?.[1];
// the command line the container runs: the image's entrypoint and the command
const argvOf = (c) => [...(Array.isArray(c.Config?.Entrypoint) ? c.Config.Entrypoint : []), ...(Array.isArray(c.Config?.Cmd) ? c.Config.Cmd : [])].map(String);
/** The Leeway command a container runs (`proxy`, `signer-rpc`, ...), or null when it does not run Leeway. */
function leewayCommand(c) {
  const argv = argvOf(c);
  const i = argv.findIndex((a) => /(^|\/)leeway-mcp$/.test(a) || /(^|\/)src\/index\.js$/.test(a));
  if (i >= 0) return argv[i + 1] ?? '';
  // no entrypoint recorded: the command is the Leeway image's argument list
  return !(c.Config?.Entrypoint ?? []).length ? (argv[0] ?? '') : null;
}
const flagOf = (c, name) => { const a = argvOf(c), i = a.indexOf(`--${name}`); return i >= 0 && a[i + 1] ? a[i + 1] : undefined; };
const norm = (p) => { const s = String(p ?? '').replace(/\/+$/, ''); return s === '' && String(p ?? '').startsWith('/') ? '/' : s; };
// does host folder `a` hold `b` (the same folder or one above it)?
const covers = (a, b) => { a = norm(a); b = norm(b); return !!a && !!b && (a === '/' || a === b || b.startsWith(`${a}/`)); };
const isBind = (m) => String(m.Type ?? 'bind') === 'bind' && !m.Name;
const published = (c) => {
  const pb = Object.entries(c.HostConfig?.PortBindings ?? {}).filter(([, v]) => Array.isArray(v) && v.length).map(([k]) => k);
  const np = Object.entries(c.NetworkSettings?.Ports ?? {}).filter(([, v]) => Array.isArray(v) && v.length).map(([k]) => k);
  return [...new Set([...pb, ...np])].map(printable);
};
// a namespace mode that joins another container ("container:<id or name>") or the host
const joins = (mode) => /^(host$|container:)/.test(String(mode ?? ''));
const joinsContainer = (mode, c) => {
  const m = /^container:(.+)$/.exec(String(mode ?? ''));
  if (!m || !c) return false;
  const x = m[1].trim(), id = String(c.Id ?? ''), name = String(c.Name ?? '').replace(/^\//, '');
  return x === id || (x.length >= 12 && id.startsWith(x)) || x === name || x === c.Config?.Labels?.[SERVICE_LABEL];
};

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
  if (String(c.HostConfig?.IpcMode ?? '') === 'host') gaps.push('host ipc namespace');
  if ((c.HostConfig?.Devices ?? []).length) gaps.push('host devices');
  return gaps;
}

/** What gives a bot a way around the lock (the Docker daemon, the host, another container's memory); [] when none. */
function botGaps(b, sg) {
  const g = [];
  if (hasSocket(b)) g.push('a Docker socket is mounted: the bot controls every container on this host, the signer included');
  const daemon = envOf(b).filter(([k]) => DAEMON_ENV.includes(k)).map(([k]) => k);
  if (daemon.length) g.push(`${daemon.join(', ')} in its environment points it at a container daemon`);
  for (const m of mountsOf(b).filter(isBind)) {
    const src = String(m.Source ?? '');
    const hits = HOST_SENSITIVE.filter((p) => covers(src, p) || covers(p, src));
    if (hits.length) g.push(`it bind-mounts the host folder ${printable(src)}, which ${hits.some((p) => p.startsWith('/var/lib/')) ? 'holds every container volume, the key\'s included' : hits.includes('/proc') ? 'shows every process on the host' : 'holds the container daemon\'s sockets'}`);
  }
  if (b.HostConfig?.Privileged) g.push('privileged');
  for (const [k, what] of [['PidMode', 'pid'], ['IpcMode', 'ipc']]) {
    const mode = String(b.HostConfig?.[k] ?? '');
    if (joins(mode)) g.push(`it shares ${mode === 'host' ? 'the host\'s' : joinsContainer(mode, sg) ? 'the signer\'s' : `another container's (${printable(mode)})`} ${what} namespace`);
  }
  if (rootUser(b)) g.push('it runs as root');
  else if (namedUser(b)) g.push(`its user is a name (${printable(String(b.Config?.User ?? '').trim())}), so this check cannot tell its uid: a name such as leeway is uid 65532 in the Leeway image, the owner of the key and the state files`);
  else if (idNum(uidOf(b)) === Number(SIGNER_UID) || (sg && idNum(uidOf(sg)) != null && idNum(uidOf(b)) === idNum(uidOf(sg)))) g.push(`it runs as the signer's user (${printable(uidOf(b))})`);
  const sgGid = sg ? idNum(gidOf(sg)) : null;
  const groups = [gidOf(b), ...(b.HostConfig?.GroupAdd ?? []).map((x) => String(x).trim())].filter((x) => x != null && x !== '');
  const signerGroups = groups.filter((x) => idNum(x) != null && (idNum(x) === Number(SIGNER_UID) || (sgGid != null && idNum(x) === sgGid)));
  const namedGroups = groups.filter((x) => !/^\d+$/.test(x));
  if (signerGroups.length) g.push(`its group is the signer's (${printable(signerGroups[0])})`);
  if (namedGroups.length) g.push(`its group ${printable(namedGroups.join(', '))} is a name, so this check cannot tell its gid`);
  const add = (b.HostConfig?.CapAdd ?? []).map(printable);
  if (add.length) g.push(`it adds capabilities (${add.join(', ')})`);
  const dev = (b.HostConfig?.Devices ?? []).map((d) => printable(d?.PathOnHost ?? d));
  if (dev.length) g.push(`it has host devices (${dev.join(', ')})`);
  return g;
}

/**
 * The lock, from inspect data: `containers` (docker inspect output for every running container, labelled or not) and
 * `networks` (docker network inspect output). `keyVolumeUsers`: ids of every container, stopped ones too, that uses the
 * key volume (docker ps -a --filter volume=). Returns { rows: [[mark, label, detail, fix?]], locked, reasons }. Pure:
 * test/sidecar.js calls it with fixtures.
 */
export function evaluateLock(containers, networks, { project = null, keyVolumeUsers = null, accept = [] } = {}) {
  const rows = [];
  const ok = (l, d) => rows.push(['✓', l, d]);
  const warn = (l, d, f) => rows.push(['!', l, d, f]);
  const bad = (l, d, f) => rows.push(['✗', l, d, f]);
  const reasons = [];
  const fail = (l, d, f, why) => { bad(l, d, f); reasons.push(why); };
  const all = (containers ?? []).filter((c) => c && c.State?.Running !== false);
  const inProject = (c) => !project || c.Config?.Labels?.[PROJECT_LABEL] === project;
  const running = all.filter((c) => roleOf(c) && inProject(c));
  const by = (role) => running.filter((c) => roleOf(c) === role);
  const firewalls = by('firewall'), signers = by('signer'), bots = by('bot');
  const where = project ? ` in compose project ${printable(project)}` : '';
  if (!running.length) {
    bad('sidecar', `no running container labelled ${ROLE_LABEL}${where}`, 'start the sidecar: cd deploy/sidecar && docker compose up -d (docs/SIDECAR.md), then run this again');
    return { rows, locked: false, reasons: ['no sidecar running'] };
  }
  const listNames = (cs) => cs.map(nameOf).join(', ');
  if (firewalls.length !== 1) fail('lock: firewall', firewalls.length ? `${firewalls.length} firewall containers (${listNames(firewalls)}): expected one` : `no firewall container${where}`, 'docker compose up -d firewall', 'firewall');
  if (signers.length !== 1) fail('lock: key', signers.length ? `${signers.length} signer containers (${listNames(signers)}): expected one` : `no signer container${where}: nothing holds the key behind the firewall`, 'docker compose up -d signer', 'signer');
  if (!bots.length) warn('lock: bot', `no bot container labelled ${ROLE_LABEL}=bot${where}: the network and key checks below have no bot to check`, `label your bot service with ${ROLE_LABEL}: bot (deploy/sidecar/docker-compose.yml shows how)`);
  const fw = firewalls[0], sg = signers[0];
  const netByName = new Map((networks ?? []).map((n) => [n.Name, n]));
  const membersOf = (info) => Object.entries(info?.Containers ?? {}).map(([id, v]) => all.find((c) => c.Id === id) ?? { Id: id, Name: v?.Name ?? id, Config: { Labels: {} } });
  // --accept <container> (sidecar review R2-3, R3-2, R3-3): a host-level agent the owner audited (node-exporter, cadvisor)
  // that can read every file on the host through a bind of / or of the container daemon's data. Only that finding is
  // accepted: a container that mounts the key or the state volume itself, or shares the signer's namespaces, never is.
  // Its finding stays on the report, as a warning, and the verdict says the lock holds with it. Never a container with a
  // sidecar role label (firewall, signer, bot), of any project. Matched by exact name or by an id prefix of 12+
  // characters, and only when exactly one container matches: a name that equals another container's id prefix is
  // ambiguous and accepts nothing
  const acceptList = [...new Set((accept ?? []).map(String).filter(Boolean))];
  const acceptedUsed = new Set();
  const acceptNotes = new Map();
  const acceptTarget = new Map(acceptList.map((a) => {
    const hits = all.filter((c) => String(c.Name ?? '').replace(/^\//, '') === a || c.Config?.Labels?.[SERVICE_LABEL] === a || (a.length >= 12 && String(c.Id ?? '').startsWith(a)));
    if (hits.length > 1) acceptNotes.set(a, `matches ${hits.length} containers (${hits.map(who).join(', ')}), so it accepts none: give the full container name`);
    return [a, hits.length === 1 ? hits[0] : null];
  }));
  /** The --accept that names `c` for a finding of kind `wide` (a host-wide bind), or null; a refusal is noted. */
  const acceptOf = (c, wide) => {
    const a = acceptList.find((x) => acceptTarget.get(x) === c);
    if (!a) return null;
    if (['firewall', 'signer', 'bot'].includes(roleOf(c))) { acceptNotes.set(a, `names the ${who(c)}, a container with a sidecar role, which is never accepted`); return null; }
    if (!wide) { acceptNotes.set(a, `names the ${who(c)}, whose finding is not a host-wide bind (it mounts a Leeway volume itself or joins the signer's namespaces), which --accept never covers`); return null; }
    return a;
  };
  // a bind of the host's / or of the container daemon's data: an agent that reads every file on the host
  const hostWide = (m) => isBind(m) && (norm(m.Source) === '/' || HOST_SENSITIVE.some((p) => p.startsWith('/var/lib/') && covers(m.Source, p)));
  /** Who else reaches a volume that belongs to one container (the signer's key, the firewall's state). */
  function volumeRule({ owner, mount, label, what, botHarm, otherHarm, fixBot, fixOther, allow = () => false, why }) {
    const name = printable(mount.Name || mount.Source);
    const reaches = (m) => (mount.Name && m.Name === mount.Name) || (mount.Source && m.Source && (m.Source === mount.Source || (isBind(m) && covers(m.Source, mount.Source))));
    const fromOwner = (c) => (c.HostConfig?.VolumesFrom ?? []).some((v) => joinsContainer(`container:${String(v).split(':')[0]}`, owner));
    const sharers = all.filter((c) => c !== owner && !allow(c) && (mountsOf(c).some(reaches) || fromOwner(c)));
    const botSharers = sharers.filter((c) => bots.includes(c));
    if (botSharers.length) fail(label, `the ${what} ${name} is mounted by ${botSharers.map((c) => `the ${who(c)}`).join(', ')} (the volume, a host folder that holds it, or volumes_from): ${botHarm}`, fixBot, why.bot);
    for (const c of sharers.filter((x) => !bots.includes(x))) {
      // host-wide only when every way it reaches the volume is a bind of / or of the daemon's data (R3-3)
      const reach = mountsOf(c).filter(reaches);
      const wide = !fromOwner(c) && reach.length > 0 && reach.every(hostWide);
      const desc = wide ? `the ${who(c)} is a host-level agent that can read every file on this host (node-exporter and cadvisor mount the host this way), the ${what} ${name} included`
        : `the ${what} ${name} is also mounted by the ${who(c)} (the volume, a host folder that holds it, or volumes_from): ${otherHarm}`;
      const a = acceptOf(c, wide);
      if (a) { acceptedUsed.add(a); warn(label, `${desc}. Accepted with --accept ${printable(a)}`, 'keep that agent audited, its image pinned, and the bot unable to reach it'); }
      else fail(label, desc, wide ? `if it is a monitoring agent you audited: leeway-mcp doctor --sidecar --accept ${nameOf(c)}; otherwise remove that mount` : fixOther, why.other);
    }
    return { name, clean: !sharers.length };
  }

  // ---- key: the signer's /data volume is the key's home; nobody else may mount it, a host folder over it, or join the
  // signer's namespaces (labelled or not: a backup job on the key volume reads the key as well as a bot does)
  if (sg) {
    const keyMount = mountsOf(sg).find((m) => m.Destination === '/data') ?? null;
    if (!keyMount) fail('lock: key', `the ${who(sg)} has no volume on /data: its key would be lost with the container, or it lives somewhere this check cannot see`, 'mount a named volume on /data in the signer service (deploy/sidecar)', 'key volume');
    else {
      const r = volumeRule({ owner: sg, mount: keyMount, label: 'lock: key', what: 'key volume',
        botHarm: 'the bot can read the wallet key', otherHarm: 'it can read the wallet key',
        fixBot: 'remove that volume or host folder from the bot service: only the signer mounts it',
        fixOther: 'only the signer mounts the key volume (the owner CLI never needs it); remove it from that container',
        why: { bot: 'bot mounts the key', other: 'key volume shared' } });
      const stopped = (keyVolumeUsers ?? []).filter((id) => id !== sg.Id && !all.some((c) => c.Id === id));
      if (stopped.length) warn('lock: key', `${stopped.length} stopped container${stopped.length > 1 ? 's' : ''} (${stopped.map((id) => printable(id).slice(0, 12)).join(', ')}) also use${stopped.length > 1 ? '' : 's'} the key volume ${r.name}: started again, ${stopped.length > 1 ? 'they' : 'it'} can read the key`, 'docker rm it, unless it is the signer of an earlier run');
      if (r.clean) ok('lock: key', `the wallet key lives in volume ${r.name}, mounted by the ${who(sg)} only: no bot can read it${keyMount.Type === 'bind' ? ' (a host folder: keep it out of reach of the bot\'s host user too)' : ''}`);
    }
    for (const c of all.filter((x) => x !== sg)) {
      const modes = [['NetworkMode', 'network'], ['PidMode', 'pid'], ['IpcMode', 'ipc']].filter(([k]) => joinsContainer(c.HostConfig?.[k], sg)).map(([, w]) => w);
      if (!modes.length) continue;
      const desc = `the ${who(c)} shares the signer's ${modes.join(', ')} namespace: it can reach the key holder${modes.some((m) => m !== 'network') ? ' and read its memory' : ' without the firewall'}`;
      acceptOf(c, false); // never accepted: noted when an --accept names it
      fail('lock: key', desc, 'give that container its own namespaces (remove pid/ipc/network_mode: container:<signer>)', 'signer namespace shared');
    }
  }

  // ---- state: the firewall's /data volume holds the approvals, the stop, the grants and the ledger. A container that
  // can write it can approve its own trades or lift the stop (sidecar review R2-2). The Leeway CLI services may mount it
  if (fw) {
    const stateMount = mountsOf(fw).find((m) => m.Destination === '/data') ?? null;
    if (!stateMount) warn('lock: state', `the ${who(fw)} has no volume on /data: its approvals, stop and ledger are lost with the container`, 'mount a named volume on /data in the firewall service (deploy/sidecar: leeway-state)');
    else {
      const r = volumeRule({ owner: fw, mount: stateMount, label: 'lock: state', what: 'firewall state volume',
        botHarm: 'the bot can write the approvals, the stop and the ledger, and so approve its own trades',
        otherHarm: 'it can write the firewall\'s approvals, stop and ledger',
        fixBot: 'remove that volume, host folder or volumes_from from the bot service: only the firewall and the Leeway CLI services mount it',
        fixOther: 'only the firewall and the leeway / owner CLI services mount the state volume; remove it from that container',
        allow: (c) => running.includes(c) && ['cli', 'owner'].includes(roleOf(c)),
        why: { bot: 'bot mounts the firewall state', other: 'firewall state shared' } });
      if (r.clean) ok('lock: state', `the firewall's approvals, stop and ledger live in volume ${r.name}, mounted by the ${who(fw)} (and the Leeway CLI services) only: no bot can write them`);
    }
  }
  const sgToken = sg ? envGet(sg, 'LEEWAY_SIGNER_RPC_TOKEN') ?? '' : '';
  for (const b of bots) {
    const keyEnv = envOf(b).filter(([k, v]) => KEY_NAME.test(k) || KEY_VALUE.test(v.trim())).map(([k]) => printable(k));
    if (keyEnv.length) { warn('lock: key', `the ${who(b)} has ${keyEnv.join(', ')} in its environment, which looks like a private key of its own: it can sign without the signer (the firewall still checks what it sends, but the key is not behind Leeway)`, 'remove the key from the bot; it sends eth_sendTransaction with the address from eth_accounts and the signer signs'); reasons.push('bot holds a key'); }
    const tokenEnv = sgToken.length >= 8 ? envOf(b).filter(([, v]) => v.includes(sgToken)).map(([k]) => printable(k)) : [];
    if (tokenEnv.length) fail('lock: key', `the ${who(b)} has the signer's token in its environment (${tokenEnv.join(', ')}; the value is not shown): with any route to the signer it signs without the firewall`, 'the bot gets the bot token only (FIREWALL_RPC_TOKEN); run ./init.sh again for new tokens', 'bot holds the signer token');
  }

  // ---- network: each bot only on internal networks, where the only other container is the firewall
  const fwNets = new Set(fw ? networksOf(fw) : []);
  const sgNets = new Set(sg ? networksOf(sg) : []);
  for (const b of bots) {
    const mode = String(b.HostConfig?.NetworkMode ?? '');
    if (mode === 'host') { fail('lock: network', `the ${who(b)} uses the host network: it reaches the internet and every port on this host`, 'put the bot on the internal network only (deploy/sidecar: networks: [bot-net])', 'bot on host network'); continue; }
    if (/^container:/.test(mode)) { fail('lock: network', `the ${who(b)} shares another container's network (${printable(mode)})`, 'give the bot its own network namespace on the internal network', 'bot shares a namespace'); continue; }
    const nets = networksOf(b);
    if (!nets.length) { warn('lock: network', `the ${who(b)} is on no network: it cannot reach the firewall`, 'attach it to the network it shares with the firewall'); continue; }
    const problems = [];
    let reachesFw = false;
    for (const n of nets) {
      const info = netByName.get(n);
      if (!info) { problems.push(`network ${printable(n)} could not be inspected`); continue; }
      if (!info.Internal) problems.push(`network ${printable(n)} is not internal (it has a route out)`);
      const others = membersOf(info).filter((c) => c.Id !== b.Id && !bots.some((x) => x.Id === c.Id));
      for (const o of others) if (o !== fw) problems.push(`${o === sg ? 'the signer' : printable(nameOf(o))} is on network ${printable(n)} too${o === sg ? ': the bot could reach the key holder without the firewall' : ''}`);
      if (fwNets.has(n)) reachesFw = true;
      if (sgNets.has(n) && !others.includes(sg)) problems.push(`the signer is on network ${printable(n)} too`);
    }
    if (!reachesFw && fw) problems.push('it shares no network with the firewall');
    if (problems.length) fail('lock: network', `the ${who(b)}: ${[...new Set(problems)].join('; ')}`, 'the bot\'s only network is an internal one it shares with the firewall alone (deploy/sidecar: bot-net, internal: true)', 'bot network');
    else ok('lock: network', `the ${who(b)} is on ${nets.map(printable).join(', ')} (internal, no route out) with the firewall only: its one way to the chain is the firewall`);
  }

  // ---- signer: runs signer-rpc, publishes nothing, and nobody but the firewall shares a network with it
  if (sg) {
    const before = reasons.length;
    const cmd = leewayCommand(sg);
    if (cmd !== 'signer-rpc') fail('lock: signer', `the ${who(sg)} does not run \`leeway-mcp signer-rpc\` (it runs ${printable(argvOf(sg)[0] ?? 'nothing')}${cmd ? ` ${printable(cmd)}` : ''}): this check cannot say what holds the key or what it signs`, 'run the Leeway image with command ["signer-rpc"] (deploy/sidecar)', 'signer command');
    const ports = published(sg);
    if (ports.length) fail('lock: signer', `the ${who(sg)} publishes ${ports.join(', ')} on the host: whatever reaches this host reaches the key holder without the firewall`, 'remove ports: from the signer service; only the firewall talks to it, over signer-net', 'signer port published');
    for (const n of sgNets) {
      const info = netByName.get(n);
      if (!info) { fail('lock: signer', `the signer's network ${printable(n)} could not be inspected`, 'run this again', 'signer network'); continue; }
      const outsiders = membersOf(info).filter((c) => c.Id !== sg.Id && c.Id !== fw?.Id && !bots.some((x) => x.Id === c.Id));
      if (outsiders.length) fail('lock: signer', `the signer's network ${printable(n)} also holds ${outsiders.map(who).join(', ')}: ${outsiders.length > 1 ? 'they reach' : 'it reaches'} the key holder without the firewall`, 'the signer shares signer-net with the firewall alone and has signer-egress to itself (deploy/sidecar)', 'signer network');
    }
    const host = String(flagOf(sg, 'host') ?? envGet(sg, 'LEEWAY_SIGNER_RPC_HOST') ?? '127.0.0.1').trim();
    const shared = Object.entries(sg.NetworkSettings?.Networks ?? {}).filter(([n]) => fwNets.has(n)).map(([, v]) => String(v?.IPAddress ?? '')).filter(Boolean);
    if (/^(0\.0\.0\.0|::|\[::\]|)$/.test(host) && sgNets.size > 1) warn('lock: signer', `the ${who(sg)} listens on every network it is on (${[...sgNets].map(printable).join(', ')}): a container that joins one of them later reaches it`, 'set LEEWAY_SIGNER_RPC_HOST to its address on signer-net (deploy/sidecar: 10.254.254.2)');
    else if (/^(127\.|localhost$|::1$)/.test(host)) warn('lock: signer', `the ${who(sg)} listens on ${printable(host)} only: the firewall cannot reach it`, 'set LEEWAY_SIGNER_RPC_HOST to its address on signer-net (deploy/sidecar: 10.254.254.2)');
    else if (shared.length && !/^(0\.0\.0\.0|::|\[::\]|)$/.test(host) && !shared.includes(host)) warn('lock: signer', `the ${who(sg)} listens on ${printable(host)}, which is not its address on the network it shares with the firewall (${shared.map(printable).join(', ')})`, 'set LEEWAY_SIGNER_RPC_HOST to its address on signer-net');
    if (fw && sgToken.length >= 8) {
      const clientTokens = String(envGet(fw, 'LEEWAY_PROXY_CLIENT_TOKENS') ?? '').split(',').map((x) => x.slice(x.indexOf('=') + 1).trim()).filter(Boolean);
      if (clientTokens.includes(sgToken) || envGet(fw, 'LEEWAY_PROXY_TOKEN') === sgToken) fail('lock: signer', 'the signer\'s token is also a firewall client token (the value is not shown): the client that holds it could call the signer directly', 'run ./init.sh again for separate tokens', 'signer token reused');
    }
    if (reasons.length === before) ok('lock: signer', `the ${who(sg)} runs signer-rpc, publishes no port, and shares its networks (${[...sgNets].map(printable).join(', ')}) with the firewall only`);
  }

  // ---- isolation: the firewall and the signer hardened; no bot with a way to the Docker daemon, the host or the signer
  let isolated = true;
  for (const c of [fw, sg].filter(Boolean)) {
    const g = hardeningGaps(c);
    if (g.length) { isolated = false; fail('lock: isolation', `the ${who(c)}: ${g.join(', ')}`, 'run it with the hardening of deploy/sidecar (read_only, cap_drop ALL, no-new-privileges, user 65532, no Docker socket)', `${roleOf(c)} hardening`); }
  }
  for (const b of bots) {
    const g = botGaps(b, sg);
    if (g.length) { isolated = false; fail('lock: isolation', `the ${who(b)}: ${g.join('; ')}`, 'remove these from the bot service: the lock holds only while the bot cannot reach the Docker daemon, the host or the signer (deploy/sidecar: user 10000, no volumes, no socket)', 'bot isolation'); }
  }
  for (const b of bots) {
    const unconfined = (b.HostConfig?.SecurityOpt ?? []).map(String).filter((x) => /^(seccomp|apparmor)[:=]unconfined$/i.test(x));
    if (unconfined.length) warn('lock: isolation', `the ${who(b)} runs with ${unconfined.map(printable).join(', ')}: no kernel filter between it and the host`, 'drop that security_opt from the bot service');
  }
  if (fw) { const ports = published(fw); if (ports.length) warn('lock: isolation', `the ${who(fw)} publishes ${ports.join(', ')} on the host: whatever reaches this host can send to it (it still needs a client token, and every request is checked)`, 'drop ports: unless a bot outside Docker needs it; then bind it to 127.0.0.1'); }
  if (isolated && (fw || sg)) ok('lock: isolation', `the ${[fw, sg].filter(Boolean).map(who).join(' and the ')}: non-root, read-only root filesystem, every capability dropped, no Docker socket${bots.length ? '; no bot reaches the Docker daemon, the host or the signer\'s namespaces' : ''}`);

  // ---- the firewall: runs Leeway's proxy, running, healthy, forwarding to the signer
  if (fw) {
    const health = fw.State?.Health?.Status ?? null;
    const cmd = leewayCommand(fw);
    // the --upstream flag wins over the environment, as in `leeway-mcp proxy`
    const flag = flagOf(fw, 'upstream');
    const up = flag ?? envGet(fw, 'LEEWAY_PROXY_UPSTREAM') ?? '';
    let upHost = null; try { upHost = new URL(up).hostname; } catch { /* below */ }
    const sgNames = sg ? new Set([sg.Config?.Labels?.[SERVICE_LABEL], String(sg.Name ?? '').replace(/^\//, ''), sg.Config?.Hostname, ...Object.values(sg.NetworkSettings?.Networks ?? {}).flatMap((n) => [...(n.Aliases ?? []), ...(n.DNSNames ?? []), n.IPAddress])].filter(Boolean).map(String)) : new Set();
    const toSigner = upHost && sgNames.has(upHost);
    const shares = sg && [...fwNets].some((n) => sgNets.has(n));
    if (cmd !== 'proxy' && cmd !== 'firewall') fail('lock: firewall', `the ${who(fw)} does not run \`leeway-mcp proxy\` (it runs ${printable(argvOf(fw)[0] ?? 'nothing')}${cmd ? ` ${printable(cmd)}` : ''}): whatever it is, it is not the firewall that checks the bot's requests`, 'run the Leeway image with command ["proxy"] (deploy/sidecar)', 'firewall command');
    else if (health && health !== 'healthy') { (health === 'starting' ? warn : bad)('lock: firewall', `the ${who(fw)} is ${printable(health)}`, `docker compose logs ${nameOf(fw)}`); if (health !== 'starting') reasons.push('firewall health'); }
    else if (!toSigner) fail('lock: firewall', `the ${who(fw)} forwards to ${upHost ? printable(upHost) : 'no valid upstream'}${flag ? ' (its --upstream flag)' : ''}, not to the signer: signed requests would go to a node that does not hold the key${upHost ? ', or to one that holds it outside this check' : ''}`, 'set LEEWAY_PROXY_UPSTREAM=http://signer:8546/<signer token> in the firewall env, and no --upstream in its command', 'firewall upstream');
    else if (!shares) fail('lock: firewall', `the ${who(fw)} shares no network with the signer`, 'put both on the signer network (deploy/sidecar: signer-net)', 'firewall-signer network');
    else ok('lock: firewall', `the ${who(fw)} runs proxy, is ${health ? 'healthy' : 'running (no healthcheck)'} and forwards to the ${who(sg)} (the token in its URL is not shown)`);
  }

  for (const a of acceptList.filter((x) => !acceptedUsed.has(x))) warn('sidecar', `--accept ${printable(a)} ${acceptNotes.get(a) ?? 'matches no container with a host-wide finding'}`, 'check the name: docker ps --format {{.Names}}; --accept covers only a host-level agent (docs/SIDECAR.md)');
  const locked = !reasons.length && bots.length > 0;
  const acceptedText = acceptedUsed.size ? ` with accepted exceptions: ${[...acceptedUsed].map(printable).join(', ')} (they can read the key; you audited them)` : '';
  if (locked) ok('sidecar lock', `LOCKED${acceptedText}${where}: the key is behind Leeway (signer only), the bot's only route is the firewall, isolation on. Docker's view, not proof: it holds while the bot cannot reach the Docker daemon (docs/SIDECAR.md)`);
  else bad('sidecar lock', `NOT LOCKED${where}: ${reasons.length ? [...new Set(reasons)].join(', ') : 'no bot to check'}`, 'fix the rows above; docs/SIDECAR.md');
  return { rows, locked, reasons, accepted: [...acceptedUsed] };
}

// `docker inspect` and `docker network inspect` print every object they found and exit 1 when one of them vanished
// since `docker ps` (sidecar review R2-4): the output is read whatever the exit code, and asked once more when it is not
// a list at all
function inspectList(run, args) {
  let r = null;
  for (let i = 0; i < 2; i++) {
    r = run('docker', args);
    const list = json(r);
    if (Array.isArray(list)) return { list, error: null };
  }
  return { list: null, error: printable(String(r?.stderr ?? '').split('\n')[0]) };
}

/**
 * Reads the sidecar from Docker and evaluates it: every running container (an unlabelled one on the key volume or the
 * signer's network counts too), their networks, and every container that uses the key volume. Resolves to
 * { rows, locked, reasons }.
 */
export async function sidecarLock({ run = defaultRun, project = null, accept = [] } = {}) {
  const ps = run('docker', ['ps', '-q', '--no-trunc']);
  if (ps.error || ps.status == null) return { rows: [['!', 'sidecar', 'docker is not on the PATH or does not answer: the lock cannot be read from here', 'run `leeway-mcp doctor --sidecar` on the Docker host, as a user that may use Docker (never the bot)']], locked: false, reasons: ['no docker'] };
  if (ps.status !== 0) return { rows: [['✗', 'sidecar', `docker ps failed: ${printable(ps.stderr.split('\n')[0])}`, 'is the Docker daemon running, and may this user use it?']], locked: false, reasons: ['docker ps failed'] };
  const ids = ps.stdout.split(/\s+/).filter(Boolean);
  if (!ids.length) return evaluateLock([], [], { project, accept });
  const ins = inspectList(run, ['inspect', ...ids]);
  const containers = ins.list;
  if (!containers) return { rows: [['✗', 'sidecar', `docker inspect failed: ${ins.error}`, 'run it again; a container may have stopped']], locked: false, reasons: ['docker inspect failed'] };
  // the networks of the sidecar's own containers: the ones the network and signer checks read
  const mine = containers.filter((c) => roleOf(c) && (!project || c.Config?.Labels?.[PROJECT_LABEL] === project));
  const netNames = [...new Set(mine.flatMap(networksOf))].filter((n) => !['host', 'none'].includes(n));
  const networks = netNames.length ? inspectList(run, ['network', 'inspect', ...netNames]).list : [];
  // every container that uses the key volume, stopped ones too
  const sg = containers.find((c) => roleOf(c) === 'signer' && (!project || c.Config?.Labels?.[PROJECT_LABEL] === project));
  const keyName = sg ? mountsOf(sg).find((m) => m.Destination === '/data')?.Name : null;
  let keyVolumeUsers = null;
  if (keyName && /^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(keyName)) {
    const u = run('docker', ['ps', '-a', '-q', '--no-trunc', '--filter', `volume=${keyName}`]);
    if (u.status === 0) keyVolumeUsers = u.stdout.split(/\s+/).filter(Boolean);
  }
  return evaluateLock(containers, Array.isArray(networks) ? networks : [], { project, keyVolumeUsers, accept });
}

/** Prints the rows the way doctor does and resolves to the exit code: 0 when locked, 1 otherwise. */
export async function sidecarDoctor({ run, project = null, accept = [], out = console.log, version = '' } = {}) {
  const r = await sidecarLock({ run, project, accept });
  out(`Leeway doctor --sidecar${version ? ` · v${version}` : ''}`);
  for (const [mark, label, detail, fix] of r.rows) {
    out(`  ${mark} ${label.padEnd(20)} ${detail}`);
    if (fix) out(`      fix: ${fix}`);
  }
  out(`\n${r.locked ? (r.accepted?.length ? `LOCKED with accepted exceptions: ${r.accepted.map(printable).join(', ')}` : 'LOCKED') : 'NOT LOCKED'}`);
  return r.locked ? 0 : 1;
}
