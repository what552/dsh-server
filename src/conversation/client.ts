import type {ModelChoice} from './composer.js';
import type { WebActor } from '../platform/mac-execution.js';
import { MAX_HANDOFF_BYTES, ProtocolError, type FileBody } from '../handoff/protocol.js';
import type { ControlCommand } from './control-broker.js';
import type { ArchiveState, Approval, ConversationMeta, FeedItem, Mode, Presence, Progress, QueuedMessage, Side, SharedEvent } from './protocol.js';

/** A request that could not reach the service at all, as opposed to one it refused. */
export class OfflineError extends Error {}

export class SyncClient {
  private readonly endpoint: string;

  constructor(server: string, private readonly token: string, private readonly deviceToken?: string) {
    const url = new URL(server);
    const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback)) || url.username || url.password || url.search || url.hash) {
      throw new Error('移交服务需要 HTTPS 或本机调试地址');
    }
    this.endpoint = url.href.replace(/\/$/, '');
  }

  private async request<T>(path: string, signal: AbortSignal, data?: unknown): Promise<T> {
    const body = data === undefined ? undefined : JSON.stringify(data);
    if (body && Buffer.byteLength(body) > MAX_HANDOFF_BYTES) throw new ProtocolError(413, '同步内容超出大小限制');
    let response: Response;
    try {
      response = await fetch(`${this.endpoint}${path}`, {
        method: data === undefined ? 'GET' : 'POST', body,
        headers: { Authorization: `Bearer ${this.token}`, ...(this.deviceToken ? { 'x-harness-device': this.deviceToken } : {}),
          ...(body ? { 'Content-Type': 'application/json' } : {}) },
        redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
      });
    } catch (error) {
      if (signal.aborted) throw error;
      throw new OfflineError('连不上移交服务');
    }
    if (!response.ok) {
      const detail = await response.json().catch(() => undefined) as { error?: unknown } | undefined;
      throw new ProtocolError(response.status, typeof detail?.error === 'string' ? detail.error : `移交服务返回 ${response.status}`);
    }
    return response.json() as Promise<T>;
  }

  private path(id: string, action = '') { return `/v1/conversations/${encodeURIComponent(id)}${action ? `/${action}` : ''}`; }

  archives(signal: AbortSignal) { return this.request<Record<string, ArchiveState>>('/v1/archives', signal); }
  archive(id: string, archived: boolean, base: number, signal: AbortSignal) {
    return this.request<ArchiveState>(this.path(id, 'archive'), signal, { archived, base });
  }
  auditGrant(target:string,enabled:boolean,signal:AbortSignal) {
    return this.request('/v1/audit/mac-grant',signal,{target,enabled});
  }
  projects(signal: AbortSignal, path?: string) { return this.request<string[]>('/v1/projects', signal, path === undefined ? undefined : { path }); }
  control<T>(command: ControlCommand, signal: AbortSignal, webRequest?: string) { return this.request<T>('/v1/control/request', signal, {...command, webRequest}); }
  pollControl(signal: AbortSignal, source?: string) { return this.request<{ id: string; command: ControlCommand; actor?: WebActor; remainingMs: number } | null>('/v1/control/poll', signal, {guardVersion:1,source}); }
  preflightControl(webRequest:unknown,signal:AbortSignal) {
    return this.request('/v1/control/preflight',signal,{webRequest});
  }
  admitControl(id: string, signal: AbortSignal) { return this.request('/v1/control/admit',signal,{id}); }
  replyControl(id: string, value: unknown, error: string | undefined, signal: AbortSignal,status?:number) {
    return this.request('/v1/control/reply', signal, { id, value, error,status });
  }
  presence(signal: AbortSignal) { return this.request<Presence>('/v1/presence', signal); }
  feed(after: number, wait: boolean, signal: AbortSignal) { return this.request<FeedItem[]>(`/v1/feed?after=${after}${wait ? '&wait=1' : ''}`, signal); }
  list(signal: AbortSignal) { return this.request<ConversationMeta[]>('/v1/conversations', signal); }
  get(id: string, signal: AbortSignal) { return this.request<ConversationMeta>(this.path(id), signal); }
  history(id: string, from: number, signal: AbortSignal) {
    return this.request<{ meta: ConversationMeta; from: number; events: SharedEvent[]; attachments: FileBody[] }>(`${this.path(id, 'events')}?from=${from}`, signal);
  }
  create(input: { id: string; mode: Mode; cwd: string; title: string; parentId?: string; events: SharedEvent[]; attachments: FileBody[] }, signal: AbortSignal) {
    return this.request<ConversationMeta>('/v1/conversations', signal, input);
  }
  append(id: string, input: { base: number; events: SharedEvent[]; attachments: FileBody[]; title?: string }, signal: AbortSignal) {
    return this.request<ConversationMeta>(this.path(id, 'events'), signal, input);
  }
  composer(id:string,state:object,signal:AbortSignal) { return this.request(this.path(id,'composer'),signal,state); }
  setModelChoice(id:string,choice:ModelChoice,signal:AbortSignal) { return this.request<ModelChoice>(this.path(id,'model-choice'),signal,choice); }
  setPermission(id: string, choice: import('./permission.js').PermissionChoice, signal:AbortSignal) {
    return this.request<import('./permission.js').PermissionChoice>(this.path(id,'permission'),signal,choice);
  }
  setMode(id: string, mode: Mode, signal: AbortSignal) { return this.request<ConversationMeta>(this.path(id, 'mode'), signal, { mode }); }
  lock(id: string, turn: number, prompt: string, signal: AbortSignal, source?: {webRequest?: string; messageId?: string; macActor?: WebActor}) { return this.request<ConversationMeta>(this.path(id, 'lock'), signal, { turn, prompt, ...source }); }
  heartbeat(id: string, turn: number, signal: AbortSignal) { return this.request<ConversationMeta>(this.path(id, 'heartbeat'), signal, { turn }); }
  release(id: string, handover: boolean, signal: AbortSignal, turn?:number) { return this.request<ConversationMeta>(this.path(id, 'release'), signal, { handover,turn }); }
  delegate(id: string, turn: number, target: Side, task: string, signal: AbortSignal) {
    return this.request<ConversationMeta>(this.path(id,'delegate'),signal,{turn,target,task});
  }
  prepareHandover(id: string, turn: number, signal: AbortSignal) { return this.request<ConversationMeta>(this.path(id, 'handover'), signal, { turn }); }
  takeoverAccess(id: string, signal: AbortSignal) {
    return this.request<{allowed:boolean; actor?:WebActor}>(this.path(id,'takeover-access'),signal);
  }
  takeover(id: string, turn: number, signal: AbortSignal, localConfirm = false) {
    return this.request<{ meta: ConversationMeta; prompt: string; task?:string; handover: boolean }>(this.path(id, 'takeover'), signal, { turn, localConfirm });
  }
  send(id: string, messageId: string, text: string, signal: AbortSignal) {
    return this.request<{ ok: true; queued?: true }>(this.path(id, 'messages'), signal, { id: messageId, text });
  }
  claimMessage(signal: AbortSignal) { return this.request<QueuedMessage | null>('/v1/messages/claim', signal, {}); }
  progress(id: string, signal: AbortSignal) { return this.request<Progress | null>(this.path(id, 'progress'), signal); }
  report(id: string, progress: Omit<Progress, 'conversationId' | 'side' | 'updatedAt'> | { clear: true }, signal: AbortSignal) {
    return this.request<{ ok: true }>(this.path(id, 'progress'), signal, progress);
  }
  requestApproval(approval: { id: string; conversationId: string; toolName: string; reason?: string }, signal: AbortSignal) {
    return this.request<Approval>('/v1/approvals', signal, approval);
  }
  approval(id: string, signal: AbortSignal) { return this.request<Approval>(`/v1/approvals/${encodeURIComponent(id)}`, signal); }
  openApprovals(conversationId: string, signal: AbortSignal) { return this.request<Approval[]>(this.path(conversationId, 'approvals'), signal); }
  decide(id: string, outcome: 'allowed-once' | 'rejected', signal: AbortSignal) {
    return this.request<Approval>(`/v1/approvals/${encodeURIComponent(id)}/decide`, signal, { outcome });
  }
  pushSkills(files: FileBody[], signal: AbortSignal) { return this.request<{ version: string }>('/v1/skills', signal, { files }); }
  skills(version: string, signal: AbortSignal) {
    return this.request<{ version: string; files?: FileBody[] } | null>(`/v1/skills?version=${encodeURIComponent(version)}`, signal);
  }
}
