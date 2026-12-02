import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { SYNC_FILE_LIMIT, type Entry, type Space } from './sync/engine.js';
import { ignoredPath, portableName } from './sync/paths.js';
import { ApiError, HttpRemote } from './sync/remote.js';
import { portablePath } from './handoff/protocol.js';
import type { DriveListing, PanelActions, PanelFiles } from './panel.js';
import { HTML_PREVIEW_LIMIT, OFFICE_PREVIEW_EXTENSIONS, PDF_PREVIEW_LIMIT } from './preview.js';
import { officePreview } from './office-preview.js';

const PAGE_SIZE = 100;
const previewTypes: Record<string, { mime: string; max: number }> = {
  '.txt': { mime: 'text/plain; charset=utf-8', max: 1024 ** 2 },
  '.md': { mime: 'text/plain; charset=utf-8', max: 1024 ** 2 },
  '.csv': { mime: 'text/plain; charset=utf-8', max: 1024 ** 2 },
  '.json': { mime: 'text/plain; charset=utf-8', max: 1024 ** 2 },
  '.html': { mime: 'text/plain; charset=utf-8', max: HTML_PREVIEW_LIMIT },
  '.htm': { mime: 'text/plain; charset=utf-8', max: HTML_PREVIEW_LIMIT },
  '.pdf': { mime: 'application/pdf', max: PDF_PREVIEW_LIMIT },
  '.png': { mime: 'image/png', max: 15 * 1024 ** 2 },
  '.jpg': { mime: 'image/jpeg', max: 15 * 1024 ** 2 },
  '.jpeg': { mime: 'image/jpeg', max: 15 * 1024 ** 2 },
  '.gif': { mime: 'image/gif', max: 15 * 1024 ** 2 },
  '.webp': { mime: 'image/webp', max: 15 * 1024 ** 2 },
};

export function downloadMime(path: string) {
  const ext = posix.extname(path).toLowerCase();
  return previewTypes[ext]?.mime ?? (ext === '.heic' ? 'image/heic' : 'application/octet-stream');
}

function childPath(folder: unknown, name: unknown) {
  if ((folder !== '.' && !portablePath(folder)) || typeof name !== 'string' ||
      !portableName(name) || Buffer.byteLength(name) > 255) throw new ApiError(400, '文件或目录名称不可用');
  return folder === '.' ? name : folder + '/' + name;
}

function requireFolder(entries: Entry[], folder: unknown) {
  if (folder !== '.' && !entries.some((entry) => entry.directory && entry.path === folder)) {
    throw new ApiError(404, '目录已被移动或删除，请返回上级目录');
  }
}

const key = (value: string) => value.normalize('NFC').toLocaleLowerCase('zh-CN');

export class WorkspaceRemote extends HttpRemote {
  async tree(signal: AbortSignal) {
    try { return await super.tree(signal); }
    catch (error) {
      // A folder can disappear between the recursive listing requests.
      if (!(error instanceof ApiError) || error.status !== 403) throw error;
      signal.throwIfAborted();
      return super.tree(signal);
    }
  }

  async download(entry: Entry, signal: AbortSignal) {
    try { return await super.download(entry, signal); }
    catch (error) {
      // The API also maps a missing WebDAV resource to 403.
      if (!(error instanceof ApiError) || error.status !== 403) throw error;
      const current = await this.tree(signal);
      if (current.complete && !current.entries.some((file) => file.path === entry.path && file.etag === entry.etag)) {
        throw new ApiError(409, '云端文件版本在下载前已变化，正在重新同步');
      }
      throw error;
    }
  }
}

