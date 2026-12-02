import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { build } from './bundle.mjs';

const { ControlBroker, controlCommand } = await build('src/conversation/control-broker.ts');
const { macControl } = await build('src/conversation/mac-control.ts');

test('a private App request is delivered only to its paired Mac source', async () => {
  const broker = new ControlBroker();
  const lifetime = new AbortController();
  const other = broker.poll(lifetime.signal, 'other-mac');
  const target = broker.poll(lifetime.signal, 'my-mac');
  const request = broker.request({op:'app-events',session:'mobile',cursor:0,limit:10,epoch:'my-mac'},lifetime.signal);
  const item = await target;
  assert.equal(item.command.epoch,'my-mac');
  assert.equal(await other,null);
  broker.reply(item.id,'ok');
  assert.equal(await request,'ok');
  lifetime.abort(); broker.close();
});

test('a disconnected Mac never receives a queued control after reconnection', async () => {
  const broker = new ControlBroker(Date.now, 40);
  const close = new AbortController();
  const cmd = controlCommand({op:'send',session:'p1',key:'req-1',text:'test'});
  assert.throws(() => broker.request(cmd, close.signal), /离线/);
  const poll = broker.poll(close.signal);
  const first = broker.request(cmd, close.signal);
  const claimed = await poll;
  assert.deepEqual(claimed.command, cmd);
  broker.reply(claimed.id, {ok:true});
  assert.deepEqual(await first, {ok:true});
  await assert.rejects(broker.request(cmd,close.signal), /离线/);
  close.abort();
  assert.equal(await broker.poll(close.signal), null);
  broker.close();
});

test('only Mac-selected private sessions are readable and controllable, and revocation survives restart', async () => {
  const state = await realpath(await mkdtemp(join(tmpdir(),'mac-control-unit-')));
  const [root, permitted, other] = await Promise.all(['shared','one','two'].map(async name => {
    const path = join(state,name); await mkdir(path); return path;
  }));
  const paths = {s:root, a:permitted, b:other};
  const sent = [];
  const agents = Object.fromEntries(Object.entries(paths).map(([id,cwd]) => [id,{
    session:{id,header:{cwd},snapshotEvents:()=>[]},followup: m => sent.push(m),
  }]));
  const archivedSessionIds = [];
  const ctx = {get: name => name === 'workspaceRegistry' ? {archivedSessionIds,list: () => Object.values(paths).map(path=>({path,title:path}))} : undefined,
    agents:{get:id=>agents[id]},sessions:{get:id=>agents[id]?.session},
    sessionPersistence:{ list: async () => Object.entries(paths).map(([id,cwd])=>({header:{id,cwd}})) }};
  const journal = [];
  const actions = {}, life = new AbortController();
  const start = identity => macControl(ctx,root,state,identity,actions,async()=>journal,()=>'title',life.signal);
  const exec = await start('paired-account');
  assert.deepEqual(await exec({op:'list'}),{enabled:false,sessions:[]});
  await actions['mac-grant']({kind:'enabled',enabled:true});
  await actions['mac-grant']({kind:'folder',key:permitted,enabled:true});
  assert.deepEqual((await exec({op:'list'})).sessions.map(r=>r.id),['a']);
  const upload = {op:'upload',session:'a',name:'资料 1.txt',data:Buffer.from('测试').toString('base64')};
  const first = await exec(controlCommand(upload));
  const next = await exec(controlCommand(upload));
  journal.push({type:'user/message',seq:10,data:{id:'mac-control-upload',source:{kind:'user'},content:[{type:'text',text:'请查看上传的文件。\n附件\n' + first.path}]}});
  const view = await exec({op:'read',session:'a'});
  assert.deepEqual(view.rows,[{seq:10,role:'user',text:'',files:['资料 1.txt']}]);
  const preview = {op:'attachment',session:'a',seq:10,index:0};
  assert.deepEqual(await exec(controlCommand(preview)),{name:upload.name,data:upload.data});
  await assert.rejects(exec({...preview,index:1}),/没有此附件/);
  await assert.rejects(exec({...preview,session:'b'}),/未开放/);
  assert.notEqual(first.path,next.path);
  assert.equal(await readFile(first.path,'utf8'),'测试');
  await assert.rejects(exec({...upload,session:'b'}),/未开放/);
  for (const name of ['../other','a/b','.env']) assert.throws(()=>controlCommand({...upload,name}),/文件名/);
  assert.throws(()=>controlCommand({...upload,data:'not base64'}),/文件无效/);
  const cmd = {op:'send',session:'a',key:'attempt',text:'hello'};
  archivedSessionIds.push('a');
  assert.deepEqual((await exec({op:'list'})).sessions,[]);
  for (const command of [cmd, upload, {op:'read',session:'a'}]) await assert.rejects(exec(command),/已在 Mac 上归档/);
  assert.equal(sent.length,0);
  archivedSessionIds.pop();
  await exec(cmd); await exec(cmd);
  assert.equal(sent.length,1);
  await assert.rejects(exec({...cmd,session:'b'}),/未开放/);
  await assert.rejects(actions['mac-grant']({kind:'session',key:'s',enabled:true}),/共享目录外/);
  await actions['mac-grant']({kind:'session',key:'b',enabled:true});
  assert.deepEqual((await exec({op:'list'})).sessions.map(r=>r.id),['a','b']);
  await actions['mac-grant']({kind:'enabled',enabled:false});
  await assert.rejects(exec({op:'read',session:'a'}),/未开放/);
  assert.equal((await (await start('paired-account'))({op:'list'})).enabled,false);
  assert.deepEqual(await (await start('other-account'))({op:'list'}),{enabled:false,sessions:[]});
  life.abort();
});

