import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, constants } from 'node:fs';
import { mkdir, lstat, readdir, readFile, writeFile, rename, rm, rmdir, realpath, open } from 'node:fs/promises';
import { join, resolve, dirname, relative, sep, posix } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { ignoredPath as ignored, portableName } from './paths.js';
export type Entry = {
  id: string;
  path: string;
  etag: string;
  sha256: string;
  size: number;
  directory: boolean;
  modified?: string;
};
export type Baseline = Omit<Entry, 'directory'>;
export type Space = { id: string; name: string; kind: string; writable: boolean; project_id?: string };
export interface Remote {
  tree(signal: AbortSignal): Promise<{ entries: Entry[]; complete: true }>;
  upload(
    path: string,
    file: string,
    hash: string,
    size: number,
    etag: string | undefined,
    id: string,
    signal: AbortSignal,
    onProgress: (n: number) => void,
  ): Promise<Entry>;
  download(entry: Entry, signal: AbortSignal): Promise<Readable>;
  remove(entry: Baseline, signal: AbortSignal): Promise<void>;
  move(entry: Baseline, to: string, signal: AbortSignal): Promise<void>;
  mkdir(path: string, signal: AbortSignal): Promise<void>;
}
type Local = { path: string; hash: string; size: number; mtime: number };
type Conflict = { id: string; path: string; copy: string; reason: string; createdAt: string; resolved?: boolean };
type State = {
  version: 1;
  identity: string;
  baseline: Record<string, Baseline>;
  uploads: Record<string, { id: string; hash: string }>;
  conflicts: Conflict[];
  lastSync?: string;
  dirs?: Record<string, true>;
  local?: Record<string, [size: number, mtime: number, ino: number, hash: string]>;
};
export type SyncStatus = {
  root: string;
  phase: 'idle' | 'scanning' | 'syncing' | 'paused' | 'error' | 'stopped';
  path?: string;
  bytes?: number;
  total?: number;
  error?: string;
  lastSync?: string;
  pending: number;
  conflicts: Conflict[];
};
const META = '.company-os.nosync';
function validPath(p: string) {
  if (!p || p.startsWith('/') || p.split('/').some((x) => !portableName(x)) || ignored(p))
    throw new Error(`无法安全同步此路径：${p}`);
  return p;
}
/** Files up to 4 GiB sync (uploaded in 4 MiB pieces, resumable). */
export const SYNC_FILE_LIMIT = 4 * 1024 ** 3;
export class SyncEngine {
  root: string;
  private meta: string;
  private state!: State;
  private controller = new AbortController();
  private running?: Promise<void>;
  private timer?: ReturnType<typeof setTimeout>;
  private paused = false;
  private locked = false;
  private previous = new Map<string, { signature: string; seenAt: number }>();
  private lockId = randomUUID();
  private status: SyncStatus;
  // Top-level folders the user chose to keep only in the cloud (selective sync).
  private excluded: Set<string>;
  constructor(
    root: string,
    readonly identity: string,
    readonly remote: Remote,
    readonly writable: boolean,
    readonly notify: (s: SyncStatus) => void = () => {},
    readonly settleMs = 1200,
    excluded: readonly string[] = [],
  ) {
    this.excluded = new Set(excluded);
    this.root = resolve(root);
    this.meta = join(this.root, META);
    this.status = { root: this.root, phase: 'stopped', pending: 0, conflicts: [] };
  }
  snapshot() {
    return structuredClone(this.status);
  }
  private emit(part: Partial<SyncStatus>) {
    Object.assign(this.status, part, { conflicts: this.state?.conflicts ?? [], lastSync: this.state?.lastSync });
    this.notify(this.snapshot());
  }
  private async safe(path: string, parents = false) {
    validPath(path);
    const target = join(this.root, ...path.split('/'));
    let current = this.root;
    const parts = path.split('/');
    for (let i = 0; i < parts.length; i++) {
      current = join(current, parts[i]);
      try {
        const s = await lstat(current);
        if (s.isSymbolicLink() || (!s.isDirectory() && i < parts.length - 1))
          throw new Error('同步路径包含符号链接或非目录');
      } catch (e: any) {
        if (e.code !== 'ENOENT') throw e;
        if (parents && i < parts.length - 1) await mkdir(current, { mode: 0o700 });
      }
    }
    return target;
  }
  async init() {
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    if ((await lstat(this.root)).isSymbolicLink()) throw new Error('同步根目录不能是符号链接');
    this.root = await realpath(this.root);
    this.meta = join(this.root, META);
    this.status.root = this.root;
    // Older folders kept state in ".company-os"; the .nosync suffix keeps iCloud from copying it to other Macs.
    try {
      await lstat(this.meta);
    } catch (e: any) {
      if (e.code !== 'ENOENT') throw e;
      try {
        if (!(await lstat(join(this.root, '.company-os'))).isSymbolicLink())
          await rename(join(this.root, '.company-os'), this.meta);
      } catch (e: any) {
        if (e.code !== 'ENOENT') throw e;
      }
    }
    try {
      if ((await lstat(this.meta)).isSymbolicLink()) throw new Error('同步状态目录不能是符号链接');
    } catch (e: any) {
      if (e.code !== 'ENOENT') throw e;
    }
    await mkdir(this.meta, { recursive: true, mode: 0o700 });
    const lock = join(this.meta, 'lock.json');
    try {
      await writeFile(lock, JSON.stringify({ pid: process.pid, id: this.lockId }), { flag: 'wx', mode: 0o600 });
    } catch (e: any) {
      if (e.code !== 'EEXIST') throw e;
      const owner = JSON.parse(await readFile(lock, 'utf8'));
      let alive = true;
      try {
        process.kill(owner.pid, 0);
      } catch (e: any) {
        if (e.code === 'ESRCH') alive = false;
      }
      if (alive) throw new Error('该目录已有同步组件运行');
      await rm(lock);
      await writeFile(lock, JSON.stringify({ pid: process.pid, id: this.lockId }), { flag: 'wx', mode: 0o600 });
    }
    this.locked = true;
    try {
      try {
        this.state = JSON.parse(await readFile(join(this.meta, 'state.json'), 'utf8'));
        if (this.state.version !== 1 || this.state.identity !== this.identity)
          throw new Error('目录属于其他账号/空间或状态版本不兼容');
      } catch (e: any) {
        if (e.code !== 'ENOENT') throw e;
        this.state = { version: 1, identity: this.identity, baseline: {}, uploads: {}, conflicts: [] };
        await this.save();
      }
      this.emit({ phase: 'idle' });
    } catch (e) {
      await this.release();
      throw e;
    }
  }
  private async save() {
    const tmp = join(this.meta, 'state.next');
    const f = await open(tmp, 'w', 0o600);
    try {
      await f.writeFile(JSON.stringify(this.state));
      await f.sync();
    } finally {
      await f.close();
    }
    await rename(tmp, join(this.meta, 'state.json'));
  }
  private async hash(path: string) {
    const target = await this.safe(path);
    const handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const before = await handle.stat();
      if (!before.isFile()) throw new Error('不是普通文件');
      const h = createHash('sha256');
      for await (const c of handle.createReadStream({ autoClose: false })) {
        h.update(c);
      }
      const after = await handle.stat();
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw new Error('文件仍在写入，稍后重试');
      return { path, hash: h.digest('hex'), size: after.size, mtime: after.mtimeMs };
    } finally {
      await handle.close();
    }
  }
  // Reuse the last hash while size, mtime and inode are unchanged. Reading every file on each pass
  // would force cloud-backed folders (iCloud "optimise storage") to download evicted files again.
  private async fingerprint(path: string, seen: NonNullable<State['local']>): Promise<Local> {
    const s = await lstat(await this.safe(path)),
      known = this.state.local?.[path];
    if (known && known[0] === s.size && known[1] === s.mtimeMs && known[2] === s.ino) {
      seen[path] = known;
      return { path, hash: known[3], size: s.size, mtime: s.mtimeMs };
    }
    const file = await this.hash(path);
    seen[path] = [file.size, file.mtime, s.ino, file.hash];
    return file;
  }
  private async scan() {
    const files = new Map<string, Local>(),
      dirs: string[] = [];
    const links = new Set<string>();
    const normalized = new Set<string>(),
      seen: NonNullable<State['local']> = {};
    const walk = async (dir: string, depth: number) => {
      if (depth > 20) throw new Error('目录超过20层');
      for (const item of await readdir(dir, { withFileTypes: true })) {
        const p = relative(this.root, join(dir, item.name)).split(sep).join('/');
        if (ignored(p)) continue;
        validPath(p);
        const key = p.normalize('NFC').toLowerCase();
        if (normalized.has(key)) throw new Error(`大小写或Unicode路径冲突：${p}`);
        normalized.add(key);
        if (item.isSymbolicLink()) {
          links.add(key);
          continue;
        }
        if (item.isDirectory()) {
          dirs.push(p);
          await walk(join(dir, item.name), depth + 1);
        } else if (item.isFile()) {
          files.set(p, await this.fingerprint(p, seen));
          if (files.size > 10000) throw new Error('原型最多同步10000个文件');
        }
      }
    };
    await walk(this.root, 0);
    this.state.local = seen;
    return { files, dirs, links };
  }
  private stable(file: Local) {
    const signature = `${file.hash}:${file.size}:${file.mtime}`,
      previous = this.previous.get(file.path);
    return previous?.signature === signature && Date.now() - previous.seenAt >= this.settleMs;
  }
  private async preserve(path: string, reason: string) {
    const target = await this.safe(path);
    const ext = posix.basename(path).lastIndexOf('.');
    const name = posix.basename(path);
    const suffix = ` (冲突副本 ${Date.now()}-${randomUUID().slice(0, 6)})`;
    const copy =
      (posix.dirname(path) === '.' ? '' : posix.dirname(path) + '/') +
      (ext > 0 ? name.slice(0, ext) + suffix + name.slice(ext) : name + suffix);
    await rename(target, await this.safe(copy, true));
    this.state.conflicts.push({ id: randomUUID(), path, copy, reason, createdAt: new Date().toISOString() });
    await this.save();
    return copy;
  }
  private async pull(entry: Entry, expected?: Local) {
    this.controller.signal.throwIfAborted();
    this.emit({ phase: 'syncing', path: entry.path, bytes: 0, total: entry.size });
    const tmp = join(this.meta, `download-${randomUUID()}.part`);
    let bytes = 0;
    const hash = createHash('sha256');
    try {
      await pipeline(
        await this.remote.download(entry, this.controller.signal),
        new Transform({
          transform: (c, _e, cb) => {
            bytes += c.length;
            hash.update(c);
            this.emit({ bytes });
            cb(bytes > entry.size ? new Error('下载大小异常') : null, c);
          },
        }),
        createWriteStream(tmp, { flags: 'wx', mode: 0o600 }),
        { signal: this.controller.signal },
      );
      if (bytes !== entry.size || hash.digest('hex') !== entry.sha256) throw new Error('下载校验失败');
      let actual: Local | undefined;
      try {
        actual = await this.hash(entry.path);
      } catch (e: any) {
        if (e.code !== 'ENOENT') throw e;
      }
      if (actual && (!expected || actual.hash !== expected.hash))
        await this.preserve(entry.path, '下载期间本地文件变化，保留双方');
      const target = await this.safe(entry.path, true);
      await rename(tmp, target);
      this.state.baseline[entry.path] = { ...entry };
      await this.save();
    } finally {
      await rm(tmp, { force: true });
    }
  }
  private async push(local: Local, remote?: Entry) {
    if (local.size > SYNC_FILE_LIMIT) throw new Error(`文件超过4GiB：${local.path}`);
    this.controller.signal.throwIfAborted();
    let pending = this.state.uploads[local.path];
    if (!pending || pending.hash !== local.hash) {
      pending = { id: randomUUID(), hash: local.hash };
      this.state.uploads[local.path] = pending;
      await this.save();
    }
    const current = await this.hash(local.path);
    if (current.hash !== local.hash) throw new Error('上传前文件变化，稍后重试');
    this.emit({ phase: 'syncing', path: local.path, bytes: 0, total: local.size });
    const result = await this.remote.upload(
      local.path,
      await this.safe(local.path),
      local.hash,
      local.size,
      remote?.etag,
      pending.id,
      this.controller.signal,
      (n) => this.emit({ bytes: n }),
    );
    if (result.sha256 !== local.hash) throw new Error('云端内容校验失败');
    this.state.baseline[local.path] = { ...result };
    delete this.state.uploads[local.path];
    await this.save();
  }
  async tick() {
    if (this.running) return this.running;
    if (this.paused) return;
    this.controller = new AbortController();
    this.running = this.reconcile()
      .catch((e) => {
        const wasPaused = this.paused;
        if ([401, 403].includes(e?.status)) {
          this.paused = true;
          clearTimeout(this.timer);
        }
        const message =
          process.platform === 'win32' && ['EBUSY', 'EACCES', 'EPERM'].includes(e?.code)
            ? '文件被其他程序占用或无法访问。请关闭 Word/Excel 或检查文件权限，同步会自动重试。'
            : e instanceof Error
              ? e.message
              : '同步失败';
        this.emit({ phase: wasPaused ? 'paused' : 'error', error: wasPaused ? undefined : message });
        throw e;
      })
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }
  // Unchecked top-level folders leave this computer once everything in them is in the cloud. A folder
  // with changes not yet uploaded keeps syncing until it is clean; in a read-only space it is left as is.
  private async exclude(files: Map<string, Local>, dirs: string[], links: ReadonlySet<string>) {
    const skip = new Set<string>();
    if (!this.excluded.size) return skip;
    const inside = (p: string, d: string) => p === d || p.startsWith(d + '/');
    for (const d of this.excluded) {
      // Leave folders containing local links on disk when applying selective sync.
      const key = d.normalize('NFC').toLowerCase();
      if ([...links].some(link => inside(link, key))) continue;
      if (d.includes('/') || (!dirs.includes(d) && ![...files.keys()].some((p) => inside(p, d)))) {
        skip.add(d);
        continue;
      }
      const mine = [...files.values()].filter((f) => inside(f.path, d)),
        clean = mine.every((f) => this.state.baseline[f.path]?.sha256 === f.hash);
      if (!clean && this.writable) continue;
      if (clean) await rm(await this.safe(d), { recursive: true, force: true });
      skip.add(d);
    }
    if (skip.size) {
      const drop = (o?: Record<string, unknown>) => {
        if (o) for (const k of Object.keys(o)) if (skip.has(k.split('/')[0])) delete o[k];
      };
      drop(this.state.baseline);
      drop(this.state.uploads);
      drop(this.state.dirs);
      drop(this.state.local);
      await this.save();
    }
    return skip;
  }
  private async reconcile() {
    if (!this.locked) throw new Error('同步组件未初始化');
    this.emit({ phase: 'scanning', error: undefined, path: undefined, bytes: undefined, total: undefined });
    let remote = await this.remote.tree(this.controller.signal);
    if (remote.complete !== true) throw new Error('云端列表不完整，禁止执行删除');
    const remoteMap = new Map<string, Entry>();
    const norm = new Set<string>();
    for (const e of remote.entries) {
      validPath(e.path);
      const key = e.path.normalize('NFC').toLowerCase();
      if (norm.has(key)) throw new Error(`云端存在大小写或Unicode冲突：${e.path}`);
      norm.add(key);
      if (!e.directory) remoteMap.set(e.path, e);
    }
    const scanned = await this.scan();
    const skip = await this.exclude(scanned.files, scanned.dirs, scanned.links);
    // A link can replace a previously synced directory. Keep its cloud entries
    // and baseline intact while other paths reconcile, without following the link.
    const blocked = (path: string) => {
      if (!scanned.links.size) return false;
      let prefix = '';
      for (const part of path.normalize('NFC').toLowerCase().split('/')) {
        prefix = prefix ? prefix + '/' + part : part;
        if (scanned.links.has(prefix)) return true;
      }
      return false;
    };
    const under = (p: string) => skip.has(p.split('/')[0]) || blocked(p);
    const files = new Map([...scanned.files].filter(([p]) => !under(p))),
      dirs = scanned.dirs.filter((d) => !under(d));
    remote = { ...remote, entries: remote.entries.filter((e) => !under(e.path)) };
    for (const [p] of remoteMap) if (under(p)) remoteMap.delete(p);
    // Measure time since we observed a stable fingerprint, not the file's wall-clock mtime.
    // Windows timestamps have sub-ms precision, and copied files can legitimately be future-dated.
    const nextPrevious = new Map(
      [...files].map(([p, f]) => {
        const signature = `${f.hash}:${f.size}:${f.mtime}`,
          previous = this.previous.get(p);
        return [p, previous?.signature === signature ? previous : { signature, seenAt: Date.now() }] as const;
      }),
    );
    try {
      const known = this.state.dirs ?? {},
        localDirs = new Set(dirs);
      // A folder this computer had synced but no longer has was deleted here: remove it from the cloud
      // after its files (below), instead of recreating it. Read-only spaces always get it back.
      const deletedHere = this.writable
        ? new Set(
            remote.entries.filter((e) => e.directory && known[e.path] && !localDirs.has(e.path)).map((e) => e.path),
          )
        : new Set<string>();
      for (const d of remote.entries.filter((e) => e.directory)) {
        if (deletedHere.has(d.path)) continue;
        await mkdir(await this.safe(d.path, true), { recursive: true, mode: 0o700 });
      }
      const remoteDirs = new Set(
          remote.entries.filter((e) => e.directory && !deletedHere.has(e.path)).map((e) => e.path),
        ),
        gone: string[] = [];
      for (const d of dirs) {
        if (remoteDirs.has(d)) continue;
        // A folder last seen in the cloud that holds nothing unsynced was trashed or renamed there; do not recreate it.
        const unsynced = [...files.values()].some(
          (f) => f.path.startsWith(d + '/') && this.state.baseline[f.path]?.sha256 !== f.hash,
        );
        if (known[d] && !unsynced) {
          gone.push(d);
          continue;
        }
        if (this.writable) {
          await this.remote.mkdir(d, this.controller.signal);
          remoteDirs.add(d);
        }
      }
      // Preserve stable remote file IDs on unambiguous local renames.
      if (this.writable)
        for (const [old, b] of Object.entries(this.state.baseline)) {
          if (under(old) || files.has(old) || remoteMap.get(old)?.sha256 !== b.sha256) continue;
          const matches = [...files.values()].filter(
            (f) => !this.state.baseline[f.path] && !remoteMap.has(f.path) && f.hash === b.sha256 && this.stable(f),
          );
          if (matches.length === 1) {
            const to = matches[0].path;
            await this.remote.move({ ...b, etag: remoteMap.get(old)!.etag }, to, this.controller.signal);
            const moved = { ...remoteMap.get(old)!, path: to };
            remoteMap.delete(old);
            remoteMap.set(to, moved);
            this.state.baseline[to] = { ...b, path: to };
            delete this.state.baseline[old];
            await this.save();
          }
        }
      // Cloud renames retain their stable identity when the local source is unchanged.
      for (const [old, b] of Object.entries(this.state.baseline)) {
        if (under(old) || remoteMap.has(old)) continue;
        const moved = [...remoteMap.values()].find((e) => e.id === b.id);
        const local = files.get(old);
        if (moved && local?.hash === b.sha256 && !files.has(moved.path)) {
          await rename(await this.safe(old), await this.safe(moved.path, true));
          files.delete(old);
          files.set(moved.path, { ...local, path: moved.path });
          this.state.baseline[moved.path] = { ...b, path: moved.path };
          delete this.state.baseline[old];
          await this.save();
        }
      }
      const paths = new Set([...files.keys(), ...remoteMap.keys(), ...Object.keys(this.state.baseline).filter(p => !under(p))]);
      this.emit({ pending: paths.size });
      for (const path of paths) {
        this.controller.signal.throwIfAborted();
        const l = files.get(path),
          r = remoteMap.get(path),
          b = this.state.baseline[path];
        if (l && r) {
          if (l.hash === r.sha256) {
            this.state.baseline[path] = { ...r };
            delete this.state.uploads[path];
            await this.save();
          } else if (b && l.hash === b.sha256) {
            await this.pull(r, l);
          } else if (b && r.sha256 === b.sha256 && this.writable) {
            if (this.stable(l)) await this.push(l, r);
          } else {
            if (!this.stable(l)) continue;
            await this.preserve(path, this.writable ? '本地与云端同时变化' : '只读资料被本地修改');
            await this.pull(r);
          }
        } else if (l && !r) {
          if (b && l.hash === b.sha256) {
            const check = await this.hash(path);
            if (check.hash !== b.sha256) continue;
            const trash = join(this.meta, 'trash', randomUUID());
            await mkdir(dirname(trash), { recursive: true, mode: 0o700 });
            await rename(await this.safe(path), trash);
            await writeFile(
              trash + '.json',
              JSON.stringify({ path, sha256: l.hash, deletedAt: new Date().toISOString() }),
              { mode: 0o600 },
            );
            delete this.state.baseline[path];
            await this.save();
          } else if (b) {
            if (!this.stable(l)) continue;
            await this.preserve(path, '云端删除时本地仍有修改');
            delete this.state.baseline[path];
            await this.save();
          } else if (this.writable && this.stable(l)) {
            await this.push(l);
          }
        } else if (!l && r) {
          if (
            b &&
            [...files.values()].some(
              (f) => !this.state.baseline[f.path] && !remoteMap.has(f.path) && f.hash === b.sha256,
            )
          )
            continue;
          if (b && r.sha256 === b.sha256 && this.writable) {
            await this.remote.remove({ ...b, etag: r.etag }, this.controller.signal);
            delete this.state.baseline[path];
            await this.save();
          } else {
            if (b && r.sha256 !== b.sha256)
              this.state.conflicts.push({
                id: randomUUID(),
                path,
                copy: path,
                reason: '本地删除但云端已更新，恢复云端版本',
                createdAt: new Date().toISOString(),
              });
            await this.pull(r);
          }
        } else if (b) {
          delete this.state.baseline[path];
          await this.save();
        }
        this.emit({ pending: Math.max(0, this.status.pending - 1) });
      }
      if (deletedHere.size) {
        const tree = await this.remote.tree(this.controller.signal),
          after = { ...tree, entries: tree.entries.filter((e) => !skip.has(e.path.split('/')[0])) },
          under = (p: string, d: string) => p.startsWith(d + '/');
        for (const d of [...deletedHere].filter((d) => ![...deletedHere].some((o) => under(d, o)))) {
          const entry = after.entries.find((e) => e.directory && e.path === d);
          if (!entry) continue;
          // Anything in it this computer never saw (new cloud files or folders) keeps the folder alive; it downloads next pass.
          const fresh = after.entries.some((e) => under(e.path, d) && (e.directory ? !known[e.path] : true));
          if (fresh) {
            for (const e of after.entries.filter((e) => e.directory && (e.path === d || under(e.path, d)))) {
              await mkdir(await this.safe(e.path, true), { recursive: true, mode: 0o700 });
              remoteDirs.add(e.path);
            }
            continue;
          }
          await this.remote.remove({ ...entry } as Baseline, this.controller.signal);
        }
      }
      const stuck: string[] = [];
      for (const d of gone.sort((a, b) => b.length - a.length)) {
        try {
          const path = await this.safe(d);
          for (const junk of ['.DS_Store', 'Thumbs.db']) await rm(join(path, junk), { force: true });
          await rmdir(path);
        } catch (e: any) {
          if (e?.code === 'ENOTEMPTY') stuck.push(d);
          else if (e?.code !== 'ENOENT') throw e;
        }
      }
      this.state.dirs = Object.fromEntries([...remoteDirs, ...stuck, ...Object.keys(known).filter(blocked)].map((d) => [d, true as const]));
      this.state.lastSync = new Date().toISOString();
      await this.save();
      this.emit({ phase: 'idle', path: undefined, pending: 0, bytes: undefined, total: undefined });
    } finally {
      this.previous = nextPrevious;
    }
  }
  start(interval = 2500) {
    this.paused = false;
    const loop = async () => {
      if (this.paused || !this.locked) return;
      try {
        await this.tick();
      } catch {}
      if (!this.paused && this.locked) this.timer = setTimeout(loop, interval);
    };
    clearTimeout(this.timer);
    void loop();
  }
  async pause() {
    this.paused = true;
    clearTimeout(this.timer);
    this.controller.abort();
    await this.running?.catch(() => {});
    this.emit({ phase: 'paused' });
  }
  async resolveConflict(id: string) {
    const c = this.state.conflicts.find((c) => c.id === id);
    if (c) c.resolved = true;
    await this.save();
    this.emit({});
  }
  private async release() {
    if (!this.locked) return;
    const lock = join(this.meta, 'lock.json');
    try {
      const owner = JSON.parse(await readFile(lock, 'utf8'));
      if (owner.id === this.lockId) await rm(lock);
    } finally {
      this.locked = false;
    }
  }
  async close() {
    await this.pause();
    await this.release();
    this.emit({ phase: 'stopped' });
  }
}
