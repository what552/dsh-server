import {composerState, modelCatalog, permissionCatalog, setComposer,type ComposerState} from './composer.js';
import { MacReplay } from './mac-replay.js';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { REMOTE_INPUT_LIMIT } from '../routes.js';
import { uploadedPaths, attachmentCaption } from '../sent-attachments.js';
import { basename, dirname, join } from 'node:path';
import { lstat, open, mkdtemp, readFile, realpath, rename, rmdir, unlink, writeFile } from 'node:fs/promises';
import { resolveReplicaAgent, type Harness } from '../handoff/harness.js';
import { digest, validId, ProtocolError, type SessionEvent } from '../handoff/protocol.js';
import { pathWithin } from '../handoff/workspace.js';
import type { PanelActions } from '../panel.js';
import { controlCommand, type ControlCommand } from './control-broker.js';
import {mirrorQuestion,type PendingQuestions,type QuestionCard} from './questions.js';
import {mobileMessage} from './mobile-message.js';
import { textOf,turnActivity } from './activity.js';

type Grants = { enabled: boolean; folders: string[]; sessions: string[] };
export async function saveRemoteUpload(cwd: string, command: ControlCommand, signal: AbortSignal, check: () => void | Promise<void>) {
  const file = controlCommand(command);
  if (file.op !== 'upload' && file.op !== 'shared-upload') throw new Error('文件无效');
  const directory = await mkdtemp(join(cwd, '上传-'));
  const temporary = join(directory,'.partial');
  try {
    const path = join(directory,file.name);
    await writeFile(temporary,Buffer.from(file.data,'base64'),{flag:'wx',mode:0o600,signal});
    await check(); signal.throwIfAborted();
    await rename(temporary,path);
    return {path};
  } catch (error) {
    await unlink(temporary).catch(() => {});
    await rmdir(directory).catch(() => {});
    throw error;
  }
}

export type RemoteRow = { id: string; title: string; project: string };
export type RemoteView = {
  questions?:QuestionCard[]; earlier?: number; rows: { seq: number; role: string; text: string; files?:string[] }[]; running: boolean; draft: string;
  approvals: { id: string; tool: string; reason: string }[];
};

