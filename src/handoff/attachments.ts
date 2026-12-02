import { digest, MAX_SKILL_BYTES, type FileBody, type SessionEvent } from './protocol.js';
import type { Context } from './harness.js';

interface Ref { attachmentId: string; bytes: number; name?: string; mediaType?: string; [key: string]: unknown }

export function attachmentRefs(events: readonly Pick<SessionEvent, 'data'>[]) {
  const found = new Map<string, Ref>();
  const remaining: unknown[] = events.map((event) => event.data);
  while (remaining.length) {
    const value = remaining.pop();
    if (!value || typeof value !== 'object') continue;
    const ref = value as Ref;
    if (typeof ref.attachmentId === 'string' && /^sha256:[a-f0-9]{64}$/.test(ref.attachmentId) &&
        Number.isSafeInteger(ref.bytes) && ref.bytes >= 0 && (typeof ref.name === 'string' || typeof ref.mediaType === 'string')) {
      found.set(digest(JSON.stringify([ref.attachmentId, ref.mediaType ?? '', ref.name ?? ''])), ref);
    }
    for (const nested of Object.values(value)) {
      if (nested && typeof nested === 'object') remaining.push(nested);
    }
  }
  return found;
}

export function matchesAttachment(ref: Ref, file: FileBody | undefined): file is FileBody {
  return file !== undefined && `sha256:${file.sha256}` === ref.attachmentId && file.size === ref.bytes;
}

export async function exportAttachments(ctx: Context, events: SessionEvent[], signal: AbortSignal) {
  const store = ctx.get?.('attachments');
  const found = attachmentRefs(events);
  if (found.size && !store) throw new Error('当前 Harness 缺少附件读取能力');
  const files: FileBody[] = [];
  let size = 0;
  for (const [path, ref] of found) {
    signal.throwIfAborted();
    size += ref.bytes;
    if (size > MAX_SKILL_BYTES) throw new Error('会话附件超过单次移交限额');
    let payload: Buffer;
    if (ref.mediaType) payload = Buffer.from((await store.readImage(ref, signal)).data);
    else {
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of store.readFileStream(ref, signal)) {
        bytes += chunk.byteLength;
        if (bytes > ref.bytes) throw new Error('附件大小与会话引用不符');
        chunks.push(Buffer.from(chunk));
      }
      payload = Buffer.concat(chunks);
    }
    const sha256 = digest(payload);
    if (`sha256:${sha256}` !== ref.attachmentId || payload.length !== ref.bytes) throw new Error('会话附件未通过校验');
    files.push({ path, sha256, size: payload.length, body: payload.toString('base64') });
  }
  return files;
}

export async function importAttachments(ctx: Context, events: readonly Pick<SessionEvent, 'data'>[], files: readonly FileBody[], signal: AbortSignal) {
  const store = ctx.get?.('attachments');
  const found = attachmentRefs(events);
  if (found.size && !store) throw new Error('当前 Harness 缺少附件保存能力');
  // A feed entry can overlap the events already applied to this replica. Validate the referenced subset.
  const byPath = new Map(files.map((file) => [file.path, file]));
  const verified = [...found].map(([path, ref]) => {
    const file = byPath.get(path);
    if (!file) throw new Error('接续所需附件不完整');
    if (!matchesAttachment(ref, file)) throw new Error('接续所需附件与历史不符');
    const data = Buffer.from(file.body, 'base64');
    if (data.length !== ref.bytes || digest(data) !== file.sha256) throw new Error('接续所需附件未通过校验');
    return { ref, data };
  });
  for (const { ref, data } of verified) {
    signal.throwIfAborted();
    const stored = ref.mediaType
      ? await store.saveImage({ data, mediaType: ref.mediaType, name: ref.name })
      : await store.saveFile({ data, name: ref.name });
    if (stored.attachmentId !== ref.attachmentId || stored.bytes !== ref.bytes || (!ref.mediaType && stored.name !== ref.name)) {
      throw new Error('目标 Harness 生成了不同的附件引用，请核对版本');
    }
  }
}
