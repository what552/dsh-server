import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { Remote } from '../sync/engine.js';
import { ignoredPath, portableName } from '../sync/paths.js';
import { digest, MAX_SKILL_BYTES, portablePath, skillVersion, type FileBody, type FileVersion } from './protocol.js';

export function pathWithin(root: string, path: string) {
  const value = relative(root, path);
  if (isAbsolute(value) || value === '..' || value.startsWith(`..${sep}`)) throw new Error('会话目录不在已绑定工作区内');
  return value ? value.split(sep).join('/') : '.';
}

export async function workspaceCwd(root: string, cwd: string) {
  if (cwd !== '.' && !portablePath(cwd)) throw new Error('无效的工作区相对路径');
  const folder = await realpath(join(root, cwd));
  if (pathWithin(root, folder) !== cwd || !(await lstat(folder)).isDirectory()) throw new Error('工作区路径不可用');
  return folder;
}

async function openRegular(absolute: string) {
  const file = await open(absolute, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  return file;
}

export async function manifest(root: string, signal: AbortSignal): Promise<FileVersion[]> {
  const files: FileVersion[] = [];
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > 20) throw new Error('工作区超过同步目录深度上限');
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      signal.throwIfAborted();
      if (ignoredPath(entry.name)) continue;
      if (!portableName(entry.name)) throw new Error('工作区存在不可同步的文件名');
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) { await walk(absolute, depth + 1); continue; }
      // Only regular files participate in drive sync. Never open a symlink target.
      if (!entry.isFile()) continue;
      if (files.length >= 10_000) throw new Error('工作区超过同步文件数上限');
      const file = await openRegular(absolute);
      try {
        const before = await file.stat();
        if (!before.isFile()) throw new Error('文件类型在扫描时发生变化');
        const hash = createHash('sha256');
        for await (const chunk of file.createReadStream({ autoClose: false, signal })) hash.update(chunk);
        const after = await file.stat();
        if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('文件仍在保存，请稍后移交');
        files.push({ path: pathWithin(root, absolute), sha256: hash.digest('hex'), size: after.size });
      } finally { await file.close(); }
    }
  }
  await walk(root, 0);
  return files.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

export function hasVersions(snapshot: FileVersion[], expected: FileVersion[], exact: boolean) {
  if (exact && snapshot.length !== expected.length) return false;
  const indexed = new Map(snapshot.map((item) => [item.path, item]));
  return expected.every((entry) => {
    const item = indexed.get(entry.path);
    return item?.sha256 === entry.sha256 && item.size === entry.size;
  });
}

export async function waitForVersions(check: () => Promise<FileVersion[]>, expected: FileVersion[], signal: AbortSignal, exact = true) {
  const started = Date.now();
  while (Date.now() - started < 90_000) {
    signal.throwIfAborted();
    if (hasVersions(await check(), expected, exact)) return;
    await delay(500, undefined, { signal });
  }
  throw new Error('同步工作区未达到检查点版本，请检查冲突或文件仍在上传');
}

export async function remoteManifest(remote: Remote, signal: AbortSignal) {
  const tree = await remote.tree(AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
  if (!tree.complete) throw new Error('云端文件列表不完整');
  return tree.entries.filter((entry) => !entry.directory);
}

export async function syncedManifest(root: string, remote: Remote, signal: AbortSignal) {
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const local = await manifest(root, signal);
    if (hasVersions(await remoteManifest(remote, signal), local, true) &&
        hasVersions(await manifest(root, signal), local, true)) return local;
    await delay(500, undefined, { signal });
  }
  throw new Error('本机和网盘文件仍在同步，请稍后启动云端任务');
}

/** Waits until every file in the local workspace is on the drive at its local version, then returns the drive's files. */
export async function uploadedManifest(root: string, remote: Remote, signal: AbortSignal) {
  for (;;) {
    signal.throwIfAborted();
    const local = await manifest(root, signal);
    const files = await remoteManifest(remote, signal);
    if (hasVersions(files, local, false)) return files;
    await delay(500, undefined, { signal });
  }
}