export async function macControl(ctx: Harness, root: string, state: string, identity: string, actions: PanelActions,
  eventsOf: (id: string) => Promise<readonly SessionEvent[]>, titleOf: (events: readonly SessionEvent[]) => string,
  signal: AbortSignal, audit?: (target:string, enabled:boolean) => Promise<unknown>) {
  const file = join(state, 'control-' + digest(identity).slice(0, 32) + '.json');
  let grants: Grants = { enabled: false, folders: [], sessions: [] };
  try {
    const saved = JSON.parse(await readFile(file, 'utf8'));
    if (typeof saved.enabled !== 'boolean' || ![saved.sessions, saved.folders].every(v => Array.isArray(v) && v.every(x => typeof x === 'string'))) throw new Error('远控设置损坏');
    grants = saved;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  const outside = (path: string) => {
    try { pathWithin(root, path); return false; } catch { return true; }
  };
  const folders = () => (ctx.get?.('workspaceRegistry')?.list() ?? []).filter((w: {path: string}) => outside(w.path));
  const allowed = (id: string, cwd: string) => grants.enabled && outside(cwd) && (grants.sessions.includes(id) || grants.folders.includes(cwd));
  const archived = (id: string) => ctx.get?.('workspaceRegistry')?.archivedSessionIds?.includes(id) === true;
  const cwdOf = async (id: string) => {
    const live = ctx.sessions.get(id);
    const header = live?.header ?? (await ctx.sessionPersistence.stat(id) as {header?: {cwd?: string}} | undefined)?.header;
    return header?.cwd ? await realpath(header.cwd) : '';
  };
  const replay = new MacReplay(file+'.sqlite');
  const readable = async (id:string) => {
    const cwd=await cwdOf(id).catch(()=>undefined);
    return Boolean(cwd && !archived(id) && allowed(id,cwd));
  };
  let saving = Promise.resolve();
  const approvals = new Map<string, { session: string; cwd: string; tool: string; reason: string; createdAt:number; resolve(answer: string): void }>();
  actions['mac-permissions'] = async ({ id }) => ({
    enabled: grants.enabled, folders: folders().map((w: {path: string; title: string}) => ({ path: w.path, title: w.title, selected: grants.folders.includes(w.path) })),
    selected: validId(id) && grants.sessions.includes(id),
    folderGranted: validId(id) && grants.folders.includes(await cwdOf(id)),
  });
  actions['mac-grant'] = async ({ kind, key, enabled }) => {
    if (typeof enabled !== 'boolean') throw new Error('无效的设置');
    const change = saving.then(async () => {
      const next = { ...grants };
      if (kind === 'enabled') next.enabled = enabled;
      else if (kind === 'folder' || kind === 'session') {
        if (typeof key !== 'string') throw new Error('请选择一个工作区或对话');
        const list = kind === 'folder' ? 'folders' : 'sessions';
        if (enabled && (kind === 'folder' ? !folders().some((w: {path: string}) => w.path === key) :
          !validId(key) || !await cwdOf(key).then(cwd => cwd && outside(cwd)))) throw new Error('请选择共享目录外的本机对话或工作区');
        next[list] = [...new Set(next[list].filter(item => item !== key).concat(enabled ? [key] : []))];
      } else throw new Error('无效的设置');
      await writeFile(file + '.tmp', JSON.stringify(next), { mode: 0o600 });
      await rename(file + '.tmp', file);
      grants = next;
      await audit?.(kind === 'session' ? String(key) : String(kind),enabled).catch(() => {});
      for (const ask of approvals.values()) if (!allowed(ask.session, ask.cwd)) ask.resolve('cancelled');
    });
    saving = change.catch(() => {});
    await change;
    return { ok: true };
  };
  const drafts = new Map<string, string>();
  const pendingQuestions=new Map<string,PendingQuestions>();
  const offQuestions=ctx.on?.('user-questions/request',async (request,next)=>{
    const session=request.agent?.session;
    if (!session?.header.cwd || !allowed(session.id,session.header.cwd) || archived(session.id)) return next();
    const pending=pendingQuestions.get(session.id) ?? new Map();
    pendingQuestions.set(session.id,pending);
    try {
      return await mirrorQuestion(request,next,signal,pending,(card,open)=>{
        const anchor=session.snapshotEvents().at(-1)?.seq ?? -1;
        replay.record(session.id,open?'question.open':'question.closed',{card,side:'local'},anchor);
        if (open) replay.record(session.id,'push.question',{id:card.id,side:'local'},anchor);
      });
    } finally { if (!pending.size) pendingQuestions.delete(session.id); }
  },true);
  const offStream = ctx.on?.('agent/assistant-stream', ({ frame }) => {
    const session = ctx.agents.currentInitiator()?.session;
    if (!session?.header.cwd || !allowed(session.id, session.header.cwd)) return;
    if (frame.type === 'start') drafts.delete(session.id);
    if (frame.chunk?.type === 'text-delta' && frame.chunk.text) {
      replay.record(session.id,'text.delta',{itemId:'draft',replace:!drafts.has(session.id),text:frame.chunk.text});
      drafts.set(session.id, ((drafts.get(session.id) ?? '') + frame.chunk.text).slice(-8000));
    }
  });
  const offEvent = ctx.on?.('session/event', (session, event) => {
    if (session.header.cwd && allowed(session.id,session.header.cwd) && !archived(session.id)) {
      replay.event(session.id,event);
      if (['permission/preset','model/selection','command/done'].includes(event.type)) {
        const state=composerState(ctx,session.id,session.snapshotEvents());
        replay.record(session.id,'status',{permission:{preset:state.preset,pending:false},model:state.model},event.seq);
      }
    }
    if (event.type === 'assistant/message' || event.type === 'turn/end') drafts.delete(session.id);
  });
  const offApproval = ctx.on?.('approval/request', async (request, next) => {
    const session = request.agent?.session;
    const cwd = session?.header.cwd;
    if (!cwd || !allowed(session.id, cwd)) return next();
    const id = randomUUID();
    const { promise, resolve } = Promise.withResolvers<string>();
    const createdAt=Date.now(), reason=typeof request.reason==='string' ? request.reason : '';
    approvals.set(id, {session:session.id,cwd,tool:request.toolName,reason,resolve,createdAt});
    replay.record(session.id,'approval.open',{id,side:'local',toolName:request.toolName,reason,time:createdAt},session.snapshotEvents().at(-1)?.seq ?? -1);
    replay.record(session.id,'push.approval',{id});
    const done = new AbortController();
    const prior = request.signal;
    const lifetime = AbortSignal.any([signal, prior ?? signal, done.signal]);
    const cancel = () => resolve('cancelled');
    lifetime.addEventListener('abort', cancel, { once: true });
    if (lifetime.aborted) cancel();
    request.signal = lifetime;
    try {
      const local = Promise.resolve(next()).then(result => result === 'unavailable' ? promise : result);
      const outcome=await Promise.race([promise, local]);
      if (!signal.aborted) replay.record(session.id,'approval.closed',{id,outcome,time:Date.now()},session.snapshotEvents().at(-1)?.seq ?? -1);
      return outcome;
    } finally {
      approvals.delete(id); done.abort(); request.signal = prior;
      lifetime.removeEventListener('abort', cancel);
    }
  }, true);
  signal.addEventListener('abort', () => { offQuestions?.(); offStream?.(); offEvent?.(); offApproval?.(); replay.close(); }, { once: true });
  const indexed = new Map<string,{revision?:string; updatedAt:number;state:ComposerState}>();
  const titles = new Map<string, { revision?: string; title: string }>();
  let indexedGrants:Grants|undefined;
  async function catalog(mobile:boolean) {
    const scanned=grants;
    const sessions: (RemoteRow & {cwd:string;updatedAt?:number;running?:string|null;pendingApproval?:boolean;waitingForAnswer?:boolean;permission?:{preset?:string;pending:boolean};model?:ComposerState['model']})[] = [];
    if (grants.enabled) for (const item of await ctx.sessionPersistence.list()) {
      const { id } = item.header;
      const cwd = item.header.cwd && await realpath(item.header.cwd).catch(() => undefined);
      if (!cwd || archived(id) || !allowed(id, cwd)) continue;
      const revision = (item as {revision?: string}).revision;
      let cached = titles.get(id);
      if (!cached || cached.revision !== revision) {
        cached = { revision, title: titleOf(await eventsOf(id).catch(() => [])) || id };
        titles.set(id, cached);
      }
      const row={id,title:cached.title,project:basename(cwd),cwd};
      if (mobile) {
        let meta=indexed.get(id);
        if (!meta || !revision || meta.revision!==revision) {
          const events=await eventsOf(id);
          replay.index(id,events);
          meta={revision,updatedAt:events.at(-1)?.time ?? 0,state:composerState(ctx,id,events)};
          indexed.set(id,meta);
        }
        sessions.push({...row,waitingForAnswer:Boolean(pendingQuestions.get(id)?.size),permission:{preset:meta.state.preset,pending:false},model:meta.state.model,updatedAt:meta.updatedAt,running:ctx.agents.get(id)?.status==='running'?'local':null,
          pendingApproval:[...approvals.values()].some(a=>a.session===id)});
      } else sessions.push(row);
    }
    const visible=sessions.filter(row=>!archived(row.id) && allowed(row.id,row.cwd)).map(({cwd,...row})=>row);
    if (!mobile) return {enabled:grants.enabled,sessions:visible};
    indexedGrants=scanned;
    const ids=new Set(visible.map(row=>row.id));
    return {epoch:replay.epoch,eventId:replay.head(),sessions:visible,approvals:[...approvals].filter(([,a])=>ids.has(a.session))
      .map(([id,a])=>({id,conversationId:a.session,side:'local',toolName:a.tool,reason:a.reason,createdAt:a.createdAt}))};
  }
  async function execute(cmd: ControlCommand, deadline = signal, admission: () => void | Promise<void> = () => {}) {
    if (cmd.epoch && cmd.epoch!==replay.epoch) throw new Error('本机来源已更换，请刷新设备和对话列表');
    if (cmd.op === 'app-events') {
      if (indexedGrants!==grants) await catalog(true);
      if (cmd.cursor>replay.head()) throw new Error('本机回放游标已失效，请刷新');
      const batch=await replay.page(undefined,false,cmd.cursor,cmd.limit,eventsOf,readable);
      return {...batch,epoch:replay.epoch};
    }
    if (cmd.op === 'app-messages' || cmd.op === 'app-trace') {
      if (!await readable(cmd.session)) throw new Error('对话未获本机授权');
      replay.index(cmd.session,await eventsOf(cmd.session));
      const page=await replay.page(cmd.session,cmd.op==='app-trace',cmd.cursor,cmd.limit,eventsOf,readable);
      if (!await readable(cmd.session)) throw new Error('对话未获本机授权');
      return {items:page.items.map(item=>({cursor:item.id,type:item.type,...item.data})),nextBefore:page.nextBefore};
    }
    if (cmd.op==='list' || cmd.op==='app-catalog') return catalog(cmd.op==='app-catalog');
    const id = cmd.session;
    const cwd = await cwdOf(id);
    const check = async () => {
      if (!cwd || !allowed(id, cwd)) throw new Error('这段对话未开放远程控制');
      await admission();
      if (archived(id)) throw new Error('这段对话已在 Mac 上归档，恢复对话后才能继续。');
    };
    await check(); deadline.throwIfAborted();
    if (cmd.op==='app-live') {
      const eventId=replay.head();
      const events=await eventsOf(id);
      await check();
      const running=ctx.agents.get(id)?.status==='running'?'local':null;
      const start=events.findLastIndex(e=>e.type==='turn/start');
      const prompt=events.findLast(e=>e.type==='user/message' && mobileMessage(e.seq,e).source==='user');
      const text=drafts.get(id) ?? '';
      return {eventId,running,prompt:running && prompt?textOf(prompt):'',text:running?text:'',
        items:running?turnActivity(0,'running',events.slice(Math.max(start,0)),text).items:[],
        questions:[...(pendingQuestions.get(id)?.values() ?? [])].map(item=>item.card)};
    }
    if (cmd.op==='answer') {
      const pending=pendingQuestions.get(id)?.get(cmd.card);
      if (!pending) throw new ProtocolError(409,'这次提问已结束');
      pending.answer(cmd.answers);
      return {ok:true};
    }
    if (cmd.op==='composer-options') return cmd.catalog==='models'?modelCatalog(ctx):permissionCatalog(ctx);
    if (cmd.op==='composer') return setComposer(ctx,await resolveReplicaAgent(ctx,id),cmd.change,deadline,check);
    if (cmd.op === 'stop') {
      ctx.agents.get(id)?.cancel({kind:'user'},{keepInbox:true});
      return {ok:true};
    }
    if (cmd.op === 'upload') return saveRemoteUpload(cwd!,cmd,deadline,check);
    if (cmd.op === 'decision') {
      const ask = approvals.get(cmd.approval!);
      if (!ask || ask.session !== id) throw new Error('此审批已结束');
      ask.resolve(cmd.allow ? 'allowed-once' : 'rejected');
      return { ok: true };
    }
    if (cmd.op === 'send') {
      const agent = await resolveReplicaAgent(ctx, id);
      await check(); deadline.throwIfAborted();
      const refs=[];
      for (const path of cmd.files ?? []) {
        const target=join(root,path);
        if (await realpath(target).catch(()=>undefined)!==target || !(await lstat(target)).isFile())
          throw new Error('网盘文件尚未同步到 Mac，或文件已移动');
        refs.push(target);
      }
      await check(); deadline.throwIfAborted();
      acceptPrompt(agent,refs.length ? {...cmd,text:[cmd.text,...refs].join('\n')} : cmd);
      return { ok: true };
    }
    if (cmd.op !== 'read' && cmd.op !== 'attachment') throw new Error('无效的远控操作');
    const events = await eventsOf(id);
    await check();
    function filesOf(event: SessionEvent | undefined, text:string) {
      const data = event?.data as {id?:string;source?:{kind?:string}} | undefined;
      return event?.type === 'user/message' && data?.source?.kind === 'user' && data.id?.startsWith('mac-control-')
        ? uploadedPaths(text).filter(file => dirname(dirname(file.path)) === cwd) : [];
    }
    if (cmd.op === 'attachment') {
      const event = events.find(item => item.seq === cmd.seq);
      const file = filesOf(event,textOf(event))[cmd.index];
      if (!file) throw new Error('这条消息没有此附件');
      const expected = await lstat(file.path).catch(() => undefined);
      if (!expected?.isFile() || await realpath(file.path).catch(() => '') !== file.path) throw new Error('附件已移动或不可读取');
      const handle = await open(file.path,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await handle.stat();
        if (info.ino !== expected.ino || info.dev !== expected.dev) throw new Error('附件已变化，请重试');
        if (!info.isFile() || info.nlink !== 1 || info.size > REMOTE_INPUT_LIMIT) throw new Error('附件不可读取或超过大小限制');
        const data = Buffer.alloc(info.size);
        for (let offset=0; offset<data.length;) {
          deadline.throwIfAborted();
          const {bytesRead} = await handle.read(data,offset,data.length-offset,offset);
          if (!bytesRead) throw new Error('附件已变化，请重试');
          offset += bytesRead;
        }
        await check(); deadline.throwIfAborted();
        return {name:file.name, data:data.toString('base64')};
      } finally { await handle.close(); }
    }
    const rows: RemoteView['rows'] = [];
    for (let index = events.length - 1; index >= 0 && rows.length <= 100; index--) {
      const event = events[index];
      if (cmd.before !== undefined && event.seq >= cmd.before) continue;
      if (event.type === 'assistant/message' || event.type === 'user/message') {
        if (event.type === 'user/message' && (event.data as any)?.source?.kind !== 'user') continue;
        const text = textOf(event);
        const files = filesOf(event,text);
        if (text) rows.push({seq:event.seq, role:event.type === 'user/message' ? 'user' : 'assistant',
          text:(files.length ? attachmentCaption(text,files) : text).slice(0,16000),
          ...(files.length ? {files:files.map(file => file.name)} : {})});
      } else if (event.type === 'tool/call') rows.push({ seq: event.seq, role: 'tool', text: String((event.data as any)?.name ?? '工具') });
    }
    const visible = rows.slice(0,100).reverse();
    return { questions:[...(pendingQuestions.get(id)?.values() ?? [])].map(q=>q.card), rows: visible, ...(rows.length > 100 ? {earlier:visible[0].seq} : {}), running: ctx.agents.get(id)?.status === 'running', draft: drafts.get(id) ?? '',
      approvals: [...approvals].filter(([, item]) => item.session === id).map(([id, item]) => ({ id, tool: item.tool, reason: item.reason })) };
  }
  return Object.assign(execute,{source:replay.epoch});
}

// Keep the acknowledgement tied to the local Agent accepting this exact request.
const admitted = new WeakMap<object, Set<string>>();
export function acceptPrompt(agent: Awaited<ReturnType<typeof resolveReplicaAgent>>, cmd: Extract<ControlCommand, { key: string }>) {
  const id = 'mac-control-' + cmd.key;
  const known = admitted.get(agent) ?? new Set<string>();
  if (known.has(id) || agent.session.snapshotEvents().some(event => {
    const data = event.data as {id?:string; inserted?:{id:string}[]};
    return event.type === 'user/message' && data?.id === id ||
      event.type === 'agent/inbox/spliced' && data?.inserted?.some(message => message.id === id);
  })) return;
  agent.followup({ id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: cmd.text }] });
  known.add(id);
  if (known.size > 1024) known.delete(known.values().next().value!);
  admitted.set(agent, known);
}
