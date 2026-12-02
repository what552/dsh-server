import {checkAnswers, questionAnswers, type QuestionCard} from '../conversation/questions.js';
import {parseChange} from '../conversation/composer.js';
import {mobileDrive} from './mobile-drive.js';
import { request, type IncomingMessage, type ServerResponse } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { createHandoffRouter } from '../conversation/server.js';
import { mode, text } from '../conversation/protocol.js';
import { portablePath, ProtocolError, validId } from '../handoff/protocol.js';
import { PANEL_ASR_ROUTE, REMOTE_INPUT_LIMIT, PANEL_ROUTE, WEB_REQUEST_HEADER } from '../routes.js';
import { mergeCatalog, privateCatalog, privateApprovals, privateData, privateTarget, PrivateStream } from './mobile-private.js';
import { bytes, data, json } from './http.js';
import type { Login } from './accounts.js';
import type { AuthProvider, Store } from './adapters.js';
import type { WorkerFactory } from './workers.js';

interface Context {
  accounts: AuthProvider; drive: Store; session: Login & {deviceId:string}; ip: string;
  broker: ReturnType<typeof createHandoffRouter>; origin: URL; signal: AbortSignal;
  active(): boolean; issue(): string; openWorker(): ReturnType<WorkerFactory>;
}

function integer(value: string | null, initial: number, max = Number.MAX_SAFE_INTEGER) {
  if (value === null) return initial;
  const n = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n > max) throw new ProtocolError(400,'分页参数或事件位置无效');
  return n;
}

function requireActive(ctx: Context) {
  if (!ctx.active()) throw new ProtocolError(401,'App 设备已失效');
}

async function workerAction(ctx: Context, action: string, fields: Record<string,unknown>,audio?:{buffer:Buffer;mime:string}) {
  const worker = await ctx.openWorker().catch(() => { throw new ProtocolError(503,'云端实例未就绪'); });
  requireActive(ctx);
  // Native Web validates Host against its public URL; Fetch can replace Host with
  // the private Compose hostname. Use the same HTTP transport as the Web gateway.
  const response = await new Promise<IncomingMessage>((resolve,reject) => {
    const upstream = request(new URL('/'+(audio?PANEL_ASR_ROUTE:PANEL_ROUTE),worker.base),{method:'POST',
      headers:{cookie:worker.cookie,origin:ctx.origin.origin,host:ctx.origin.host,'content-type':audio?.mime ?? 'application/json',...(audio || action==='mobile-options' || (action==='remote-control' && (String(fields.op).startsWith('app-') || fields.op==='composer-options')) ? {} : {[WEB_REQUEST_HEADER]:ctx.issue()})},
      signal:AbortSignal.any([ctx.signal,AbortSignal.timeout(audio?125_000:60_000)])},resolve);
    upstream.on('error',()=>reject(new ProtocolError(503,'云端工作区暂时不可用')));
    upstream.end(audio?.buffer ?? JSON.stringify({...fields,action}));
  });
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size>24*1024*1024) throw new ProtocolError(502,'云端接口响应过大');
    chunks.push(chunk);
  }
  let result;
  try { result=JSON.parse(Buffer.concat(chunks).toString()); }
  catch { throw new ProtocolError(502,'云端接口响应无效（HTTP '+response.statusCode+'）'); }
  if (response.statusCode!==200) throw new ProtocolError(response.statusCode ?? 502,result?.error ?? '云端请求失败');
  return result;
}

