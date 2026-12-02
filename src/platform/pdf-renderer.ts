import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { MAX_PDF_BYTES, pageUrl } from '../web-pdf.js';
import { publicAddress, publicWebProxy } from './public-web.js';

// Chromium's debugging pipe stays private to the renderer process and takes null-delimited JSON.
function devtools(child: ChildProcess, signal: AbortSignal) {
  const input = child.stdio[3] as Writable;
  const output = child.stdio[4] as Readable;
  const events = new EventTarget();
  let id = 0;
  let buffered = '';
  const calls = new Map<number, { resolve(result: any): void; reject(error: Error): void }>();
  function fail(error: Error) {
    for (const call of calls.values()) call.reject(error);
    calls.clear();
  }
  child.on('error', fail);
  child.on('close', () => fail(new Error('Chromium 提前退出')));
  input.on('error', fail);
  output.on('error', fail);
  signal.addEventListener('abort', () => fail(new Error('网页渲染超时')), { once: true });
  output.setEncoding('utf8').on('data', (chunk: string) => {
    buffered += chunk;
    if (buffered.length > 2_000_000) {
      fail(new Error('Chromium 返回的数据过大'));
      child.kill();
      return;
    }
    let end: number;
    while ((end = buffered.indexOf('\0')) >= 0) {
      const message = JSON.parse(buffered.slice(0, end));
      buffered = buffered.slice(end + 1);
      if (message.method) events.dispatchEvent(new CustomEvent(message.method, { detail: message }));
      const call = calls.get(message.id);
      if (!call) continue;
      calls.delete(message.id);
      if (message.error) call.reject(new Error('Chromium 未能完成 ' + message.error.message));
      else call.resolve(message.result);
    }
  });
  function send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
    signal.throwIfAborted();
    const request = { id: ++id, method, params, sessionId };
    return new Promise((resolve, reject) => {
      calls.set(request.id, { resolve, reject });
      input.write(JSON.stringify(request) + '\0');
    });
  }
  return { send, events };
}

async function verifyRenderer(pid: number) {
  const status = async (pid: string) => Object.fromEntries((await readFile(`/proc/${pid}/status`, 'utf8'))
    .split('\n').filter((line) => line.includes(':')).map((line) => line.split(/:\s*/, 2)));
  const browser = await status(String(pid));
  for (const process of await readdir('/proc')) {
    if (!/^\d+$/.test(process)) continue;
    try {
      const command = await readFile(`/proc/${process}/cmdline`, 'utf8');
      if (!/(?:^|[\s\0])--type=renderer(?:[\s\0]|$)/.test(command)) continue;
      const child = await status(process);
      if (child.NoNewPrivs === '1' && child.Seccomp === '2' && child.NSpid.split(/\s+/).length > browser.NSpid.split(/\s+/).length &&
          Number(child.Seccomp_filters) > Number(browser.Seccomp_filters)) return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  throw new Error('Chromium 渲染进程的沙箱验证失败');
}

async function main() {
  if (process.getuid?.() === 0) throw new Error('网页渲染需要非 root 用户');
  const request = await new Promise<string>((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8').on('data', (chunk) => {
      data += chunk;
      if (data.length > 5_000) { process.stdin.destroy(); reject(new Error('网页地址过长')); }
    }).on('end', () => resolve(data)).on('error', reject);
  });
  const url = pageUrl(request);
  await publicAddress(url.hostname);
  const signal = AbortSignal.timeout(38_000);
  const proxy = await publicWebProxy(signal);
  const home = await mkdtemp('/tmp/web-pdf-');
  const browser = spawn('/usr/bin/chromium', [
    '--headless', '--disable-gpu', '--disable-dev-shm-usage', '--disable-background-networking', '--disable-quic',
    '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', '--no-first-run', '--no-default-browser-check',
    '--proxy-server=' + proxy.url, '--proxy-bypass-list=<-loopback>', '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1',
    '--remote-debugging-pipe', '--user-data-dir=' + join(home, 'profile'), 'about:blank',
  ], { env: { PATH: '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, 'config'), XDG_CACHE_HOME: join(home, 'cache') },
    stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const browserDone = once(browser, 'close').catch(() => {});
  try {
    const { send, events } = devtools(browser, signal);
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    const page = (method: string, params?: Record<string, unknown>) => send(method, params, sessionId);
    await page('Page.enable');
    await page('Network.enable');
    const mainDocument = new Map<string, number>();
    events.addEventListener('Network.responseReceived', (event) => {
      const message = (event as CustomEvent).detail;
      const { type, frameId, response } = message.params;
      if (message.sessionId === sessionId && type === 'Document') mainDocument.set(frameId, response.status);
    });
    const navigate = await page('Page.navigate', { url: url.href });
    const status = mainDocument.get(navigate.frameId);
    if (navigate.errorText || navigate.isDownload || !status || status < 200 || status >= 300) throw new Error('网页加载失败');
    for (;;) {
      const { result } = await page('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true });
      if (result.value === 'complete') break;
      await delay(100, undefined, { signal });
    }
    await page('Runtime.evaluate', { expression: 'Promise.race([document.fonts.ready, new Promise(r => setTimeout(r, 1200))])', awaitPromise: true });
    const { frameTree } = await page('Page.getFrameTree');
    pageUrl(frameTree.frame.url);
    if (!browser.pid) throw new Error('Chromium 未启动');
    await verifyRenderer(browser.pid);
    const { stream } = await page('Page.printToPDF', { printBackground: true, preferCSSPageSize: true,
      paperWidth: 8.27, paperHeight: 11.69, transferMode: 'ReturnAsStream' });
    const parts: Buffer[] = [];
    let bytes = 0;
    for (;;) {
      const { data, eof } = await page('IO.read', { handle: stream, size: 256 * 1024 });
      const part = Buffer.from(data, 'base64');
      bytes += part.length;
      if (bytes > MAX_PDF_BYTES) throw new Error('网页导出的 PDF 超过 16 MiB');
      parts.push(part);
      if (eof) break;
    }
    await page('IO.close', { handle: stream });
    await new Promise<void>((resolve, reject) => process.stdout.write(Buffer.concat(parts, bytes), (error) => error ? reject(error) : resolve()));
  } finally {
    proxy.close();
    browser.kill('SIGKILL');
    await browserDone;
    // The disposable container owns this tmpfs, including Chromium descendants still shutting down.
  }
}

void main().catch(() => {
  process.exitCode = 1;
  console.error('Chromium 无法在沙箱内导出该网页');
});
