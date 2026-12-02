import {parseChange,modelChoice,type ModelChoice,type ComposerChange} from './composer.js';
import { permissionChoice, type PermissionChoice } from './permission.js';
import { questionAnswers, type QuestionAnswer } from './questions.js';
import type { WebActor } from '../platform/mac-execution.js';
import { portableName } from '../sync/paths.js';
import { MAC_OFFLINE, REMOTE_INPUT_LIMIT } from '../routes.js';
import { randomUUID } from 'node:crypto';
import { portablePath, ProtocolError, validId } from '../handoff/protocol.js';

export { MAC_OFFLINE };
export type ControlCommand = (
  | { op: 'list' }
  | {op:'composer'|'shared-composer';session:string;change:ComposerChange}
  | {op:'composer-options'|'shared-options';session:string;catalog:'models'|'permission-presets'}
  | { op:'shared-model'; session:string; choice:ModelChoice }
  | { op:'shared-permission'; session:string; choice:PermissionChoice }
  | { op: 'app-catalog' | 'app-events' | 'app-messages' | 'app-trace'; session:string; cursor:number; limit:number }
  | { op: 'shared-compact' | 'shared-stop' | 'stop' | 'app-live'; session: string }
  | { op: 'upload' | 'shared-upload'; session:string; name:string; data:string }
  | { op:'attachment'; session:string; seq:number; index:number }
  | { op: 'shared-answer'|'answer'; session: string; card: string; answers: QuestionAnswer[] }
  | { op: 'read'; session: string; before?: number }
  | { op: 'decision' | 'shared-decision'; session: string; approval: string; allow: boolean }
  | { op: 'send' | 'shared-send'; session: string; key: string; text: string; files?:string[] }) & {epoch?:string};

export function controlCommand(value: unknown): ControlCommand {
  const command = parseCommand(value);
  const epoch = (value as {epoch?:unknown}).epoch;
  if (epoch === undefined) return command;
  if (typeof epoch !== 'string' || !/^[a-f0-9-]{36}$/.test(epoch)) throw new ProtocolError(400,'Mac 来源标识无效');
  return {...command,epoch};
}

function parseCommand(value: unknown): ControlCommand {
  if (!value || typeof value !== 'object') throw new ProtocolError(400, '无效的远控请求');
  const input = value as Record<string, unknown>;
  if (input?.op === 'list') return { op: 'list' };
  if (!validId(input?.session)) throw new ProtocolError(400, '无效的对话');
  const session = input.session;
  if (input.op==='app-catalog' || input.op==='app-events' || input.op==='app-messages' || input.op==='app-trace') {
    const cursor=input.cursor ?? 0, limit=input.limit ?? 50;
    if (typeof cursor!=='number' || !Number.isSafeInteger(cursor) || cursor<0 || typeof limit!=='number' ||
        !Number.isInteger(limit) || limit<1 || limit>100) throw new ProtocolError(400,'无效的本机游标或分页');
    return {op:input.op,session,cursor,limit};
  }
  if ((input.op==='composer-options' || input.op==='shared-options') && (input.catalog==='models' || input.catalog==='permission-presets'))
    return {op:input.op,session,catalog:input.catalog};
  if (input.op==='composer' || input.op==='shared-composer') {
    const change=parseChange((input.change ?? {}) as Record<string,unknown>);
    if (!change.model && !change.preset) throw new ProtocolError(400,'缺少设置');
    return {op:input.op,session,change};
  }
  if (input.op === 'shared-model') return {op:input.op,session,choice:modelChoice(input.choice)};
  if (input.op === 'shared-permission') return {op:input.op,session,choice:permissionChoice(input.choice)};
  if (input.op === 'shared-compact' || input.op === 'app-live' || input.op === 'shared-stop' || input.op === 'stop') return {op:input.op,session};
  if (input.op === 'attachment' && typeof input.seq === 'number' && Number.isSafeInteger(input.seq) && input.seq >= 0 &&
      typeof input.index === 'number' && Number.isSafeInteger(input.index) && input.index >= 0) {
    return {op:'attachment',session,seq:input.seq,index:input.index};
  }
  if ((input.op === 'upload' || input.op === 'shared-upload')) {
    if (typeof input.name !== 'string' || !portableName(input.name) || input.name.startsWith('.') ||
        Buffer.byteLength(input.name) > 255) throw new ProtocolError(400, '文件名无效');
    if (typeof input.data !== 'string' || input.data.length > Math.ceil(REMOTE_INPUT_LIMIT/3)*4 ||
        Buffer.byteLength(input.data,'base64') > REMOTE_INPUT_LIMIT ||
        Buffer.from(input.data,'base64').toString('base64') !== input.data) throw new ProtocolError(400, '文件无效或超过 8 MiB');
    return {op:input.op, session, name:input.name, data:input.data};
  }
  if ((input.op === 'shared-answer' || input.op === 'answer') && validId(input.card)) {
    return {op:input.op, session, card:input.card, answers:questionAnswers(input.answers)};
  }
  if (input.op === 'read') {
    if (input.before !== undefined && (typeof input.before !== 'number' || !Number.isSafeInteger(input.before) || input.before < 0)) throw new ProtocolError(400, '无效的历史位置');
    return { op: 'read', session, ...(typeof input.before === 'number' ? {before:input.before} : {}) };
  }
  if ((input.op === 'decision' || input.op === 'shared-decision') && validId(input.approval) && typeof input.allow === 'boolean') {
    return { op: input.op, session, approval: input.approval, allow: input.allow };
  }
  if ((input.op === 'send' || input.op === 'shared-send') && validId(input.key) &&
      typeof input.text === 'string' && input.text.trim() && input.text.length <= 8000) {
    const files=input.files;
    if (files!==undefined && (input.op!=='send' || !Array.isArray(files) || files.length>16 || !files.every(portablePath)))
      throw new ProtocolError(400,'无效的网盘文件引用');
    return {op:input.op,session,key:input.key,text:input.text,...(files?{files:files as string[]}:{})};
  }
  throw new ProtocolError(400, '远程请求无效，消息限 8000 字');
}

