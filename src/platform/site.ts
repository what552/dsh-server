import { readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';

const pages = { zh: 'index.html', en: 'en.html' } as const;
const MAX_BYTES = 1024 * 1024;

/**
 * Optional public pages an operator drops into one directory: index.html for `/` and en.html for `/en`.
 * The open-source server ships none, so a self-hosted instance opens on its sign-in page; a deployment adds
 * its own home page without changing code. Only these two fixed names are ever read.
 */
export class Site {
  private cache = new Map<string, { key: string; html: string }>();

  constructor(private dir?: string) {}

  async page(lang: keyof typeof pages): Promise<string | undefined> {
    if (!this.dir) return;
    const path = join(this.dir, pages[lang]);
    const info = await stat(path).catch(() => undefined);
    if (!info?.isFile() || info.size > MAX_BYTES) return;
    const key = info.size + ':' + info.mtimeMs;
    const cached = this.cache.get(lang);
    if (cached?.key === key) return cached.html;
    const html = await readFile(path, 'utf8').catch(() => undefined);
    if (html !== undefined) this.cache.set(lang, { key, html });
    return html;
  }
}
