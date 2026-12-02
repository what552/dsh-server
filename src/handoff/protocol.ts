import { createHash } from 'node:crypto';

export const MAX_HANDOFF_BYTES = 24 * 1024 * 1024;
export const MAX_SKILL_BYTES = 8 * 1024 * 1024;
export const digest = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
export const validId = (value: unknown): value is string => typeof value === 'string' && /^[a-z0-9_-]{1,150}$/i.test(value);
const validHash = (value: unknown): value is string => typeof value === 'string' && /^[a-f\d]{64}$/.test(value);

export function portablePath(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 4096 &&
    value.split('/').every((part) => part.length > 0 && part !== '.' && part !== '..' &&
      !/[\\:\u0000-\u001f]/.test(part));
}

export interface FileVersion { path: string; sha256: string; size: number }
export interface FileBody extends FileVersion { body: string; executable?: true }
export interface SessionEvent { type: string; seq: number; time: number; data: unknown; [key: string]: unknown }

/**
 * Events from another conversation, made safe to seed a new one. Harness rejects a stored Session whose
 * inherited events hold a session-log delivery marker naming a different Session unless the header has a
 * parentSession, which our copies and branches never have; the Session saves, then fails to load as corrupt.
 * Those markers only record that Session's own log upload, so each becomes an ignorable placeholder at
 * the same seq (seqs must stay dense).
 */
export function seedEvents(events: readonly SessionEvent[]): SessionEvent[] {
  return events.map((event) => event.type === 'session-log-deepseek/delivery-accepted'
    ? { type: 'company-os/foreign-delivery', seq: event.seq, time: event.time, ignorable: true, data: {} }
    : event);
}
export interface SkillSnapshot { version: string; files: FileBody[] }

export class ProtocolError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ProtocolError(400, '无效的请求对象');
  return value as Record<string, unknown>;
}

export function files(value: unknown): FileBody[] {
  if (!Array.isArray(value) || value.length > 10_000) throw new ProtocolError(400, '无效的文件清单');
  const seen = new Set<string>();
  let total = 0;
  return value.map((item) => {
    const { path, sha256, size, body, executable } = object(item);
    if (!portablePath(path) || !validHash(sha256) || typeof size !== 'number' || !Number.isSafeInteger(size) || size < 0) {
      throw new ProtocolError(400, '无效的文件版本');
    }
    const key = path.normalize('NFC').toLowerCase();
    if (seen.has(key)) throw new ProtocolError(400, '文件清单中有重复路径');
    seen.add(key);
    total += size;
    if (total > MAX_SKILL_BYTES || typeof body !== 'string' || body.length !== 4 * Math.ceil(size / 3) ||
        (executable !== undefined && executable !== true)) {
      throw new ProtocolError(400, '技能或附件超出传输限制');
    }
    const bytes = Buffer.from(body, 'base64');
    if (bytes.length !== size || bytes.toString('base64') !== body || digest(bytes) !== sha256) {
      throw new ProtocolError(400, '技能或附件校验失败');
    }
    return { path, sha256, size, body, ...(executable === true ? { executable: true } : {}) };
  });
}

export function skillVersion(items: FileBody[]) {
  return digest(JSON.stringify(items.map(({ path, sha256, executable }) => [path, sha256, executable === true])));
}

export function parseSkillSnapshot(value: unknown): SkillSnapshot {
  const data = object(value);
  const content = files(data.files).sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  return { version: skillVersion(content), files: content };
}