export function mountDrive(remote: HttpRemote, space: Space, lifetime: AbortSignal, actions: PanelActions, files: PanelFiles,
  status: () => DriveListing['status']) {
  async function tree(signal: AbortSignal) {
    const result = await remote.tree(AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
    if (!result.complete) throw new ApiError(503, '网盘列表不完整，请稍后刷新');
    return result.entries;
  }

  actions['drive'] = async ({ path, query = '', page = 0 }, requestSignal): Promise<DriveListing> => {
    if ((path !== '.' && !portablePath(path)) || typeof query !== 'string' || query.length > 160 ||
        typeof page !== 'number' || !Number.isSafeInteger(page) || page < 0 || page > 10_000) {
      throw new ApiError(400, '无效的目录或搜索条件');
    }
    const entries = await tree(AbortSignal.any([lifetime, requestSignal]));
    const needle = key(query.trim());
    if (!needle) requireFolder(entries, path);
    const children = entries.filter((entry) => needle ? key(entry.path).includes(needle) :
      posix.dirname(entry.path) === path).sort((a, b) => Number(b.directory) - Number(a.directory) || a.path.localeCompare(b.path, 'zh-CN'));
    return { status: status(), path, query, page, pages: Math.ceil(children.length / PAGE_SIZE), total: children.length,
      spaceName: space.name || '我的网盘', writable: space.writable,
      entries: children.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE).map(({ path, size, directory, etag, modified }) =>
        ({ path, size, directory, etag, modified })) };
  };

  actions['new-folder'] = async ({ folder, name }, requestSignal) => {
    if (!space.writable) throw new ApiError(403, '此空间为只读');
    const path = childPath(folder, name);
    const signal = AbortSignal.any([lifetime, requestSignal]);
    const entries = await tree(signal);
    requireFolder(entries, folder);
    if (entries.some((entry) => key(entry.path) === key(path))) throw new ApiError(409, '已有同名文件或文件夹');
    await remote.mkdir(path, signal);
    return { path };
  };

  actions['rename'] = async ({ path, etag, name }, requestSignal) => {
    if (!space.writable) throw new ApiError(403, '此空间为只读');
    if (!portablePath(path) || typeof etag !== 'string' || !etag) throw new ApiError(400, '无效的文件标识');
    const to = childPath(posix.dirname(path), name);
    const signal = AbortSignal.any([lifetime, requestSignal]);
    const entries = await tree(signal);
    const entry = entries.find((item) => item.path === path && item.etag === etag);
    if (!entry) throw new ApiError(409, '文件版本已变化，请刷新后重试');
    if (to === path) return { path };
    if (entries.some((item) => item.path !== path && key(item.path) === key(to))) throw new ApiError(409, '已有同名文件或文件夹');
    await remote.move(entry, to, signal);
    return { path: to };
  };

  files.handle = async (request) => {
    const signal = AbortSignal.any([lifetime, request.signal]);
    const params = new URL(request.url).searchParams;
    if (request.method === 'POST') {
      if (!space.writable) throw new ApiError(403, '此空间为只读');
      if (request.headers.get('content-type') !== 'application/octet-stream') {
        throw new ApiError(415, '需要二进制上传');
      }
      const folder = params.get('folder');
      const path = childPath(folder, params.get('name'));
      const id = params.get('id');
      if (!id || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) throw new ApiError(400, '无效的上传编号');
      const declared = params.get('size');
      const size = Number(declared);
      if (!declared || !/^\d+$/.test(declared) || !Number.isSafeInteger(size) || size > SYNC_FILE_LIMIT) {
        throw new ApiError(413, '文件超出上传上限');
      }
      if (size && !request.body) throw new ApiError(400, '上传缺少文件内容');
      const entries = await tree(signal);
      requireFolder(entries, folder);
      // Never replace a synced file silently: the other side may be editing it.
      if (entries.some((entry) => key(entry.path) === key(path))) {
        throw new ApiError(409, '这个文件夹里已有同名文件，请先重命名再上传');
      }
      const directory = await mkdtemp(join(tmpdir(), 'company-os-drive-'));
      try {
        const file = join(directory, 'upload');
        const hash = createHash('sha256');
        let bytes = 0;
        const body = request.body ? Readable.fromWeb(request.body as never) : Readable.from([]);
        await pipeline(body, new Transform({
          transform(chunk, _encoding, done) {
            bytes += chunk.length;
            if (bytes > size) return done(new ApiError(400, '上传长度与文件大小不一致'));
            hash.update(chunk);
            done(null, chunk);
          },
        }), createWriteStream(file, { mode: 0o600, flags: 'wx' }), { signal });
        if (bytes !== size) throw new ApiError(400, '上传长度与文件大小不一致');
        await remote.upload(path, file, hash.digest('hex'), size, undefined, id, signal, () => {});
        return Response.json({ path }, { headers: { 'Cache-Control': 'no-store' } });
      } finally { await rm(directory, { recursive: true, force: true }); }
    }

    const path = params.get('path');
    const etag = params.get('etag');
    if (!portablePath(path) || !etag) throw new ApiError(400, '无效的文件标识');
    const entry = (await tree(signal)).find((item) => !item.directory && item.path === path);
    if (!entry || entry.etag !== etag) throw new ApiError(409, '文件已变化，请刷新后重试');
    const isPreview = params.get('preview') === '1';
    return servePreviewFile(entry,isPreview,() => remote.download(entry,signal),signal);
  };

  return async function listFolders(folder: string, signal: AbortSignal) {
    const entries = await tree(AbortSignal.any([lifetime, signal]));
    requireFolder(entries, folder);
    return entries.filter(e => e.directory && posix.dirname(e.path) === folder && !ignoredPath(e.path))
      .map(e => posix.basename(e.path)).filter(portableName).sort((a, b) => a.localeCompare(b, 'zh-CN'));
  };
}

export async function servePreviewFile(entry:Entry, isPreview:boolean, download:() => Promise<Readable>, signal:AbortSignal) {
  const extension = posix.extname(entry.path).toLowerCase();
  const isOffice = OFFICE_PREVIEW_EXTENSIONS.has(extension);
  const preview = isOffice ? { mime: 'application/pdf', max: PDF_PREVIEW_LIMIT } : previewTypes[extension];
  if (isPreview && (!preview || entry.size > preview.max)) throw new ApiError(415, '此文件请下载后打开');
  if (isPreview && isOffice) {
    const content = await officePreview(entry, download, signal);
    return new Response(content, { headers: {
      'Content-Type': 'application/pdf', 'Content-Length': String(content.byteLength),
      'Content-Disposition': 'inline', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox", 'Cache-Control': 'no-store',
    } });
  }
  const content = await download();
  const filename = encodeURIComponent(posix.basename(entry.path)).replace(/['()*]/g, (char) => '%' + char.charCodeAt(0).toString(16).toUpperCase());
  return new Response(Readable.toWeb(content) as ReadableStream, { headers: {
    'Content-Type': isPreview ? preview.mime : 'application/octet-stream',
    'Content-Length': String(entry.size),
    'Content-Disposition': isPreview ? 'inline' : "attachment; filename*=UTF-8''" + filename,
    'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cache-Control': 'no-store',
  } });
}