test('the Mac notifies for an App and honors its disconnect across days and a plugin reload', async t=>{
  const {MacWebGuard}=await build('src/conversation/mac-web-guard.ts');
  const {rm}=await import('node:fs/promises');
  const dir=await mkdtemp(join(tmpdir(),'mac-app-guard-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  let now=Date.now();
  const notices=[], actor={session:'b'.repeat(64),requestId:'app-request',ip:'192.0.2.9',device:'app'};
  const guard=new MacWebGuard(dir,()=>now,(...args)=>notices.push(args));
  await guard.load(); guard.admit('private','私有对话',actor);
  assert.deepEqual(notices,[['私有对话',actor.ip,'app']]);
  now += (2 * 60 - 1) * 60_000;
  assert.ok(guard.visible('private'));
  await guard.disconnect('private');
  now+=2*24*60*60_000;
  const after=new MacWebGuard(dir,()=>now,()=>{});
  await after.load();
  assert.throws(()=>after.admit('private','私有对话',actor),/Mac 已断开/);
  await after.reconnect('private');
  after.admit('private','私有对话',actor);
});

test('Mac records web operations, throttles notifications and persists disconnect', async t => {
  const {MacWebGuard} = await build('src/conversation/mac-web-guard.ts');
  const {stat,rm} = await import('node:fs/promises');
  const dir=await mkdtemp(join(tmpdir(),'mac-web-guard-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  const notices=[];
  const actor={session:'a'.repeat(64),ip:'192.0.2.5',requestId:'synthetic-request'};
  const guard=new MacWebGuard(dir,Date.now,(title,ip)=>notices.push({title,ip}));
  await guard.load();
  guard.admit('chat','Example',actor);
  guard.admit('chat','Example',actor);
  assert.deepEqual(notices,[{title:'Example',ip:'192.0.2.5'}]);
  assert.ok(guard.visible('chat'));
  await guard.log('chat','send',actor,'ok','shared');
  await guard.disconnect('chat');
  assert.throws(() => guard.admit('other','Other',actor),/Mac 已断开/);
  const loaded=new MacWebGuard(dir,Date.now,()=>{});
  await loaded.load();
  assert.ok(loaded.isBlocked('chat'));
  assert.throws(() => loaded.admit('chat','Example',actor),/Mac 已断开/);
  await loaded.reconnect('chat');
  loaded.admit('chat','Example',actor);
  const log=join(dir,'remote-control.log');
  const entries=(await readFile(log,'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(entries.map(e=>e.requestId),['synthetic-request','synthetic-request']);
  assert.equal((await stat(log)).mode & 0o777,0o600);
});
