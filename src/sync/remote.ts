import { open, constants } from 'node:fs/promises';
import { Readable } from 'node:stream';
import type { Remote, Entry, Baseline } from './engine.js';
export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}
export class HttpRemote implements Remote {
  constructor(
    readonly baseURL: string,
    readonly token: string,
    readonly spaceId: string,
  ) {
    const url = new URL(baseURL);
    if (
      url.protocol !== 'https:' &&
      !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))
    )
      throw new Error('同步服务需要HTTPS');
  }
  private async request(path: string, signal: AbortSignal, body?: unknown, binary = false) {
    const response = await fetch(`${this.baseURL}/api/v1/drive${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'x-company-os': '1',
        ...(body === undefined ? {} : { 'Content-Type': binary ? 'application/octet-stream' : 'application/json' }),
      },
      body: body === undefined ? undefined : binary ? (body as BodyInit) : JSON.stringify(body),
      signal,
      redirect: 'error',
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new ApiError(response.status, data.error ?? `同步请求失败 (${response.status})`);
    }
    return response;
  }
  async tree(signal: AbortSignal): Promise<{ entries: Entry[]; complete: true }> {
    return (await this.request(`/spaces/${this.spaceId}/tree`, signal)).json();
  }
  async mkdir(path: string, signal: AbortSignal) {
    await this.request(`/spaces/${this.spaceId}/mkdir`, signal, { path });
  }
  async remove(entry: Baseline, signal: AbortSignal) {
    await this.request(`/spaces/${this.spaceId}/remove`, signal, { path: entry.path, etag: entry.etag });
  }
  async move(entry: Baseline, to: string, signal: AbortSignal) {
    await this.request(`/spaces/${this.spaceId}/move`, signal, { path: entry.path, to, etag: entry.etag });
  }
  async download(entry: Entry, signal: AbortSignal) {
    const q = new URLSearchParams({ path: entry.path, etag: entry.etag });
    const response = await this.request(`/spaces/${this.spaceId}/file?${q}`, signal);
    if (response.headers.get('x-content-sha256') !== entry.sha256) throw new Error('下载版本校验不一致');
    return Readable.fromWeb(response.body as any);
  }
  async upload(
    path: string,
    file: string,
    sha256: string,
    size: number,
    etag: string | undefined,
    id: string,
    signal: AbortSignal,
    onProgress: (n: number) => void,
  ) {
    const init = await (
      await this.request(`/spaces/${this.spaceId}/uploads`, signal, { id, path, sha256, size, etag })
    ).json();
    if (init.result) return init.result as Entry;
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    let progress = 0;
    try {
      for (let n = 0; n < Math.ceil(size / init.chunkSize); n++) {
        const length = Math.min(init.chunkSize, size - n * init.chunkSize);
        if (!init.uploaded.includes(n)) {
          const buffer = Buffer.alloc(length);
          let offset = 0;
          while (offset < length) {
            const r = await handle.read(buffer, offset, length - offset, n * init.chunkSize + offset);
            if (r.bytesRead === 0) throw new Error('上传源文件长度发生变化');
            offset += r.bytesRead;
          }
          await this.request(`/uploads/${id}/chunks/${n}`, signal, buffer, true);
        }
        progress += length;
        onProgress(progress);
      }
    } finally {
      await handle.close();
    }
    return (await this.request(`/uploads/${id}/complete`, signal, {})).json() as Promise<Entry>;
  }
}
