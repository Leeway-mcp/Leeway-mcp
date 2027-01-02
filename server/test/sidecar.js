// The sidecar (1.14, docs/SIDECAR.md), offline: no Docker, no network.
//   - `doctor --sidecar` (sidecar.js) on recorded `docker inspect` / `docker network inspect` shapes: the lock and
//     each way to break it (the bot mounts the key, reaches the signer or the internet, has the Docker socket, holds a
//     key of its own; the firewall unhardened or forwarding elsewhere), and the CLI around it;
//   - `signer-rpc` (signer-rpc.js) against the example's mock chain: what it signs, for whom, on which chain, what it
//     refuses, the token, the health check;
//   - the compose recipe and env examples say what the guide says (text checks: no YAML parser in the dependencies);
//   - the offline end-to-end demo (examples/trading-bot-sidecar/demo-offline.mjs): a capped trade through, an over-limit
//     one held and approved, a stop refusing the next, through real `proxy` and `signer-rpc` processes and viem.
import fs from 'node:fs';
import nodeNet from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { verifyMessage, verifyTypedData, parseTransaction, recoverTransactionAddress, toHex } from 'viem';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const SERVER = path.join(HERE, '..', 'src', 'index.js');
const { evaluateLock, sidecarLock, hardeningGaps, ROLE_LABEL } = await import('../src/sidecar.js');
const { signerRpcSettings, startSignerRpc, signerRpcHealth, SIGNER_RPC_NAME } = await import('../src/signer-rpc.js');
const { startMockChain } = await import(pathToFileURL(path.join(ROOT, 'examples/trading-bot-sidecar/mock-chain.mjs')).href);

let failed = 0;
const check = (name, cond, extra = '') => { console.log(`${cond ? '✓' : '✕'} ${name}${extra && !cond ? `  · ${extra}` : ''}`); if (!cond) failed++; };

/* ---------------- doctor --sidecar: fixtures in the shape docker inspect prints ---------------- */
console.log('— doctor --sidecar');
const HARD = { ReadonlyRootfs: true, CapDrop: ['ALL'], CapAdd: null, SecurityOpt: ['no-new-privileges:true'], Privileged: false, NetworkMode: 'leeway-sidecar_bot-net', PidMode: '' };
const label = (role, service) => ({ [ROLE_LABEL]: role, 'com.docker.compose.project': 'leeway-sidecar', 'com.docker.compose.service': service });
const net = (names, aliases = {}) => Object.fromEntries(names.map((n) => [n, { Aliases: aliases[n] ?? [], DNSNames: aliases[n] ?? [], IPAddress: '' }]));
const ENTRY = ['node', '/app/src/index.js'];
const bind = (src, dst) => ({ Type: 'bind', Source: src, Destination: dst, RW: true, Mode: '', Propagation: 'rprivate' });
const vol = (name, dest = '/data') => ({ Type: 'volume', Name: name, Source: `/var/lib/docker/volumes/${name}/_data`, Destination: dest, RW: true });
function world(mut = (w) => w) {
  const w = {
    signer: { Id: 'sig1', Name: '/leeway-sidecar-signer-1', State: { Running: true, Health: { Status: 'healthy' } }, Config: { User: '65532:65532', Labels: label('signer', 'signer'), Env: ['LEEWAY_SIGNER_RPC_TOKEN=abcdefabcdefabcdefabcdef0123', 'LEEWAY_SIGNER_RPC_UPSTREAM=https://sepolia.base.org', 'LEEWAY_SIGNER_RPC_HOST=10.254.254.2'], Hostname: 'sig1', Entrypoint: ENTRY, Cmd: ['signer-rpc'] }, HostConfig: { ...HARD, NetworkMode: 'leeway-sidecar_signer-net', PortBindings: {} }, Mounts: [vol('leeway-sidecar_leeway-key')], NetworkSettings: { Ports: { '8546/tcp': null }, Networks: { ...net(['leeway-sidecar_signer-net', 'leeway-sidecar_signer-egress'], { 'leeway-sidecar_signer-net': ['leeway-sidecar-signer-1', 'signer'] }), 'leeway-sidecar_signer-net': { Aliases: ['leeway-sidecar-signer-1', 'signer'], DNSNames: ['leeway-sidecar-signer-1', 'signer'], IPAddress: '10.254.254.2' } } } },
    firewall: { Id: 'fw1', Name: '/leeway-sidecar-firewall-1', State: { Running: true, Health: { Status: 'healthy' } }, Config: { User: '65532:65532', Labels: label('firewall', 'firewall'), Env: ['LEEWAY_PROXY_UPSTREAM=http://signer:8546/abcdefabcdefabcdefabcdef0123', 'LEEWAY_PROXY_CLIENT_TOKENS=bot=0123456789abcdef0123456789'], Entrypoint: ENTRY, Cmd: ['proxy'] }, HostConfig: { ...HARD }, Mounts: [vol('leeway-sidecar_leeway-state')], NetworkSettings: { Networks: net(['leeway-sidecar_bot-net', 'leeway-sidecar_signer-net', 'leeway-sidecar_egress'], { 'leeway-sidecar_bot-net': ['firewall'], 'leeway-sidecar_signer-net': ['firewall'] }) } },
    bot: { Id: 'bot1', Name: '/leeway-sidecar-bot-1', State: { Running: true }, Config: { User: '10000:10000', Labels: label('bot', 'bot'), Env: ['FIREWALL_RPC_URL=http://firewall:8545', 'FIREWALL_RPC_TOKEN=0123456789abcdef0123456789', 'NODE_ENV=production'], Entrypoint: ['docker-entrypoint.sh'], Cmd: ['node', 'bot.mjs'] }, HostConfig: { ...HARD }, Mounts: [], NetworkSettings: { Networks: net(['leeway-sidecar_bot-net']) } },
    extra: [],
  };
  mut(w);
  const cs = [w.signer, w.firewall, w.bot, w.other, ...w.extra].filter(Boolean);
  const member = (n) => Object.fromEntries(cs.filter((c) => Object.hasOwn(c.NetworkSettings?.Networks ?? {}, n)).map((c) => [c.Id, { Name: c.Name.slice(1) }]));
  const names = [...new Set(cs.flatMap((c) => Object.keys(c.NetworkSettings?.Networks ?? {})))];
  const networks = names.map((n) => ({ Name: n, Internal: w.internal?.[n] ?? !/egress/.test(n), Containers: member(n) }));
  return { containers: cs, networks };
}
const lock = (mut, o = {}) => { const { containers, networks } = world(mut); return evaluateLock(containers, networks, { project: 'leeway-sidecar', ...o }); };
const row = (r, l) => r.rows.find((x) => x[1] === l);
const rowsOf = (r, l) => r.rows.filter((x) => x[1] === l);
const text = (r) => r.rows.map((x) => x.join(' ')).join('\n');

const good = lock();
check('the recipe as deployed: LOCKED', good.locked, text(good));
check('… key: the signer only mounts the key volume', row(good, 'lock: key')?.[0] === '✓' && /leeway-sidecar_leeway-key, mounted by the signer only/.test(row(good, 'lock: key')[2]));
check('… network: the bot is on an internal network with the firewall only', row(good, 'lock: network')?.[0] === '✓' && /internal, no route out/.test(row(good, 'lock: network')[2]));
check('… isolation: firewall and signer hardened, no bot socket', row(good, 'lock: isolation')?.[0] === '✓');
check('… firewall: healthy, forwards to the signer, the token not shown', row(good, 'lock: firewall')?.[0] === '✓' && !text(good).includes('abcdefabcdef'));
check('… the summary says LOCKED and that it is Docker\'s view, not proof', /^LOCKED in compose project leeway-sidecar: .*not proof.*Docker daemon/.test(row(good, 'sidecar lock')?.[2] ?? ''));

const k1 = lock((w) => { w.bot.Mounts = [vol('leeway-sidecar_leeway-key', '/stolen')]; });
check('the bot mounts the key volume: ✗ key, NOT LOCKED', !k1.locked && row(k1, 'lock: key')?.[0] === '✗' && /mounted by the bot \(the volume, a host folder that holds it, or volumes_from\): the bot can read the wallet key/.test(row(k1, 'lock: key')[2]), text(k1));
const k2 = lock((w) => { w.bot.Mounts = [{ Type: 'bind', Source: '/var/lib/docker/volumes/leeway-sidecar_leeway-key/_data', Destination: '/k', RW: false }]; });
check('… also as a bind mount of the volume\'s host folder', !k2.locked && row(k2, 'lock: key')?.[0] === '✗');
const k3 = lock((w) => { w.firewall.Mounts.push(vol('leeway-sidecar_leeway-key', '/key')); });
check('the firewall mounts the key volume too: ✗ (only the signer holds the key)', !k3.locked && row(k3, 'lock: key')?.[0] === '✗' && /also mounted by the firewall/.test(row(k3, 'lock: key')[2]));
const k4 = lock((w) => { w.bot.Config.Env.push('TRADER_PRIVATE_KEY=0x' + 'ab'.repeat(32)); });
check('a key of its own in the bot env: ! named, value never shown, NOT LOCKED', !k4.locked && rowsOf(k4, 'lock: key').some((x) => x[0] === '!' && /TRADER_PRIVATE_KEY/.test(x[2])) && !text(k4).includes('abab'));
const k5 = lock((w) => { w.bot.Config.Env.push('SOMETHING=' + 'cd'.repeat(32)); });
check('… a 64-hex value under any name too', !k5.locked && rowsOf(k5, 'lock: key').some((x) => /SOMETHING/.test(x[2])) && !text(k5).includes('cdcd'));
const k6 = lock((w) => { w.signer.Mounts = []; });
check('a signer without a /data volume: ✗ key', !k6.locked && row(k6, 'lock: key')?.[0] === '✗');

