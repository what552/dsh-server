import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp,rm,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {build} from './bundle.mjs';

const {MacReplay}=await build('src/conversation/mac-replay.ts');
test('Mac replay survives restart, references native history, and rechecks grants before returning a page',async t=>{
  const root=await mkdtemp(join(tmpdir(),'mobile-mac-replay-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const path=join(root,'private.sqlite'), session='example';
  const events=[
    {seq:0,type:'user/message',time:10,data:{source:{kind:'user'},content:[{type:'text',text:'native private text'}]}},
    {seq:1,type:'tool/call',time:20,data:{callId:'t',name:'read'}},
    {seq:2,type:'tool/result',time:27,data:{message:{toolCallId:'t'}}},
  ];
  let mac=new MacReplay(path);
  mac.event(session,events[2]); // It was already running when the user granted access.
  mac.index(session,events);
  const start=mac.head();
  mac.record(session,'text.delta',{replace:true,itemId:'draft',text:'partial'});
  mac.record(session,'approval.open',{id:'a',toolName:'read'},2);
  const epoch=mac.epoch; mac.close();
  mac=new MacReplay(path); t.after(()=>mac.close());
  assert.equal(mac.epoch,epoch);
  const load=async()=>events;
  const allowed=async()=>true;
  const history=await mac.page(session,false,Number.MAX_SAFE_INTEGER,2,load,allowed);
  assert.equal(history.items[0].type,'approval.open');
  assert.equal(history.items[1].data.durationMs,7);
  const older=await mac.page(session,false,history.nextBefore,2,load,allowed);
  assert.deepEqual(older.items.map(row=>row.data.seq),[1,0]);
  const replay=await mac.page(undefined,false,start,10,load,allowed);
  assert.deepEqual(replay.items.map(row=>row.type),['text.delta','approval.open']);
  let permitted=true;
  assert.deepEqual((await mac.page(undefined,false,0,20,async()=>{permitted=false;return events;},async()=>permitted)).items,[]);
  const db=new DatabaseSync(path,{readOnly:true});
  assert.equal(db.prepare("SELECT count(*) AS n FROM replay WHERE instr(payload,'native private text')>0").get().n,0);
  db.close();
  assert.equal((await stat(path)).mode & 0o777,0o600);
});
