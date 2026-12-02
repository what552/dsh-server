import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer as createHttp } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { build } from './bundle.mjs';

const helperModule = await build('src/worker-helper.ts');
const protocol = await build('src/platform/worker-helper-protocol.ts');
const { HelperWorkers } = await build('src/platform/helper-workers.ts');

const A = '11111111-2222-4333-8444-555555555555';
const B = '99999999-2222-4333-8444-555555555555';

/** A fake `docker` on PATH: records every call and imitates the few answers the helper reads. */
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'harness-helper-'));
  const bin = join(dir, 'bin');
  await (await import('node:fs/promises')).mkdir(bin);
  const fake = `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const state = ${JSON.stringify(dir)}, args = process.argv.slice(2);
fs.appendFileSync(path.join(state, 'calls.jsonl'), JSON.stringify(args) + '\\n');
const flag = (name) => path.join(state, name);
if (args[0] === 'network' && args[1] === 'inspect') {
  if (!fs.existsSync(flag('net-' + args[2]))) { process.stderr.write('Error: No such network: ' + args[2]); process.exit(1); }
  const id = args[2].slice('harness-net-'.length);
  const bridge = 'hsw' + require('node:crypto').createHash('sha256').update(id).digest('hex').slice(0, 12);
  console.log(JSON.stringify([{ Driver: 'bridge', EnableIPv6: false, Labels: { 'io.harness-sync.account': id },
    Options: { 'com.docker.network.bridge.enable_icc': 'false', 'com.docker.network.bridge.name': bridge },
    IPAM: { Config: [{ Gateway: '172.30.0.1' }] } }]));
} else if (args[0] === 'network' && args[1] === 'create') { fs.writeFileSync(flag('net-' + args.at(-1)), '');
} else if (args[0] === 'network' && args[1] === 'rm') { fs.rmSync(flag('net-' + args[2]), { force: true });
} else if (args[0] === 'stop') { fs.writeFileSync(flag('stopped-' + args.at(-1)), '');
} else if (args[0] === 'port') { console.log('127.0.0.1:' + fs.readFileSync(flag('port'), 'utf8'));
} else if (args[0] === 'run' && args.includes('-i')) {
  fs.writeFileSync(flag('settings.json'), fs.readFileSync(0));
} else if (args[0] === 'run') {
  const name = args[args.indexOf('--name') + 1];
  fs.rmSync(flag('stopped-' + name), { force: true });
  console.log('dsh web: http://127.0.0.1:3081/?token=tok-' + name.slice(-4) + ' ');
  const timer = setInterval(() => { if (fs.existsSync(flag('stopped-' + name))) { clearInterval(timer); process.exit(0); } }, 50);
}
`;
  await writeFile(join(bin, 'docker'), fake);
  await chmod(join(bin, 'docker'), 0o755);
  process.env.PATH = bin + ':' + process.env.PATH;
  const config = { socket: join(dir, 'helper.sock'), socketGid: 1, dataDir: join(dir, 'data'), image: 'harness-runtime:pinned',
    plugin: '/opt/plugin.tgz', entry: '/opt/worker.js', pdfEntry: '/opt/pdf.js', chromiumSeccompProfile: '/opt/seccomp.json' };
  await (await import('node:fs/promises')).mkdir(config.dataDir, { mode: 0o700 });
  const helper = new helperModule.WorkerHelper(config, 'docker', process.getuid());
  const server = createServer((socket) => { void helper.serve(socket); });
  server.listen(config.socket);
  await once(server, 'listening');
  const calls = async () => (await readFile(join(dir, 'calls.jsonl'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(JSON.parse);
  return { dir, config, server, calls, close: () => new Promise((resolve) => server.close(resolve)) };
}

const start = (config, account, extra = {}) => protocol.helperCall(config.socket, { op: 'worker.start', account,
  settings: { managed: true, userId: account }, publicUrl: 'https://harness.example.test/', internalPort: 4320, ...extra });

test('the helper starts a worker with its own image, UID and security options, and stops it when the platform hangs up', async () => {
  const f = await fixture();
  await writeFile(join(f.dir, 'port'), '45678');
  try {
    const { reply, socket } = await start(f.config, A, { image: 'attacker:latest', volume: '/:/host', privileged: true });
    assert.equal(reply.port, 45678);
    assert.equal(reply.token, 'tok-5555');
    assert.deepEqual(JSON.parse(await readFile(join(f.dir, 'settings.json'), 'utf8')), { managed: true, userId: A });
    const runs = (await f.calls()).filter((args) => args[0] === 'run' && !args.includes('-i'));
    assert.equal(runs.length, 1);
    const args = runs[0];
    assert.equal(args.at(-3), 'harness-runtime:pinned');
    assert.ok(!args.join(' ').includes('attacker') && !args.includes('--privileged') && !args.join(' ').includes('/:/host'));
    assert.equal(args[args.indexOf('--user') + 1], '200001:200001');
    assert.ok(args.includes('--cap-drop=ALL') && args.includes('no-new-privileges=true') && args.includes('seccomp=/opt/seccomp.json'));
    assert.ok(args.includes(join(await (await import('node:fs/promises')).realpath(f.config.dataDir), 'instances', A) + ':/instance'));
    assert.ok(args.includes('HARNESS_INTERNAL_HOST=' + (process.platform === 'darwin' ? 'host.docker.internal' : '172.30.0.1')));
    socket.destroy();
    const stopCount = async () => (await f.calls()).filter((c) => c[0] === 'stop').length;
    for (let i = 0; i < 80 && await stopCount() < 2; i++) await delay(25);
    const stops = (await f.calls()).filter((c) => c[0] === 'stop');
    assert.ok(stops.length >= 2, 'stopped before start and again after the platform hung up');
  } finally { await f.close(); }
});

test('UIDs are allocated by the helper, stay stable and never reuse a forged entry', async () => {
  const f = await fixture();
  await writeFile(join(f.dir, 'port'), '45679');
  await writeFile(join(f.config.dataDir, 'worker-users.json'), JSON.stringify({ [B]: 0 }));
  try {
    const uid = async (account) => {
      const { socket } = await start(f.config, account);
      socket.destroy();
      const run = (await f.calls()).filter((c) => c[0] === 'run' && !c.includes('-i')).at(-1);
      return run[run.indexOf('--user') + 1];
    };
    assert.equal(await uid(A), '200001:200001');
    assert.equal(await uid(B), '200002:200002');
    assert.equal(await uid(A), '200001:200001');
  } finally { await f.close(); }
});

test('the helper refuses requests outside its fixed operations', async () => {
  const f = await fixture();
  try {
    const refused = async (request, pattern) => {
      await assert.rejects(protocol.helperCall(f.config.socket, request), pattern);
    };
    await refused({ op: 'worker.start', account: '../../etc', settings: {}, publicUrl: 'https://x.test/', internalPort: 1 }, /invalid account/);
    await refused({ op: 'worker.stop', account: 'harness-https' }, /invalid account/);
    await refused({ op: 'docker.run', args: ['--privileged'] }, /unknown operation/);
    await refused({ op: 'worker.start', account: A, settings: {}, publicUrl: 'javascript:alert(1)', internalPort: 4320 }, /publicUrl invalid/);
    await refused({ op: 'worker.start', account: A, settings: {}, publicUrl: 'https://x.test/', internalPort: 0 }, /internalPort invalid/);
    await refused({ op: 'worker.start', account: A, settings: {}, publicUrl: 'https://x.test/', internalPort: 4320, workspacePath: '/etc' }, /workspacePath invalid/);
    await refused({ op: 'worker.start', account: A, settings: { x: 'a'.repeat(70_000) }, publicUrl: 'https://x.test/', internalPort: 4320 }, /settings invalid/);
    await refused({ op: 'worker.start', account: A, settings: [], publicUrl: 'https://x.test/', internalPort: 4320 }, /settings invalid/);
    await refused({ op: 'pdf.render', url: 'file:///etc/shadow' }, /url invalid/);
    assert.equal((await f.calls()).filter((c) => c[0] === 'run').length, 0);
  } finally { await f.close(); }
});

test('the helper config must be root-owned', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'harness-helper-config-'));
  const path = join(dir, 'config.json');
  await writeFile(path, '{}', { mode: 0o600 });
  if (process.getuid() !== 0) await assert.rejects(helperModule.loadHelperConfig(path), /root-owned/);
});

