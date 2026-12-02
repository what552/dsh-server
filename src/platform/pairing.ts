import { randomBytes, randomInt } from 'node:crypto';
import { ProtocolError } from '../handoff/protocol.js';
import { matchesDigest, type Login } from './accounts.js';

const LIFE = 5 * 60_000;
export const pairingId = (value: unknown): value is string => typeof value === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(value);

interface Pairing {
  challenge: string;
  name: string;
  peer: string;
  code: string;
  expires: number;
  failures: number;
  login?: Login;
}

export class DevicePairings {
  private readonly pending = new Map<string, Pairing>();
  constructor(private readonly now = Date.now) {}

  begin(challenge: unknown, name: unknown, peer: string) {
    if (typeof challenge !== 'string' || !/^[a-f0-9]{64}$/.test(challenge) ||
        typeof name !== 'string' || !name.trim() || name.length > 160 || /[\x00-\x1f\x7f]/.test(name)) {
      throw new ProtocolError(400, '配对请求无效');
    }
    let count = 0;
    const now = this.now();
    for (const [id, item] of this.pending) {
      if (item.expires <= now) this.pending.delete(id);
      else if (item.peer === peer) count++;
    }
    if (count >= 12 || this.pending.size >= 512) throw new ProtocolError(429, '配对请求过多，请稍后重试');
    const id = randomBytes(32).toString('base64url');
    const expires = now + LIFE;
    const code = String(randomInt(1_000_000)).padStart(6,'0');
    this.pending.set(id, {challenge,name,peer,code,expires,failures:0});
    return { id, code, expires };
  }

  /** When the pairing began, derived from its fixed lifetime. */
  created(item: { expires: number }) {
    return item.expires - LIFE;
  }

  get(id: unknown) {
    const item = pairingId(id) && this.pending.get(id);
    if (!item || item.expires <= this.now()) {
      if (typeof id === 'string') this.pending.delete(id);
      throw new ProtocolError(410, '配对已过期或已使用，请回到 Harness 重新开始');
    }
    return item;
  }

  approve(id: string, code: unknown, login: Login) {
    const item = this.get(id);
    if (item.login) throw new ProtocolError(409, '此配对已经确认');
    if (code !== item.code) {
      if (++item.failures >= 5) this.pending.delete(id);
      throw new ProtocolError(400, '配对码不匹配，请查看 Harness 中的配对码');
    }
    item.login = login;
  }

  complete<T>(id: unknown, verifier: unknown, issue: (login: Login, name: string) => T) {
    const item = this.verify(id,verifier);
    if (!item.login) return;
    // Issuance is synchronous. A second request cannot redeem the same pairing.
    const result = issue(item.login, item.name);
    this.pending.delete(id as string);
    return result;
  }

  cancel(id: unknown, verifier: unknown) {
    this.verify(id,verifier);
    this.pending.delete(id as string);
  }

  private verify(id: unknown, verifier: unknown) {
    const item = this.get(id);
    if (!pairingId(verifier) || !matchesDigest(verifier,item.challenge)) throw new ProtocolError(403, '配对请求验证失败');
    return item;
  }
}
