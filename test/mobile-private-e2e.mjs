import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';

// Called inside the isolated HTTPS Compose fixture with a real Mac Harness.
// All private plaintext comparisons happen in memory or in the synthetic Mac home.
export async function checkPrivateMobile({origin,cookie,password,email,root,coordinator,macUrl,macCookie,until,broker,docker}) {
  const privateDir=join(root,'private-mobile-project');
  await mkdir(privateDir);
  const id='mac-private-'+randomUUID(), marker='private-mobile-history-'+randomUUID();
  const local=async (action,input)=>{
    const r=await fetch(new URL('/api/company-os',macUrl),{method:'POST',headers:{cookie:macCookie,origin:new URL(macUrl).origin,'content-type':'application/json'},
      body:JSON.stringify({action,...input})});
    assert.equal(r.status,200,await r.clone().text()); return r.json();
  };
  const cmd=randomUUID();
  await writeFile(join(coordinator,'local-cmd-'+cmd+'.json'),JSON.stringify({id:cmd,op:'create',native:true,cwd:privateDir,sessionId:id,text:marker}));
  await until('private native session',()=>readFile(join(coordinator,'local-res-'+cmd+'.json')));
  const login=await fetch(origin+'/api/v1/mobile/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({email,password})});
  assert.equal(login.status,200);
  const auth={authorization:'Bearer '+(await login.json()).token};
  const api=async (path,body,expected=200)=>{
    const response=await fetch(origin+'/api/v1/mobile'+path,{method:body?'POST':'GET',headers:{...auth,'content-type':'application/json'},body:body && JSON.stringify(body)});
    const value=await response.json(); assert.equal(response.status,expected,JSON.stringify(value));return value;
  };
  const matches=list=>list.workspaces.flatMap(w=>w.sessions).find(s=>s.id.endsWith(':'+id));
  assert.ok(!matches(await api('/sessions')));
  await local('mac-grant',{kind:'enabled',enabled:true});
  await local('mac-grant',{kind:'session',key:id,enabled:true});
  const listing=await until('only the granted Mac session appears',async()=>{const l=await api('/sessions');return matches(l) && l;});
  const remote=matches(listing).id, route='/sessions/'+remote;
  assert.ok(listing.workspaces.some(w=>w.source==='mac'));
  const fast=await api('/sessions?catalog=deferred');
  assert.ok(!matches(fast));
  const abort=new AbortController();
  try {
    const stream=await fetch(origin+'/api/v1/mobile/events?catalog=deferred&after='+fast.eventId,{
      headers:auth,signal:AbortSignal.any([abort.signal,AbortSignal.timeout(20000)])});
    let buffer='', catalog;
    for await (const chunk of stream.body.pipeThrough(new TextDecoderStream())) {
      buffer+=chunk;
      const frame=buffer.split('\n\n').slice(0,-1).find(s=>s.includes('event: catalog\n'));
      if(frame){catalog=JSON.parse(/^data: (.+)$/m.exec(frame)[1]);break;}
    }
    assert.equal(catalog.scope,'mac');
    assert.equal(matches(catalog).id,remote);
  } finally {abort.abort();}
  const privateModel={provider:'sync-test-local',model:'fixture'};
  await api(route+'/model',privateModel,428);
  await api(route+'/permission',{preset:'read-only'},428);
  const messages=async()=>(await api(route+'/messages')).items;
  await until('old native private history is readable',async()=>(await messages()).some(e=>e.text==='LOCAL:'+marker));
  await api(route+'/send',{text:'private needs verification'},428);
  await api('/verify',{password});
  await api(route+'/model',privateModel);
  await api(route+'/permission',{preset:'read-only'});
  await until('native private permission and model',async()=>{const s=matches(await api('/sessions'));return s?.permission?.preset==='read-only' && s.model.provider===privateModel.provider;});
  await api(route+'/permission',{preset:'workspace-write'});
  const tag='private-chat-only-'+randomUUID();
  await api(route+'/send',{text:tag,files:['from-mac.txt']});
  async function receive(after,match) {
    const ctrl=new AbortController();
    try {
      const r=await fetch(origin+'/api/v1/mobile/events',{headers:{...auth,'Last-Event-ID':String(after)},signal:AbortSignal.any([ctrl.signal,AbortSignal.timeout(25_000)])});
      assert.equal(r.status,200);
      let buffer='';
      for await (const chunk of r.body.pipeThrough(new TextDecoderStream())) {
        buffer+=chunk;
        for(let end;(end=buffer.indexOf('\n\n'))>=0;) {
          const frame=buffer.slice(0,end);buffer=buffer.slice(end+2);
          if (!frame.startsWith('id:')) continue;
          const value=JSON.parse(/^data: (.+)$/m.exec(frame)[1]);
          if(value.conversationId===remote && match(frame,value.data))return /^id: (.+)$/m.exec(frame)[1];
        }
      }
    } finally {ctrl.abort();}
  }
  const last=await receive(listing.eventId,(frame,d)=>frame.includes('event: message') && d.type==='user/message' && d.text?.startsWith(tag) && d.text.includes('from-mac.txt'));
  assert.ok(last);
  await until('Mac private answer arrived',async()=>(await messages()).some(e=>e.text==='LOCAL:'+tag));
  assert.ok(await receive(last,(frame,d)=>frame.includes('event: message') && d.text==='LOCAL:'+tag));
  const webView=async()=>{
    const response=await fetch(origin+'/api/company-os',{method:'POST',headers:{cookie,'content-type':'application/json',origin},
      body:JSON.stringify({action:'remote-control',op:'read',session:id})});
    assert.equal(response.status,200);
    return response.json();
  };
  assert.ok((await webView()).rows.some(row=>row.text==='LOCAL:'+tag));
  await api(route+'/send',{text:'提问卡片测试Web'});
  const opened=await until('private native live question',async()=>{
    const snapshot=await api(route+'/live');
    return snapshot.running && snapshot.questions.length && snapshot;
  });
  assert.equal(opened.prompt,'提问卡片测试Web');
  assert.ok(opened.items.some(item=>item.kind==='tool'));
  const card=opened.questions[0];
  assert.ok((await webView()).questions.some(q=>q.id===card.id));
  await api(route+'/answer',{card:card.id,answers:[{id:'format',selected:['PDF']},{id:'filename',selected:[],custom:'测试文稿'}]});
  await until('Mac private question answered',async()=>(await messages()).some(e=>e.text==='收到卡片回答'));
  assert.equal((await webView()).questions.length,0);
  assert.ok(await receive(opened.eventId,(frame,d)=>frame.includes('event: question.closed') && d.card.id===card.id));
  for (const outcome of ['allowed-once','rejected']) {
    const prompt='APPROVE-private-'+outcome;
    await api(route+'/send',{text:prompt});
    const approval=await until('private Mac approval',async()=>(await api('/approvals')).items.find(a=>a.conversationId===remote && a.reason===prompt));
    assert.ok((await webView()).approvals.some(a=>a.reason===prompt));
    await api('/approvals/'+approval.id,{outcome});
    await until('private decision reached Mac agent',async()=>(await messages()).some(e=>e.text==='LOCAL:'+prompt+':'+outcome));
    assert.ok(!(await api('/approvals')).items.some(a=>a.id===approval.id));
    assert.ok(!(await webView()).approvals.some(a=>a.reason===prompt));
  }
  await local('mac-disconnect',{id});
  await api(route+'/send',{text:'blocked private task'},409);
  await local('mac-grant',{kind:'session',key:id,enabled:false});
  assert.ok(!matches(await api('/sessions')));
  await api(route+'/messages',undefined,409);
  assert.ok(!(await broker('/conversations')).some(s=>s.id===id || s.title.includes(marker)));
  const probe=await docker('exec','-T','platform','node','--input-type=module','-e',`
    import {DatabaseSync} from 'node:sqlite';import {readdirSync} from 'node:fs';
    for(const f of readdirSync('/data/sync').filter(f=>f.endsWith('.sqlite'))){
      const db=new DatabaseSync('/data/sync/'+f,{readOnly:true});
      for(const [table,col] of [['conversation_events','event'],['mobile_feed','payload'],['feed','payload']]){
        if(db.prepare('SELECT 1 FROM '+table+' WHERE instr('+col+',?)>0 LIMIT 1').get(process.argv[1]))process.exit(1);
      }db.close();
    }`,tag);
  assert.equal(probe.stdout,'');
  console.log('Private Mac grant, previous history, Web parity, SSE replay, decisions, disconnect and removal passed; no private payload in cloud journal or replay');
}