test('the platform reaches its worker only through the helper', async () => {
  const f = await fixture();
  const http = createHttp((req, res) => { res.setHeader('Set-Cookie', 'dsh=session; HttpOnly'); res.end(); });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  await writeFile(join(f.dir, 'port'), String(http.address().port));
  const data = await mkdtemp(join(tmpdir(), 'harness-platform-'));
  const bound = [], released = [];
  const workers = new HelperWorkers({ socket: f.config.socket, data, publicUrl: new URL('https://harness.example.test/'), internalPort: 4320,
    bindGateway: async (id, gateway) => { bound.push([id, gateway]); }, releaseGateway: async (id) => { released.push(id); } });
  const account = { id: A, spaceId: 'space-a' };
  const provision = () => ({ workerToken: 'worker-token', workerDevice: 'worker-device' });
  try {
    const connection = await workers.open(account, provision);
    assert.equal(connection.cookie, 'dsh=session');
    assert.equal(connection.base.port, String(http.address().port));
    assert.deepEqual(bound, [[A, '172.30.0.1']]);
    const settings = JSON.parse(await readFile(join(f.dir, 'settings.json'), 'utf8'));
    assert.equal(settings.handoff.token, 'worker-token');
    assert.equal(settings.server, 'http://127.0.0.1:4320');
    assert.equal(workers.open(account, provision), workers.open(account, provision));
    await workers.restart(A);
    assert.deepEqual(released, [A]);
    assert.ok((await f.calls()).some((c) => c[0] === 'stop' && c.at(-1) === 'harness-sync-' + A));
    await workers.disable(A);
    assert.ok((await f.calls()).some((c) => c[0] === 'network' && c[1] === 'rm'));
    await assert.rejects(workers.open(account, provision), /不可用/);
  } finally {
    await workers.close();
    http.close();
    await f.close();
  }
});