const n1 = lock((w) => { w.internal = { 'leeway-sidecar_bot-net': false }; });
check('the bot network is not internal: ✗ network (a route out)', !n1.locked && row(n1, 'lock: network')?.[0] === '✗' && /not internal/.test(row(n1, 'lock: network')[2]));
const n2 = lock((w) => { w.signer.NetworkSettings.Networks['leeway-sidecar_bot-net'] = { Aliases: [] }; });
check('the signer on the bot network: ✗ network, the key holder named', !n2.locked && /the signer is on network leeway-sidecar_bot-net too: the bot could reach the key holder/.test(row(n2, 'lock: network')?.[2] ?? ''), text(n2));
const n3 = lock((w) => { w.bot.NetworkSettings.Networks['leeway-sidecar_egress'] = { Aliases: [] }; });
check('the bot also on the egress network: ✗ network', !n3.locked && row(n3, 'lock: network')?.[0] === '✗');
const n4 = lock((w) => { w.bot.HostConfig.NetworkMode = 'host'; w.bot.NetworkSettings.Networks = { host: {} }; });
check('the bot on the host network: ✗', !n4.locked && /host network/.test(row(n4, 'lock: network')?.[2] ?? ''));
const n5 = lock((w) => { w.bot.HostConfig.NetworkMode = 'container:fw1'; });
check('the bot in another container\'s namespace: ✗', !n5.locked && row(n5, 'lock: network')?.[0] === '✗');
const n6 = lock((w) => { w.other = { Id: 'x1', Name: '/redis', State: { Running: true }, Config: { Labels: {} }, HostConfig: {}, Mounts: [], NetworkSettings: { Networks: net(['leeway-sidecar_bot-net']) } }; });
check('another container on the bot network: ✗ (it may route out)', !n6.locked && /redis is on network/.test(row(n6, 'lock: network')?.[2] ?? ''));

const i1 = lock((w) => { w.bot.Mounts = [{ Type: 'bind', Source: '/var/run/docker.sock', Destination: '/var/run/docker.sock' }]; });
check('the Docker socket in the bot: ✗ isolation', !i1.locked && /Docker socket is mounted/.test(rowsOf(i1, 'lock: isolation').map((x) => x[2]).join(' ')));
const i2 = lock((w) => { w.firewall.HostConfig.ReadonlyRootfs = false; w.firewall.Config.User = ''; });
check('the firewall writable and root: ✗ isolation, both named', !i2.locked && /the firewall: runs as root, root filesystem writable/.test(row(i2, 'lock: isolation')?.[2] ?? ''));
check('hardeningGaps: privileged, cap_add, the socket', hardeningGaps({ Config: { User: '1' }, HostConfig: { ReadonlyRootfs: true, CapDrop: ['ALL'], CapAdd: ['NET_ADMIN'], SecurityOpt: ['no-new-privileges:true'], Privileged: true }, Mounts: [{ Source: '/run/docker.sock' }] }).join(',') === 'capabilities not all dropped,privileged,Docker socket mounted');

