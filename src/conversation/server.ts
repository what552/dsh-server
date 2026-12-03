import {modelChoice} from './composer.js';
import { MemoryStateBus, type BrokerStore, type StateBus } from '../platform/adapters.js';
import { createHash, timingSafeEqual } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { MAX_HANDOFF_BYTES, parseSkillSnapshot, ProtocolError, validId } from '../handoff/protocol.js';
import { permissionChoice } from './permission.js';
import { mode, ONLINE_MS, parseActivity, parseAppend, parseCreate, text, type Side } from './protocol.js';
import type { WebActor } from '../platform/mac-execution.js';
import { MAC_REVERIFY } from '../routes.js';
import { ControlBroker, controlCommand, mutatesMac } from './control-broker.js';
import { ignoredPath, portableName } from '../sync/paths.js';
import { portablePath } from '../handoff/protocol.js';
import { ConversationStore } from './store.js';
import { HandoffStore } from '../handoff/store.js';
export { HandoffStore } from '../handoff/store.js';
export { ConversationStore } from './store.js';

export interface ServerOptions {
  spaceId: string; localToken: string; workerToken: string; database: string; lockMs?: number;
  wakeCloud?: () => void;
  stores?: BrokerStore;
  stateBus?: StateBus;
  macAccess?: {
    consume(handle: unknown, required: boolean, reserve?:boolean): WebActor | undefined;
    check(actor: WebActor, extend?: boolean): boolean;
    auditGrant?(target:string,enabled:boolean,ip:string):void;
    retain?(actor: WebActor, cancel: () => void): () => void;
    audit(op: string, conversation: string, actor: WebActor, result: string): void;
  };
}

function hash(value: string) { return createHash('sha256').update(value).digest(); }

function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

async function body(request: IncomingMessage) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') throw new ProtocolError(415, '需要 JSON 请求');
  if (Number(request.headers['content-length']) > MAX_HANDOFF_BYTES) {
    throw new ProtocolError(413, '移交请求过大');
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_HANDOFF_BYTES) throw new ProtocolError(413, '移交请求过大');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw new ProtocolError(400, 'JSON 无效'); }
}

