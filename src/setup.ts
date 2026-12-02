import { randomBytes } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { parseArgs } from 'node:util';
import { validId } from './handoff/protocol.js';

import { enroll, httpBase, loadPrivate, privateJson } from './enrollment.js';

function required(value: string | undefined, flag: string) {
  if (!value?.trim()) throw new Error(`请设置 --${flag}`);
  return value.trim();
}

async function prompt<T>(action: (ask: (question: string, masked?: boolean) => Promise<string>) => Promise<T>) {
  if (!process.stdin.isTTY || !process.stderr.isTTY) throw new Error('请在终端中交互配置同步服务账号');
  let hidden = false;
  const output = new Writable({ write(chunk, _encoding, done) { if (!hidden) process.stderr.write(chunk); done(); } });
  const reader = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  try {
    return await action(async (question, masked = false) => {
      hidden = masked;
      if (masked) process.stderr.write(question);
      try { return await reader.question(masked ? '' : question); }
      finally { if (masked) process.stderr.write('\n'); hidden = false; }
    });
  } finally { reader.close(); }
}

const { values, positionals } = parseArgs({ allowPositionals: true, options: {
  help: { type: 'boolean', short: 'h' }, server: { type: 'string' }, space: { type: 'string' },
  url: { type: 'string' }, 'cloud-url': { type: 'string' }, out: { type: 'string' }, port: { type: 'string' },
  workspace: { type: 'string' }, 'dsh-home': { type: 'string' }, ticket: { type: 'string' },
  'skill-root': { type: 'string', multiple: true }, replace: { type: 'boolean' },
} });

if (values.help || positionals.length === 0) {
  console.log(`用法
  node dist/setup.js pair --space <UUID> --url <本机可达的移交服务 URL> --cloud-url <Linux Harness 可达 URL> --out <新目录>
  node dist/setup.js enroll --server <同步服务 URL> --workspace <同步工作区> --dsh-home <Harness 数据目录> --ticket <local 或 cloud JSON>

配对后会同步所选工作区的对话。可重复使用 --skill-root <绝对路径> 授权同步技能。
如要替换已有设备配置，附加 --replace。设备凭证写入 0600 文件，并且不会打印在终端。`);
} else if (positionals.length === 1 && positionals[0] === 'pair') {
  const spaceId = required(values.space, 'space');
  if (!validId(spaceId)) throw new Error('空间编号无效');
  const url = httpBase(required(values.url, 'url'), true);
  const cloudUrl = httpBase(values['cloud-url'] ?? url, true);
  const port = Number(values.port ?? 4319);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口无效');
  const directory = resolve(required(values.out, 'out'));
  const localToken = randomBytes(36).toString('base64url');
  const workerToken = randomBytes(36).toString('base64url');
  await mkdir(directory, { mode: 0o700 });
  await Promise.all([
    privateJson(join(directory, 'server.json'), { spaceId, localToken, workerToken, database: join(directory, 'handoffs.sqlite'), port }),
    privateJson(join(directory, 'local.json'), { role: 'local', url, token: localToken, spaceId }),
    privateJson(join(directory, 'cloud.json'), { role: 'cloud', url: cloudUrl, token: workerToken, spaceId }),
  ]);
  console.log(`已生成移交服务配置和两张私有配对凭证：${directory}`);
} else if (positionals.length === 1 && positionals[0] === 'enroll') {
  const server = required(values.server, 'server');
  const workspace = resolve(required(values.workspace, 'workspace'));
  const home = resolve(required(values['dsh-home'], 'dsh-home'));
  const ticket = await loadPrivate(required(values.ticket, 'ticket'));
  await prompt(async (ask) => {
    const email = (await ask('邮箱：')).trim();
    const password = await ask('密码：', true);
    const code = (await ask('验证码（未开启二次验证可留空）：', true)).trim() || undefined;
    const { oldDeviceRevoked } = await enroll(home, { server, workspace, ticket, email, password, code,
      skillRoots: values['skill-root'], replace: values.replace });
    if (!oldDeviceRevoked) console.error('新设备已配对。旧设备凭证仍有效，可在同步服务中撤销。');
    console.log('已配对工作区。重启对应的 Harness 后生效：' + home);
  });
} else {
  throw new Error('未知命令，使用 --help 查看配置方法');
}