function privateCall(ctx:Context,fields:Record<string,unknown>) {
  if (!ctx.broker.presence().macReady) throw new ProtocolError(409,'本机离线，无法访问');
  return workerAction(ctx,'remote-control',fields);
}
async function events(ctx: Context, res: ServerResponse, after: string | null, sharedOnly:boolean,deferred:boolean) {
  const feed = ctx.broker.conversations.mobile;
  const head = feed.head();
  const parts=after?.split('~') ?? [];
  if (parts.length>1 && (parts.length!==3 || !/^[a-f0-9-]{36}$/.test(parts[1]))) throw new ProtocolError(400,'实时游标无效');
  let cursor=integer(parts[0] ?? null,head);
  const call=(fields:Record<string,unknown>)=>privateCall(ctx,fields);
  const remote=!deferred && !after && !sharedOnly ? await privateCatalog(call,ctx.broker.presence().macReady) : undefined;
  const mac=new PrivateStream(parts[1] ?? remote?.epoch,integer(parts[2] ?? null,remote?.eventId ?? 0),call);
  if (cursor>head) throw new ProtocolError(409,'游标超出此账号的事件范围');
  res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','Cache-Control':'no-store','X-Accel-Buffering':'no'});
  res.write('id: '+mac.position(cursor)+'\nevent: ready\ndata: {}\n\n');
  let needCatalog=deferred && !sharedOnly && !parts[1];
  let pendingCatalog:Promise<void>|undefined;
  let snapshot:Awaited<ReturnType<typeof privateCatalog>>;
  let catalogError:unknown, retryAt=0;
  let ping = Date.now();
  while (!ctx.signal.aborted && ctx.active()) {
    const batch = feed.after(cursor);
    for (const event of batch) {
      const frame = 'id: '+mac.position(event.id)+'\nevent: '+event.type+'\ndata: '+JSON.stringify({conversationId:event.conversationId,data:event.data,...event.type.startsWith('question.') && {card:event.data.card}})+'\n\n';
      if (!res.write(frame)) await once(res,'drain',{signal:ctx.signal});
      cursor = event.id;
    }
    if (catalogError) throw catalogError;
    if (needCatalog && snapshot) {
      const total=snapshot.sessions.length;
      const page=mergeCatalog({workspaces:[],nextOffset:null,total:0},snapshot,0,total,'',cursor);
      mac.initialize(snapshot.epoch,snapshot.eventId);
      if (!res.write('id: '+mac.position(cursor)+'\nevent: catalog\ndata: '+JSON.stringify({scope:'mac',workspaces:page.workspaces})+'\n\n'))
        await once(res,'drain',{signal:ctx.signal});
      needCatalog=false;
    }
    if (!sharedOnly && ctx.broker.presence().macReady) {
      if (!needCatalog) await mac.pump(cursor,res,ctx.signal);
      else if (!pendingCatalog && Date.now()>=retryAt) {
        pendingCatalog=privateCatalog(call,true).then(value=>{snapshot=value;},
          error=>{catalogError=error;}).finally(()=>{pendingCatalog=undefined;retryAt=Date.now()+3000;});
      }
    }
    if (res.writableEnded) return;
    if (!batch.length) {
      if (Date.now()-ping>=15_000) { res.write(': keepalive\n\n'); ping=Date.now(); }
      await delay(125,undefined,{signal:ctx.signal});
    }
  }
  res.end();
}

