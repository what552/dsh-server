import type { SessionEvent } from '../handoff/protocol.js';
import { isReplacement, type SharedEvent, type SurfaceOp } from './protocol.js';
import { hasWorkspacePaths } from './workspace-paths.js';

/**
 * Events that belong to one side only: its log uploads and generation markers, placeholders, the inbox and
 * background jobs (replaying them would make the other side run or wait for things), and its own settings.
 */
export function sideOnly(event: Pick<SessionEvent, 'type'> & { ignorable?: unknown }) {
  return event.ignorable === true || event.type.startsWith('agent/inbox/') || event.type.startsWith('job/') ||
    event.type.startsWith('session-log-deepseek/') || [
      'session/end-seed', 'company-os/foreign-delivery', 'session/title-llm-request',
      'model/selection', 'agent-preset/selected', 'permission/preset', 'sandbox/mode', 'approval/policy', 'working-directory/change',
    ].includes(event.type);
}

/** Earlier versions shared absolute working-directory events. Keep their sequence slots on replay. */
export function localDirectoryEvents<T extends SharedEvent>(events: readonly T[], cwd: string): T[] {
  return events.map((event) => event.type === 'working-directory/change' ? { ...event, data: { cwd } } : event);
}

/**
 * The events from `from` on that can be shared: whole turns that ended (except ones the plugin blocked)
 * and events between turns. A crash-recovery closer does not represent completed offline work.
 * `end` is where the next look should start; an open turn is left for later.
 */
export function shareable(events: readonly SessionEvent[], from: number) {
  const items: SessionEvent[] = [];
  let segment: SessionEvent[] | undefined;
  let end = from;
  for (let index = from; index < events.length; index += 1) {
    const event = events[index];
    if (event.type === 'turn/start') { segment = [event]; continue; }
    if (segment) {
      if (event.type !== 'turn/end') { segment.push(event); continue; }
      const reason = (event.data as { reason?: { kind?: string } } | undefined)?.reason?.kind;
      if (reason !== 'blocked' && reason !== 'interrupted') items.push(...segment.filter((item) => !sideOnly(item)), event);
      segment = undefined;
      end = index + 1;
      continue;
    }
    if (!sideOnly(event)) items.push(event);
    end = index + 1;
  }
  return { items, end };
}

function mapSeqs(seqs: unknown, map: (seq: number) => number | undefined) {
  return Array.isArray(seqs) ? seqs.map((seq) => map(seq as number)).filter((seq): seq is number => seq !== undefined) : undefined;
}

/** Rewrite the sequence numbers an event points at, using `map`; references to unknown events are dropped. */
export function remap(event: { type: string; data: unknown; sourceEventSeqs?: number[]; surfaceOp?: unknown }, map: (seq: number) => number | undefined) {
  const range = (start: number, end: number) => {
    const first = map(start);
    const last = map(end);
    if (first === undefined || last === undefined) throw new Error(`同步事件缺少引用：${event.type}`);
    return [first, last] as const;
  };
  let data = event.data;
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    const mapped = { ...data } as Record<string, unknown>;
    for (const key of ['headerSeq', 'sourceEventSeq']) {
      if (typeof mapped[key] !== 'number') continue;
      const seq = map(mapped[key]);
      if (seq === undefined) delete mapped[key];
      else mapped[key] = seq;
    }
    if (event.type.startsWith('session/title') && Array.isArray(mapped.messageSeqs)) {
      mapped.messageSeqs = mapSeqs(mapped.messageSeqs, map);
    }
    if (event.type.startsWith('compaction/')) {
      const shadow = mapped.shadowedRange as { start: number; end: number } | undefined;
      if (shadow) {
        const [start, end] = range(shadow.start, shadow.end);
        mapped.shadowedRange = { start, end };
      }
      if (Array.isArray(mapped.shadowedSeqs)) mapped.shadowedSeqs = mapSeqs(mapped.shadowedSeqs, map);
    }
    data = mapped;
  }
  const sources = mapSeqs(event.sourceEventSeqs, map);
  let surfaceOp: SurfaceOp | undefined;
  if (typeof event.surfaceOp === 'string') surfaceOp = event.surfaceOp;
  if (isReplacement(event.surfaceOp)) {
    const [startSeq, endSeq] = range(event.surfaceOp.startSeq, event.surfaceOp.endSeq);
    surfaceOp = { op: 'replace', startSeq, endSeq };
  }
  return { data, ...(sources ? { sourceEventSeqs: sources } : {}), ...(surfaceOp ? { surfaceOp } : {}) };
}

/** Turn local events into shared ones starting at position `base`. */
export function toShared(items: readonly SessionEvent[], base: number, known: (seq: number) => number | undefined, workspaceRoot?: string) {
  const positions = new Map<number, number>();
  return items.map((event, index) => {
    positions.set(event.seq, base + index);
    const mapped = remap(event as SessionEvent & { sourceEventSeqs?: number[] },
      (seq) => positions.get(seq) ?? known(seq));
    return { type: event.type, time: event.time, ...mapped,
      ...(workspaceRoot && hasWorkspacePaths(event.type) ? { workspaceRoot } : {}) } satisfies SharedEvent;
  });
}

/** Shared events as session events numbered from 0, for seeding a new session. */
export function asSeed(events: readonly SharedEvent[]): SessionEvent[] {
  const numberTurn = turnNumbering(0);
  return events.map(({ workspaceRoot: _workspaceRoot, ...event }, seq) => ({ ...event, seq, data: numberTurn(event.type, event.data) }));
}

/** Blocked turns and source-side turns are absent from the receiving journal. */
function turnNumbering(lastTurn: number) {
  return (type: string, data: unknown) => {
    if (type === 'turn/start') lastTurn += 1;
    if (!data || typeof data !== 'object' || !('turn' in data) || typeof data.turn !== 'number') return data;
    return { ...data, turn: lastTurn };
  };
}

export interface Appendable {
  readonly seq?: number;
  readonly currentBatchPublication?: unknown;
  append(type: string, data: unknown, options?: { sourceEventSeqs?: number[]; surfaceOp?: SurfaceOp }): { seq: number };
}

/** Append shared events to a session, extending `toLocal` (shared position → local seq) as it goes. */
export function appendShared(session: Appendable, events: readonly SharedEvent[], toLocal: number[], lastTurn = 0) {
  const numberTurn = turnNumbering(lastTurn);
  const start = session.seq;
  // Harness 0.2.2 can validate the entire batch before it changes the native journal.
  const batch: Parameters<Appendable['append']>[] | undefined =
    'currentBatchPublication' in session && start !== undefined ? [] : undefined;
  const localPositions = batch ? [...toLocal] : toLocal;
  for (const event of events) {
    const { data, ...options } = remap(event, (seq) => localPositions[seq]);
    const input: Parameters<Appendable['append']> = [event.type, numberTurn(event.type, data), options];
    if (batch) {
      localPositions.push(start! + batch.length);
      batch.push(input);
    } else {
      localPositions.push(session.append(...input).seq);
    }
  }
  if (batch) {
    const native = session as unknown as { append(events: typeof batch): SessionEvent[] };
    native.append(batch);
    toLocal.push(...localPositions.slice(toLocal.length));
  }
}
