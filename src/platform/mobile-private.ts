import { ProtocolError, validId } from '../handoff/protocol.js';
import type { ServerResponse } from 'node:http';
import { once } from 'node:events';

type Call=(fields:Record<string,unknown>)=>Promise<any>;
type Catalog={epoch:string;eventId:number;sessions:{id:string;project:string;title:string;running:string|null;updatedAt:number;pendingApproval:boolean}[];
  approvals:{id:string;conversationId:string;side:string;toolName:string;reason:string;createdAt:number}[]};
const prefix=(epoch:string,id:string)=>'mac:'+epoch+':'+id;

export function privateTarget(id:string) {
  const parts=id.split(':');
  if (parts[0]!=='mac') return;
  if (parts.length!==3 || !/^[a-f0-9-]{36}$/.test(parts[1]) || !validId(parts[2])) throw new ProtocolError(400,'本机对话编号无效');
  return {epoch:parts[1],session:parts[2]};
}

export function privateData(epoch:string,session:string,type:string,data:Record<string,unknown>) {
  if ((type.startsWith('approval.') || type==='push.approval') && typeof data.id==='string')
    return {...data,id:prefix(epoch,session)+':'+data.id};
  return data;
}

export async function privateCatalog(call:Call,ready:boolean):Promise<Catalog|undefined> {
  if (!ready) return;
  try { return await call({op:'app-catalog',session:'mobile'}); }
  catch(error) {
    // A Mac going offline, or an older pairing without a replay provider, must
    // still allow the account's shared conversations to be viewed.
    if (error instanceof ProtocolError && error.status===409) return;
    throw error;
  }
}

export function privateApprovals(catalog:Catalog|undefined) {
  return catalog?.approvals.map(a=>({...a,conversationId:prefix(catalog.epoch,a.conversationId),
    id:prefix(catalog.epoch,a.conversationId)+':'+a.id})) ?? [];
}

type List={workspaces:{path:string;sessions:object[];source?:string}[];total:number;nextOffset:number|null};
export function mergeCatalog(list:List,remote:Catalog|undefined,offset:number,limit:number,q:string,sharedCursor:number) {
  let nextOffset=list.nextOffset;
  if (remote && nextOffset===null) {
    const rows=remote.sessions.filter(s=>s.title.toLowerCase().includes(q.toLowerCase())).sort((a,b)=>b.updatedAt-a.updatedAt || a.id.localeCompare(b.id));
    const start=Math.max(0,offset-list.total), count=list.workspaces.reduce((n,w)=>n+w.sessions.length,0);
    const groups=new Map<string,object[]>();
    for (const s of rows.slice(start,start+limit-count)) {
      const group=groups.get(s.project) ?? [];
      group.push({...s,id:prefix(remote.epoch,s.id),mode:'local'}); groups.set(s.project,group);
    }
    for (const [path,sessions] of groups) list.workspaces.push({path,sessions,source:'mac'});
    if (start+limit-count<rows.length) nextOffset=offset+limit;
  }
  return {workspaces:list.workspaces,nextOffset,eventId:remote ? [sharedCursor,remote.epoch,remote.eventId].join('~') : sharedCursor};
}

// The combined cursor travels with the client. The platform never persists the
// Mac cursor, private payloads, or a private cache. Re-check the Mac on each poll.
export class PrivateStream {
  private pollAt=0;
  constructor(private epoch:string|undefined,private cursor:number,private call:Call) {}
  initialize(epoch:string,cursor:number) { this.epoch=epoch; this.cursor=cursor; }
  position(shared:number) { return this.epoch ? [shared,this.epoch,this.cursor].join('~') : String(shared); }
  async pump(shared:number,res:ServerResponse,signal:AbortSignal) {
    if (Date.now()<this.pollAt) return;
    this.pollAt=Date.now()+600;
    let batch;
    try { batch=await this.call({op:'app-events',session:'mobile',cursor:this.cursor,limit:32,epoch:this.epoch}); }
    catch(error) {
      if (!(error instanceof ProtocolError) || error.status!==409) throw error;
      if (/来源已更换|游标已失效/.test(error.message)) {
        res.end('event: reset\ndata: {"scope":"mac"}\n\n');
      }
      this.pollAt=Date.now()+3000; return;
    }
    this.epoch=batch.epoch;
    for (const item of batch.items) {
      this.cursor=item.id;
      const payload={conversationId:prefix(batch.epoch,item.session),data:privateData(batch.epoch,item.session,item.type,item.data)};
      if (item.type.startsWith('question.')) Object.assign(payload,{card:item.data.card});
      const frame='id: '+this.position(shared)+'\nevent: '+item.type+'\ndata: '+JSON.stringify(payload)+'\n\n';
      if (!res.write(frame)) await once(res,'drain',{signal});
    }
    this.cursor=batch.after;
  }
}
