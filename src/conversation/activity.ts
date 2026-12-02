import type { SessionEvent } from '../handoff/protocol.js';
import { ACTIVITY_ITEMS, ACTIVITY_TEXT, ACTIVITY_TOTAL_TEXT, type ActivityItem, type TurnActivity } from './protocol.js';

export function textOf(event: SessionEvent | undefined) {
  const content = (event?.data as { content?: { type?: string; text?: unknown }[]; message?: { content?: { type?: string; text?: unknown }[] } } | undefined);
  const blocks = content?.content ?? content?.message?.content;
  return Array.isArray(blocks) ? blocks.filter((block) => block?.type === 'text' && typeof block.text === 'string').map((block) => block.text as string).join('\n').trim() : '';
}

function description(args: unknown) {
  let value = args;
  if (typeof args === 'string' && args.length < 64_000) {
    try { value = JSON.parse(args); } catch { return; }
  }
  if (typeof value !== 'object' || !value || !('description' in value) || typeof value.description !== 'string') return;
  return value.description.replace(/\s+/g, ' ').trim().slice(0, 160) || undefined;
}

type NativeEvent = {
  name?: string; callId?: string; arguments?: unknown; error?: unknown; id?: string; label?: string;
  status?: string; message?: { callId?: string; toolCallId?: string; isError?: boolean; source?: { callId?: string } };
  jobId?: string; job?: { id?: string; name?: string; title?: string; label?: string };
};

/** Only transcript text and visible step metadata are sent across. The native journal remains authoritative. */
export function turnActivity(base: number, phase: TurnActivity['phase'], events: readonly SessionEvent[], draft = ''): TurnActivity {
  const items: ActivityItem[] = [];
  const steps = new Map<string, Extract<ActivityItem, { kind: 'tool' | 'job' }>>();
  let omitted = false;
  function reply(id: string, text: string, streaming = false) {
    if (!text.trim()) return;
    if (text.length > ACTIVITY_TEXT) omitted = true;
    items.push({ id, kind: 'reply', text: text.slice(-ACTIVITY_TEXT), ...(streaming ? { streaming: true } : {}) });
  }
  function start(key: string, id: string, kind: 'tool' | 'job', name: string, detail?: string) {
    if (steps.has(key)) return;
    const item = { id, kind, name: name.slice(0, 120), status: 'running' as const, ...(detail ? { detail } : {}) };
    items.push(item);
    steps.set(key, item);
  }
  for (const event of events) {
    if (event.type === 'assistant/message') { reply('reply-' + event.seq, textOf(event)); continue; }
    const data = event.data as NativeEvent | undefined;
    if (event.type === 'tool/call' && data?.callId && data.name) {
      start('tool:' + data.callId, 'tool-' + event.seq, 'tool', data.name, description(data.arguments));
    }
    if (event.type === 'tool/result' && data?.message) {
      const id = data.message.toolCallId ?? data.message.source?.callId ?? data.message.callId;
      const item = id && steps.get('tool:' + id);
      if (item) item.status = data.error || data.message.isError ? 'failed' : 'completed';
    }
    if (event.type === 'job/registered' || event.type === 'job/settled') {
      const id = data?.jobId ?? data?.id ?? data?.job?.id;
      if (!id) continue;
      if (event.type === 'job/registered') {
        const label = data?.label ?? data?.job?.title ?? data?.job?.label ?? data?.job?.name;
        start('job:' + id, 'job-' + event.seq, 'job', label?.trim() || '后台任务');
      } else {
        const item = steps.get('job:' + id);
        if (item) item.status = data?.status === 'killed' ? 'stopped' : data?.status === 'failed' ? 'failed' : 'completed';
      }
    }
  }
  if (phase === 'running') reply('draft', draft, true);
  let size = 0;
  const visible = items.slice(-ACTIVITY_ITEMS).reverse().filter((item) => {
    if (item.kind !== 'reply') return true;
    if (size + item.text.length > ACTIVITY_TOTAL_TEXT) return false;
    size += item.text.length;
    return true;
  }).reverse();
  return { base, phase, items: visible, ...(omitted || visible.length < items.length ? { omitted: true } : {}) };
}
