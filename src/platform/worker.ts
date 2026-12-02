import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, copyFile, mkdir, readFile, rm, stat } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { lookup } from 'node:dns/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { privateJson } from '../enrollment.js';
import { networkInterfaces } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

async function main() {
  process.umask(0o077);
  const internalPort = Number(process.env.HARNESS_INTERNAL_PORT);
  const publicUrl = new URL(process.env.HARNESS_PUBLIC_URL!);
  const home = '/instance/home';
  const cwd = process.env.HARNESS_WORKSPACE_PATH ?? '/instance/workspace';
  const cli = process.env.DSH_CLI ?? '/usr/local/bin/dsh';
  const profile = join(home, 'profiles/web');
  const version = process.env.HARNESS_PLUGIN_VERSION;
  if (!Number.isInteger(internalPort) || internalPort < 1 || internalPort > 65535) throw new Error('无效的内部 API 端口');

  const relay = createServer((client) => {
    const upstream = createConnection(internalPort, process.env.HARNESS_INTERNAL_HOST!);
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
    client.on('close', () => upstream.destroy());
    client.pipe(upstream).pipe(client);
  });
  relay.listen(internalPort, '127.0.0.1');
  await once(relay, 'listening');

  const fixed = process.env.HARNESS_STATIC_WORKER === '1';
  const webToken = '/instance/run/web-token.json';
  const settings = join(home, 'company-os-sync.json');
  const configGeneration = () => stat(settings, {bigint:true}).then(item => item.ino + ':' + item.mtimeNs,
    error => { if (error.code === 'ENOENT') return; throw error; });
  if (fixed) {
    await rm(webToken, {force:true});
    while (!await configGeneration()) await delay(300);
  }

  const runtime = { cwd, timeout: 60_000 };
  await run(cli, ['web', '--dump-config'], runtime);
  // The plugin was published as dsh-company-os-sync before it became dsh-server; drop it so the two never load together.
  if (await access(join(profile, 'node_modules/dsh-company-os-sync/package.json')).then(() => true, () => false)) {
    await run(cli, ['plugin', '--profile', 'web', 'remove', 'dsh-company-os-sync'], runtime);
  }
  const syncPlugin = join(profile, 'node_modules/dsh-server-plugin');
  const manifest = await readFile(join(syncPlugin, 'package.json'), 'utf8').catch(() => '');
  if (!manifest || JSON.parse(manifest).version !== version) {
    await run(cli, ['plugin', '--profile', 'web', 'add', '/opt/harness-plugin.tgz'], runtime);
  }
  const renamePlugin = join(profile, 'node_modules/@local/dsh-session-rename/package.json');
  if (!(await access(renamePlugin).then(() => true, () => false))) {
    const packages = join(home, 'platform-bundles');
    await mkdir(packages, { recursive: true, mode: 0o700 });
    const archive = join(packages, 'dsh-session-rename.tgz');
    // Keep the package source with the account so the web profile remains reinstallable after a rollback.
    await copyFile(join(syncPlugin, 'dist/dsh-session-rename.tgz'), archive);
    await run(cli, ['plugin', '--profile', 'web', 'add', archive], runtime);
  }
  // Docker's unique container name makes this worker the sole owner of its workspace.
  await rm(join(cwd, '.company-os.nosync', 'lock.json'), { force: true });
  const bind = process.env.HARNESS_WORKER_BIND;
  const host = bind ? (await lookup(bind, {family: 4})).address : Object.values(networkInterfaces()).flat().find((item) => item?.family === 'IPv4' && !item.internal)?.address;
  if (!host) throw new Error('云端实例没有可用的网络接口');
  const localPatch = join(home, 'cloud.patch.yml');
  const accountPatch = await access(localPatch).then(() => localPatch, () => undefined);
  const profilePatch = accountPatch ?? (process.env.HARNESS_BASE_PROFILE ? '/opt/harness-profile/cordis.patch.yml' : undefined);
  const patch = profilePatch ? ['--patch', profilePatch] : [];
  patch.push('--patch', join(syncPlugin, 'managed-web.patch.yml'));
  const generation = fixed && await configGeneration();
  if (fixed && !generation) return relay.close();
  const child = spawn(cli, ['web', ...patch, '--host', host, '--port', '3081', '--no-open',
    '--trusted-host', publicUrl.host, '--public-url', publicUrl.href], { cwd, stdio: fixed ? ['ignore','pipe','pipe'] : 'inherit' });

  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => child.kill(signal));
  let tick: ReturnType<typeof setInterval> | undefined;
  let published: Promise<void> | undefined;
  if (fixed) {
    let output = '';
    const capture = (chunk: string) => {
      if (published) return;
      output = (output + chunk).slice(-6_000);
      const entry = /dsh web:\s*(https?:\/\/[^\r\n ]+)\s/i.exec(output)?.[1];
      const token = entry && new URL(entry).searchParams.get('token');
      if (token) {
        published = privateJson(webToken, {token}, true);
        void published.catch(() => child.kill('SIGTERM'));
      }
    };
    for (const stream of [child.stdout!, child.stderr!]) stream.setEncoding('utf8').on('data', capture);
    tick = setInterval(() => {
      void configGeneration().then(current => { if (current !== generation) child.kill('SIGTERM'); })
        .catch(() => child.kill('SIGTERM'));
    }, 500);
  }
  const [code] = await once(child, 'close');
  clearInterval(tick);
  if (fixed) {
    await published?.catch(() => {});
    await rm(webToken, {force:true});
  }
  relay.close();
  process.exitCode = code ?? 1;
}

void main().catch(() => {
  console.error('[Harness Worker] 无法启动实例');
  process.exitCode = 1;
  process.exit(1);
});
