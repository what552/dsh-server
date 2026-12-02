import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';

export type DownloadKind = 'android' | 'plugin';

export interface Download {
  name: string;
  kind: DownloadKind;
  size: number;
  sha256: string;
  modified: number;
}

const kinds: [RegExp, DownloadKind][] = [[/\.apk$/i, 'android'], [/\.tgz$/i, 'plugin']];
/** Plain file names only: no separators, no leading dot, so a request can never leave the directory. */
const fileName = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export const contentTypes: Record<DownloadKind, string> = {
  android: 'application/vnd.android.package-archive',
  plugin: 'application/gzip',
};

function hashFile(path: string) {
  return new Promise<string>((resolve, reject) => {
    const hash = createHash('sha256');
    createReadStream(path).on('data', chunk => hash.update(chunk)).on('error', reject).on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Release files an operator drops into one directory, served only to signed-in accounts. Only `.apk`
 * and `.tgz` regular files with plain names are listed; anything else in the directory stays invisible.
 */
export class Downloads {
  private hashes = new Map<string, { key: string; sha256: string }>();

  constructor(private dir?: string) {}

  async list(): Promise<Download[]> {
    if (!this.dir) return [];
    const names = await readdir(this.dir).catch(() => [] as string[]);
    const found: Download[] = [];
    for (const name of names.sort()) {
      const kind = kinds.find(([pattern]) => pattern.test(name))?.[1];
      if (!kind || !fileName.test(name)) continue;
      const info = await stat(join(this.dir, name)).catch(() => undefined);
      if (!info?.isFile()) continue;
      const key = info.size + ':' + info.mtimeMs;
      let cached = this.hashes.get(name);
      if (cached?.key !== key) {
        cached = { key, sha256: await hashFile(join(this.dir, name)) };
        this.hashes.set(name, cached);
      }
      found.push({ name, kind, size: info.size, sha256: cached.sha256, modified: info.mtimeMs });
    }
    return found;
  }

  async find(name: string) {
    if (!fileName.test(name)) return undefined;
    return (await this.list()).find(entry => entry.name === name);
  }

  open(entry: Download) {
    return createReadStream(join(this.dir!, entry.name));
  }
}
