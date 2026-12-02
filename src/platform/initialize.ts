import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { link, open, realpath, rm } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

export function setupEmail(value: unknown) {
  if (typeof value !== 'string' || value.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) throw new Error('请配置有效的管理员邮箱');
  return value.toLowerCase();
}

export async function passwordFromFile(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 4096 || (info.mode & 0o022)) {
      throw new Error('ADMIN_PASSWORD_FILE 需要普通文件，且其他用户不能写入');
    }
    return (await file.readFile('utf8')).replace(/\r?\n$/, '');
  } finally { await file.close(); }
}

export async function initializeMasterKey(file: string, data: string) {
  const parent = await realpath(dirname(file));
  const root = await realpath(data);
  const target = resolve(file);
  if (parent === root || parent.startsWith(root + '/')) throw new Error('主密钥必须保存在 dataDir 之外');
  const temporary = target + '.' + randomBytes(12).toString('hex') + '.tmp';
  try {
    const handle = await open(temporary, 'wx', 0o600);
    try { await handle.writeFile(randomBytes(32)); await handle.sync(); }
    finally { await handle.close(); }
    await link(temporary, target).catch(error => { if (error.code !== 'EEXIST') throw error; });
  } finally { await rm(temporary,{force:true}); }
}
