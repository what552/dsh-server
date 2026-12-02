import { chmod, lstat, mkdir, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export async function privateDirectory(path: string) {
  await mkdir(path,{recursive:true,mode:0o700});
  if (!(await lstat(path)).isDirectory()) throw new Error('平台数据目录必须是普通目录');
  await chmod(path,0o700);
}

/** Tighten directories from older releases without changing workspace files or following symlinks. */
export async function secureDataTree(path: string) {
  await privateDirectory(path);
  const pending = [path];
  while (pending.length) {
    const current = pending.pop()!;
    for (const child of await readdir(current,{withFileTypes:true})) {
      if (!child.isDirectory()) continue;
      const next = join(current,child.name);
      try {
        const info = await lstat(next);
        if (!info.isDirectory()) continue;
        // Account instances belong to their own UIDs and quota tooling to root; they are not ours to tighten or walk.
        if (process.getuid && info.uid !== process.getuid()) continue;
        await chmod(next,0o700);
        pending.push(next);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
}
