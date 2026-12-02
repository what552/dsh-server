import { createHmac } from 'node:crypto';

export function totpFixture(secret, step = Math.floor(Date.now()/30_000)) {
  const bytes = [];
  let value = 0, bits = 0;
  for (const c of secret) {
    value = (value << 5) | 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(c);
    bits += 5;
    if (bits >= 8) { bytes.push((value >>> (bits-8)) & 255); bits -= 8; }
  }
  const time = Buffer.alloc(8);
  time.writeBigUInt64BE(BigInt(step));
  const hash = createHmac('sha1',Buffer.from(bytes)).update(time).digest();
  return String((hash.readUInt32BE(hash.at(-1)&15)&0x7fff_ffff)%1_000_000).padStart(6,'0');
}
