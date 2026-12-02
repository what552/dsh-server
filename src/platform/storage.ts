import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream, linkSync, mkdirSync, openSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { link, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { digest, ProtocolError, portablePath } from '../handoff/protocol.js';
import { SYNC_FILE_LIMIT, type Entry } from '../sync/engine.js';
import { ignoredPath, portableName } from '../sync/paths.js';
import type { Account } from './accounts.js';

export const CHUNK_SIZE = 4 * 1024 ** 2;
const MAX_UPLOADS = 32;
const MAX_ENTRIES = 10_000;
const MAX_BYTES = 30 * 1024 ** 3;
const UPLOAD_IDLE_MS = 24 * 60 * 60_000;
const UPLOAD_RECEIPT_MS = 7 * UPLOAD_IDLE_MS;
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const SHA = /^[a-f\d]{64}$/;
const key = (path: string) => path.normalize('NFC').toLowerCase();
const notFound = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const version = () => randomUUID();
const timestamp = () => new Date().toISOString();

type Row = Omit<Entry, 'directory'> & { directory: number; path_key: string };
interface Upload {
  id: string; account_id: string; path: string; sha256: string; size: number; etag: string | null; result: string | null;
}

function safePath(path: unknown): string {
  if (!portablePath(path) || ignoredPath(path) || path.split('/').length > 20 || !path.split('/').every((part) =>
    portableName(part) && Buffer.byteLength(part) <= 255)) {
    throw new ProtocolError(400, '文件路径无效');
  }
  return path;
}

function publicEntry(row: Row): Entry {
  return { id: row.id, path: row.path, etag: row.etag, sha256: row.sha256,
    size: row.size, directory: Boolean(row.directory), modified: row.modified };
}

export class DriveStore {
  private readonly completing = new Map<string, Promise<Entry>>();

  constructor(private readonly db: DatabaseSync, private readonly root: string, private readonly notify?: (account:Account,paths:string[])=>void) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS drive_entries (
        account_id TEXT NOT NULL REFERENCES accounts(id), path_key TEXT NOT NULL, path TEXT NOT NULL,
        id TEXT NOT NULL, directory INTEGER NOT NULL, etag TEXT NOT NULL, sha256 TEXT NOT NULL,
        size INTEGER NOT NULL, modified TEXT NOT NULL, PRIMARY KEY(account_id, path_key)
      );
      CREATE INDEX IF NOT EXISTS drive_blobs ON drive_entries(account_id, sha256);
      CREATE TABLE IF NOT EXISTS drive_uploads (
        account_id TEXT NOT NULL REFERENCES accounts(id), id TEXT NOT NULL, path TEXT NOT NULL,
        sha256 TEXT NOT NULL, size INTEGER NOT NULL, etag TEXT, result TEXT, activity INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(account_id,id)
      );
    `);
    const columns = db.prepare('PRAGMA table_info(drive_uploads)').all();
    if (!columns.some((column) => column.name === 'activity')) {
      db.exec('ALTER TABLE drive_uploads ADD COLUMN activity INTEGER NOT NULL DEFAULT 0');
      db.prepare('UPDATE drive_uploads SET activity=?').run(Date.now());
    }
  }

  private atomic<T>(operation: () => T) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = operation(); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  private lookup(account: Account, path: string) {
    return this.db.prepare('SELECT * FROM drive_entries WHERE account_id=? AND path_key=?')
      .get(account.id, key(path)) as unknown as Row | undefined;
  }

  private descendants(account: Account, path: string) {
    const prefix = key(path) + '/';
    return this.db.prepare(`SELECT * FROM drive_entries WHERE account_id=?
      AND substr(path_key,1,length(?))=? ORDER BY path_key`).all(account.id, prefix, prefix) as unknown as Row[];
  }

  private requireParent(account: Account, path: string) {
    const parent = posix.dirname(path);
    if (parent === '.') return;
    const folder = this.lookup(account, parent);
    if (!folder?.directory || folder.path !== parent) throw new ProtocolError(404, '上级文件夹不存在');
  }

  private requireEntry(account: Account, path: string, etag: unknown) {
    const row = this.lookup(account, path);
    if (!row) throw new ProtocolError(404, '文件或文件夹不存在');
    if (row.path !== path || row.etag !== etag) throw new ProtocolError(409, '文件版本已变化，请刷新后重试');
    return row;
  }

  private room(account: Account) {
    const row = this.db.prepare('SELECT count(*) AS total FROM drive_entries WHERE account_id=?').get(account.id) as { total: number };
    if (row.total >= MAX_ENTRIES) throw new ProtocolError(409, '网盘条目数量已达上限');
  }

  private put(account: Account, row: Row) {
    this.db.prepare(`INSERT OR REPLACE INTO drive_entries
      (account_id,path_key,path,id,directory,etag,sha256,size,modified) VALUES (?,?,?,?,?,?,?,?,?)`)
      .run(account.id, row.path_key, row.path, row.id, row.directory, row.etag, row.sha256, row.size, row.modified ?? timestamp());
  }

  private touchParents(account: Account, path: string) {
    for (let parent = posix.dirname(path); parent !== '.'; parent = posix.dirname(parent)) {
      this.db.prepare('UPDATE drive_entries SET etag=?, modified=? WHERE account_id=? AND path_key=? AND directory=1')
        .run(version(), timestamp(), account.id, key(parent));
    }
  }

  tree(account: Account) {
    const rows = this.db.prepare('SELECT * FROM drive_entries WHERE account_id=? ORDER BY path_key').all(account.id) as unknown as Row[];
    return { entries: rows.map(publicEntry), complete: true };
  }

  directory(account: Account, path: string, cwd = '.') {
    if (cwd !== '.' && !this.lookup(account,safePath(cwd))?.directory) throw new ProtocolError(404,'会话工作区不存在');
    const parent = path ? this.lookup(account, safePath(path)) : undefined;
    if (path && (!parent?.directory || parent.path !== path)) throw new ProtocolError(404, '目录不存在');
    const prefix = path ? key(path) + '/' : '';
    // Filter inside SQLite so a mobile listing never materializes the entire drive.
    const rows = this.db.prepare(`SELECT * FROM drive_entries WHERE account_id=?
      AND substr(path_key,1,length(?))=? AND instr(substr(path_key,length(?)+1),'/')=0
      ORDER BY path_key`).all(account.id,prefix,prefix,prefix) as unknown as Row[];
    const entries = rows.map(row => ({
      ...publicEntry(row), name: posix.basename(row.path), reference: '@"' + (cwd === '.' ? row.path : posix.relative('/'+cwd,'/'+row.path) || '.') + '"',
    }));
    const etag = parent?.etag ?? digest(JSON.stringify(entries.map(entry => [entry.id, entry.etag])));
    return {path, etag, entries};
  }

  mkdir(account: Account, input: unknown, parentEtag?: string) {
    const path = safePath(input);
    const entry = this.atomic(() => {
      this.requireParent(account, path);
      const parent = posix.dirname(path);
      if (parentEtag !== undefined && this.directory(account, parent === '.' ? '' : parent).etag !== parentEtag)
        throw new ProtocolError(409, '上级目录版本已变化，请刷新后重试');
      const old = this.lookup(account, path);
      if (old?.directory && old.path === path) return publicEntry(old);
      if (old) throw new ProtocolError(409, '已有同名文件或目录');
      this.room(account);
      const folder = { id: randomUUID(), path, path_key: key(path), directory: 1, modified: timestamp(), etag: version(), size: 0, sha256: '' };
      this.put(account, folder);
      this.touchParents(account, path);
      return publicEntry(folder);
    });
    this.notify?.(account,[path]);
    return entry;
  }

  move(account: Account, source: unknown, target: unknown, etag: unknown) {
    const path = safePath(source);
    const to = safePath(target);
    const entry = this.atomic(() => {
      const entry = this.requireEntry(account, path, etag);
      if (path === to) return publicEntry(entry);
      if (key(to).startsWith(key(path) + '/')) throw new ProtocolError(400, '无法将目录移到自身内部');
      this.requireParent(account, to);
      const subtree = [entry, ...entry.directory ? this.descendants(account, path) : []];
      const sourceKeys = new Set(subtree.map((row) => row.path_key));
      const moved = subtree.map((row) => {
        const next = to + row.path.slice(path.length);
        safePath(next);
        const existing = this.lookup(account, next);
        if (existing && !sourceKeys.has(existing.path_key)) throw new ProtocolError(409, '已有同名文件或目录');
        return { ...row, path: next, path_key: key(next), etag: version(), modified: timestamp() };
      });
      const remove = this.db.prepare('DELETE FROM drive_entries WHERE account_id=? AND path_key=?');
      for (const row of subtree) remove.run(account.id, row.path_key);
      for (const row of moved) this.put(account, row);
      this.touchParents(account, path);
      this.touchParents(account, to);
      return publicEntry(moved[0]);
    });
    this.notify?.(account,[path,to]);
    return entry;
  }

  private blob(account: Account, sha: string) { return join(this.root, 'blobs', account.id, sha); }
  private stage(account: Account, id: string) { return join(this.root, 'uploads', account.id, id); }

  private prune(account: Account, sha?: string) {
    if (!sha || this.db.prepare('SELECT 1 FROM drive_entries WHERE account_id=? AND sha256=? LIMIT 1').get(account.id, sha)) return;
    try { unlinkSync(this.blob(account, sha)); }
    catch (error) { if (!notFound(error)) console.error('[Harness Drive] 清理旧文件失败'); }
  }

  remove(account: Account, input: unknown, etag: unknown) {
    const path = safePath(input);
    const old = this.atomic(() => {
      const entry = this.requireEntry(account, path, etag);
      const children = entry.directory ? this.descendants(account, path) : [];
      if (children.some((row) => !row.directory)) throw new ProtocolError(409, '文件夹还有文件，请先同步其内容');
      const remove = this.db.prepare('DELETE FROM drive_entries WHERE account_id=? AND path_key=?');
      for (const row of [entry, ...children]) remove.run(account.id, row.path_key);
      this.touchParents(account, path);
      return entry;
    });
    this.prune(account, old.sha256);
    this.notify?.(account,[path]);
  }

  download(account: Account, input: unknown, etag: unknown,range?:string) {
    const row = this.requireEntry(account, safePath(input), etag);
    if (row.directory) throw new ProtocolError(400, '请选择文件');
    let part:{start:number;end:number}|undefined;
    if (range!==undefined) {
      const match=/^bytes=(\d*)-(\d*)$/.exec(range);
      const start=match?.[1]?Number(match[1]):Math.max(0,row.size-Number(match?.[2]));
      const end=match?.[1] && match[2]?Math.min(Number(match[2]),row.size-1):row.size-1;
      if (!match || (!match[1] && !match[2]) || !Number.isSafeInteger(start) || start>end || start>=row.size)
        throw Object.assign(new ProtocolError(416,'文件范围无效'),{size:row.size});
      part={start,end};
    }
    // Open before yielding so an overwrite cannot remove the bytes of this download.
    const fd = openSync(this.blob(account, row.sha256), 'r');
    const stream = createReadStream('', { fd, autoClose: true,...part });
    return { entry: publicEntry(row), stream,part };
  }

  private checkUploadTarget(account: Account, path: string, etag: string | null) {
    this.requireParent(account, path);
    if (etag !== null) {
      const row = this.requireEntry(account, path, etag);
      if (row.directory) throw new ProtocolError(409, '目标是一个文件夹');
      return row;
    }
    if (this.lookup(account, path)) throw new ProtocolError(409, '已存在同名文件或文件夹');
    this.room(account);
  }

  private getUpload(account: Account, id: string) {
    if (!UUID.test(id)) throw new ProtocolError(400, '上传编号无效');
    const upload = this.db.prepare('SELECT * FROM drive_uploads WHERE account_id=? AND id=?')
      .get(account.id, id) as unknown as Upload | undefined;
    if (!upload) throw new ProtocolError(404, '上传不存在');
    return upload;
  }

  private expireUploads(account: Account, now: number) {
    const expired = this.db.prepare('SELECT id FROM drive_uploads WHERE account_id=? AND result IS NULL AND activity<?')
      .all(account.id, now - UPLOAD_IDLE_MS) as { id: string }[];
    const remove = this.db.prepare('DELETE FROM drive_uploads WHERE account_id=? AND id=?');
    for (const { id } of expired) {
      if (this.completing.has(account.id + '/' + id)) continue;
      rmSync(this.stage(account, id), { recursive: true, force: true });
      remove.run(account.id, id);
    }
    this.db.prepare('DELETE FROM drive_uploads WHERE account_id=? AND result IS NOT NULL AND activity<?')
      .run(account.id, now - UPLOAD_RECEIPT_MS);
  }

  async initUpload(account: Account, input: Record<string, unknown>) {
    const path = safePath(input.path);
    const { id, sha256, size } = input;
    const etag = input.etag ?? null;
    if (typeof id !== 'string' || !UUID.test(id) || typeof sha256 !== 'string' || !SHA.test(sha256) ||
        typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0 || size > SYNC_FILE_LIMIT ||
        (etag !== null && (typeof etag !== 'string' || !UUID.test(etag)))) {
      throw new ProtocolError(400, '上传描述无效');
    }

    const now = Date.now();
    this.expireUploads(account, now);
    const upload = this.atomic(() => {
      const previous = this.db.prepare('SELECT * FROM drive_uploads WHERE account_id=? AND id=?')
        .get(account.id, id) as unknown as Upload | undefined;
      if (previous) {
        if (previous.path !== path || previous.sha256 !== sha256 || previous.size !== size) throw new ProtocolError(409, '上传编号已用于其他文件');
        if (!previous.result) {
          this.checkUploadTarget(account, path, etag);
          if (previous.etag !== etag && this.completing.has(account.id + '/' + id)) {
            throw new ProtocolError(409, '文件正在完成上传，请稍后重试');
          }
          this.db.prepare('UPDATE drive_uploads SET etag=?, activity=? WHERE account_id=? AND id=?').run(etag, now, account.id, id);
        }
        return previous;
      }
      this.checkUploadTarget(account, path, etag);
      const pending = this.db.prepare('SELECT count(*) AS total, coalesce(sum(size),0) AS bytes FROM drive_uploads WHERE account_id=? AND result IS NULL')
        .get(account.id) as { total: number; bytes: number };
      const stored = this.db.prepare('SELECT coalesce(sum(size),0) AS bytes FROM drive_entries WHERE account_id=?')
        .get(account.id) as { bytes: number };
      if (pending.total >= MAX_UPLOADS || stored.bytes + pending.bytes + size > MAX_BYTES) throw new ProtocolError(409, '网盘或待上传容量已达上限');
      this.db.prepare('INSERT INTO drive_uploads(account_id,id,path,sha256,size,etag,activity) VALUES (?,?,?,?,?,?,?)')
        .run(account.id, id, path, sha256, size, etag, now);
      return this.getUpload(account, id);
    });

    const chunks = upload.result ? [] : await readdir(this.stage(account, id)).catch((error) => {
      if (notFound(error)) return []; throw error;
    });
    return { chunkSize: CHUNK_SIZE, uploaded: chunks.filter((name) => /^\d+$/.test(name)).map(Number),
      ...(upload.result ? { result: JSON.parse(upload.result) as Entry } : {}) };
  }

  async chunk(account: Account, id: string, index: number, body: Buffer) {
    const upload = this.getUpload(account, id);
    if (upload.result) return;
    const size = Math.min(CHUNK_SIZE, upload.size - index * CHUNK_SIZE);
    if (!Number.isSafeInteger(index) || index < 0 || size <= 0 || size !== body.length) {
      throw new ProtocolError(400, '分片大小或编号无效');
    }
    this.db.prepare('UPDATE drive_uploads SET activity=? WHERE account_id=? AND id=?').run(Date.now(), account.id, id);
    const dir = this.stage(account, id);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const target = join(dir, String(index));
    const temp = join(dir, randomUUID() + '.part');
    try {
      await writeFile(temp, body, { flag: 'wx', mode: 0o600 });
      try { await link(temp, target); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        if (digest(await readFile(target)) !== digest(body)) throw new ProtocolError(409, '分片内容与已上传版本不一致');
      }
    } finally { await rm(temp, { force: true }); }
  }

  complete(account: Account, id: string) {
    const upload = this.getUpload(account, id);
    if (upload.result) return Promise.resolve(JSON.parse(upload.result) as Entry);
    const key = account.id + '/' + id;
    const current = this.completing.get(key);
    if (current) return current;
    const next = this.finish(account, upload).finally(() => this.completing.delete(key));
    this.completing.set(key, next);
    return next;
  }

  private async finish(account: Account, upload: Upload) {
    const stage = this.stage(account, upload.id);
    await mkdir(stage, { recursive: true, mode: 0o700 });
    const hash = createHash('sha256');
    let received = 0;
    async function* content() {
      for (let index = 0; index < Math.ceil(upload.size / CHUNK_SIZE); index += 1) {
        try {
          for await (const chunk of createReadStream(join(stage, String(index)))) {
            received += chunk.length;
            hash.update(chunk);
            yield chunk;
          }
        } catch (error) {
          if (notFound(error)) throw new ProtocolError(409, '有分片尚未上传');
          throw error;
        }
      }
    }
    const temp = join(stage, randomUUID() + '.joined');
    try {
      await pipeline(content(), createWriteStream(temp, { flags: 'wx', mode: 0o600 }));
      if (received !== upload.size || hash.digest('hex') !== upload.sha256) {
        await rm(stage, { recursive: true, force: true });
        throw new ProtocolError(409, '上传内容校验失败');
      }
      const destination = this.blob(account, upload.sha256);
      let prior: Row | undefined;
      let linked = false;
      let saved: Entry;
      try {
        saved = this.atomic(() => {
          prior = this.checkUploadTarget(account, upload.path, upload.etag);
          mkdirSync(join(this.root, 'blobs', account.id), { recursive: true, mode: 0o700 });
          try { linkSync(temp, destination); linked = true; }
          catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || statSync(destination).size !== upload.size) throw error;
          }
          const row = { id: prior?.id ?? randomUUID(), path: upload.path, path_key: key(upload.path), directory: 0,
            modified: timestamp(), etag: version(), size: upload.size, sha256: upload.sha256 };
          this.put(account, row);
          this.touchParents(account, upload.path);
          const entry = publicEntry(row);
          this.db.prepare('UPDATE drive_uploads SET result=?, activity=? WHERE account_id=? AND id=?')
            .run(JSON.stringify(entry), Date.now(), account.id, upload.id);
          return entry;
        });
      } catch (error) {
        if (linked) this.prune(account, upload.sha256);
        throw error;
      }
      this.prune(account, prior?.sha256);
      await rm(stage, { recursive: true, force: true });
      this.notify?.(account,[saved.path]);
      return saved;
    } finally { await rm(temp, { force: true }).catch(() => {}); }
  }
}