export function createHandoffRouter(options: ServerOptions | (Omit<ServerOptions,'workerToken'> & {workerDigest: () => string | undefined})) {
  if (!validId(options.spaceId) || !/^[\w.-]{32,200}$/.test(options.localToken) ||
      ('workerToken' in options && (!/^[\w.-]{32,200}$/.test(options.workerToken) || options.localToken === options.workerToken))) {
    throw new Error('需要有效的网盘空间标识，以及独立的本地和云端凭证');
  }
  const local = hash(`Bearer ${options.localToken}`);
  const standaloneWorker = 'workerToken' in options ? hash(`Bearer ${options.workerToken}`) : undefined;
  const store = options.stores?.handoff ?? new HandoffStore(options.database);
  const stateBus = options.stateBus ?? new MemoryStateBus();
  const topic = options.spaceId + '/conversations';
  const conversations = options.stores?.conversations ?? new ConversationStore(options.database, Date.now, options.lockMs, stateBus, topic);
  // Requests waiting on the feed wake up as soon as anything changes.
  const control = new ControlBroker();
  const waiting = new Set<() => void>();
  const unsubscribe = stateBus.subscribe(topic, () => { for (const wake of [...waiting]) wake(); });

  async function route(request: IncomingMessage, response: ServerResponse) {
    const incoming = hash(request.headers.authorization ?? '');
    const worker = standaloneWorker ?? Buffer.from('workerDigest' in options ? options.workerDigest() ?? '' : '', 'hex');
    const role = timingSafeEqual(incoming, local) ? 'local' : worker.length === incoming.length && timingSafeEqual(incoming, worker) ? 'worker' : undefined;
    if (!role) throw new ProtocolError(401, '需要有效的移交凭证');
    store.seen(role);
    const side: Side = role === 'worker' ? 'cloud' : 'local';
    const other: Side = side === 'local' ? 'cloud' : 'local';
    const { pathname, searchParams } = new URL(request.url ?? '/', 'http://localhost');
    if (request.method === 'GET' && pathname === '/v1/health') return json(response, 200, { ok: true, spaceId: options.spaceId, role: side });
    if (pathname === '/v1/audit/mac-grant' && side === 'local' && request.method === 'POST') {
      const input = await body(request);
      if (typeof input?.enabled !== 'boolean' || !validId(input?.target)) throw new ProtocolError(400,'授权记录无效');
      options.macAccess?.auditGrant?.(input.target,input.enabled,request.socket.remoteAddress ?? '');
      return json(response,200,{ok:true});
    }
    if (pathname === '/v1/archives' && request.method === 'GET') return json(response, 200, conversations.archives());
    if (pathname === '/v1/projects') {
      if (request.method === 'GET') return json(response, 200, store.projects());
      if (request.method === 'POST') {
        const { path } = await body(request) ?? {};
        if (!portablePath(path) || ignoredPath(path) || !path.split('/').every(portableName)) throw new ProtocolError(400, '无效的子项目目录');
        return json(response, 200, store.addProject(path));
      }
    }
    if (pathname.startsWith('/v1/control/') && request.method === 'POST') {
      const data = await body(request);
      const lifetime = new AbortController();
      const closed = () => lifetime.abort();
      response.once('close', closed);
      try {
        if (pathname === '/v1/control/request' && side === 'cloud') {
          const cmd = controlCommand(data);
          const access = options.macAccess;
          // Reading the computer's conversations, messages or attachments also needs a ticket from a signed-in browser or App:
          // the workspace token alone, which an injected agent in the container holds, must not read the computer. The
          // ticket is reserved rather than spent, since one browser request may read several pages, and reads do not open
          // the computer's execution window. Only the model and preset catalogs stay readable without one.
          if (access && !mutatesMac(cmd) && cmd.op !== 'shared-options') access.consume(data?.webRequest,true,true);
          const actor = access && cmd.op !== 'list' && mutatesMac(cmd) ? access.consume(data?.webRequest,true) : undefined;
          if (actor && cmd.op !== 'list' && access) {
            if (!access.check(actor,true)) {
              access.audit(cmd.op,cmd.session,actor,'verification_required');
              throw new ProtocolError(428,MAC_REVERIFY);
            }
            const release = access.retain?.(actor,() => lifetime.abort());
            try {
              const value = await control.request(cmd,lifetime.signal,actor);
              access.audit(cmd.op,cmd.session,actor,'ok');
              return json(response,200,value);
            } catch (error) { access.audit(cmd.op,cmd.session,actor,'denied'); throw error; }
            finally { release?.(); }
          }
          return json(response, 200, await control.request(cmd, lifetime.signal));
        }
        if (pathname === '/v1/control/preflight' && side === 'cloud') {
          const actor = options.macAccess?.consume(data?.webRequest,true,true);
          if (actor && !options.macAccess?.check(actor)) throw new ProtocolError(428,MAC_REVERIFY);
          return json(response,200,{ok:true});
        }
        if (pathname === '/v1/control/admit' && side === 'local' && validId(data?.id)) {
          const actor = control.claimed(data.id);
          if (!actor || !options.macAccess?.check(actor)) throw new ProtocolError(401,'Web 登录或执行窗口已失效');
          return json(response,200,{ok:true});
        }
        if (pathname === '/v1/control/poll' && side === 'local') {
          // A paired old plugin can still synchronize while its newer execution guard is installed.
          if (options.macAccess && data?.guardVersion !== 1) {
            await delay(3000,undefined,{signal:lifetime.signal});
            return json(response,200,null);
          }
          return json(response,200,await control.poll(lifetime.signal, typeof data?.source === 'string' ? data.source : undefined));
        }
        if (pathname === '/v1/control/reply' && side === 'local' && validId(data?.id)) {
          control.reply(data.id, data.value, typeof data.error === 'string' ? data.error.slice(0, 400) : undefined,[400,403,409,428,503].includes(data.status) ? data.status : undefined);
          return json(response, 200, { ok: true });
        }
        throw new ProtocolError(403, '当前设备不能执行此操作');
      } finally { response.removeListener('close', closed); }
    }
    if (pathname === '/v1/skills') {
      if (request.method === 'GET') return json(response, 200, store.loadSkills(searchParams.get('version'), role === 'worker'));
      if (request.method === 'POST' && role === 'local') return json(response, 200, store.saveSkills(parseSkillSnapshot(await body(request))));
    }
    if (request.method === 'GET' && pathname === '/v1/presence') return json(response, 200, { ...store.presence(), macReady: control.online() });
    if (request.method === 'GET' && pathname === '/v1/feed') {
      const after = Number(searchParams.get('after') ?? 0);
      if (!Number.isSafeInteger(after) || after < 0) throw new ProtocolError(400, '事件流位置无效');
      let items = conversations.feed(after);
      if (!items.length && searchParams.get('wait') === '1') {
        // Long poll: answer as soon as something changes, or after 20 seconds with nothing.
        await new Promise<void>((resolve) => {
          const done = () => { waiting.delete(done); clearTimeout(timer); resolve(); };
          const timer = setTimeout(done, 20_000);
          waiting.add(done);
          request.once('close', done);
        });
        items = conversations.feed(after);
      }
      return json(response, 200, items);
    }
    if (pathname === '/v1/messages/claim' && request.method === 'POST') return json(response, 200, conversations.claimMessage(side, !(options.macAccess && side === 'local')));
    if (pathname === '/v1/conversations') {
      if (request.method === 'GET') return json(response, 200, conversations.list());
      if (request.method === 'POST') {
        const created = conversations.create(parseCreate(await body(request), side));
        if (side === 'local' && created.mode !== 'local') options.wakeCloud?.();
        return json(response, 200, created);
      }
    }
    const approval = /^\/v1\/approvals(?:\/([a-z0-9_-]{1,150}))?(?:\/(decide))?$/i.exec(pathname);
    if (approval) {
      const [, id, action] = approval;
      if (!id && request.method === 'POST') {
        const data = await body(request);
        if (!validId(data?.id) || !validId(data?.conversationId)) throw new ProtocolError(400, '审批请求无效');
        conversations.requestApproval({ id: data.id, conversationId: data.conversationId, side,
          toolName: text(data.toolName, 200, '工具名'), ...(data.reason ? { reason: text(data.reason, 2_000, '审批原因') } : {}) });
        return json(response, 200, conversations.approval(data.id));
      }
      if (id && !action && request.method === 'GET') return json(response, 200, conversations.approval(id));
      if (id && action && request.method === 'POST') {
        const data = await body(request);
        if (data?.outcome !== 'allowed-once' && data?.outcome !== 'rejected') throw new ProtocolError(400, '审批结果无效');
        if (options.macAccess && side === 'cloud' && conversations.approval(id).side === 'local') throw new ProtocolError(428,MAC_REVERIFY);
        return json(response, 200, conversations.decideApproval(id, data.outcome));
      }
    }
    const conversation = /^\/v1\/conversations\/([a-z0-9_-]{1,150})(?:\/(events|mode|title|archive|lock|heartbeat|release|handover|delegate|takeover|takeover-access|composer|model-choice|permission|messages|progress|approvals))?$/i.exec(pathname);
    if (conversation) {
      const [, id, action] = conversation;
      if (!action && request.method === 'GET') return json(response, 200, conversations.get(id));
      if (action === 'events' && request.method === 'GET') {
        const from = Number(searchParams.get('from') ?? 0);
        if (!Number.isSafeInteger(from) || from < 0) throw new ProtocolError(400, '历史位置无效');
        return json(response, 200, conversations.history(id, from));
      }
      if (action === 'takeover-access' && request.method === 'GET') {
        if (side !== 'local') throw new ProtocolError(403, '此操作仅限本机');
        if (!options.macAccess) return json(response,200,{allowed:true});
        const origin = conversations.turnOrigin(id);
        if (origin === 'mac') return json(response,200,{allowed:true});
        const actor = typeof origin === 'object' ? origin : undefined;
        return json(response,200,{allowed:Boolean(actor && options.macAccess.check(actor)),actor});
      }
      if (action === 'progress' && request.method === 'GET') return json(response, 200, conversations.progress(id));
      if (action === 'approvals' && request.method === 'GET') return json(response, 200, conversations.openApprovals(id));
      if (request.method === 'POST' && action) {
        const data = await body(request);
        switch (action) {
          case 'events': return json(response, 200, conversations.append(id, side, parseAppend(data)));
          case 'mode': {
            const current = conversations.setMode(id, mode(data?.mode));
            if (side === 'local' && current.mode !== 'local') options.wakeCloud?.();
            return json(response, 200, current);
          }
          case 'model-choice':
            if (side!=='local') throw new ProtocolError(403,'模型选择须由配对本机接收');
            return json(response,200,conversations.setModelChoice(id,modelChoice(data)));
          case 'composer': {
            if (!data || typeof data!=='object') throw new ProtocolError(400,'会话设置无效');
            conversations.setComposerState(id,side,data,data.choice ? permissionChoice(data.choice) : undefined);
            return json(response,200,{ok:true});
          }
          case 'permission': {
            if (side !== 'local') throw new ProtocolError(403,'权限选择须由配对本机接收');
            return json(response,200,conversations.setPermission(id,permissionChoice(data)));
          }
          case 'archive': {
            if (typeof data?.archived !== 'boolean' || !Number.isSafeInteger(data.base) || data.base < 0) throw new ProtocolError(400, '归档请求无效');
            return json(response, 200, conversations.setArchived(id, data.archived, data.base));
          }
          case 'title': return json(response, 200, conversations.setTitle(id, text(data?.title, 200, '标题')));
          case 'lock': {
            const prompt = text(data?.prompt ?? '',8_000,'问题',true);
            let origin: WebActor | 'mac' | 'unknown' = side === 'local' ? 'mac' : 'unknown';
            if (side === 'local' && options.macAccess && /^[a-f0-9]{64}$/.test(data?.macActor?.session ?? '') &&
                typeof data.macActor.ip === 'string' && data.macActor.ip.length <= 64 && validId(data.macActor.requestId)) {
              origin = {session:data.macActor.session,ip:data.macActor.ip,requestId:data.macActor.requestId,...(data.macActor.device==='app' ? {device:'app' as const} : {})};
            }
            if (side === 'cloud' && options.macAccess) {
              origin = options.macAccess.consume(data?.webRequest,false) ??
                (validId(data?.messageId) && conversations.macOriginatedMessage(id,data.messageId,prompt) ? 'mac' : 'unknown');
            }
            return json(response,200,conversations.lock(id,side,turnOf(data),prompt,origin));
          }
          case 'heartbeat': return json(response, 200, conversations.heartbeat(id, side, turnOf(data)));
          case 'release': return json(response, 200, conversations.release(id, side, data?.handover === true, data?.turn === undefined ? undefined : turnOf(data)));
          case 'delegate': {
            if (data?.target !== other) throw new ProtocolError(400,'请选择另一端接手');
            const task = text(data?.task, 4000, '接力任务');
            const current = conversations.delegate(id,side,turnOf(data),other,task);
            if (other === 'cloud') options.wakeCloud?.();
            return json(response,200,current);
          }
          case 'handover': return json(response, 200, conversations.prepareHandover(id, side, turnOf(data)));
          case 'takeover': {
            if (side !== 'local' || !options.macAccess) return json(response,200,conversations.takeover(id,side,turnOf(data)));
            const origin = conversations.turnOrigin(id);
            const actor = typeof origin === 'object' ? origin : undefined;
            if (data?.localConfirm !== true && origin !== 'mac' && (!actor || !options.macAccess.check(actor,true))) {
              if (actor) options.macAccess.audit('takeover',id,actor,'verification_required');
              throw new ProtocolError(428,MAC_REVERIFY);
            }
            const result = conversations.takeover(id,side,turnOf(data));
            if (actor) options.macAccess.audit('takeover',id,actor,'ok');
            return json(response,200,result);
          }
          case 'messages': {
            if (options.macAccess && side === 'cloud') throw new ProtocolError(428,MAC_REVERIFY);
            if (!validId(data?.id)) throw new ProtocolError(400, '消息编号无效');
            const offline = (store.presence()[other] ?? Infinity) >= ONLINE_MS;
            const wake = other === 'cloud' ? options.wakeCloud : undefined;
            if (offline && !wake) {
              throw new ProtocolError(409, `${other === 'local' ? '本机' : '云端'}不在线，消息没有发出。可以切换执行位置或新开分支。`);
            }
            conversations.postMessage(id, data.id, text(data.text, 8_000, '消息内容'), side, other);
            wake?.();
            return json(response, 200, { ok: true, ...(offline ? { queued: true } : {}) });
          }
          case 'progress': {
            if (data?.clear === true) conversations.clearProgress(id, side);
            else conversations.setProgress({ conversationId: id, side, turn: turnOf(data), prompt: text(data?.prompt ?? '', 8_000, '问题', true),
              text: text(data?.text ?? '', 4_000, '进度', true), ...(data?.tool ? { tool: text(data.tool, 200, '工具名') } : {}),
              ...(data?.activity !== undefined ? { activity: parseActivity(data.activity) } : {}) });
            return json(response, 200, { ok: true });
          }
        }
      }
    }
    throw new ProtocolError(404, '未找到同步接口');
  }

  function handle(request: IncomingMessage, response: ServerResponse) {
    return route(request, response).catch((error) => {
      if (response.destroyed || response.headersSent) return;
      if (error instanceof ProtocolError) json(response, error.status, { error: error.message });
      else { console.error('[Harness Handoff] 服务请求失败', error instanceof Error ? error.name : 'Error'); json(response, 500, { error: '移交服务发生内部错误' }); }
    });
  }
  return { handle, conversations, presence: () => ({...store.presence(),macReady:control.online()}), close() { unsubscribe(); control.close(); store.close(); conversations.close(); } };
}

export function createHandoffServer(options: ServerOptions) {
  const router = createHandoffRouter(options);
  const server = createServer({ requestTimeout: 60_000, headersTimeout: 15_000 }, router.handle);
  server.on('close', router.close);
  return server;
}

function turnOf(data: { turn?: unknown } | undefined) {
  if (!Number.isSafeInteger(data?.turn) || (data!.turn as number) < 0) throw new ProtocolError(400, '执行轮次无效');
  return data!.turn as number;
}
