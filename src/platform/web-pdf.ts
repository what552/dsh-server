import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { ProtocolError } from '../handoff/protocol.js';
import { MAX_PDF_BYTES, validPdf } from '../web-pdf.js';

export function dockerPdfRenderer(image: string, profile: string, entry: string) {
  return async (url: URL, signal: AbortSignal) => {
    signal.throwIfAborted();
    const name = 'harness-pdf-' + randomUUID();
    const child = spawn('docker', ['run', '--rm', '--init', '-i', '--name', name, '--network', 'bridge',
      // Docker's default seccomp rules permit chroot only with SYS_CHROOT in the bounding set.
      '--user', '65534:65534', '--cap-drop=ALL', '--cap-add=SYS_CHROOT', '--security-opt', 'no-new-privileges=true',
      '--security-opt', `seccomp=${profile}`, '--read-only', '--tmpfs', '/tmp:rw,nosuid,nodev,mode=1777,size=256m',
      '--memory', '768m', '--cpus', '1', '--pids-limit', '180',
      '--volume', `${entry}:/opt/harness-pdf-renderer.mjs:ro`, image, 'timeout', '46s', 'node', '/opt/harness-pdf-renderer.mjs'],
    { stdio: ['pipe', 'pipe', 'ignore'] });
    const closed = once(child, 'close');
    const stop = () => child.kill();
    signal.addEventListener('abort', stop, { once: true });
    child.stdin.on('error', () => {});
    child.stdin.end(url.href);
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_PDF_BYTES) stop();
      else chunks.push(chunk);
    });
    try {
      const [code] = await closed;
      signal.throwIfAborted();
      if (code === 0 && size <= MAX_PDF_BYTES) {
        const bytes = Buffer.concat(chunks, size);
        if (validPdf(bytes)) return bytes;
      }
      throw new ProtocolError(422, '无法在 Chromium 沙箱内导出该网页，请检查地址、页面状态或 PDF 大小');
    } finally {
      signal.removeEventListener('abort', stop);
      if (signal.aborted || size > MAX_PDF_BYTES) {
        const cleanup = spawn('docker', ['rm', '-f', name], { stdio: 'ignore', signal: AbortSignal.timeout(6_000) });
        await once(cleanup, 'close').catch(() => {});
      }
    }
  };
}
