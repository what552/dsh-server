/**
 * Harness worker helper: the only process on the host that talks to Docker.
 *
 * Docker access amounts to root, so the platform no longer holds it. The platform asks this helper, over a
 * Unix socket only the platform's group can open, for a handful of fixed operations on one account at a time.
 * Images, mounts, users, security options and resource limits come from this helper's root-owned config,
 * never from the request: a compromised platform can start or stop an account's standard worker, but cannot
 * run another image, mount a host path, pick a UID or reach the Docker API.
 */
import { execFile, spawn } from 'node:child_process';
import { chmod, chown, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { PLUGIN_VERSION } from './capabilities.js';
import { containerSecurity, type ContainerLimits } from './platform/container-limits.js';
import { dockerPdfRenderer } from './platform/web-pdf.js';
import { ensureWorkerNetwork, removeWorkerNetwork, workerCallbackHost } from './platform/worker-network.js';
import { MAX_SETTINGS_BYTES, accountPattern, readLine, type HelperRequest } from './platform/worker-helper-protocol.js';
import { QUOTA_SCRIPT, WORKER_UID_BASE, validWorkspacePath, webToken, workerRunArgs } from './platform/workers.js';

const run = promisify(execFile);
const WORKER_UID_MAX = 299_999;

export interface HelperConfig {
  /** Path of the Unix socket. Its directory must exist and belong to root. */
  socket: string;
  /** Group allowed to connect: the platform's service group. */
  socketGid: number;
  /** Root-owned directory for instance data, quota images and the account UID table. */
  dataDir: string;
  image: string;
  plugin: string;
  entry: string;
  pdfEntry?: string;
  limits?: Partial<ContainerLimits>;
  profile?: string;
  /** Seccomp profile for account workers; defaults to chromiumSeccompProfile, then Docker's default. */
  seccompProfile?: string;
  chromiumSeccompProfile?: string;
  instanceQuotaMiB?: number;
}

const log = (op: string, account: string | undefined, result: string) =>
  console.log(JSON.stringify({ ts: new Date().toISOString(), op, account, result }));

export async function loadHelperConfig(path: string): Promise<HelperConfig> {
  const info = await lstat(path);
  if (!info.isFile() || info.uid !== 0 || (info.mode & 0o022)) throw new Error('helper config must be a root-owned file not writable by others');
  const config = JSON.parse(await readFile(path, 'utf8')) as HelperConfig;
  const path_ = (value: unknown) => typeof value === 'string' && value.startsWith('/') && !/[:\x00-\x1f]/.test(value);
  if (!path_(config.socket) || !path_(config.dataDir) || !path_(config.plugin) || !path_(config.entry) ||
      (config.pdfEntry !== undefined && !path_(config.pdfEntry)) || (config.profile !== undefined && !path_(config.profile)) ||
      (config.chromiumSeccompProfile !== undefined && !path_(config.chromiumSeccompProfile)) ||
      (config.seccompProfile !== undefined && !path_(config.seccompProfile))) throw new Error('helper config paths invalid');
  if (!Number.isSafeInteger(config.socketGid) || config.socketGid <= 0) throw new Error('socketGid invalid');
  if (typeof config.image !== 'string' || !/^[\w.][\w./:@-]+$/.test(config.image)) throw new Error('image invalid');
  const quota = config.instanceQuotaMiB;
  if (quota !== undefined && (!Number.isSafeInteger(quota) || quota < 256)) throw new Error('instanceQuotaMiB invalid');
  containerSecurity(config.limits, WORKER_UID_BASE + 1, WORKER_UID_BASE + 1);
  return config;
}

export class WorkerHelper {
  private readonly locks = new Map<string, Promise<unknown>>();
  private allocating: Promise<unknown> = Promise.resolve();
  private readonly renderPdf;

  constructor(private readonly config: HelperConfig, private readonly docker = 'docker', private readonly owner = 0) {
    this.renderPdf = config.chromiumSeccompProfile && config.pdfEntry
      ? dockerPdfRenderer(config.image, config.chromiumSeccompProfile, config.pdfEntry) : undefined;
  }

  /** Serve one connection: one request, then the operation's reply. */
  async serve(socket: Socket) {
    let request: HelperRequest;
    let op = 'unknown', account: string | undefined;
    try {
      const { line } = await readLine(socket);
      // Nothing more is read; keep the socket flowing so a hangup is noticed.
      socket.resume();
      request = JSON.parse(line);
      op = String(request?.op);
      account = 'account' in request ? request.account : undefined;
      if (account !== undefined && (typeof account !== 'string' || !accountPattern.test(account))) throw new Error('invalid account');
      switch (request.op) {
        case 'network.ensure': this.reply(socket, await this.exclusive(account!, () => ensureWorkerNetwork(account!))); socket.end(); break;
        case 'network.remove': await this.exclusive(account!, () => removeWorkerNetwork(account!)); this.reply(socket, {}); socket.end(); break;
        case 'worker.stop': await this.stop(account!); this.reply(socket, {}); socket.end(); break;
        case 'worker.start': await this.start(socket, request); break;
        case 'pdf.render': await this.pdf(socket, request.url); break;
        default: throw new Error('unknown operation');
      }
      log(op, account, 'ok');
    } catch (error) {
      const message = error instanceof Error ? error.message : 'failed';
      log(op, account, 'error: ' + message);
      if (!socket.destroyed) { this.reply(socket, { error: message }, false); socket.end(); }
    }
  }

  private reply(socket: Socket, body: object, ok = true) {
    if (!socket.destroyed) socket.write(JSON.stringify({ ok, ...body }) + '\n');
  }

  private exclusive<T>(account: string, job: () => Promise<T>) {
    const previous = this.locks.get(account) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(job);
    const settled = next.catch(() => {});
    this.locks.set(account, settled);
    void settled.then(() => { if (this.locks.get(account) === settled) this.locks.delete(account); });
    return next;
  }

  private name(account: string) { return 'harness-sync-' + account; }

  async stop(account: string) {
    await run(this.docker, ['stop', '--timeout', '8', this.name(account)], { timeout: 15_000 }).catch(() => {});
  }

  /** A stable UID per account, kept in the helper's own root-owned table. */
  private user(account: string) {
    const file = join(this.config.dataDir, 'worker-users.json');
    const next = this.allocating.then(async () => {
      const users = await readFile(file, 'utf8').then(text => JSON.parse(text) as Record<string, number>, (error) => {
        if (error.code === 'ENOENT') return {} as Record<string, number>;
        throw error;
      });
      let uid = users[account];
      if (!Number.isSafeInteger(uid) || uid <= WORKER_UID_BASE || uid > WORKER_UID_MAX) {
        uid = Math.max(WORKER_UID_BASE, ...Object.values(users).filter(Number.isSafeInteger)) + 1;
        if (uid > WORKER_UID_MAX) throw new Error('no worker UIDs left');
        users[account] = uid;
        const temporary = file + '.' + process.pid + '.tmp';
        await writeFile(temporary, JSON.stringify(users, null, 2) + '\n', { mode: 0o600 });
        await rename(temporary, file);
      }
      return uid;
    });
    this.allocating = next.catch(() => {});
    return next;
  }

  /** The instance directory: under the helper's own root-only tree, so nothing the platform owns can redirect it. */
  private async instance(account: string) {
    const root = join(this.config.dataDir, 'instances');
    await mkdir(root, { recursive: true, mode: 0o700 });
    const real = await realpath(root);
    const info = await lstat(real);
    if (!info.isDirectory() || info.uid !== this.owner || (info.mode & 0o077)) throw new Error('instance root must be root-only');
    const dir = join(real, account);
    await mkdir(dir, { mode: 0o700 }).catch((error) => { if (error.code !== 'EEXIST') throw error; });
    if (!(await lstat(dir)).isDirectory()) throw new Error('instance directory invalid');
    return dir;
  }

  private async quota(account: string, dir: string) {
    const size = this.config.instanceQuotaMiB;
    if (!size) return;
    const image = join(this.config.dataDir, 'instance-images', account + '.img');
    const backup = join(this.config.dataDir, 'instance-backups', account + '-before-quota');
    // Mount in the host's mount namespace, whatever namespace systemd gave this service.
    await run('nsenter', ['-t', '1', '-m', '--', '/bin/sh', '-euc', QUOTA_SCRIPT, 'harness-quota', image, dir, String(size), backup],
      { timeout: 600_000 });
  }

  /**
   * Hand the instance to the account UID and install its settings. Runs in a throwaway container with the
   * instance mounted, so links the account left inside resolve within the container, never on the host.
   */
  private async prepare(dir: string, uid: number, settings: string) {
    const id = uid + ':' + uid;
    const script = 'set -eu; umask 077; mkdir -p /instance/home /instance/workspace; ' +
      `if [ "$(stat -c %u:%g /instance)" != "${id}" ]; then chown -R ${id} /instance; fi; ` +
      'rm -f /instance/home/.company-os-sync.json.new; cat > /instance/home/.company-os-sync.json.new; ' +
      `chown ${id} /instance/home/.company-os-sync.json.new; ` +
      'mv -f /instance/home/.company-os-sync.json.new /instance/home/company-os-sync.json; ' +
      'chmod 700 /instance /instance/home /instance/workspace';
    await new Promise<void>((resolve, reject) => {
      const child = spawn(this.docker, ['run', '--rm', '-i', '--network', 'none', '--user', '0:0', '--cap-drop=ALL', '--cap-add', 'CHOWN',
        '--cap-add', 'DAC_OVERRIDE', '--cap-add', 'FOWNER', '--security-opt', 'no-new-privileges=true', '--entrypoint', 'sh',
        '--volume', dir + ':/instance', this.config.image, '-c', script], { stdio: ['pipe', 'ignore', 'ignore'], timeout: 600_000 });
      child.once('error', reject);
      child.once('close', (code) => code === 0 ? resolve() : reject(new Error('instance preparation failed')));
      child.stdin.on('error', () => {});
      child.stdin.end(settings);
    });
  }

  private async start(socket: Socket, request: Extract<HelperRequest, { op: 'worker.start' }>) {
    const { account, publicUrl, internalPort, workspacePath } = request;
    const settings = JSON.stringify(request.settings);
    if (!request.settings || typeof request.settings !== 'object' || Array.isArray(request.settings) ||
        Buffer.byteLength(settings) > MAX_SETTINGS_BYTES) throw new Error('settings invalid');
    let origin: URL;
    try { origin = new URL(publicUrl); } catch { throw new Error('publicUrl invalid'); }
    if (!['https:', 'http:'].includes(origin.protocol) || origin.username || origin.password || publicUrl.length > 2048 ||
        /[\x00-\x1f]/.test(publicUrl)) throw new Error('publicUrl invalid');
    if (!Number.isSafeInteger(internalPort) || internalPort < 1 || internalPort > 65535) throw new Error('internalPort invalid');
    if (workspacePath !== undefined && !validWorkspacePath(workspacePath)) throw new Error('workspacePath invalid');

    const name = this.name(account);
    const { network, dir, uid } = await this.exclusive(account, async () => {
      await this.stop(account);
      const network = await ensureWorkerNetwork(account);
      const dir = await this.instance(account);
      const uid = await this.user(account);
      await this.quota(account, dir);
      await this.prepare(dir, uid, settings);
      return { network, dir, uid };
    });
    if (socket.destroyed) return;

    const config = this.config;
    const env: Record<string, string> = { DSH_HOME: '/instance/home', HOME: '/instance/home', DSH_TELEMETRY_MODE: 'DISABLED',
      HARNESS_PUBLIC_URL: origin.href, HARNESS_PLUGIN_VERSION: PLUGIN_VERSION, HARNESS_INTERNAL_PORT: String(internalPort),
      HARNESS_INTERNAL_HOST: workerCallbackHost(network.gateway), HARNESS_WORKSPACE_PATH: workspacePath ?? '/instance/workspace' };
    if (config.profile) env.HARNESS_BASE_PROFILE = '1';
    if (config.chromiumSeccompProfile) env.HARNESS_WEB_PDF = '1';
    const security = containerSecurity(config.limits, uid, uid);
    const seccomp = config.seccompProfile ?? config.chromiumSeccompProfile;
    if (seccomp) security.push('--security-opt', 'seccomp=' + seccomp);
    const child = spawn(this.docker, workerRunArgs({ name, network: network.name, security, env, dir, profile: config.profile,
      workspacePath, plugin: config.plugin, entry: config.entry, image: config.image }), { stdio: ['ignore', 'pipe', 'pipe'] });

    let token: string | undefined, last = '', closed = false;
    const completion = new Promise<void>((resolve) => { child.once('error', () => resolve()); child.once('close', () => resolve()); });
    void completion.then(() => { closed = true; });
    const remember = (chunk: string) => {
      if (token) return;
      last = (last + chunk).slice(-6_000);
      token = webToken(last);
      if (token) last = '';
    };
    child.stdout.setEncoding('utf8').on('data', remember);
    child.stderr.setEncoding('utf8').on('data', remember);
    // The worker lives as long as the platform's connection: a platform that goes away takes its workers down.
    const hangup = () => { if (!closed) void this.stop(account); };
    socket.once('close', hangup);
    socket.on('error', () => {});

    const end = performance.now() + 75_000;
    while (!token && !closed && !socket.destroyed && performance.now() < end) await delay(150);
    if (!token || closed || socket.destroyed) {
      hangup();
      throw new Error(closed && !token ? 'worker exited during startup' : 'worker startup timed out');
    }
    const { stdout } = await run(this.docker, ['port', name, '3081/tcp'], { timeout: 8_000 });
    const published = /^127\.0\.0\.1:(\d+)$/.exec(stdout.trim());
    if (!published) { hangup(); throw new Error('worker has no loopback port'); }
    this.reply(socket, { port: Number(published[1]), token });
    await completion;
    if (!socket.destroyed) { socket.write(JSON.stringify({ event: 'exit' }) + '\n'); socket.end(); }
  }

  private async pdf(socket: Socket, address: unknown) {
    if (!this.renderPdf) throw new Error('PDF export is not configured');
    if (typeof address !== 'string' || address.length > 4096) throw new Error('url invalid');
    let url: URL;
    try { url = new URL(address); } catch { throw new Error('url invalid'); }
    if (!['http:', 'https:'].includes(url.protocol)) throw new Error('url invalid');
    const abort = new AbortController();
    socket.once('close', () => abort.abort());
    const bytes = await this.renderPdf(url, abort.signal);
    this.reply(socket, { size: bytes.length });
    socket.end(bytes);
  }
}

async function main() {
  const configPath = process.argv[2] ?? '/etc/harness-worker-helper/config.json';
  const config = await loadHelperConfig(configPath);
  if (process.getuid?.() !== 0) throw new Error('the worker helper runs as root');
  await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
  await chmod(config.dataDir, 0o700);
  const helper = new WorkerHelper(config);
  await rm(config.socket, { force: true });
  // Created 0600 under this umask, then opened to the platform's group only.
  process.umask(0o177);
  const server = createServer({ allowHalfOpen: false }, (socket) => { void helper.serve(socket); });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(config.socket, resolve); });
  await chown(config.socket, 0, config.socketGid);
  await chmod(config.socket, 0o660);
  process.umask(0o077);
  console.log('Harness worker helper listening on ' + config.socket);
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => server.close(() => process.exit(0)));
}

if (process.argv[1]?.endsWith('worker-helper.js')) await main();
