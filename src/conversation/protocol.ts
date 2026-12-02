import { questionCard, type QuestionCard } from './questions.js';
import { posix, win32 } from 'node:path';
import { files, object, portablePath, ProtocolError, validId, type FileBody } from '../handoff/protocol.js';

/** Where an agent runs: on the Mac or in the cloud Harness. */
export type Side = 'local' | 'cloud';
/** Where a conversation's turns may run. `hybrid` runs wherever the message was typed and hands over when a side drops. */
export type Mode = 'local' | 'cloud' | 'hybrid';

/** One event of the shared history. Its position is its sequence number. */
export type SurfaceOp = string | { op: 'replace'; startSeq: number; endSeq: number };
export interface SharedEvent { type: string; time: number; data: unknown; sourceEventSeqs?: number[]; surfaceOp?: SurfaceOp; workspaceRoot?: string }

export interface Lock { side: Side; turn: number; until: number; expired?: boolean }

export interface ArchiveState { archived: boolean; revision: number }

export interface ConversationMeta {
  modelChoice?: import('./composer.js').ModelChoice;
  permission?: import('./permission.js').PermissionChoice;
  id: string;
  origin: Side;
  mode: Mode;
  cwd: string;
  title: string;
  count: number;
  parentId?: string;
  lock?: Lock;
  /** Set when a side gave the conversation up mid-turn on purpose; the other side continues the turn. */
  handover?: { from: Side; prompt: string };
  /** The message the current (or last abandoned) turn started from, so another side can redo it. */
  prompt?: string;
  createdAt: number;
  updatedAt: number;
}

export interface FeedItem {
  cursor: number;
  conversationId: string;
  kind: 'events' | 'meta';
  meta: ConversationMeta;
  /** For `events`: the position of the first event, the events, and attachments they reference. */
  from?: number;
  events?: SharedEvent[];
  attachments?: FileBody[];
}

export type ActivityItem =
  | { id: string; kind: 'reply'; text: string; streaming?: true }
  | { id: string; kind: 'tool' | 'job'; name: string; status: 'running' | 'completed' | 'failed' | 'stopped'; detail?: string };

export interface TurnActivity {
  /** Shared history position before this turn began. */
  base: number;
  phase: 'running' | 'finishing';
  items: ActivityItem[];
  questions?: QuestionCard[];
  omitted?: true;
}

export interface Progress {
  conversationId: string; side: Side; turn: number; prompt: string; text: string; tool?: string;
  activity?: TurnActivity; updatedAt: number;
}

export const ACTIVITY_ITEMS = 40;
export const ACTIVITY_TEXT = 8_000;
export const ACTIVITY_TOTAL_TEXT = 32_000;

export function parseActivity(value: unknown): TurnActivity {
  const { base, phase, items, omitted, questions } = object(value);
  if (typeof base !== 'number' || !Number.isSafeInteger(base) || base < 0 ||
      (phase !== 'running' && phase !== 'finishing') || !Array.isArray(items) || items.length > ACTIVITY_ITEMS) {
    throw new ProtocolError(400, '实时进度无效');
  }
  let size = 0;
  const ids = new Set<string>();
  const parsed = items.map((value): ActivityItem => {
    const data = object(value);
    if (!validId(data.id) || ids.has(data.id)) throw new ProtocolError(400, '实时步骤编号无效');
    ids.add(data.id);
    if (data.kind === 'reply') {
      const message = text(data.text, ACTIVITY_TEXT, '实时回复', true);
      size += message.length;
      return { id: data.id, kind: 'reply', text: message, ...(data.streaming === true ? { streaming: true } : {}) };
    }
    if ((data.kind !== 'tool' && data.kind !== 'job') ||
        (data.status !== 'running' && data.status !== 'completed' && data.status !== 'failed' && data.status !== 'stopped')) {
      throw new ProtocolError(400, '实时步骤无效');
    }
    return { id: data.id, kind: data.kind, name: text(data.name, 120, '步骤名称'), status: data.status,
      ...(data.detail !== undefined ? { detail: text(data.detail, 160, '步骤说明') } : {}) };
  });
  if (size > ACTIVITY_TOTAL_TEXT) throw new ProtocolError(400, '实时回复过长');
  if (questions !== undefined && (!Array.isArray(questions) || questions.length > 8)) throw new ProtocolError(400, '提问卡片无效');
  return { base, phase, items: parsed, ...(questions?.length ? { questions: questions.map(questionCard) } : {}), ...(omitted === true ? { omitted: true } : {}) };
}

export interface Approval {
  id: string;
  conversationId: string;
  side: Side;
  toolName: string;
  reason?: string;
  outcome?: 'allowed-once' | 'rejected';
  createdAt: number;
}