export async function mobileApi(req: IncomingMessage, res: ServerResponse, url: URL, ctx: Context) {
  const path = url.pathname.slice('/api/v1/mobile'.length);
  const {session,accounts,broker,ip} = ctx;
  const store = broker.conversations, account = session.account, q = url.searchParams;
  const sharedOnly=q.get('scope')==='shared';
  const catalog=()=>privateCatalog(fields=>privateCall(ctx,fields),!sharedOnly && broker.presence().macReady);
  if(path.startsWith('/drive/')) return mobileDrive(req,res,url,ctx.drive,account,()=>requireActive(ctx),
    (op,target)=>accounts.audit('mobile.drive.'+op,'ok',account.id,ip,target));
  async function live(id:string) {
    const target=privateTarget(id), cursor=store.mobile.head();
    if (target) {
      const snapshot=await privateCall(ctx,{op:'app-live',...target});
      return {...snapshot,eventId:[cursor,target.epoch,snapshot.eventId].join('~')};
    }
    const meta=store.get(id);
    const p=store.progress(id);
    const running=meta.lock && !meta.lock.expired ? meta.lock.side : null;
    return {eventId:cursor,running,turn:running ? meta.lock?.turn : null,prompt:p?.prompt ?? (running?meta.prompt:'') ?? '',text:p?.text ?? '',
      items:p?.activity?.items ?? [],questions:p?.activity?.questions ?? []};
  }
  if(req.method==='POST' && path==='/asr') {
    const buffer=await bytes(req,REMOTE_INPUT_LIMIT); requireActive(ctx);
    const result=await workerAction(ctx,'asr',{}, {buffer,mime:req.headers['content-type'] ?? 'application/octet-stream'});
    accounts.audit('mobile.asr','ok',account.id,ip);return json(res,200,result);
  }
  if (req.method === 'GET') {
    if(path==='/permission-presets' || path==='/models') {
      const catalog=path.slice(1),id=q.get('sessionId'), target=id && privateTarget(id);
      if(id && !target && !validId(id)) throw new ProtocolError(400,'会话编号无效');
      const options=target?await privateCall(ctx,{op:'composer-options',...target,catalog}):await workerAction(ctx,'mobile-options',{catalog,id,mode:q.has('mode')?mode(q.get('mode')):undefined});
      return json(res,200,options);
    }
    if (path === '/events') {
      const last = req.headers['last-event-id'];
      if (Array.isArray(last)) throw new ProtocolError(400,'游标无效');
      return events(ctx,res,last ?? q.get('after'),sharedOnly,q.get('catalog')==='deferred');
    }
    if (path === '/approvals') return json(res,200,{items:[...store.pendingApprovals(),...privateApprovals(await catalog())]});
    if (path === '/status') {
      const presence = broker.presence(), now = Date.now();
      const macs = accounts.devicesFor(account.id).filter(d=>d.type==='Mac' && Number(d.expires)>now && d.lastSeen && now-Number(d.lastSeen)<90_000)
        .map(d=>({id:d.id,name:d.name,lastSeen:d.lastSeen}));
      return json(res,200,{instance:{online:(presence.cloud ?? Infinity)<30_000},macs,macReady:presence.macReady,
        drive:{usedBytes:ctx.drive.tree(account).entries.reduce((sum,e)=>sum+e.size,0)}});
    }
    const limit = integer(q.get('limit'),50,100);
    if (!limit) throw new ProtocolError(400,'limit 最小为 1');
    if (path === '/sessions') {
      const query=text(q.get('q') ?? '',200,'标题',true), offset=integer(q.get('offset'),0);
      const remote=q.get('catalog')==='deferred'?undefined:await catalog();
      return json(res,200,mergeCatalog(store.mobileList(query,offset,limit),remote,offset,limit,query,store.mobile.head()));
    }
    const read = /^\/sessions\/([\w:-]{1,192})\/(messages|trace|live)$/.exec(path);
    if (read) {
      if (read[2] === 'live') return json(res,200,await live(read[1]));
      const before=integer(q.get('before'),Number.MAX_SAFE_INTEGER), target=privateTarget(read[1]);
      if (!target) return json(res,200,store.mobile.history(read[1],read[2]==='trace',before,limit));
      const page=await privateCall(ctx,{op:'app-'+read[2],...target,cursor:before,limit});
      return json(res,200,{...page,items:page.items.map((item:Record<string,unknown>)=>privateData(target.epoch,target.session,String(item.type),item))});
    }
    throw new ProtocolError(404,'移动端接口不存在');
  }
  if (req.method !== 'POST') throw new ProtocolError(405,'请求方法无效');
  const input = await data(req);
  requireActive(ctx);
  if (path === '/verify') {
    // Verifying for an account change only refreshes freshness; it must not open the Mac execution window.
    // Apps older than this field always meant the Mac, so a missing purpose keeps that behavior.
    await accounts.reverify(session,input.code,input.password,ip,input.purpose !== 'account');
    return json(res,200,{ok:true});
  }
  if (path === '/push-devices') {
    accounts.registerPush(session.deviceId,input.platform,input.token);
    accounts.audit('mobile.push.register','ok',account.id,ip,session.deviceId);
    return json(res,200,{ok:true});
  }
  let action = 'mobile-turn', fields: Record<string,unknown>;
  if (path === '/sessions') {
    const cwd = input.cwd ?? '.';
    if (cwd !== '.' && (!portablePath(cwd) || !ctx.drive.tree(account).entries.some(e=>e.directory && e.path===cwd)))
      throw new ProtocolError(400,'请选择网盘目录');
    const permission=input.permission;
    const settings=parseChange({preset:typeof permission==='object' && permission!==null?(permission as {preset:unknown}).preset:permission,model:input.model});
    if (permission!==undefined && !settings.preset) throw new ProtocolError(400,'权限预设无效');
    fields = {...settings,op:'create',id:randomUUID(),cwd,title:text(input.title ?? '',200,'标题',true),mode:mode(input.mode ?? 'cloud')};
  } else {
    const match = /^\/sessions\/([\w:-]{1,192})\/(send|stop|mode|permission|model|answer)$/.exec(path);
    const decision = /^\/approvals\/([\w:-]{1,350})$/.exec(path);
    if (decision) {
      if (!['allowed-once','rejected'].includes(String(input.outcome))) throw new ProtocolError(400,'审批结果无效');
      if (decision[1].startsWith('mac:')) {
        const i=decision[1].lastIndexOf(':'), target=privateTarget(decision[1].slice(0,i)), approval=decision[1].slice(i+1);
        if (!target || !validId(approval)) throw new ProtocolError(400,'本机审批编号无效');
        action='remote-control'; fields={op:'decision',...target,approval,allow:input.outcome==='allowed-once'};
      } else {
        const a = store.approval(decision[1]);
        action='decide-approval'; fields={id:a.id,outcome:input.outcome};
      }
    } else if (match) {
      const [,id,op] = match;
      fields={id,op};
      if (op==='send') {
        const files = input.files ?? [];
        if (!Array.isArray(files) || files.length>16 || !files.every(portablePath)) throw new ProtocolError(400,'文件引用无效');
        const available = files.length ? ctx.drive.tree(account).entries : [];
        if (files.some(path=>!available.some(e=>!e.directory && e.path===path))) throw new ProtocolError(404,'网盘文件不存在');
        const prompt = text(input.text ?? '',8000,'消息',Boolean(files.length));
        fields.text = text([prompt,...files.map(path=>'网盘文件（相对同步根目录） '+path)].filter(Boolean).join('\n'),8000,'消息');
        if (files.length && id.startsWith('mac:')) {
          fields.files=files;
          fields.text=prompt || '请查看网盘文件。';
        }
        fields.key = input.key ?? randomUUID();
        if (!validId(fields.key)) throw new ProtocolError(400,'消息编号无效');
      } else if (op==='answer') {
        if (!validId(input.card) || (input.skip!==undefined && typeof input.skip!=='boolean')) throw new ProtocolError(400,'提问标识或跳过参数无效');
        const snapshot=await live(id);
        const card:QuestionCard|undefined=snapshot.questions.find((q:QuestionCard)=>q.id===input.card);
        if (!card) throw new ProtocolError(409,'这次提问已结束，请刷新对话');
        fields.card=card.id;
        fields.answers=input.skip===true ? card.questions.map(q=>({id:q.id,selected:[]})) : checkAnswers(card,questionAnswers(input.answers));
      } else if (op==='permission' || op==='model') {
        const change=parseChange(op==='permission'?{preset:input.preset}:{model:input});
        if (!change.model && !change.preset) throw new ProtocolError(400,'缺少会话设置');
        Object.assign(fields,change);
      } else if (op==='mode') fields.mode=mode(input.mode);
      const target=privateTarget(id);
      if (target) {
        if (op==='mode') throw new ProtocolError(409,'私有对话仅在 Mac 执行');
        action='remote-control'; fields=op==='permission'||op==='model'?{op:'composer',change:parseChange(fields),...target}:{...fields,...target};
      }
    } else throw new ProtocolError(404,'移动端接口不存在');
  }
  const operation = 'mobile.'+(fields.op ?? action);
  try {
    const result = action==='remote-control' ? await privateCall(ctx,fields) : await workerAction(ctx,action,fields);
    accounts.audit(operation,'ok',account.id,ip,String(fields.session ?? fields.id));
    return json(res,fields.op==='create' ? 201 : 200,result);
  } catch (error) {
    accounts.audit(operation,'denied',account.id,ip,String(fields.session ?? fields.id));
    throw error;
  }
}
