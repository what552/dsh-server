import { mkdir, open, realpath } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHandoffServer, type ServerOptions } from './conversation/server.js';

export * from './conversation/server.js';

async function main() {
  process.umask(0o077);
  const path = process.env.COMPANY_OS_HANDOFF_CONFIG;
  if (!path) throw new Error('请设置 COMPANY_OS_HANDOFF_CONFIG');
  const handle = await open(path, 'r');
  let options: ServerOptions & { port?: number };
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size > 16_384 || (process.platform !== 'win32' && (info.mode & 0o077))) throw new Error('服务配置须为 0600 普通文件');
    options = JSON.parse(await handle.readFile('utf8'));
  } finally { await handle.close(); }
  if (typeof options.database !== 'string') throw new Error('请配置数据库文件路径');
  const database = resolve(options.database);
  const port = options.port ?? 4319;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('无效服务端口');
  await mkdir(dirname(database), { recursive: true, mode: 0o700 });
  const server = createHandoffServer({ ...options, database });
  server.listen(port, '127.0.0.1', () => {
    const address = server.address();
    if (address && typeof address === 'object') console.log(`Harness Handoff listening on 127.0.0.1:${address.port}`);
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => server.close());
}

if (process.argv[1] && await realpath(process.argv[1]).catch(() => '') === fileURLToPath(import.meta.url)) {
  await main();
}