export interface QueuedMessage { id: string; conversationId: string; text: string; to: Side; from: Side }

export interface Presence { macReady?: boolean; local?: number; cloud?: number }

export const MODES: readonly Mode[] = ['local', 'cloud', 'hybrid'];
export const ONLINE_MS = 30_000;

export function mode(value: unknown): Mode {
  if (!MODES.includes(value as Mode)) throw new ProtocolError(400, '无效的执行位置');
  return value as Mode;
}

/** Whether this side may run a conversation's turns. */
export function runsOn(conversationMode: Mode, side: Side) { return conversationMode === 'hybrid' || conversationMode === side; }

export function isReplacement(value: unknown): value is Exclude<SurfaceOp, string> {
  if (!value || typeof value !== 'object') return false;
  const { op, startSeq, endSeq } = value as { op?: string; startSeq?: number; endSeq?: number };
  return op === 'replace' && typeof startSeq === 'number' && Number.isSafeInteger(startSeq) && startSeq >= 0 &&
    typeof endSeq === 'number' && Number.isSafeInteger(endSeq) && endSeq >= startSeq;
}

export function isWorkspaceRoot(value: unknown): value is string {
  if (typeof value !== 'string' || value.length < 2 || value.length > 4096 || /[\x00-\x1f]/.test(value)) return false;
  if (value.startsWith('/')) return !value.endsWith('/') && posix.normalize(value) === value;
  // Validate the sender's native path even when the platform itself runs on Linux.
  return /^[a-z]:\\/i.test(value) && !value.endsWith('\\') && win32.normalize(value) === value &&
    value.slice(3).split('\\').every(part => part && !/[<>:"|?*]|[. ]$/u.test(part));
}

export function sharedEvents(value: unknown, max = 50_000): SharedEvent[] {
  if (!Array.isArray(value) || value.length > max) throw new ProtocolError(400, '对话事件无效');
  return value.map((item) => {
    const { type, time, data, sourceEventSeqs, surfaceOp, workspaceRoot } = object(item);
    if (['permission/preset','sandbox/mode','approval/policy'].includes(String(type))) throw new ProtocolError(400, '权限设置不接受历史回放');
    if (typeof type !== 'string' || !type || type.length > 160 || !Number.isSafeInteger(time) || !Object.hasOwn(object(item), 'data') ||
        (sourceEventSeqs !== undefined && (!Array.isArray(sourceEventSeqs) || !sourceEventSeqs.every((seq) => Number.isSafeInteger(seq) && seq >= 0))) ||
        (surfaceOp !== undefined && !(typeof surfaceOp === 'string' && surfaceOp.length <= 40) && !isReplacement(surfaceOp)) ||
        (workspaceRoot !== undefined && !isWorkspaceRoot(workspaceRoot))) {
      throw new ProtocolError(400, '对话事件无效');
    }
    return { type, time: time as number, data, ...(sourceEventSeqs ? { sourceEventSeqs: sourceEventSeqs as number[] } : {}),
      ...(surfaceOp ? { surfaceOp } : {}), ...(typeof workspaceRoot === 'string' ? { workspaceRoot } : {}) };
  });
}

export function text(value: unknown, max: number, label: string, allowEmpty = false) {
  if (typeof value !== 'string' || value.length > max || (!allowEmpty && !value.trim())) throw new ProtocolError(400, `${label}无效`);
  return value;
}

export interface CreateInput { id: string; origin: Side; mode: Mode; cwd: string; title: string; parentId?: string; events: SharedEvent[]; attachments: FileBody[] }

export function parseCreate(value: unknown, origin: Side): CreateInput {
  const data = object(value);
  if (!validId(data.id) || (data.cwd !== '.' && !portablePath(data.cwd)) || (data.parentId !== undefined && !validId(data.parentId))) {
    throw new ProtocolError(400, '对话编号、目录或来源无效');
  }
  return { id: data.id, origin, mode: mode(data.mode), cwd: data.cwd as string, title: text(data.title ?? '', 200, '标题', true),
    ...(data.parentId ? { parentId: data.parentId as string } : {}), events: sharedEvents(data.events), attachments: files(data.attachments ?? []) };
}

export interface AppendInput { base: number; events: SharedEvent[]; attachments: FileBody[]; title?: string }

export function parseAppend(value: unknown): AppendInput {
  const data = object(value);
  if (!Number.isSafeInteger(data.base) || (data.base as number) < 0) throw new ProtocolError(400, '历史基准无效');
  const events = sharedEvents(data.events);
  if (!events.length) throw new ProtocolError(400, '没有要追加的事件');
  return { base: data.base as number, events, attachments: files(data.attachments ?? []),
    ...(data.title !== undefined ? { title: text(data.title, 200, '标题', true) } : {}) };
}