function sensitiveSkillEntry(name: string) {
  return ignoredPath(name) || /(^|[._-])(secret|secrets|credential|credentials|keychain)([._-]|$)/i.test(name) ||
    /\.(pem|key|p12|pfx)$/i.test(name) || /^(?:id_(?:rsa|ed25519)|\.npmrc|\.netrc)$/i.test(name);
}

export async function collectSkills(roots: string[], signal: AbortSignal): Promise<FileBody[]> {
  const result: FileBody[] = [];
  const names = new Set<string>();
  let bytes = 0;

  async function add(absolute: string, path: string) {
    const file = await openRegular(absolute);
    try {
      const before = await file.stat();
      if (!before.isFile() || result.length >= 2_000 || bytes + before.size > MAX_SKILL_BYTES) throw new Error('技能目录超出移交限额');
      const data = await file.readFile({ signal });
      const after = await file.stat();
      if (data.length !== before.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new Error('技能正在编辑，请稍候');
      bytes += data.length;
      result.push({ path, sha256: digest(data), size: data.length, body: data.toString('base64'),
        ...(before.mode & 0o100 ? { executable: true } : {}) });
    } finally { await file.close(); }
  }

  async function walk(folder: string, prefix: string, depth: number) {
    if (depth > 12) throw new Error('技能目录层级过深');
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      signal.throwIfAborted();
      if (sensitiveSkillEntry(entry.name) || entry.isSymbolicLink()) continue;
      if (!portableName(entry.name)) throw new Error('技能含平台不兼容的路径');
      const path = `${prefix}/${entry.name}`;
      const absolute = join(folder, entry.name);
      if (entry.isDirectory()) await walk(absolute, path, depth + 1);
      else if (entry.isFile()) await add(absolute, path);
    }
  }

  for (const folder of roots) {
    if (!(await lstat(folder)).isDirectory()) throw new Error('授权技能根目录必须是普通目录');
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (sensitiveSkillEntry(entry.name) || !portableName(entry.name)) continue;
      const absolute = join(folder, entry.name);
      const bundle = entry.isDirectory() && (await lstat(join(absolute, 'SKILL.md')).catch(() => null))?.isFile();
      const flat = entry.isFile() && entry.name.toLowerCase().endsWith('.md');
      if (!bundle && !flat) continue;
      const name = (flat ? entry.name.slice(0, -3) : entry.name).normalize('NFC').toLowerCase();
      if (names.has(name)) continue;
      names.add(name);
      if (bundle) await walk(absolute, entry.name, 1);
      else await add(absolute, entry.name);
    }
  }
  return result.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

const MARKER = '.company-os-synced-skills';

export async function installSkills(home: string, files: FileBody[], signal: AbortSignal) {
  const target = join(home, 'skills');
  const current = await lstat(target).catch((error) => { if (error.code !== 'ENOENT') throw error; });
  if (current && (!current.isDirectory() || (await readdir(target)).length && !(await lstat(join(target, MARKER)).catch(() => null))?.isFile())) {
    throw new Error('云端技能目录已有用户内容，请使用独立的 Harness 数据目录');
  }
  const version = skillVersion(files);
  const stage = join(home, `.company-os-skills-stage-${randomUUID()}`);
  const backup = join(home, `.company-os-skills-backup-${randomUUID()}`);
  await mkdir(stage, { mode: 0o700 });
  let committed = false;
  try {
    for (const file of files) {
      signal.throwIfAborted();
      if (!portablePath(file.path) || file.path.split('/').some(sensitiveSkillEntry)) throw new Error('技能文件路径不允许传输');
      const path = join(stage, file.path);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const data = Buffer.from(file.body, 'base64');
      if (data.length !== file.size || digest(data) !== file.sha256) throw new Error('技能文件校验失败');
      await writeFile(path, data, { flag: 'wx', mode: file.executable ? 0o700 : 0o600 });
    }
    await writeFile(join(stage, MARKER), `${version}\n`, { flag: 'wx', mode: 0o600 });
    if (current) await rename(target, backup);
    try { await rename(stage, target); }
    catch (error) { if (current) await rename(backup, target); throw error; }
    committed = true;
    return version;
  } finally {
    await rm(stage, { recursive: true, force: true });
    if (committed) await rm(backup, { recursive: true, force: true });
  }
}
