import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ProtocolError } from '../handoff/protocol.js';
import { MAX_PDF_BYTES, validPdf } from '../web-pdf.js';
import type { Account } from './accounts.js';
import { helperAsk, helperCall, readLine } from './worker-helper-protocol.js';
import { exchange, managedSettings, validWorkspacePath, type Provision, type WorkerConnection } from './workers.js';

export interface HelperWorkerOptions {
  /** Unix socket of the root worker helper. */
  socket: string;
  data: string;
  publicUrl: URL;
  internalPort: number;
  workspacePath?: string;
  bindGateway(accountId: string, gateway: string): Promise<void>;
  releaseGateway(accountId: string): Promise<void>;
}

/**
 * Account workers started through the root worker helper. The platform holds no Docker access: it prepares
 * the account's settings, asks the helper to start the standard worker, and keeps the helper connection
 * open for as long as the worker should run.
 */
export class HelperWorkers {
  private readonly active = new Map<string, Promise<WorkerConnection>>();
  private readonly connections = new Map<string, { destroy(): void }>();
  private readonly disabled = new Set<string>();
  private readonly stopping = new AbortController();

  constructor(private readonly config: HelperWorkerOptions) {
    if (config.workspacePath !== undefined && !validWorkspacePath(config.workspacePath)) throw new Error('云端工作区挂载路径无效');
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

  private async start(account: Account, provision: Provision) {
    const config = this.config;
    const signal = this.stopping.signal;
    const network = await helperAsk(config.socket, { op: 'network.ensure', account: account.id }, signal);
    if (typeof network.gateway !== 'string') throw new Error('账号网桥缺少 IPv4 网关');
    await config.bindGateway(account.id, network.gateway);
    // The platform keeps its own copy of the settings: the instance itself belongs to the account UID.
    const staged = join(config.data, 'worker-settings');
    await mkdir(staged, { recursive: true, mode: 0o700 });
    const path = join(staged, account.id + '.json');
    await managedSettings(path, account, provision, 'http://127.0.0.1:' + config.internalPort,
      config.workspacePath ?? '/instance/workspace', config.publicUrl);
    const settings = JSON.parse(await readFile(path, 'utf8'));
    signal.throwIfAborted();
    if (this.disabled.has(account.id)) throw new Error('账号实例已停用');

    let started;
    try {
      started = await helperCall(config.socket, { op: 'worker.start', account: account.id, settings,
        publicUrl: config.publicUrl.href, internalPort: config.internalPort, workspacePath: config.workspacePath }, signal);
    } catch {
      throw new ProtocolError(503, '云端 Harness 启动失败，请检查 Docker 镜像和实例配置');
    }
    const { reply, socket } = started;
    const port = reply.port, token = reply.token;
    if (!Number.isSafeInteger(port) || typeof token !== 'string' || !token) {
      socket.destroy();
      throw new Error('云端实例需要独立的本机端口');
    }
    this.connections.set(account.id, socket);
    const worker = this.active.get(account.id);
    const ended = () => {
      if (this.connections.get(account.id) === socket) this.connections.delete(account.id);
      if (this.active.get(account.id) === worker) this.active.delete(account.id);
    };
    socket.once('close', ended);
    socket.on('error', () => {});
    // The only thing left to read is the helper's notice that the worker exited.
    void readLine(socket).then(() => socket.destroy(), () => socket.destroy());

    try {
      const base = new URL('http://127.0.0.1:' + port);
      return { base, cookie: await exchange(base, config.publicUrl, token) };
    } catch (error) {
      socket.destroy();
      throw error;
    }
  }

  private async stop(accountId: string) {
    this.connections.get(accountId)?.destroy();
    this.connections.delete(accountId);
    await helperAsk(this.config.socket, { op: 'worker.stop', account: accountId }).catch(() => {});
  }

  async restart(accountId: string) {
    await this.active.get(accountId)?.catch(() => {});
    await this.stop(accountId);
    this.active.delete(accountId);
    await this.config.releaseGateway(accountId);
  }

  async disable(accountId: string) {
    this.disabled.add(accountId);
    await this.stop(accountId);
    await this.active.get(accountId)?.catch(() => {});
    await this.config.releaseGateway(accountId);
    await helperAsk(this.config.socket, { op: 'network.remove', account: accountId });
  }

  async close() {
    this.stopping.abort();
    await Promise.allSettled([...this.connections.keys()].map((id) => this.stop(id)));
    await Promise.allSettled([...this.active.values()]);
  }
}

/** PDF export through the helper's Chromium sandbox. */
export function helperPdfRenderer(socketPath: string) {
  return async (url: URL, signal: AbortSignal) => {
    let reply, socket, rest;
    try {
      ({ reply, socket, rest } = await helperCall(socketPath, { op: 'pdf.render', url: url.href }, signal));
    } catch (error) {
      signal.throwIfAborted();
      throw new ProtocolError(422, '无法在 Chromium 沙箱内导出该网页，请检查地址、页面状态或 PDF 大小');
    }
    const size = reply.size;
    const stop = () => socket.destroy();
    signal.addEventListener('abort', stop, { once: true });
    try {
      if (!Number.isSafeInteger(size) || (size as number) <= 0 || (size as number) > MAX_PDF_BYTES) throw new Error('size');
      const chunks: Buffer[] = [rest];
      let received = rest.length;
      await new Promise<void>((resolve, reject) => {
        socket.on('data', (chunk: Buffer) => {
          received += chunk.length;
          if (received > (size as number)) { socket.destroy(); reject(new Error('too large')); } else chunks.push(chunk);
        });
        socket.once('end', resolve);
        socket.once('error', reject);
        socket.once('close', () => resolve());
        socket.resume();
      });
      signal.throwIfAborted();
      const bytes = Buffer.concat(chunks, received);
      if (received === size && validPdf(bytes)) return bytes;
      throw new Error('invalid');
    } catch {
      signal.throwIfAborted();
      throw new ProtocolError(422, '无法在 Chromium 沙箱内导出该网页，请检查地址、页面状态或 PDF 大小');
    } finally {
      signal.removeEventListener('abort', stop);
      socket.destroy();
    }
  };
}
