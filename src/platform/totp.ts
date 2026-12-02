import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export async function readMasterKey(file?: string, data?: string) {
  if (!file) return;
  if (!isAbsolute(file)) throw new Error('masterKeyFile 需要绝对路径');
  const canonical = await realpath(file);
  if (data) {
    const inside = relative(await realpath(data), canonical);
    if (!isAbsolute(inside) && inside !== '..' && !inside.startsWith('..' + sep)) throw new Error('主密钥必须保存在 dataDir 之外');
  }
  const handle = await open(resolve(file), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.size !== 32) throw new Error('主密钥须为 0600 的 32 字节二进制文件');
    return handle.readFile();
  } finally { await handle.close(); }
}

export function totpCode(secret: Buffer, step: number) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hash = createHmac('sha1', secret).update(counter).digest();
  return String((hash.readUInt32BE(hash[hash.length - 1] & 15) & 0x7fff_ffff) % 1_000_000).padStart(6,'0');
}

export function matchStep(secret: Buffer, code: unknown, after: number, now: number) {
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return;
  const step = Math.floor(now / 30_000);
  for (const candidate of [step, step - 1, step + 1]) {
    if (candidate <= after || candidate < 0) continue;
    if (timingSafeEqual(Buffer.from(code), Buffer.from(totpCode(secret, candidate)))) return candidate;
  }
}

export function base32(secret: Buffer) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = 0, buffered = 0, result = '';
  for (const byte of secret) {
    buffered = (buffered << 8) | byte;
    bits += 8;
    while (bits >= 5) { bits -= 5; result += alphabet[(buffered >>> bits) & 31]; }
  }
  if (bits) result += alphabet[(buffered << (5 - bits)) & 31];
  return result;
}

export function seal(secret: Buffer, key: Buffer, accountId: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(accountId));
  const ciphertext = Buffer.concat([cipher.update(secret), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
}

export function unseal(value: string, key: Buffer, accountId: string) {
  const packed = Buffer.from(value, 'base64url');
  const cipher = createDecipheriv('aes-256-gcm', key, packed.subarray(0,12));
  cipher.setAAD(Buffer.from(accountId));
  cipher.setAuthTag(packed.subarray(12,28));
  return Buffer.concat([cipher.update(packed.subarray(28)), cipher.final()]);
}