export function mutatesMac(command: ControlCommand) {
  return command.op!=='composer-options' && command.op!=='shared-options' && !command.op.startsWith('app-') && command.op !== 'list' && command.op !== 'read' && command.op !== 'attachment';
}

/** Account-local rendezvous. A command can only be taken once and expires with the waiting request. */
export class ControlBroker {
  private pending = new Map<string, { command: ControlCommand; actor?: WebActor; expires: number; claimed: boolean; finish(value?: unknown, error?: string, status?: number): void }>();
  private waiters = new Set<() => void>();
  private lastPoll = -Infinity;
  constructor(private readonly now = Date.now, private readonly timeout = 6500) {}
  online() { return this.now() - this.lastPoll < 8500; }
  request(command: ControlCommand, signal: AbortSignal, actor?: WebActor) {
    if (!this.online()) throw new ProtocolError(409, MAC_OFFLINE);
    if (this.pending.size >= 32) throw new ProtocolError(429, '本机远控请求过多');
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const cancel = () => finish(undefined, this.pending.get(id)?.claimed ? '本机尚未确认接收，请保留草稿后重试。' : MAC_OFFLINE);
      const finish = (value?: unknown, error?: string,status=409) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', cancel);
        this.pending.delete(id);
        if (error) reject(new ProtocolError(status, error)); else resolve(value);
      };
      const timer = setTimeout(cancel, this.timeout);
      this.pending.set(id, { command, actor, expires: this.now() + this.timeout, claimed: false, finish });
      signal.addEventListener('abort', cancel, { once: true });
      if (signal.aborted) cancel(); else for (const wake of this.waiters) wake();
    });
  }
  async poll(signal: AbortSignal, source?: string) {
    this.lastPoll = this.now();
    const take = () => {
      for (const [id, item] of this.pending) if (!item.claimed && item.expires > this.now() &&
          (!item.command.epoch || item.command.epoch === source)) {
        item.claimed = true;
        return { id, command: item.command, actor:item.actor, remainingMs: item.expires - this.now() };
      }
      return null;
    };
    const next = take();
    if (next) return next;
    await new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        signal.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, 3000);
      this.waiters.add(done);
      signal.addEventListener('abort', done, { once: true });
      if (signal.aborted) done();
    });
    return signal.aborted ? null : take();
  }
  claimed(id: string) {
    const active = this.pending.get(id);
    return active?.claimed && active.expires > this.now() ? active.actor : undefined;
  }

  reply(id: string, value: unknown, error?: string,status?:number) {
    const item = this.pending.get(id);
    if (item?.claimed) item.finish(value, error,status);
  }
  close() {
    for (const item of this.pending.values()) item.finish(undefined, MAC_OFFLINE);
    for (const wake of this.waiters) wake();
  }
}