// sidecar review round 2 (H1, M2, L3, Info): the shapes probe c-doctor.mjs found reading as LOCKED
const iso = (r) => rowsOf(r, 'lock: isolation').map((x) => x[2]).join(' | ');
const keyRows = (r) => rowsOf(r, 'lock: key').filter((x) => x[0] === '✗').map((x) => x[2]).join(' | ');
const sgRows = (r) => rowsOf(r, 'lock: signer').filter((x) => x[0] === '✗').map((x) => x[2]).join(' | ');
const h1 = lock((w) => { w.bot.Config.User = ''; w.bot.Mounts = [bind('/', '/host')]; });
check('H1: the bot as root with the host\'s / mounted: ✗ key (a folder that holds the key volume) and ✗ isolation', !h1.locked && /mounted by the bot .*host folder that holds it/.test(keyRows(h1)) && /bind-mounts the host folder \/, which holds every container volume/.test(iso(h1)) && /runs as root/.test(iso(h1)), text(h1));
for (const [src, re] of [['/var/lib/docker', /holds every container volume/], ['/var/lib/docker/volumes', /holds every container volume/], ['/var/run', /container daemon's sockets/], ['/run', /container daemon's sockets/], ['/proc', /every process/], ['/var', /holds every container volume/]]) {
  const r = lock((w) => { w.bot.Mounts = [bind(src, '/h')]; });
  check(`H1: the bot bind-mounts the host folder ${src}: ✗ isolation`, !r.locked && re.test(iso(r)), text(r));
}
const h2 = lock((w) => { w.bot.Mounts = [bind('/home/me/bot-data', '/data')]; });
check('H1: an ordinary host folder in the bot is not flagged (LOCKED)', h2.locked, text(h2));
const h3 = lock((w) => { w.bot.Mounts = [bind('/run/user/1000/docker.sock', '/docker.sock')]; });
check('H1: a rootless Docker socket (/run/user/1000/docker.sock): ✗ isolation', !h3.locked && /Docker socket is mounted/.test(iso(h3)));
const h3b = lock((w) => { w.bot.Mounts = [bind('/run/podman/podman.sock', '/var/run/x.sock')]; });
check('H1: a Podman socket: ✗ isolation', !h3b.locked && /Docker socket is mounted/.test(iso(h3b)));
const h4 = lock((w) => { w.bot.Config.Env.push('DOCKER_HOST=tcp://172.17.0.1:2375'); });
check('H1: DOCKER_HOST in the bot environment: ✗ isolation', !h4.locked && /DOCKER_HOST in its environment/.test(iso(h4)));
const h5 = lock((w) => { w.bot.HostConfig.PidMode = 'container:sig1'; w.bot.Config.User = '65532:65532'; });
check('H1: the bot in the signer\'s pid namespace as uid 65532: ✗ key and ✗ isolation (the signer\'s pid namespace, its user)', !h5.locked && /bot shares the signer's pid namespace/.test(keyRows(h5)) && /shares the signer's pid namespace/.test(iso(h5)) && /runs as the signer's user \(65532\)/.test(iso(h5)), text(h5));
const h5b = lock((w) => { w.bot.HostConfig.IpcMode = 'host'; });
check('H1: the bot in the host ipc namespace: ✗ isolation', !h5b.locked && /the host's ipc namespace/.test(iso(h5b)));
const h6 = lock((w) => { w.bot.Config.User = ''; w.bot.HostConfig.CapDrop = null; w.bot.HostConfig.CapAdd = ['SYS_PTRACE', 'SYS_ADMIN']; w.bot.HostConfig.Devices = [{ PathOnHost: '/dev/sda', PathInContainer: '/dev/sda', CgroupPermissions: 'rwm' }]; });
check('H1: the bot as root with SYS_PTRACE, SYS_ADMIN and /dev/sda: ✗ isolation, each named', !h6.locked && /runs as root/.test(iso(h6)) && /adds capabilities \(SYS_PTRACE, SYS_ADMIN\)/.test(iso(h6)) && /host devices \(\/dev\/sda\)/.test(iso(h6)));
const h7 = lock((w) => { w.bot.Config.User = '0'; });
check('H1: the bot as uid 0: ✗', !h7.locked && /runs as root/.test(iso(h7)));
const h8 = lock((w) => { w.signer.HostConfig.PortBindings = { '8546/tcp': [{ HostIp: '', HostPort: '8546' }] }; w.signer.NetworkSettings.Ports = { '8546/tcp': [{ HostIp: '0.0.0.0', HostPort: '8546' }] }; });
check('H1: the signer publishes 8546 on the host: ✗ signer', !h8.locked && /publishes 8546\/tcp on the host/.test(sgRows(h8)), text(h8));
const h9 = lock((w) => { w.firewall.NetworkSettings.Ports = { '8545/tcp': [{ HostIp: '127.0.0.1', HostPort: '8545' }] }; });
check('H1: the firewall publishes 8545: a warning (it still needs a token), LOCKED', h9.locked && rowsOf(h9, 'lock: isolation').some((x) => x[0] === '!' && /publishes 8545\/tcp/.test(x[2])), text(h9));
const backup = { Id: 'x1', Name: '/backup', State: { Running: true }, Config: { User: '', Labels: {} }, HostConfig: { NetworkMode: 'bridge' }, Mounts: [vol('leeway-sidecar_leeway-key', '/backup')], NetworkSettings: { Networks: net(['bridge']) } };
const h10 = lock((w) => { w.extra.push(backup); });
check('H1: an unlabelled container mounts the key volume: ✗ key, named', !h10.locked && /also mounted by the container backup/.test(keyRows(h10)), text(h10));
const h11 = lock((w) => { w.extra.push({ ...backup, Id: 'x2', Name: '/node-exporter', Mounts: [bind('/', '/host', true)] }); });
check('H1: an unlabelled container with the host\'s / (a monitoring agent): ✗ key, worded as a host-level agent, the fix names --accept', !h11.locked && /container node-exporter is a host-level agent that can read every file on this host/.test(keyRows(h11)) && rowsOf(h11, 'lock: key').some((x) => /--accept node-exporter/.test(x[3] ?? '')), text(h11));
// R2-3: --accept <container> for an audited host-level agent
const exporter = { ...backup, Id: 'x2', Name: '/node-exporter', Mounts: [bind('/', '/host')] };
const cadvisor = { ...backup, Id: 'x2c', Name: '/cadvisor', Mounts: [bind('/var/lib/docker', '/var/lib/docker')] };
const a1 = lock((w) => { w.extra.push(exporter, cadvisor); }, { accept: ['node-exporter', 'cadvisor'] });
check('R2-3: node-exporter and cadvisor accepted: LOCKED with accepted exceptions, each still on the report as a warning', a1.locked && /^LOCKED with accepted exceptions: node-exporter, cadvisor/.test(row(a1, 'sidecar lock')?.[2] ?? '') && rowsOf(a1, 'lock: key').filter((x) => x[0] === '!' && /Accepted with --accept/.test(x[2])).length === 2 && a1.accepted.length === 2, text(a1));
const a2 = lock((w) => { w.extra.push(exporter, cadvisor); }, { accept: ['node-exporter'] });
check('R2-3: only the one accepted: cadvisor still ✗, NOT LOCKED', !a2.locked && /cadvisor is a host-level agent/.test(keyRows(a2)));
const a3 = lock((w) => { w.bot.Mounts = [vol('leeway-sidecar_leeway-key', '/k')]; }, { accept: ['bot', 'leeway-sidecar-bot-1'] });
check('R2-3: a bot is never accepted: NOT LOCKED, and the --accept that matched nothing is named', !a3.locked && /mounted by the bot/.test(keyRows(a3)) && rowsOf(a3, 'sidecar').some((x) => x[0] === '!' && /--accept bot matches no container/.test(x[2])));
// R3-2 / R3-3: what --accept never covers
const nodeEx = { Id: 'ne0123456789abcdef', Name: '/node-exporter', State: { Running: true }, Config: { User: '65534', Labels: {} }, HostConfig: { NetworkMode: 'host', PidMode: 'host' }, Mounts: [bind('/', '/host')], NetworkSettings: { Networks: {} } };
const a5 = lock((w) => { w.extra.push(nodeEx); }, { accept: ['ne0123456789'] });
check('R3-3: accepted by a 12-character id prefix: LOCKED with accepted exceptions', a5.locked && /accepted exceptions: ne0123456789/.test(row(a5, 'sidecar lock')?.[2] ?? ''), text(a5));
const a6 = lock((w) => { w.extra.push(nodeEx); }, { accept: ['ne012345678'] });
check('R3-3: an 11-character id prefix accepts nothing', !a6.locked);
const a7 = lock((w) => { w.extra.push(nodeEx, { ...backup, Id: 'zz9', Name: '/ne0123456789', Mounts: [vol('leeway-sidecar_leeway-key', '/k')] }); }, { accept: ['ne0123456789'] });
check('R3-3: a container named like the accepted id prefix: ambiguous, accepts nothing, NOT LOCKED, said so', !a7.locked && rowsOf(a7, 'sidecar').some((x) => /matches 2 containers/.test(x[2])), text(a7));
const a8 = lock((w) => { w.extra.push({ ...backup, Id: 'x10', Name: '/backup2' }); }, { accept: ['backup2'] });
check('R3-3: a container that mounts the key volume itself is never accepted', !a8.locked && rowsOf(a8, 'sidecar').some((x) => /not a host-wide bind/.test(x[2])), text(a8));
const a9 = lock((w) => { w.extra.push({ ...backup, Id: 'dbg', Name: '/debug', Mounts: [], HostConfig: { PidMode: 'container:sig1' } }); }, { accept: ['debug'] });
check('R3-3: a container in the signer\'s pid namespace is never accepted', !a9.locked && /debug shares the signer's pid namespace/.test(keyRows(a9)) && rowsOf(a9, 'sidecar').some((x) => /not a host-wide bind/.test(x[2])));
const a10 = lock((w) => { w.extra.push({ ...nodeEx, Id: 'bx1', Name: '/other-bot', Config: { User: '65534', Labels: { [ROLE_LABEL]: 'bot', 'com.docker.compose.project': 'elsewhere' } } }); }, { accept: ['other-bot'] });
check('R3-2: a container labelled bot in another project is never accepted', !a10.locked && rowsOf(a10, 'sidecar').some((x) => /sidecar role, which is never accepted/.test(x[2])), text(a10));
const a11 = lock((w) => { w.extra.push({ ...nodeEx, Mounts: [bind('/', '/host'), vol('leeway-sidecar_leeway-key', '/k')] }); }, { accept: ['node-exporter'] });
check('R3-3: a host-wide agent that also mounts the key volume itself: not accepted', !a11.locked);
const a4 = lock(() => {}, { accept: ['ghost'] });
check('R2-3: --accept of a name with no finding: a warning, the verdict stays plain LOCKED', a4.locked && /^LOCKED in compose project/.test(row(a4, 'sidecar lock')?.[2] ?? '') && rowsOf(a4, 'sidecar').some((x) => /--accept ghost matches no container/.test(x[2])));
const h12 = lock((w) => { w.extra.push({ ...backup, Id: 'x3', Name: '/debug', Mounts: [], HostConfig: { PidMode: 'container:leeway-sidecar-signer-1' } }); });
check('H1: an unlabelled container in the signer\'s pid namespace (by name): ✗ key', !h12.locked && /container debug shares the signer's pid namespace: .*read its memory/.test(keyRows(h12)));
const h13 = lock((w) => { w.extra.push({ ...backup, Id: 'x4', Name: '/sidekick', Mounts: [], HostConfig: { NetworkMode: 'container:sig1' } }); });
check('H1: an unlabelled container in the signer\'s network namespace: ✗ key', !h13.locked && /sidekick shares the signer's network namespace/.test(keyRows(h13)));
const h14 = lock((w) => { w.extra.push({ ...backup, Id: 'x5', Name: '/copy', Mounts: [], HostConfig: { VolumesFrom: ['leeway-sidecar-signer-1:ro'] } }); });
check('H1: --volumes-from the signer: ✗ key', !h14.locked && /also mounted by the container copy/.test(keyRows(h14)));
// R2-1: a user given as a name says nothing about the uid
for (const u of ['leeway', 'leeway:leeway', 'node']) {
  const r = lock((w) => { w.bot.Config.User = u; });
  check(`R2-1: the bot's user "${u}" (a name): ✗ isolation, cannot tell its uid`, !r.locked && /its user is a name .*cannot tell its uid/.test(iso(r)), text(r));
}
const u2 = lock((w) => { w.bot.Config.User = '10000:65532'; });
check('R2-1: the bot in the signer\'s group (10000:65532): ✗', !u2.locked && /its group is the signer's \(65532\)/.test(iso(u2)));
const u3 = lock((w) => { w.bot.HostConfig.GroupAdd = ['65532']; });
check('R2-1: group_add 65532: ✗', !u3.locked && /its group is the signer's/.test(iso(u3)));
const u4 = lock((w) => { w.bot.HostConfig.GroupAdd = ['docker']; });
check('R2-1: group_add by name: ✗, cannot tell the gid', !u4.locked && /group docker is a name/.test(iso(u4)));
// R3-1: Docker reads leading zeros: compared as numbers
for (const [u, ga, re] of [['00', null, /runs as root/], ['00:0', null, /runs as root/], ['065532', null, /signer's user \(065532\)/], ['10000:065532', null, /its group is the signer's \(065532\)/], ['10000:10000', ['065532'], /its group is the signer's \(065532\)/]]) {
  const r = lock((w) => { w.bot.Config.User = u; if (ga) w.bot.HostConfig.GroupAdd = ga; });
  check(`R3-1: bot user "${u}"${ga ? ` with group_add ${JSON.stringify(ga)}` : ''}: NOT LOCKED`, !r.locked && re.test(iso(r)), text(r));
}
check('R3-1: a firewall running as "00": hardening ✗ root', !lock((w) => { w.firewall.Config.User = '00'; }).locked);
const u5 = lock((w) => { w.bot.Config.User = '10000'; });
check('R2-1: a numeric uid without a group: LOCKED', u5.locked, text(u5));
const u6 = lock((w) => { w.bot.HostConfig.SecurityOpt = ['no-new-privileges:true', 'seccomp=unconfined']; });
check('a bot with seccomp=unconfined: a warning, still LOCKED', u6.locked && rowsOf(u6, 'lock: isolation').some((x) => x[0] === '!' && /seccomp=unconfined/.test(x[2])));
// R2-2: the firewall's state volume (approvals, the stop, the ledger)
const stRows = (r) => rowsOf(r, 'lock: state').filter((x) => x[0] === '✗').map((x) => x[2]).join(' | ');
check('R2-2: the recipe: ✓ state, mounted by the firewall only', row(good, 'lock: state')?.[0] === '✓' && /leeway-sidecar_leeway-state, mounted by the firewall/.test(row(good, 'lock: state')[2]));
const sv1 = lock((w) => { w.bot.Mounts = [vol('leeway-sidecar_leeway-state', '/state')]; });
check('R2-2: the bot mounts the state volume: ✗ state, it could approve its own trades', !sv1.locked && /mounted by the bot .*approve its own trades/.test(stRows(sv1)), text(sv1));
const sv2 = lock((w) => { w.bot.HostConfig.VolumesFrom = ['leeway-sidecar-firewall-1']; });
check('R2-2: the bot with volumes_from: firewall: ✗ state', !sv2.locked && /mounted by the bot/.test(stRows(sv2)));
const sv3 = lock((w) => { w.extra.push({ ...backup, Id: 'x8', Name: '/sync', Mounts: [vol('leeway-sidecar_leeway-state', '/s')] }); });
check('R2-2: an unlabelled container on the state volume: ✗ state', !sv3.locked && /also mounted by the container sync/.test(stRows(sv3)));
const sv4 = lock((w) => { w.extra.push({ Id: 'x9', Name: '/leeway-sidecar-owner-run-1', State: { Running: true }, Config: { User: '65532:65532', Labels: label('owner', 'owner') }, HostConfig: { ...HARD, NetworkMode: 'none' }, Mounts: [vol('leeway-sidecar_leeway-state'), bind('/etc/leeway-owner', '/run/leeway-owner')], NetworkSettings: { Networks: {} } }); });
check('R2-2: the owner CLI service on the state volume: allowed, LOCKED', sv4.locked, text(sv4));
const h15 = lock(() => {}, { keyVolumeUsers: ['sig1', 'old123456789abcdef'] });
check('H1: a stopped container on the key volume: a warning, still LOCKED', h15.locked && rowsOf(h15, 'lock: key').some((x) => x[0] === '!' && /1 stopped container \(old123456789\)/.test(x[2])));

const m1 = lock((w) => { w.extra.push({ Id: 'x6', Name: '/impostor', State: { Running: true }, Config: { User: '', Labels: {} }, HostConfig: {}, Mounts: [], NetworkSettings: { Networks: net(['leeway-sidecar_signer-net'], { 'leeway-sidecar_signer-net': ['signer'] }) } }); });
check('M2/L3: an unlabelled container on signer-net (alias "signer"): ✗ signer, named', !m1.locked && /signer's network leeway-sidecar_signer-net also holds container impostor/.test(sgRows(m1)), text(m1));
const m2 = lock((w) => { w.extra.push({ Id: 'x7', Name: '/leeway-sidecar-leeway-run-1', State: { Running: true }, Config: { User: '65532:65532', Labels: label('cli', 'leeway') }, HostConfig: { ...HARD }, Mounts: [vol('leeway-sidecar_leeway-state')], NetworkSettings: { Networks: net(['leeway-sidecar_egress']) } }); });
check('M2: the CLI on egress (it has the signer token in firewall.env) does not share a network with the signer: LOCKED', m2.locked, text(m2));
const m3 = lock((w) => { w.extra.push({ Id: 'x7', Name: '/leeway-sidecar-leeway-run-1', State: { Running: true }, Config: { User: '65532:65532', Labels: label('cli', 'leeway') }, HostConfig: { ...HARD }, Mounts: [], NetworkSettings: { Networks: net(['leeway-sidecar_signer-egress']) } }); });
check('M2: another container on the signer\'s egress network: ✗ signer', !m3.locked && /signer-egress also holds cli \(leeway\)/.test(sgRows(m3)), text(m3));
const m4 = lock((w) => { w.signer.Config.Env[2] = 'LEEWAY_SIGNER_RPC_HOST=0.0.0.0'; });
check('M2: the signer listening on 0.0.0.0 with two networks: a warning to pin its address', rowsOf(m4, 'lock: signer').some((x) => x[0] === '!' && /listens on every network/.test(x[2])));
const m5 = lock((w) => { w.signer.Config.Env[2] = 'LEEWAY_SIGNER_RPC_HOST=10.254.254.9'; });
check('M2: the signer listening on an address it does not have on signer-net: a warning', rowsOf(m5, 'lock: signer').some((x) => x[0] === '!' && /not its address/.test(x[2])));
check('M2: the recipe\'s signer: ✓ signer row, its networks shared with the firewall only', row(good, 'lock: signer')?.[0] === '✓' && /signer-net, leeway-sidecar_signer-egress\) with the firewall only/.test(row(good, 'lock: signer')[2]));

const l1 = lock((w) => { w.firewall.Config.Entrypoint = []; w.firewall.Config.Cmd = ['socat', 'TCP-LISTEN:8545,fork', 'TCP:signer:8546']; w.firewall.Config.Image = 'alpine/socat'; });
check('L3: a container labelled firewall that runs socat: ✗ firewall, not the firewall', !l1.locked && /does not run `leeway-mcp proxy` \(it runs socat/.test(row(l1, 'lock: firewall')?.[2] ?? ''), text(l1));
const l2 = lock((w) => { w.firewall.Config.Cmd = ['proxy', '--upstream', 'https://some-node-with-unlocked-key:8545']; });
check('L3: the firewall\'s --upstream flag overrides its environment: ✗ firewall upstream', !l2.locked && /forwards to some-node-with-unlocked-key \(its --upstream flag\)/.test(row(l2, 'lock: firewall')?.[2] ?? ''), text(l2));
const l3 = lock((w) => { w.firewall.Config.Cmd = ['firewall']; });
check('L3: `firewall` (the alias of proxy) reads as the firewall: LOCKED', l3.locked);
const l4 = lock((w) => { w.signer.Config.Cmd = ['http']; });
check('L3: a signer that does not run signer-rpc: ✗ signer', !l4.locked && /does not run `leeway-mcp signer-rpc`/.test(sgRows(l4)));
const l5 = lock((w) => { w.signer.Config.Entrypoint = ['sh', '-c']; w.signer.Config.Cmd = ['cat /data/agent-key.json']; });
check('L3: a signer with another entrypoint: ✗ signer', !l5.locked && /does not run `leeway-mcp signer-rpc` \(it runs sh\)/.test(sgRows(l5)));
const i3 = lock((w) => { w.bot.Config.Env.push('UPSTREAM=http://signer:8546/abcdefabcdefabcdefabcdef0123'); });
check('Info: the signer token in the bot environment: ✗ key, the name shown, the value not', !i3.locked && /signer's token in its environment \(UPSTREAM;/.test(keyRows(i3)) && !text(i3).includes('abcdefabcdef'));
const i4 = lock((w) => { w.firewall.Config.Env[1] = 'LEEWAY_PROXY_CLIENT_TOKENS=bot=abcdefabcdefabcdefabcdef0123'; });
check('Info: the signer token reused as a firewall client token: ✗ signer', !i4.locked && /also a firewall client token/.test(sgRows(i4)) && !text(i4).includes('abcdefabcdef'));
const i5 = lock((w) => { delete w.firewall.State.Health; });
check('a firewall without a healthcheck: LOCKED, and the row says so', i5.locked && /running \(no healthcheck\)/.test(row(i5, 'lock: firewall')?.[2] ?? ''));
const i6 = lock((w) => { w.signer.HostConfig.SecurityOpt = ['no-new-privileges=true']; });
check('security_opt written as no-new-privileges=true: hardened (LOCKED)', i6.locked);

const f1 = lock((w) => { w.firewall.Config.Env[0] = 'LEEWAY_PROXY_UPSTREAM=https://base-sepolia-rpc.publicnode.com'; });
check('the firewall forwards to a public node, not the signer: ✗ firewall', !f1.locked && /not to the signer/.test(row(f1, 'lock: firewall')?.[2] ?? ''));
const f2 = lock((w) => { w.firewall.State.Health.Status = 'unhealthy'; });
check('an unhealthy firewall: ✗', !f2.locked && row(f2, 'lock: firewall')?.[0] === '✗');
const f3 = lock((w) => { delete w.firewall; });
check('no firewall: ✗', !f3.locked && /no firewall container/.test(text(f3)));
const f4 = lock((w) => { delete w.bot; });
check('no bot labelled: ! and not LOCKED (nothing proves the bot\'s side)', !f4.locked && row(f4, 'lock: bot')?.[0] === '!');
const f5 = evaluateLock([], [], {});
check('nothing running: ✗ sidecar, how to start it', !f5.locked && /docker compose up -d/.test(f5.rows[0][3]));

// sidecarLock: the docker commands, through an injected runner
const { containers, networks } = world();
const calls = [];
const fake = (cmd, args) => {
  calls.push([cmd, ...args].join(' '));
  if (args[0] === 'ps') return { status: 0, stdout: containers.map((c) => c.Id).join('\n') + '\n', stderr: '' };
  if (args[0] === 'inspect') return { status: 0, stdout: JSON.stringify(containers), stderr: '' };
  if (args[0] === 'network') return { status: 0, stdout: JSON.stringify(networks), stderr: '' };
  return { status: 1, stdout: '', stderr: 'unexpected' };
};
const viaDocker = await sidecarLock({ run: fake, project: 'leeway-sidecar' });
check('sidecarLock reads every running container (unlabelled ones count), inspect, network inspect and the key volume\'s users', viaDocker.locked && calls[0] === 'docker ps -q --no-trunc' && calls.some((c) => c.startsWith('docker network inspect')) && calls.includes('docker ps -a -q --no-trunc --filter volume=leeway-sidecar_leeway-key'), calls.join(' | '));
check('R2-4: only the sidecar\'s networks are inspected', calls.filter((c) => c.startsWith('docker network inspect')).every((c) => !/\bbridge\b/.test(c)));
// a container gone between ps and inspect: docker exits 1 but prints the others (R2-4)
const flaky = (cmd, args) => {
  if (args[0] === 'ps') return { status: 0, stdout: [...containers.map((c) => c.Id), 'gone1234567890'].join('\n'), stderr: '' };
  if (args[0] === 'inspect') return { status: 1, stdout: JSON.stringify(containers), stderr: 'Error: No such object: gone1234567890' };
  if (args[0] === 'network') return { status: 1, stdout: JSON.stringify(networks), stderr: 'Error: No such network: x' };
  return { status: 1, stdout: '', stderr: 'unexpected' };
};
check('R2-4: docker inspect exits 1 for a container gone since ps: the rest is still read, LOCKED', (await sidecarLock({ run: flaky, project: 'leeway-sidecar' })).locked);
let tries = 0;
const once = (cmd, args) => { if (args[0] === 'inspect' && tries++ === 0) return { status: 1, stdout: '', stderr: 'daemon busy' }; return fake(cmd, args); };
check('R2-4: an inspect that printed nothing is asked once more', (await sidecarLock({ run: once, project: 'leeway-sidecar' })).locked && tries === 2);
const otherProject = await sidecarLock({ run: fake, project: 'someone-else' });
check('… the project picks the sidecar by its compose label', !otherProject.locked && /no running container labelled/.test(otherProject.rows[0][2]));
const noDocker = await sidecarLock({ run: () => ({ status: null, stdout: '', stderr: '', error: new Error('ENOENT') }) });
check('no docker on the PATH: a warning, not LOCKED', !noDocker.locked && noDocker.rows[0][0] === '!' && /cannot be read from here/.test(noDocker.rows[0][2]));
const psFails = await sidecarLock({ run: () => ({ status: 1, stdout: '', stderr: 'permission denied while trying to connect to the Docker daemon socket\nmore' }) });
check('docker ps refused: ✗ with the first line of its error', !psFails.locked && /permission denied/.test(psFails.rows[0][2]) && !/more/.test(psFails.rows[0][2]));

// the CLI
const runCli = (args, env) => new Promise((ok) => {
  const c = spawn(process.execPath, [SERVER, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '', err = '';
  c.stdout.setEncoding('utf8').on('data', (d) => { out += d; });
  c.stderr.setEncoding('utf8').on('data', (d) => { err += d; });
  const t = setTimeout(() => c.kill(), 60_000);
  c.on('close', (status) => { clearTimeout(t); ok({ status, out, err }); });
});
const scratchBase = process.env.TMPDIR || process.env.TEMP || path.join(ROOT, '.tmp');
fs.mkdirSync(scratchBase, { recursive: true }); // on a CI runner with no TMPDIR/TEMP the fallback folder may not exist yet
const scratch = fs.mkdtempSync(path.join(scratchBase, 'leeway-sidecar-test-'));
const cliEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_'))), HOME: scratch, USERPROFILE: scratch, LEEWAY_CONFIG: 'none', PATH: path.dirname(process.execPath) };
const d1 = await runCli(['doctor', '--sidecar'], cliEnv);
check('`doctor --sidecar` without docker: exit 1, says so, NOT LOCKED', d1.status === 1 && /docker is not on the PATH/.test(d1.out) && /NOT LOCKED/.test(d1.out), d1.out + d1.err);
const d2a = await runCli(['doctor', '--accept', 'node-exporter'], cliEnv);
check('`doctor --accept` without --sidecar: a usage error (exit 2)', d2a.status === 2 && /--accept goes with --sidecar/.test(d2a.err));
const d2b = await runCli(['doctor', '--sidecar', '--accept', 'bad/name'], cliEnv);
check('`doctor --sidecar --accept` with a bad name: exit 2', d2b.status === 2 && /--accept takes a container name/.test(d2b.err));
const d2 = await runCli(['doctor', '--project', 'leeway-sidecar'], cliEnv);
check('`doctor --project` without --sidecar: a usage error (exit 2)', d2.status === 2 && /--project goes with --sidecar/.test(d2.err));
const d3 = await runCli(['doctor', '--sidecar', '--project', 'Bad Name'], cliEnv);
check('`doctor --sidecar --project` with a bad name: exit 2', d3.status === 2);
const d4 = await runCli(['signer-rpc', '--nope'], cliEnv);
check('`signer-rpc --nope`: unknown option, exit 2 with its usage line', d4.status === 2 && /usage: leeway-mcp signer-rpc/.test(d4.err));
const d5 = await runCli(['signer-rpc'], cliEnv);
check('`signer-rpc` without settings: refuses to start, names the upstream and the token', d5.status === 1 && /no upstream/.test(d5.err) && /no token/.test(d5.err));

/* ---------------- signer-rpc ---------------- */
console.log('— signer-rpc');
const T = 'test-signer-token-0123456789abcdef';
const st = (env, cli) => signerRpcSettings({ LEEWAY_SIGNER_RPC_TOKEN: T, LEEWAY_SIGNER_RPC_UPSTREAM: 'http://127.0.0.1:1', LEEWAY_SIGNER_RPC_CHAIN: 'base-sepolia', ...env }, cli);
check('settings: no chain is refused (M1: the owner names the chain, never the upstream)', st({ LEEWAY_SIGNER_RPC_CHAIN: '' }).errors.some((e) => /no chain: set LEEWAY_SIGNER_RPC_CHAIN/.test(e)) && !st({}).errors.length);
check('settings: eth_signTransaction off by default, on only by LEEWAY_SIGNER_RPC_SIGN_TRANSACTION=on (L1)', st({}).signTransaction === false && st({ LEEWAY_SIGNER_RPC_SIGN_TRANSACTION: 'on' }).signTransaction === true && st({ LEEWAY_SIGNER_RPC_SIGN_TRANSACTION: 'yes' }).errors.some((e) => /on or off/.test(e)));
check('settings: a short token is refused', st({ LEEWAY_SIGNER_RPC_TOKEN: 'short' }).errors.some((e) => /shorter than 16/.test(e)));
check('settings: a token with URL-unsafe characters is refused', st({ LEEWAY_SIGNER_RPC_TOKEN: 'a/b?c#d0123456789abcdef' }).errors.some((e) => /only letters/.test(e)));
check('settings: the signer token equal to a firewall client token is refused', st({ LEEWAY_PROXY_CLIENT_TOKENS: `bot=${T}` }).errors.some((e) => /firewall client token/.test(e)));
check('settings: equal to the agent token is refused', st({ LEEWAY_HTTP_TOKEN: T }).errors.some((e) => /equals LEEWAY_HTTP_TOKEN/.test(e)));
check('settings: a bad port and an unknown chain', st({ LEEWAY_SIGNER_RPC_PORT: '99999', LEEWAY_SIGNER_RPC_CHAIN: 'nochain' }).errors.length === 2);
check('settings: an upstream that is not http(s)', st({ LEEWAY_SIGNER_RPC_UPSTREAM: 'ws://x' }).errors.some((e) => /http\(s\)/.test(e)));
check('settings: defaults 127.0.0.1:8546, CLI flags win', st({}).host === '127.0.0.1' && st({}).port === 8546 && st({}, { port: '9000' }).port === 9000);

const chain = await startMockChain();
const acct = privateKeyToAccount(generatePrivateKey());
const other = privateKeyToAccount(generatePrivateKey());
const EXEC = { enabled: true, chains: ['base-sepolia'] };
const quiet = () => {};
const startErr = async (s, o) => { try { const r = await startSignerRpc(s, { account: acct, execution: EXEC, log: quiet, ...o }); await r.close(); return null; } catch (e) { return e.message; } };
const freePort = () => new Promise((ok) => { const x = nodeNet.createServer(); x.listen(0, '127.0.0.1', () => { const p = x.address().port; x.close(() => ok(p)); }); });
const ok0 = signerRpcSettings({ LEEWAY_SIGNER_RPC_TOKEN: T, LEEWAY_SIGNER_RPC_UPSTREAM: chain.url, LEEWAY_SIGNER_RPC_PORT: String(await freePort()), LEEWAY_SIGNER_RPC_CHAIN: 'base-sepolia', LEEWAY_SIGNER_RPC_SIGN_TRANSACTION: 'on' });
check('start: no key: refused, says init-wallet', /init-wallet/.test(await startErr(ok0, { account: null }) ?? ''));
check('start: execution off: refused', /execution is off/.test(await startErr(ok0, { execution: { enabled: false, chains: ['base-sepolia'] } }) ?? ''));
check('start: the upstream\'s chain not in LEEWAY_EXECUTION_CHAINS: refused', /execution is not on for base-sepolia/.test(await startErr(ok0, { execution: { enabled: true, chains: ['sepolia'] } }) ?? ''));
check('start: LEEWAY_SIGNER_RPC_CHAIN another chain: refused', /not base \(LEEWAY_SIGNER_RPC_CHAIN\)/.test(await startErr({ ...ok0, chain: 'base' }) ?? ''));
const main = await startMockChain({ chainId: 8453 });
check('start: a mainnet upstream with only the testnet allowed: refused, "real funds"', /real funds/.test(await startErr({ ...ok0, chain: 'base', upstream: new URL(main.url) }) ?? ''));
check('start: a mainnet upstream while the signer is set for the testnet: refused', /serves base \(8453\), not base-sepolia/.test(await startErr({ ...ok0, upstream: new URL(main.url) }) ?? ''));
check('start: no chain set: refused', /no chain/.test(await startErr({ ...ok0, chain: null }) ?? ''));
await main.close();

const sg = await startSignerRpc(ok0, { account: acct, execution: EXEC, version: 'test', log: quiet });
const URL0 = `http://127.0.0.1:${sg.port}`;
let rid = 1;
async function call(method, params, { token = T, via = 'bearer', headers = {}, raw } = {}) {
  const r = await fetch(via === 'path' ? `${URL0}/${token}` : URL0, { method: 'POST', headers: { 'content-type': 'application/json', ...(via === 'bearer' && token && { authorization: `Bearer ${token}` }), ...headers }, body: raw ?? JSON.stringify({ jsonrpc: '2.0', id: rid++, method, params }) });
  return { status: r.status, ...(await r.json()) };
}
const h = await (await fetch(`${URL0}/health`)).json();
check('/health: name, chain and address, no token needed, none shown', h.name === SIGNER_RPC_NAME && h.chain === 'base-sepolia' && h.address === acct.address && !JSON.stringify(h).includes(T));
check('no token: 401', (await call('eth_chainId', [], { token: null })).status === 401);
check('a wrong token: 401', (await call('eth_chainId', [], { token: 'wrong-token-0123456789abcdef' })).status === 401);
check('the token in the path (how the firewall\'s upstream URL carries it)', (await call('eth_chainId', [], { via: 'path' })).result === '0x14a34');
check('a malformed escape in the path: 401, and the signer keeps serving', (await (await fetch(`${URL0}/%E0%A4%A`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status) === 401 && (await call('eth_chainId', [])).result === '0x14a34');
check('a browser Origin: 403', (await call('eth_chainId', [], { headers: { origin: 'https://evil.example' } })).status === 403);
check('duplicate keys in the JSON: refused as a whole (400)', (await call(null, null, { raw: '{"jsonrpc":"2.0","id":1,"method":"eth_chainId","METHOD":"eth_sendTransaction"}' })).status === 400);
check('eth_accounts: the signer\'s address only', JSON.stringify((await call('eth_accounts', [])).result) === JSON.stringify([acct.address]));
check('a read is passed to the upstream', (await call('eth_getBalance', [acct.address, 'latest'])).result === '0xde0b6b3a7640000');

const TO = '0x1234567890123456789012345678901234567890';
const CID = '0x14a34';
check('a transaction that names no chain id: refused (M1: the firewall always names the one it checked)', (await call('eth_sendTransaction', [{ from: acct.address, to: TO, value: '0x1' }])).error?.message?.includes('names no chain id'));
const s1 = await call('eth_sendTransaction', [{ from: acct.address.toLowerCase(), to: TO, value: '0x2386f26fc10000', chainId: CID }]);
const tx1 = chain.sent.at(-1);
check('eth_sendTransaction: signed with the key and broadcast, hash returned', /^0x[0-9a-f]{64}$/.test(s1.result ?? '') && tx1?.hash === s1.result && tx1.from === acct.address && tx1.to.toLowerCase() === TO && tx1.value === 10n ** 16n && tx1.chainId === 84532, JSON.stringify(s1));
const s2 = await call('eth_sendTransaction', [{ from: acct.address, to: TO, value: '0x1', chainId: CID, gas: '0x7530', maxFeePerGas: '0x77359400', maxPriorityFeePerGas: '0x3b9aca00' }]);
const raw2 = parseTransaction((await (async () => { const r = await call('eth_signTransaction', [{ from: acct.address, to: TO, value: '0x1', chainId: CID, gas: '0x7530', maxFeePerGas: '0x77359400', maxPriorityFeePerGas: '0x3b9aca00', nonce: '0x7' }]); return r.result; })()));
check('the client\'s gas and fee fields (the ones the firewall valued) are used as given', s2.result && raw2.gas === 30000n && raw2.maxFeePerGas === 2_000_000_000n && raw2.maxPriorityFeePerGas === 1_000_000_000n && raw2.nonce === 7);
const signedOnly = await call('eth_signTransaction', [{ from: acct.address, to: TO, value: '0x5', chainId: CID }]);
const before = chain.sent.length;
const p3 = parseTransaction(signedOnly.result);
check('eth_signTransaction: signed by the key, not broadcast; without fee fields 1.2 x the estimate and max fee 2 x base fee + tip', (await recoverTransactionAddress({ serializedTransaction: signedOnly.result })) === acct.address && p3.gas === 25200n && p3.maxFeePerGas === 3_000_000_000n && chain.sent.length === before);
const par = await Promise.all([call('eth_sendTransaction', [{ from: acct.address, to: TO, value: '0x1', chainId: CID }]), call('eth_sendTransaction', [{ from: acct.address, to: TO, value: '0x2', chainId: CID }])]);
const lastTwo = chain.sent.slice(-2).map((t) => t.nonce);
check('two sends at once get two nonces (one signature at a time)', par.every((r) => r.result) && lastTwo[0] !== lastTwo[1], lastTwo.join(','));

const refusedFor = async (tx, re, code = -32041) => { const r = await call('eth_sendTransaction', [tx]); return r.error?.code === code && re.test(r.error.message); };
check('another account\'s from: refused', await refusedFor({ from: other.address, to: TO, value: '0x1' }, /holds the key of/));
check('no from: invalid', await refusedFor({ to: TO, value: '0x1' }, /"from" is required/, -32602));
check('a contract creation: refused', await refusedFor({ from: acct.address, value: '0x0', data: '0x6080' }, /contract creation/));
check('another chain id: refused', await refusedFor({ from: acct.address, to: TO, value: '0x1', chainId: '0x1' }, /chain id 1/));
check('an EIP-7702 authorizationList: refused', await refusedFor({ from: acct.address, to: TO, authorizationList: [] }, /7702/i));
check('type 0x4: refused', await refusedFor({ from: acct.address, to: TO, type: '0x4' }, /7702/i));
check('an unknown field: invalid', await refusedFor({ from: acct.address, to: TO, gasLimit: '0x1' }, /unknown field/, -32602));
for (const m of ['eth_sign', 'wallet_sendCalls', 'personal_unlockAccount', 'anvil_setBalance', 'eth_sendRawTransaction', 'eth_coinbase']) check(`${m}: not served (-32042)`, (await call(m, [acct.address, '0x00'])).error?.code === -32042);
const ps = await call('personal_sign', [toHex('gm from the bot'), acct.address]);
check('personal_sign: signed by the key', await verifyMessage({ address: acct.address, message: 'gm from the bot', signature: ps.result }));
check('personal_sign for another account: refused', (await call('personal_sign', ['0x00', other.address])).error?.code === -32041);
const pre = '0x05' + 'da' + '83014a34' + '94' + '7a'.repeat(20) + '80';
check('personal_sign of an EIP-7702 authorization pre-image: refused', /pre-image/.test((await call('personal_sign', [pre, acct.address])).error?.message ?? ''));
const typed = { types: { EIP712Domain: [{ name: 'name', type: 'string' }, { name: 'chainId', type: 'uint256' }], Order: [{ name: 'amount', type: 'uint256' }] }, primaryType: 'Order', domain: { name: 'Bot', chainId: 84532 }, message: { amount: '5' } };
const td = await call('eth_signTypedData_v4', [acct.address, JSON.stringify(typed)]);
check('eth_signTypedData_v4: signed by the key', td.result && await verifyTypedData({ address: acct.address, domain: typed.domain, types: { Order: typed.types.Order }, primaryType: 'Order', message: { amount: 5n }, signature: td.result }));
const narrow = { ...typed, types: { EIP712Domain: [{ name: 'name', type: 'string' }], Order: typed.types.Order } };
const tdn = await call('eth_signTypedData_v4', [acct.address, JSON.stringify(narrow)]);
check('L4: EIP712Domain is signed as given: a domain type naming fewer fields than the domain object gives the hash the firewall classified', tdn.result && await verifyTypedData({ address: acct.address, domain: { name: 'Bot' }, types: { EIP712Domain: [{ name: 'name', type: 'string' }], Order: typed.types.Order }, primaryType: 'Order', message: { amount: 5n }, signature: tdn.result }) && tdn.result !== td.result);
check('L4: duplicate keys in the typed-data string: invalid', (await call('eth_signTypedData_v4', [acct.address, JSON.stringify(typed).replace('"message":{"amount":"5"}', '"message":{"amount":"5","amount":"500"}')])).error?.code === -32602);
check('L4: an integer past 2^53 written as a JSON number: refused, never rounded', /exact safe integer/.test((await call('eth_signTypedData_v4', [acct.address, JSON.stringify(typed).replace('"amount":"5"', '"amount":123456789012345678901')])).error?.message ?? ''));
check('L4: the same integer as a string: signed', Boolean((await call('eth_signTypedData_v4', [acct.address, JSON.stringify(typed).replace('"amount":"5"', '"amount":"123456789012345678901"')])).result));
check('typed data for another chain: refused', (await call('eth_signTypedData_v4', [acct.address, JSON.stringify({ ...typed, domain: { name: 'Bot', chainId: 1 } })])).error?.code === -32041);
const offPort = await freePort();
const sgOff = await startSignerRpc({ ...ok0, port: offPort, signTransaction: false }, { account: acct, execution: EXEC, log: quiet });
const offR = await fetch(`http://127.0.0.1:${offPort}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${T}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_signTransaction', params: [{ from: acct.address, to: TO, value: '0x1', chainId: CID }] }) }).then((r) => r.json());
check('L1: eth_signTransaction is refused by default (a signed transaction handed back outlives a stop)', offR.error?.code === -32041 && /LEEWAY_SIGNER_RPC_SIGN_TRANSACTION=on/.test(offR.error.message));
await sgOff.close();
check('signerRpcHealth: 0 on the running signer', (await signerRpcHealth({ host: '0.0.0.0', port: sg.port }, { out: quiet })) === 0);
await sg.close();
check('signerRpcHealth: 1 when nothing answers', (await signerRpcHealth({ host: '127.0.0.1', port: sg.port }, { out: quiet })) === 1);
await chain.close();

/* ---------------- the recipe says what the guide says ---------------- */
console.log('— deploy/sidecar');
const compose = fs.readFileSync(path.join(ROOT, 'deploy/sidecar/docker-compose.yml'), 'utf8');
const service = (name) => { const m = new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [a-z][a-z-]*:\\n|^[a-z])`, 'm').exec(compose); return m ? m[1] : ''; };
const [sgS, fwS, botS, cliS, ownerS] = ['signer', 'firewall', 'bot', 'leeway', 'owner'].map(service);
check('compose: the five services are there', [sgS, fwS, botS, cliS, ownerS].every(Boolean));
check('compose: only the signer mounts the key volume', /leeway-key:\/data/.test(sgS) && ![fwS, botS, cliS, ownerS].some((s) => /leeway-key/.test(s)));
check('compose: the bot is on bot-net only, with no volume and no socket', /networks: \[bot-net\]/.test(botS) && !/volumes:/.test(botS) && !/docker\.sock/.test(compose.replace(/^\s*#.*$/gm, '')));
check('compose: bot-net and signer-net are internal; the signer is not on bot-net', /bot-net:\n\s+internal: true/.test(compose) && /signer-net:\n\s+internal: true/.test(compose) && /networks:\n\s+signer-net:\n\s+ipv4_address: 10\.254\.254\.2\n\s+signer-egress:/.test(sgS) && !/bot-net/.test(sgS) && /networks: \[bot-net, signer-net, egress\]/.test(fwS));
check('compose (R2-5): signer-net\'s subnet is outside Docker\'s default pools (172.17-31.x, 192.168.x)', /subnet: 10\.254\.254\.0\/29/.test(compose) && !/subnet: (172\.(1[6-9]|2\d|3[01])|192\.168)\./.test(compose));
const exPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/trading-bot-sidecar/package.json'), 'utf8'));
const exLock = JSON.parse(fs.readFileSync(path.join(ROOT, 'examples/trading-bot-sidecar/package-lock.json'), 'utf8'));
const srvPkg = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8'));
check('example bot: the server\'s ws override, in package.json and the lockfile; every entry has an integrity hash', exPkg.overrides?.ws === srvPkg.overrides?.ws && exLock.packages['node_modules/ws']?.version === srvPkg.overrides.ws && Object.entries(exLock.packages).every(([k, v]) => !k || v.integrity));
check('compose (M2): the signer has its own egress network, which nothing else joins, and listens on its fixed signer-net address', /^  signer-egress: \{\}/m.test(compose) && ![fwS, botS, cliS, ownerS].some((x) => /signer-egress/.test(x)) && /LEEWAY_SIGNER_RPC_HOST: 10\.254\.254\.2/.test(sgS) && /subnet: 10\.254\.254\.0\/29/.test(compose) && !/LEEWAY_SIGNER_RPC_HOST: 0\.0\.0\.0/.test(sgS));
check('compose: the role labels doctor --sidecar reads', [['signer', sgS], ['firewall', fwS], ['bot', botS]].every(([r, s]) => s.includes(`${ROLE_LABEL}: ${r}`)));
check('compose: healthchecks for the signer and the firewall', /signer-rpc", "--health"/.test(sgS) && /"doctor", "--health", "--probe", "http:\/\/127.0.0.1:8545\/health"/.test(fwS) && /condition: service_healthy/.test(fwS) && /condition: service_healthy/.test(botS));
check('compose: firewall and signer hardened (the shared anchors)', /<<: \[\*hardening, \*limits\]/.test(sgS) && /<<: \[\*hardening, \*limits\]/.test(fwS) && /read_only: true/.test(compose) && /cap_drop: \[ALL\]/.test(compose));
check('compose: no published port (nothing of the sidecar faces the host network)', !/^\s+ports:/m.test(compose));
check('compose: no image claimed as published; it is built here', /No Leeway image is published yet/.test(compose) && /\$\{LEEWAY_IMAGE:-leeway-mcp:local\}/.test(compose));
const envEx = (f) => fs.readFileSync(path.join(ROOT, 'deploy/sidecar', f), 'utf8');
check('env examples: the firewall forwards to the signer with the signer token; the bot gets the bot token only', /^LEEWAY_PROXY_UPSTREAM=http:\/\/signer:8546\/__SIGNER_TOKEN__$/m.test(envEx('firewall.env.example')) && /^LEEWAY_SIGNER_RPC_TOKEN=__SIGNER_TOKEN__$/m.test(envEx('signer.env.example')) && /^FIREWALL_RPC_TOKEN=__BOT_TOKEN__$/m.test(envEx('bot.env.example')) && !/SIGNER_TOKEN|KEY=/.test(envEx('bot.env.example')));
check('env examples (L2): the firewall holds payments to new recipients and lists the bot\'s counterparty; the signer names its chain', /^LEEWAY_NEW_RECIPIENT=approve$/m.test(envEx('firewall.env.example')) && /^LEEWAY_ALLOWLIST=0x7e57000000000000000000000000000000000001$/m.test(envEx('firewall.env.example')) && /^LEEWAY_SIGNER_RPC_CHAIN=base-sepolia$/m.test(envEx('signer.env.example')) && !/^LEEWAY_SIGNER_RPC_SIGN_TRANSACTION=on/m.test(envEx('signer.env.example')));
check('env examples: testnet only, approvals over the limit only', /^LEEWAY_EXECUTION_CHAINS=base-sepolia$/m.test(envEx('firewall.env.example')) && /^LEEWAY_EXECUTION_CHAINS=base-sepolia$/m.test(envEx('signer.env.example')) && /^LEEWAY_REQUIRE_APPROVAL=false$/m.test(envEx('firewall.env.example')));
const guide = fs.readFileSync(path.join(ROOT, 'docs/SIDECAR.md'), 'utf8');
for (const cmd of ['./init.sh', 'docker compose run --rm signer init-wallet', 'docker compose up -d', 'doctor --sidecar', 'docker compose run --rm leeway stop', 'FIREWALL_RPC_URL=http://firewall:8545']) check(`the guide shows: ${cmd}`, guide.includes(cmd));
{
  // the README top (production for a trading bot) and the Leeway Firewall section both link the guide (1.14
  // integration with feat/1.14-readme-focus); the Firewall section's sidecar line is there once
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  check('README links the guide, its Firewall section once', (readme.match(/\]\(docs\/SIDECAR\.md\)/g) ?? []).length >= 1 && readme.split("**Put your bot's key behind Leeway:**").length === 2);
}
const C = await import('../src/configfile.js');
check('the signer settings are known and environment only', ['UPSTREAM', 'TOKEN', 'HOST', 'PORT', 'CHAIN', 'SIGN_TRANSACTION'].every((k) => C.KNOWN_KEYS.has(`LEEWAY_SIGNER_RPC_${k}`) && Object.hasOwn(C.ENV_ONLY, `LEEWAY_SIGNER_RPC_${k}`)));

/* ---------------- firewall + signer as processes (probe b-e2e.mjs, sidecar review M1 and L1) ---------------- */
console.log('— proxy -> signer-rpc (processes)');
{
  const STUB = pathToFileURL(path.join(HERE, 'fixtures', 'chain-stub.mjs')).href;
  const kids = [];
  const leewayEnv = (home, extra) => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('LEEWAY_') && !k.startsWith('STUB_'))), HOME: home, USERPROFILE: home, LEEWAY_CONFIG: 'none', ...extra });
  const once = (args, env) => new Promise((ok) => { const c = spawn(process.execPath, [SERVER, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] }); let o = '', e = ''; c.stdout.on('data', (d) => { o += d; }); c.stderr.on('data', (d) => { e += d; }); c.on('close', (status) => ok({ status, out: o, err: e })); });
  const serve = (args, env, preload = false) => new Promise((ok, no) => {
    const c = spawn(process.execPath, [...(preload ? ['--import', STUB] : []), SERVER, ...args], { env, stdio: ['ignore', 'ignore', 'pipe'] });
    kids.push(c);
    let err = '';
    const t = setTimeout(() => no(new Error(`no "listening on" in 60s: ${err}`)), 60_000);
    c.stderr.on('data', (d) => { err += d; if (/listening on/.test(err)) { clearTimeout(t); ok(c); } });
    c.on('exit', (code) => { clearTimeout(t); no(new Error(`exit ${code}: ${err}`)); });
  });
  const stopKid = (c) => new Promise((ok) => { if (c.exitCode != null || c.signalCode != null) return ok(); c.once('exit', () => ok()); c.kill(); });
  const root = fs.mkdtempSync(path.join(scratch, 'e2e-'));
  const keyDir = path.join(root, 'key'), stateDir = path.join(root, 'state');
  fs.mkdirSync(keyDir); fs.mkdirSync(stateDir);
  const c1 = await startMockChain(), c2 = await startMockChain({ chainId: 8453 });
  try {
    const sTok = 'e2e-signer-token-0123456789abcdef', bTok = 'e2e-bot-token-0123456789abcdef', sPort = await freePort(), fPort = await freePort();
    const sEnv = (x = {}) => leewayEnv(keyDir, { LEEWAY_AGENT_KEY_FILE: path.join(keyDir, 'agent-key.json'), LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_SIGNER_RPC_UPSTREAM: c1.url, LEEWAY_SIGNER_RPC_TOKEN: sTok, LEEWAY_SIGNER_RPC_PORT: String(sPort), LEEWAY_SIGNER_RPC_CHAIN: 'base-sepolia', ...x });
    const A = /address\s+(0x[0-9a-fA-F]{40})/.exec((await once(['init-wallet'], sEnv())).out)?.[1];
    let signer = await serve(['signer-rpc'], sEnv());
    await serve(['proxy'], leewayEnv(stateDir, {
      LEEWAY_AGENT_KEY_FILE: path.join(stateDir, 'no-key.json'), LEEWAY_PROXY_UPSTREAM: `http://127.0.0.1:${sPort}/${sTok}`, LEEWAY_PROXY_CHAIN: 'base-sepolia', LEEWAY_PROXY_PORT: String(fPort), LEEWAY_PROXY_CLIENT_TOKENS: `bot=${bTok}`,
      LEEWAY_PER_TX_LIMIT_USD: '5', LEEWAY_DAILY_LIMIT_USD: '20', LEEWAY_HARD_CAP_USD: '500', LEEWAY_MICRO_ALLOWANCE_USD: '1', LEEWAY_REQUIRE_APPROVAL: 'false', LEEWAY_MAX_TX_PER_HOUR: '100', LEEWAY_EXECUTION_CHAINS: 'base-sepolia', LEEWAY_UNKEYED_OWNER: 'agent-can-approve',
    }), true);
    const fwCall = async (method, params) => (await fetch(`http://127.0.0.1:${fPort}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${bTok}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json();
    const C = '0x7e57000000000000000000000000000000000001';
    const sent0 = await fwCall('eth_sendTransaction', [{ from: A, to: C, value: '0x1c6bf52634000' }]);
    check('e2e: a capped send without a chain id goes through (the firewall names the chain for the signer)', /^0x[0-9a-f]{64}$/.test(sent0.result ?? '') && c1.sent.length === 1 && c1.sent[0].chainId === 84532, JSON.stringify(sent0));
    const st1 = await fwCall('eth_signTransaction', [{ from: A, to: C, value: '0x1c6bf52634000' }]);
    check('e2e (L1): eth_signTransaction through the firewall: the signer refuses it by default, nothing to keep', st1.result === undefined && /eth_signTransaction is off/.test(JSON.stringify(st1.error ?? {})), JSON.stringify(st1));
    // M1: the signer restarted on a mainnet RPC while the firewall keeps guarding the testnet
    await stopKid(signer);
    signer = await serve(['signer-rpc'], sEnv({ LEEWAY_SIGNER_RPC_UPSTREAM: c2.url, LEEWAY_SIGNER_RPC_CHAIN: 'base', LEEWAY_EXECUTION_CHAINS: 'base-sepolia,base' }));
    check('e2e (M1): after the signer moved to chain 8453 the firewall still answers eth_chainId with the chain it guards', (await fwCall('eth_chainId', [])).result === '0x14a34');
    check('e2e: … and net_version too, answered by the firewall', (await fwCall('net_version', [])).result === '84532');
    const sw1 = await fwCall('eth_sendTransaction', [{ from: A, to: C, value: '0x1c6bf52634000' }]);
    check('e2e (M1): a send checked for base-sepolia, no chain id given: refused by the signer on base, nothing broadcast there', sw1.result === undefined && /chain id 84532/.test(JSON.stringify(sw1.error ?? {})) && c2.sent.length === 0, JSON.stringify(sw1));
    const sw2 = await fwCall('eth_sendTransaction', [{ from: A, to: C, value: '0x1c6bf52634000', chainId: '0x14a34' }]);
    check('e2e (M1): … and with chain id 0x14a34: refused, nothing broadcast', sw2.result === undefined && c2.sent.length === 0, JSON.stringify(sw2));
  } catch (e) { check('e2e: firewall and signer processes', false, e.message); }
  finally { await Promise.all(kids.map(stopKid)); await c1.close(); await c2.close(); fs.rmSync(root, { recursive: true, force: true }); }
}

/* ---------------- the offline end-to-end demo ---------------- */
console.log('— examples/trading-bot-sidecar (offline demo)');
const lines = [];
const { demo } = await import(pathToFileURL(path.join(ROOT, 'examples/trading-bot-sidecar/demo-offline.mjs')).href);
const code = await demo({ log: (l) => lines.push(l) });
const out = lines.join('\n');
check('demo: all its checks pass (capped through, over-limit held then approved, stop refuses, 3 broadcast, all in the ledger)', code === 0 && /all checks passed/.test(out), out.split('\n').filter((l) => /✕|Error/.test(l)).join(' | ') || out.slice(-800));
check('demo: the over-limit trade was held for the per-transaction limit', /held for the owner: above per-transaction limit of \$5/.test(out));
check('demo: the trade after the stop was refused as stopped', /REFUSED: .*spending is stopped/.test(out));
check('demo (L2): a small trade to an address nobody listed was held, not sent', /0\. a small trade to an address nobody listed: HELD for the owner/.test(out));

fs.rmSync(scratch, { recursive: true, force: true });
console.log(failed ? `\n${failed} FAILED` : '\nall sidecar checks passed');
process.exit(failed ? 1 : 0);
