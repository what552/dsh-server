import { randomUUID } from 'node:crypto';
import { link, lstat, realpath, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ApiError } from './sync/remote.js';
import type { Settings } from './enrollment.js';
import { MAX_PDF_BYTES, pageUrl, pdfFilename, validPdf } from './web-pdf.js';

interface Execution { signal: AbortSignal; agent?: { session: unknown } }
interface ToolContext {
  tools: { register(tool: unknown): void };
  sandboxPolicy: { resolve(input: { session: unknown }): { mode: string; workspaceRoot: string } };
}

export function mountWebPdf(ctx: ToolContext, settings: Promise<Settings | undefined>) {
  ctx.tools.register({
    name: 'web_to_pdf',
    description: 'Export a public webpage with Chromium to a PDF in the cloud shared workspace. Use this tool for webpage PDFs. Supply one new filename ending in .pdf.',
    parameters: {
      type: 'object', additionalProperties: false, required: ['url', 'filename'],
      properties: { url: { type: 'string', description: 'Public HTTP or HTTPS webpage URL' },
        filename: { type: 'string', description: 'New PDF filename in the shared workspace root, without directories' } },
    },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: string) => [{ type: 'text', text: value }],
    },
    timeoutMs: 60_000,
    presentCall: () => ({ card: 'generic', title: '网页转 PDF', kind: 'write' }),
    async execute(args: { url: unknown; filename: unknown }, exec: Execution) {
      const url = pageUrl(args.url);
      const filename = pdfFilename(args.filename);
      const config = await settings;
      const session = exec.agent?.session;
      if (!config?.managed || config.handoff?.role !== 'cloud' || !session) throw new Error('需要在云端共享工作区使用网页转 PDF');
      const sharedRoot = await realpath(config.root);
      const checkPolicy = async () => {
        const policy = ctx.sandboxPolicy.resolve({ session });
        if (!['workspace-write', 'danger-full-access'].includes(policy.mode) || await realpath(policy.workspaceRoot) !== sharedRoot) {
          throw new Error('当前会话需要对云端共享工作区的写权限才能保存 PDF');
        }
        exec.signal.throwIfAborted();
      };
      await checkPolicy();
      const target = join(sharedRoot, filename);
      const occupied = () => new Error(`已存在 ${filename}，请选用其他文件名`);
      await lstat(target).then(() => { throw occupied(); }, (error) => { if (error.code !== 'ENOENT') throw error; });
      const response = await fetch(config.handoff.url + '/v1/web-pdf', {
        method: 'POST', redirect: 'error', signal: exec.signal,
        headers: { Authorization: 'Bearer ' + config.handoff.token, 'x-harness-device': config.deviceToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: url.href }),
      });
      if (!response.ok) {
        const { error } = await response.json().catch(() => ({}));
        throw new ApiError(response.status, typeof error === 'string' ? error : '云端网页转 PDF 失败');
      }
      const length = Number(response.headers.get('content-length'));
      if (!Number.isInteger(length) || length < 5 || length > MAX_PDF_BYTES || response.headers.get('content-type') !== 'application/pdf') {
        await response.body?.cancel();
        throw new Error('云端返回了无效或过大的 PDF');
      }
      const contents = Buffer.from(await response.arrayBuffer());
      if (contents.length !== length || !validPdf(contents)) throw new Error('云端返回的 PDF 不完整');
      await checkPolicy();
      const temporary = join(sharedRoot, `.company-os-pdf-${randomUUID()}.tmp`);
      try {
        await writeFile(temporary, contents, { flag: 'wx', mode: 0o600, signal: exec.signal });
        await checkPolicy();
        // A hard link publishes the finished file atomically and fails if the target already exists.
        await link(temporary, target).catch((error) => {
          if (error.code === 'EEXIST') throw occupied();
          throw error;
        });
      } finally { await unlink(temporary).catch(() => {}); }
      return `已保存到云端共享工作区 ${filename}（${contents.length} 字节），文件将通过网盘同步。`;
    },
  });
}
