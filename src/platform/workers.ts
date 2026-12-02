import { execFile, spawn } from 'node:child_process';
import { chmod, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { join, posix } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { loadPrivate, privateJson, type Settings } from '../enrollment.js';
import { ProtocolError } from '../handoff/protocol.js';
import type { Account, WorkerCredentials } from './accounts.js';

import { ensureWorkerNetwork, removeWorkerNetwork, workerCallbackHost } from './worker-network.js';
import { containerSecurity, type ContainerLimits } from './container-limits.js';

const run = promisify(execFile);

export interface WorkerConnection { base: URL; cookie: string }
export type Provision = (previous?: WorkerCredentials) => WorkerCredentials;
export type WorkerFactory = (account: Account, provision: Provision) => Promise<WorkerConnection>;

export interface DockerOptions {
  image: string;
  plugin: string;
  version: string;
  entry: string;
  data: string;
  publicUrl: URL;
  internalPort: number;
  bindGateway(accountId: string, gateway: string): Promise<void>;
  releaseGateway(accountId: string): Promise<void>;
  limits?: Partial<ContainerLimits>;
  profile?: string;
  workspacePath?: string;
  chromiumSeccompProfile?: string;
  /**
   * Run each account's container as its own host UID instead of the platform's. A container escape then
   * lands as a user that owns nothing but that account's instance directory, not the master key, the
   * account database or other accounts' data. Requires a Linux Docker host.
   */
  separateUsers?: boolean;
  /**
   * Cap each account's instance directory, in MiB, by giving it its own ext4 image mounted on the host.
   * Needs separateUsers and a Linux host where the platform's Docker access may run a privileged helper.
   */
  instanceQuotaMiB?: number;
}

/**
 * Runs inside the host's mount namespace (the helper enters it with nsenter), using the host's own tools.
 * Idempotent: an existing mount is left alone, an existing image is reused, and a directory that already
 * holds data is copied into a new image once, keeping the original under instance-backups.
 */
export const QUOTA_SCRIPT = `
image="$1"; dir="$2"; size="$3"; backup="$4"
mountpoint -q "$dir" && exit 0
mkdir -p "$(dirname "$image")" "$(dirname "$backup")"
chmod 700 "$(dirname "$image")" "$(dirname "$backup")"
if [ ! -e "$image" ]; then
  rm -f "$image.new"
  truncate -s "\${size}M" "$image.new"
  mkfs.ext4 -q -F -m 0 "$image.new"
  chmod 600 "$image.new"
  mv "$image.new" "$image"
  if [ -n "$(ls -A "$dir" 2>/dev/null)" ]; then
    staging=$(mktemp -d)
    mount -o loop,nodev,nosuid "$image" "$staging"
    cp -a "$dir/." "$staging/"
    umount "$staging"; rmdir "$staging"
    mv "$dir" "$backup"
    mkdir -m 700 "$dir"
  fi
fi
mkdir -p "$dir"
mount -o loop,nodev,nosuid,noatime "$image" "$dir"
`;

/** Account containers get UIDs from here up; nothing on the host uses this range. */
export const WORKER_UID_BASE = 200_000;

/** The `dsh web` login token a starting worker prints, if the output so far contains it. */
export function webToken(output: string) {
  const entry = /dsh web:\s*(https?:\/\/[^\r\n ]+)\s/i.exec(output)?.[1];
  return entry && new URL(entry).searchParams.get('token') || undefined;
}

export interface WorkerRun {
  name: string; network: string; security: string[]; env: Record<string, string>; dir: string;
  profile?: string; workspacePath?: string; plugin: string; entry: string; image: string;
}

/** The one `docker run` an account worker gets, shared by the platform's own Docker access and the root helper. */
export function workerRunArgs(run: WorkerRun) {
  const vars = Object.entries(run.env).flatMap(([key, value]) => ['--env', key + '=' + value]);
  const profile = run.profile ? ['--volume', run.profile + ':/opt/harness-profile:ro'] : [];
  const workspace = run.workspacePath ? ['--volume', join(run.dir, 'workspace') + ':' + run.workspacePath] : [];
  return ['run', '--rm', '--name', run.name, '--init', '--publish', '127.0.0.1::3081',
    '--network', run.network, ...run.security, ...vars, ...profile, ...workspace, '--volume', run.dir + ':/instance',
    '--volume', run.plugin + ':/opt/harness-plugin.tgz:ro', '--volume', run.entry + ':/opt/harness-worker.mjs:ro',
    run.image, 'node', '/opt/harness-worker.mjs'];
}

/** Valid container paths for the account workspace mount. */
export function validWorkspacePath(path: unknown): path is string {
  return typeof path === 'string' && /^\/(?:tmp|private\/tmp|workspace)\/.+/.test(path) &&
    !/[:\x00-\x1f]/.test(path) && posix.normalize(path) === path && !path.endsWith('/');
}

export function exchange(connection: URL, origin: URL, token: string) {
  return new Promise<string>((resolve, reject) => {
    const target = new URL('/', connection);
    target.searchParams.set('token', token);
    const forwarded = request(target, { headers: { Host: origin.host }, signal: AbortSignal.timeout(5_000) }, response => {
      const cookies = response.headers['set-cookie']?.map((value) => value.split(';')[0]);
      response.resume();
      if (!cookies?.length || (response.statusCode ?? 500) >= 400) reject(new Error('云端 Web 登录请求失败'));
      else resolve(cookies.join('; '));
    });
    forwarded.on('error', reject);
    forwarded.end();
  });
}

export class DockerWorkers {
  private readonly active = new Map<string, Promise<WorkerConnection>>();
  private readonly disabled = new Set<string>();
  private readonly stopping = new AbortController();

  private allocating: Promise<unknown> = Promise.resolve();
  constructor(private readonly config: DockerOptions) {
    this.security();
    const path = config.workspacePath;
    const quota = config.instanceQuotaMiB;
    if (quota !== undefined && (!Number.isSafeInteger(quota) || quota < 256 || !config.separateUsers)) {
      throw new Error('instanceQuotaMiB 须为不小于 256 的整数，且需要开启 separateWorkerUsers');
    }
    if (path !== undefined && !validWorkspacePath(path)) {
      throw new Error('云端工作区挂载路径无效');
    }
  }

  open = (account: Account, provision: Provision) => {
    if (this.stopping.signal.aborted || this.disabled.has(account.id)) return Promise.reject(new Error('账号实例不可用'));
    const active = this.active.get(account.id);
    if (active) return active;
    const worker = this.start(account, provision);
    this.active.set(account.id, worker);
    void worker.catch(() => { if (this.active.get(account.id) === worker) this.active.delete(account.id); });
    return worker;
  };

  private name(id: string) { return 'harness-sync-' + id; }

  private security(user?: { uid: number; gid: number }) {
    const options = containerSecurity(this.config.limits, user?.uid, user?.gid);
    if (this.config.chromiumSeccompProfile) options.push('--security-opt', 'seccomp=' + this.config.chromiumSeccompProfile);
    return options;
  }

  /** A stable UID per account, allocated once and recorded in the platform's own data directory. */
  private user(accountId: string) {
    const file = join(this.config.data, 'worker-users.json');
    const next = this.allocating.then(async () => {
      const users = await readFile(file, 'utf8').then(text => JSON.parse(text) as Record<string, number>, (error) => {
        if (error.code === 'ENOENT') return {} as Record<string, number>;
        throw error;
      });
      let uid = users[accountId];
      if (!Number.isSafeInteger(uid) || uid <= WORKER_UID_BASE) {
        uid = Math.max(WORKER_UID_BASE, ...Object.values(users).filter(Number.isSafeInteger)) + 1;
        users[accountId] = uid;
        const temporary = file + '.' + process.pid + '.tmp';
        await writeFile(temporary, JSON.stringify(users, null, 2) + '\n', { mode: 0o600 });
        await rename(temporary, file);
      }
      return { uid, gid: uid };
    });
    this.allocating = next.catch(() => {});
    return next;
  }

  /**
   * The platform cannot write into a directory another UID owns, so a short root helper with no network
   * hands the instance to the account UID and installs the settings the platform prepared.
   */
  /** Mount the account's quota image over its instance directory before anything is written there. */
  private async quota(accountId: string, dir: string) {
    const size = this.config.instanceQuotaMiB;
    if (!size) return;
    if (!/^[a-f0-9-]{36}$/.test(accountId) || /[^\w./-]/.test(this.config.data)) throw new Error('云端实例配额路径无效');
    const image = join(this.config.data, 'instance-images', accountId + '.img');
    const backup = join(this.config.data, 'instance-backups', accountId + '-before-quota');
    // Docker access already amounts to root on this host; the helper only runs the fixed script above.
    await run('docker', ['run', '--rm', '--network', 'none', '--pid', 'host', '--privileged', '--entrypoint', 'nsenter',
      this.config.image, '-t', '1', '-m', '--', '/bin/sh', '-euc', QUOTA_SCRIPT, 'harness-quota', image, dir, String(size), backup],
    { timeout: 600_000, signal: this.stopping.signal });
  }

  private async prepare(dir: string, settings: string, user: { uid: number; gid: number }) {
    const id = user.uid + ':' + user.gid;
    const script = 'set -eu; mkdir -p /instance/home /instance/workspace; ' +
      `if [ "$(stat -c %u:%g /instance)" != "${id}" ]; then chown -R ${id} /instance; fi; ` +
      `install -m 600 -o ${user.uid} -g ${user.gid} /settings.json /instance/home/company-os-sync.json; ` +
      'chmod 700 /instance /instance/home /instance/workspace';
    await run('docker', ['run', '--rm', '--network', 'none', '--user', '0:0', '--cap-drop=ALL', '--cap-add', 'CHOWN',
      '--cap-add', 'DAC_OVERRIDE', '--cap-add', 'FOWNER', '--security-opt', 'no-new-privileges=true', '--entrypoint', 'sh',
      '--volume', dir + ':/instance', '--volume', settings + ':/settings.json:ro', this.config.image, '-c', script],
    { timeout: 600_000, signal: this.stopping.signal });
  }

  private async start(account: Account, provision: Provision) {
    const config = this.config;
    const name = this.name(account.id);
    await this.stop(name);
    const network = await ensureWorkerNetwork(account.id);
    await config.bindGateway(account.id,network.gateway);
    const dir = join(config.data, 'instances', account.id);
    const home = join(dir, 'home');
    const instances = await realpath(await mkdir(join(config.data, 'instances'), { recursive: true, mode: 0o700 })
      .then(() => join(config.data, 'instances')));
    const user = config.separateUsers ? await this.user(account.id) : undefined;
    for (const path of user ? [dir] : [dir, home, join(dir, 'workspace')]) {
      await mkdir(path, { mode: 0o700 }).catch((error) => {
        if (error.code !== 'EEXIST') throw error;
      });
      const info = await lstat(path);
      if (!info.isDirectory() || !(await realpath(path)).startsWith(instances + '/')) throw new Error('云端实例数据目录无效');
      if (user && info.uid !== process.getuid?.() && info.uid !== user.uid) throw new Error('云端实例数据目录属主无效');
      if (!user || info.uid === process.getuid?.()) await chmod(path,0o700);
    }
    this.stopping.signal.throwIfAborted();
    if (this.disabled.has(account.id)) throw new Error('账号实例已停用');
    const internal = 'http://127.0.0.1:' + config.internalPort;
    const workspace = config.workspacePath ?? '/instance/workspace';
    if (user) {
      // The platform keeps its own copy: once the instance belongs to the account UID it can no longer read it.
      const staged = join(config.data, 'worker-settings');
      await mkdir(staged, { recursive: true, mode: 0o700 });
      const settingsPath = join(staged, account.id + '.json');
      const legacy = join(home, 'company-os-sync.json');
      await managedSettings(settingsPath, account, provision, internal, workspace, config.publicUrl, legacy);
      await this.quota(account.id, dir);
      await this.prepare(dir, settingsPath, user);
    } else {
      await managedSettings(join(home, 'company-os-sync.json'), account, provision, internal, workspace, config.publicUrl);
    }

    const env: Record<string, string> = { DSH_HOME: '/instance/home', HOME: '/instance/home', DSH_TELEMETRY_MODE: 'DISABLED',
      HARNESS_PUBLIC_URL: config.publicUrl.href, HARNESS_PLUGIN_VERSION: config.version, HARNESS_INTERNAL_PORT: String(config.internalPort),
      HARNESS_INTERNAL_HOST: workerCallbackHost(network.gateway), HARNESS_WORKSPACE_PATH: workspace };
    if (config.profile) env.HARNESS_BASE_PROFILE = '1';
    if (config.chromiumSeccompProfile) env.HARNESS_WEB_PDF = '1';
    this.stopping.signal.throwIfAborted();
    if (this.disabled.has(account.id)) throw new Error('账号实例已停用');
    const child = spawn('docker', workerRunArgs({ name, network: network.name, security: this.security(user), env, dir,
      profile: config.profile, workspacePath: config.workspacePath, plugin: config.plugin, entry: config.entry, image: config.image }),
    { stdio: ['ignore', 'pipe', 'pipe'] });

    let token: string | undefined;
    let last = '';
    let closed = false;
    const completion = new Promise<void>((resolve) => {
      child.once('error', resolve);
      child.once('close', resolve);
    });
    const remember = (chunk: string) => {
      if (token) return;
      last = (last + chunk).slice(-6_000);
      token = webToken(last);
      if (token) last = '';
    };
    child.stdout.setEncoding('utf8').on('data', remember);
    child.stderr.setEncoding('utf8').on('data', remember);
    const worker = this.active.get(account.id);
    void completion.then(() => {
      closed = true;
      if (this.active.get(account.id) === worker) this.active.delete(account.id);
    });

    try {
      const end = performance.now() + 75_000;
      while (!token && !closed && performance.now() < end) await delay(150, undefined, { signal: this.stopping.signal });
      if (!token || closed) throw new Error('云端 Harness 启动超时或提前退出');
      const { stdout } = await run('docker', ['port', name, '3081/tcp'], { timeout: 8_000, signal: this.stopping.signal });
      const published = /^127\.0\.0\.1:(\d+)$/.exec(stdout.trim());
      if (!published) throw new Error('云端实例需要独立的本机端口');
      const base = new URL('http://127.0.0.1:' + published[1]);
      return { base, cookie: await exchange(base, config.publicUrl, token) };
    } catch (error) {
      if (!closed) await this.stop(name);
      if (closed && !token) throw new ProtocolError(503, '云端 Harness 启动失败，请检查 Docker 镜像和实例配置');
      throw error;
    }
  }

  private async stop(name: string) {
    await run('docker', ['stop', '--timeout', '8', name], { timeout: 15_000 }).catch(() => {});
  }

  async restart(accountId:string) {
    await this.active.get(accountId)?.catch(() => {});
    await this.stop(this.name(accountId));
    this.active.delete(accountId);
    await this.config.releaseGateway(accountId);
  }

  async disable(accountId: string) {
    this.disabled.add(accountId);
    await this.stop(this.name(accountId));
    await this.active.get(accountId)?.catch(() => {});
    await this.config.releaseGateway(accountId);
    await removeWorkerNetwork(accountId);
  }

  async close() {
    this.stopping.abort();
    await Promise.allSettled([...this.active.keys()].map((id) => this.stop(this.name(id))));
    await Promise.allSettled([...this.active.values()]);
  }
}

export async function managedSettings(path: string, account: Account, provision: Provision, internal: string, workspace: string, publicUrl: URL, legacy?: string) {
  const read = (file: string) => loadPrivate(file).catch(error => { if (!['ENOENT','EACCES'].includes(error.code)) throw error; }) as Promise<Settings | undefined>;
  // Before separate users existed the settings lived only inside the instance; reuse its credentials once.
  const current = await read(path);
  const prior = current ?? (legacy ? await read(legacy) : undefined);
  const credentials = provision(prior?.handoff && { workerToken: prior.handoff.token, workerDevice: prior.deviceToken });
  const settings: Settings = { managed: true, root: workspace, server: internal,
    userId: account.id, spaceId: account.spaceId, deviceToken: credentials.workerDevice, webUrl: publicUrl.origin,
    handoff: { role: 'cloud', url: internal + '/sync/' + account.id, token: credentials.workerToken } };
  if (JSON.stringify(current) !== JSON.stringify(settings)) await privateJson(path, settings, true);
}

export interface StaticWorkerOptions {
  root: string;
  target: URL;
  publicUrl: URL;
  internalPort: number;
  readyTimeout?: number;
}

export class StaticWorker {
  private prepared?: { account: string; job: Promise<void> };
  private active?: { token: string; connection: Promise<WorkerConnection> };
  private readonly stop = new AbortController();
  private readonly settingsPath: string;
  private readonly tokenPath: string;
  private disabled = false;
  private opening?: Promise<WorkerConnection>;
  private refresh?: ReturnType<typeof setInterval>;
  private tokenChanged = false;

  constructor(private readonly options: StaticWorkerOptions) {
    if (options.target.protocol !== 'http:' || options.target.username || options.target.password ||
        options.target.pathname !== '/' || options.target.search || options.target.hash) {
      throw new Error('固定 Harness 实例需要内部 HTTP 地址');
    }
    this.settingsPath = join(options.root, 'home', 'company-os-sync.json');
    this.tokenPath = join(options.root, 'run', 'web-token.json');
  }

  open: WorkerFactory = (account, provision) => {
    if (this.disabled || this.stop.signal.aborted) return Promise.reject(new ProtocolError(503, '云端实例已停用'));
    if (this.prepared && this.prepared.account !== account.id) return Promise.reject(new ProtocolError(403, '固定实例只允许一个账号'));
    if (this.opening && !this.tokenChanged) return this.opening;
    this.tokenChanged = false;
    const job = this.connect(account, provision);
    this.opening = job;
    void job.then(() => {
      if (this.refresh || this.stop.signal.aborted) return;
      this.refresh = setInterval(async () => {
        const record = await loadPrivate(this.tokenPath).catch(() => undefined);
        if (record?.token !== this.active?.token) this.tokenChanged = true;
      }, 1_000);
      this.refresh.unref();
    }, () => { if (this.opening === job) this.opening = undefined; });
    return job;
  };

  private async connect(account: Account, provision: Provision) {
    if (!this.prepared) {
      const job = managedSettings(this.settingsPath, account, provision, 'http://127.0.0.1:' + this.options.internalPort,
        '/instance/workspace', this.options.publicUrl);
      this.prepared = { account: account.id, job };
      void job.catch(() => { if (this.prepared?.job === job) this.prepared = undefined; });
    }
    if (this.prepared.account !== account.id) throw new ProtocolError(403, '固定实例只允许一个账号');
    await this.prepared.job;
    const deadline = performance.now() + (this.options.readyTimeout ?? 75_000);
    do {
      if (this.disabled) throw new ProtocolError(503, '云端实例已停用');
      const record = await loadPrivate(this.tokenPath).catch(error => { if (error.code !== 'ENOENT') throw error; });
      const token = record?.token;
      if (typeof token === 'string' && /^[\w.-]{24,250}$/.test(token)) {
        if (this.active?.token !== token) {
          const connection = exchange(this.options.target, this.options.publicUrl, token).then(cookie => ({base:this.options.target, cookie}));
          this.active = {token, connection};
          void connection.catch(() => { if (this.active?.connection === connection) this.active = undefined; });
        }
        const ready = await this.active.connection.catch(() => undefined);
        if (ready && !this.disabled) return ready;
      }
      await delay(250, undefined, {signal:this.stop.signal});
    } while (performance.now() < deadline);
    throw new ProtocolError(503, '固定 Harness 实例启动超时');
  }

  async restart(accountId: string) {
    if (this.prepared && this.prepared.account !== accountId) return;
    await this.prepared?.job.catch(() => {});
    this.opening = this.active = this.prepared = undefined;
    await rm(this.tokenPath, {force:true});
    await rm(this.settingsPath, {force:true});
  }

  async disable(accountId: string) {
    this.disabled = true;
    await this.restart(accountId);
  }

  async close() { clearInterval(this.refresh); this.stop.abort(); }
}
