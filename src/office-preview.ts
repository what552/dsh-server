import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, posix } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { PDF_PREVIEW_LIMIT } from './preview.js';
import type { Entry } from './sync/engine.js';
import { ApiError } from './sync/remote.js';

const run = promisify(execFile);
const registry = `<?xml version="1.0" encoding="UTF-8"?>
<oor:items xmlns:oor="http://openoffice.org/2001/registry">
  <item oor:path="/org.openoffice.Office.Common/Security/Scripting">
    <prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop>
    <prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop>
  </item>
  <item oor:path="/org.openoffice.Office.Calc/Content/Update">
    <prop oor:name="Link" oor:op="fuse"><value>2</value></prop>
  </item>
</oor:items>`;

let converting = 0;

export async function officePreview(entry: Entry, download: () => Promise<Readable>, signal: AbortSignal) {
  if (converting >= 2) throw new ApiError(429, '其他文档正在生成预览，请稍后重试。');
  converting++;
  let directory: string | undefined;
  try {
    directory = await mkdtemp(join(tmpdir(), 'harness-office-'));
    const profile = join(directory, 'profile');
    const input = join(directory, 'preview' + posix.extname(entry.path).toLowerCase());
    await mkdir(join(profile, 'user'), { recursive: true, mode: 0o700 });
    await writeFile(join(profile, 'user/registrymodifications.xcu'), registry, { mode: 0o600 });
    const hash = createHash('sha256');
    let size = 0;
    await pipeline(await download(), new Transform({
      transform(chunk: Buffer, _encoding, done) {
        size += chunk.length;
        hash.update(chunk);
        done(size > entry.size ? new ApiError(409, '文件版本已变化，请刷新后重试。') : null, chunk);
      },
    }), createWriteStream(input, { flags: 'wx', mode: 0o600 }), { signal });
    if (size !== entry.size || hash.digest('hex') !== entry.sha256) throw new ApiError(409, '文件版本已变化，请刷新后重试。');

    const executable = process.env.HARNESS_SOFFICE || (process.platform === 'darwin' ? '/Applications/LibreOffice.app/Contents/MacOS/soffice' : 'soffice');
    try {
      await run(executable, [`-env:UserInstallation=${pathToFileURL(profile).href}`, '--headless', '--norestore',
        '--convert-to', 'pdf', '--outdir', directory, input], {
        cwd: directory, env: { HOME: directory, PATH: process.env.PATH, LANG: process.env.LANG, SAL_USE_VCLPLUGIN: 'svp' },
        timeout: 25_000, signal, maxBuffer: 32_768,
      });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new ApiError(503, '此端的 Office 预览组件不可用，请下载后打开。');
      if (signal.aborted) throw signal.reason;
      throw new ApiError(422, '这个 Office 文件暂时无法预览，请下载后打开。');
    }
    const output = join(directory, 'preview.pdf');
    const info = await stat(output).catch(() => undefined);
    if (!info?.isFile() || info.size < 5 || info.size > PDF_PREVIEW_LIMIT) {
      throw new ApiError(422, '这个 Office 文件暂时无法预览，请下载后打开。');
    }
    return new Uint8Array(await readFile(output, { signal }));
  } finally {
    converting--;
    if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}
