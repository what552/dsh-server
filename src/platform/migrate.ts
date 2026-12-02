import { DatabaseSync } from 'node:sqlite';
import { constants } from 'node:fs';
import { cp, lstat, mkdir, readdir, realpath, rm } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { validId } from '../handoff/protocol.js';

function inside(root: string, path: string) {
  const suffix = relative(root, path);
  return suffix === '' || !suffix.startsWith('..' + sep) && suffix !== '..';
}

/** Run with the source platform and Harness stopped. The source can be mounted read-only. */
export async function migrateSingleToMulti(source: string, instance: string, destination: string) {
  const data = await realpath(source);
  const worker = await realpath(instance);
  const parent = await realpath(dirname(resolve(destination)));
  const target = join(parent, basename(resolve(destination)));
  if (inside(data, target) || inside(worker, target) || inside(worker, data) || inside(data, worker)) {
    throw new Error('源数据、固定实例和目标需要独立目录');
  }
  for (const path of ['home','workspace']) {
    if (!(await lstat(join(worker, path))).isDirectory()) throw new Error('固定实例目录不完整');
  }

  // An existing directory is never overwritten. Keep the original deployment available for rollback.
  await mkdir(target, {mode:0o700});
  const copy = {recursive:true, force:false, errorOnExist:true, verbatimSymlinks:true, mode:constants.COPYFILE_EXCL};
  try {
    for (const name of await readdir(data)) {
      if (name !== 'instances') await cp(join(data,name), join(target,name), copy);
    }
    // Opening a WAL-mode database can require creating a shared-memory file even in read-only mode.
    // Inspect the writable destination copy so the source snapshots can stay mounted read-only.
    const db = new DatabaseSync(join(target, 'platform.sqlite'), {readOnly:true});
    let account: string;
    try {
      const accounts = db.prepare('SELECT id FROM accounts').all();
      if (accounts.length !== 1 || !validId(accounts[0].id)) throw new Error('源数据库需要正好一个账号');
      account = accounts[0].id as string;
    } finally { db.close(); }
    const instances = join(target, 'instances');
    await mkdir(instances, {mode:0o700});
    await mkdir(join(instances, account), {mode:0o700});
    for (const name of await readdir(worker)) {
      if (name !== 'run') await cp(join(worker,name), join(instances,account,name), copy);
    }
  } catch (error) {
    await rm(target, {recursive:true, force:true});
    throw error;
  }
}
