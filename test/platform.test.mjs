import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { build } from './bundle.mjs';
import { totpFixture } from './totp-fixture.mjs';
import { createPlatform } from '../packages/server/dist/platform.js';

const password = 'synthetic-harness-password';
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const host = 'http://127.0.0.1';
const publicOrigin = 'https://harness.example.test';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}

async function fixture(t, {testUsers = ['alice','bob'], onWorkerRequest, ...options} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'harness-platform-test-'));
  const workers = [];
  const masterKeyFile = join(root,'master.key');
  await writeFile(masterKeyFile,Buffer.alloc(32,5),{mode:0o600});
  const platform = await createPlatform({ ...options, dataDir: join(root,'data'), masterKeyFile, publicUrl: publicOrigin,
    async workerFactory(account) {
      const worker = createServer((req, res) => {
        if (onWorkerRequest) return onWorkerRequest(account,req,res);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Set-Cookie': 'upstream-secret=private' });
        res.end(JSON.stringify({ who: account.id, cookie: req.headers.cookie, authorization: req.headers.authorization, ticket:req.headers['x-harness-web-request'] }));
      });
      worker.on('upgrade', (req, socket) => {
        socket.end('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n' + account.id);
      });
      workers.push(worker);
      return { cookie: 'instance=' + account.id, base: new URL(host + ':' + await listen(worker)) };
    },
  });
  const port = await listen(platform.server);
  const endpoint = host + ':' + port;
  const privateEndpoint = host + ':' + await listen(platform.internalServer);
  const request = (path, { auth = {}, body, binary = false, internal = false, form = false } = {}) => fetch((internal ? privateEndpoint : endpoint) + path,
    { headers: { ...auth, ...(body ? { 'Content-Type': binary ? 'application/octet-stream' : form ? 'application/x-www-form-urlencoded' : 'application/json' } : {}) },
      method: body ? 'POST' : 'GET', body: binary || form ? body : body && JSON.stringify(body), redirect: 'manual' });
  const users = await Promise.all(testUsers.map(async name => {
    const email = name + '@example.test';
    const account = await platform.accounts.create(email, password);
    const login = await request('/api/v1/login', { body: { email, password } });
    assert.equal(login.status, 200);
    const auth = { Cookie: login.headers.getSetCookie()[0].split(';')[0] };
    const pairing = await (await request('/account/pairing.json', { auth })).json();
    assert.equal(pairing.role, 'local');
    assert.equal(pairing.spaceId, account.spaceId);
    const device = await (await request('/api/v1/drive/devices', { auth, body: { name: 'Mac', scopes: [account.spaceId] } })).json();
    return { account, worker:platform.accounts.provisionWorker(account.id), auth, device, pairing,
      drive: '/api/v1/drive/spaces/' + account.spaceId,
      sync: '/sync/' + account.id + '/v1',
      deviceAuth: { Authorization: 'Bearer ' + device.token },
      syncAuth: { Authorization: 'Bearer ' + pairing.token, 'x-harness-device': device.token },
    };
  }));
  t.after(async () => {
    await platform.close();
    await Promise.all(workers.map(w => new Promise(resolve => { w.closeAllConnections(); w.close(resolve); })));
    await rm(root, { recursive: true, force: true });
  });
  return { users, request, port, endpoint, platform };
}

test('App credentials stay device scoped, slide for thirty days, and die immediately on Web revocation or expiry',async t=>{
  const {users:[u,v],request,platform} = await fixture(t);
  const prefix='/api/v1/mobile';
  const appLogin = async user => {
    const r=await request(prefix+'/login',{body:{email:user.account.email,password}});
    assert.equal(r.status,200); assert.equal(r.headers.get('set-cookie'),null);
    return r.json();
  };
  const first=await appLogin(u), second=await appLogin(v);
  assert.match(first.token,/^mob_[\w-]{43}$/);
  const auth={Authorization:'Bearer '+first.token}, other={Authorization:'Bearer '+second.token};
  const db=platform.accounts.db;
  assert.equal(db.prepare('SELECT token FROM devices WHERE id=?').get(first.deviceId).token,sha(first.token));
  assert.equal(platform.accounts.session(first.token),undefined);
  assert.equal(platform.accounts.device(first.token),undefined);
  assert.equal((await request('/api/v1/drive/spaces',{auth})).status,401);
  assert.equal((await request(prefix+'/status',{auth:u.auth})).status,401);
  assert.equal((await request(prefix+'/status',{auth:u.deviceAuth})).status,401);
  db.prepare('UPDATE devices SET expires=? WHERE id=?').run(Date.now()+5000,first.deviceId);
  const stamp=Date.now();
  assert.equal((await request(prefix+'/status',{auth})).status,200);
  const devices=(await (await request('/api/v1/connections',{auth:u.auth})).json()).devices;
  const page=await (await request('/account/connections',{auth:u.auth})).text();
  assert.match(page,/<strong>iPhone · App<\/strong>/);
  const iphone=devices.find(d=>d.id===first.deviceId);
  assert.equal(iphone.type,'App'); assert.equal(iphone.name,'iPhone · App'); assert.ok(iphone.expires>=stamp+30*86400000);
  assert.equal((await request(prefix+'/push-devices',{auth,body:{platform:'apns',token:'fixture-push-registration'}})).status,200);
  assert.equal(db.prepare('SELECT push_token FROM mobile_devices WHERE device_id=?').get(first.deviceId).push_token,'fixture-push-registration');
  assert.equal((await request('/api/v1/connections/devices',{auth:v.auth,body:{id:first.deviceId}})).status,404);
  const live=await request(prefix+'/events',{auth});
  const reader=live.body.getReader(); await reader.read();
  assert.equal((await request('/api/v1/connections/devices',{auth:u.auth,body:{id:first.deviceId}})).status,200);
  await assert.rejects(reader.read());
  db.prepare('UPDATE devices SET expires=0 WHERE id=?').run(second.deviceId);
  for (const credentials of [{},auth,other]) for (const [path,body] of [
    ['/sessions'],['/sessions',{mode:'cloud'}],['/sessions/a/messages'],['/sessions/a/trace'],['/events'],['/approvals'],['/status'],
    ['/drive/tree'],['/drive/mkdir',{}],['/asr',{}],['/models'],['/permission-presets'],['/sessions/a/model',{}],['/sessions/a/permission',{}],
    ['/sessions/a/send',{}],['/sessions/a/stop',{}],['/sessions/a/mode',{}],['/approvals/a',{}],['/verify',{}],['/push-devices',{}]]) {
    assert.equal((await request(prefix+path,{auth:credentials,body})).status,401,path);
  }
});

test('App login requires the optional TOTP challenge and rejects replay',async t=>{
  const {users:[u],request,platform}=await fixture(t,{testUsers:['alice']});
  const web=platform.accounts.session(u.auth.Cookie.split('=')[1]);
  const setup=await platform.accounts.beginTotp(web,password,'127.0.0.1');
  const step=Math.floor(Date.now()/30000);
  platform.accounts.confirmTotp(web,totpFixture(setup.secret,step-1),'127.0.0.1');
  const r=await request('/api/v1/mobile/login',{body:{email:u.account.email,password}});
  assert.equal(r.status,202);
  const {challenge,token}=await r.json(); assert.equal(token,undefined);
  const credentials={challenge,code:totpFixture(setup.secret,step),platform:'android'};
  const finish=()=>request('/api/v1/mobile/login/totp',{body:credentials});
  const approved=await finish(); assert.equal(approved.status,200);
  assert.equal(approved.headers.get('set-cookie'),null);
  const device=await approved.json(); assert.ok(device.token);
  assert.equal(platform.accounts.devicesFor(u.account.id).find(d=>d.id===device.deviceId).name,'Android · App');
  assert.equal((await finish()).status,401);
});

test('shared native journal, live text, tool and approval transitions replay across an SSE disconnect',async t=>{
  const {users:[u,v],request,endpoint}=await fixture(t);
  const login=async user=>({Authorization:'Bearer '+(await (await request('/api/v1/mobile/login',{body:{email:user.account.email,password}})).json()).token});
  const auth=await login(u), other=await login(v), p='/api/v1/mobile';
  const read=async path=>(await request(p+path,{auth})).json();
  const write=async(path,body)=>{const r=await request(u.sync+path,{auth:u.syncAuth,body});assert.equal(r.status,200,await r.text());};
  const id='mobile-replay';
  await write('/conversations',{id,cwd:'.',mode:'local',title:'mobile test',events:[],attachments:[]});
  const list=await read('/sessions?q=MoBiLe');
  assert.equal(list.workspaces[0].sessions[0].id,id);
  assert.deepEqual((await (await request(p+'/sessions',{auth:other})).json()).workspaces,[]);
  assert.equal((await request(p+'/sessions/'+id+'/messages',{auth:other})).status,404);
  async function stream(after) {
    const abort=new AbortController();
    const response=await fetch(endpoint+p+'/events',{headers:{...auth,'Last-Event-ID':String(after)},signal:abort.signal});
    assert.equal(response.status,200);
    const reader=response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf='';
    return {close:()=>abort.abort(),async next(){
      while (!buf.includes('\n\n')) buf+=(await reader.read()).value;
      const [frame]=buf.split('\n\n',1); buf=buf.slice(frame.length+2);
      return {id:Number(/^id: (\d+)/m.exec(frame)[1]),type:/^event: (.+)$/m.exec(frame)[1],data:JSON.parse(/^data: (.+)$/m.exec(frame)[1])};
    }};
  }
  const first=await stream(list.eventId);
  assert.equal((await first.next()).type,'ready');
  const choice={id:'native-user-command',preset:'read-only',time:1234};
  const model={provider:'fixture',model:'another',reasoningEffort:'high'};
  await write('/conversations/'+id+'/composer',{preset:choice.preset,model,choice});
  const pending=await first.next();
  assert.equal(pending.type,'status');
  assert.deepEqual(pending.data.data,{permission:{preset:'read-only',pending:true},model});
  await write('/conversations/'+id+'/permission',choice);
  const applied=await first.next();
  assert.equal(applied.type,'status');
  assert.deepEqual(applied.data.data.permission,{preset:'read-only',pending:false});
  assert.deepEqual((await read('/sessions?catalog=deferred')).workspaces[0].sessions[0].model,model);
  await write('/conversations/'+id+'/lock',{turn:1,prompt:'mobile replay'});
  const status=await first.next(); assert.equal(status.type,'status'); first.close();
  for (const value of ['one','one two']) await write('/conversations/'+id+'/progress',{turn:1,text:value,
    activity:{base:0,phase:'running',items:[{id:'draft',kind:'reply',text:value,streaming:true}]}});
  await write('/approvals',{id:'ask',conversationId:id,toolName:'write'});
  assert.equal((await read('/approvals')).items[0].id,'ask');
  await write('/approvals/ask/decide',{outcome:'allowed-once'});
  await write('/conversations/'+id+'/events',{base:0,events:[
    {type:'user/message',time:1,data:{source:{kind:'system'},content:[{type:'text',text:'injected reminder'}]}},
    {type:'user/message',time:1,data:{source:{kind:'user'},content:[{type:'text',text:'question'}]}},
    {type:'agent/inbox/spliced',time:1,data:{inserted:[{source:{kind:'system'},content:[{type:'text',text:'skills'}]},
      {source:{kind:'user'},content:[{type:'text',text:'follow up'}]}]}},
    {type:'tool/call',time:2,data:{callId:'c',name:'read'}},
    {type:'tool/result',time:9,data:{message:{toolCallId:'c'}}},
    {type:'assistant/message',time:10,data:{message:{content:[{type:'text',text:'answer'}]}}},
    {type:'turn/end',time:11,data:{}}]});
  const second=await stream(status.id); t.after(second.close); await second.next();
  const replay=[]; while (!replay.some(e=>e.type==='push.taskEnded')) replay.push(await second.next());
  assert.deepEqual(replay.map(e=>e.type),['text.delta','text.delta','approval.open','push.approval','approval.closed','message','message','tool','tool','message','push.taskEnded']);
  assert.deepEqual(replay.filter(e=>e.type==='text.delta').map(e=>e.data.data.text),['one',' two']);
  assert.deepEqual(replay.filter(e=>e.type==='message').map(e=>[e.data.data.source,e.data.data.text]),
    [['user','question'],['user','follow up'],['assistant','answer']]);
  assert.equal(replay[8].data.data.durationMs,7);
  assert.equal(new Set(replay.map(e=>e.id)).size,replay.length);
  second.close();
  const latest=await read('/sessions/'+id+'/messages?limit=1');
  assert.equal(latest.items[0].text,'answer');
  const more=await read('/sessions/'+id+'/messages?before='+latest.nextBefore);
  assert.deepEqual(more.items.filter(row=>row.source==='user').map(row=>row.text),['follow up','question']);
  assert.doesNotMatch(JSON.stringify(more.items),/injected reminder|skills/);
  assert.ok(more.items.some(row=>row.type==='approval.closed' && row.outcome==='allowed-once'));
  assert.equal((await read('/sessions/'+id+'/trace')).items[0].durationMs,7);
});

test('web PDF rendering requires the matching cloud device and accepts only web URLs', async t => {
  const file = Buffer.from('%PDF-test');
  const { users: [alice, bob], request } = await fixture(t, {
    async renderPdf(url) { assert.equal(url.href, 'https://example.com/'); return file; },
  });
  const cloud = (user) => ({ Authorization: 'Bearer ' + user.worker.workerToken, 'x-harness-device': user.worker.workerDevice });
  const render = (url, auth) => request(alice.sync + '/web-pdf', { auth, body: { url }, internal:true });
  assert.equal((await render('https://example.com/', alice.syncAuth)).status, 403);
  assert.equal((await render('https://example.com/', alice.auth)).status, 403);
  assert.equal((await render('https://example.com/', { ...cloud(alice), 'x-harness-device': bob.worker.workerDevice })).status, 401);
  assert.equal((await render('file:///private.pdf', cloud(alice))).status, 400);
  assert.equal((await render('http://example.com:8080', cloud(alice))).status, 400);
  const good = await render('https://example.com/', cloud(alice));
  assert.equal(good.status, 200);
  assert.equal(good.headers.get('content-type'), 'application/pdf');
  assert.deepEqual(Buffer.from(await good.arrayBuffer()), file);
});

test('one Web entry routes each account to its own Harness and keeps all login credentials at their boundary', async t => {
  const { users: [alice, bob], request, port } = await fixture(t);
  // The open-source server ships no home page: visitors go straight to sign-in.
  assert.equal((await request('/')).headers.get('location'), '/account/login');
  assert.equal((await request('/en')).headers.get('location'), '/en/downloads');
  assert.equal((await request('/account/pairing.json')).status, 401);
  const loginForgery = await request('/api/v1/login', { auth: { Origin: 'https://otro.example' }, body: { email: alice.account.email, password } });
  assert.equal(loginForgery.status, 403);
  for (const user of [alice, bob]) {
    const response = await request('/', { auth: { ...user.auth, Authorization: 'Bearer should-not-leave-gateway' } });
    assert.equal(response.status, 200);
    assert.deepEqual(response.headers.getSetCookie(), []);
    assert.deepEqual(await response.json(), { who: user.account.id, cookie: 'instance=' + user.account.id });
  }
  async function upgrade(user) {
    const socket = connect(port, '127.0.0.1');
    await once(socket, 'connect');
    socket.write('GET /api/socket HTTP/1.1\r\nHost: 127.0.0.1\r\nOrigin: ' + publicOrigin +
      '\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nCookie: ' + user.auth.Cookie + '\r\n\r\n');
    const bytes = [];
    for await (const chunk of socket) bytes.push(chunk);
    return Buffer.concat(bytes).toString();
  }
  assert.ok((await upgrade(alice)).endsWith(alice.account.id));
  assert.ok((await upgrade(bob)).endsWith(bob.account.id));
  assert.equal((await request('/api/v1/logout', { auth: alice.auth, body: {} })).status, 200);
  assert.equal((await request('/', { auth: alice.auth })).headers.get('location'), '/account/login');
  assert.equal((await request('/', { auth: bob.auth })).status, 200);
});

test('standalone drive stores resumable file versions and rejects edits and downloads across accounts', async t => {
  const { users: [alice, bob], request } = await fixture(t);
  assert.equal((await request(alice.drive + '/tree', { auth: bob.deviceAuth })).status, 403);
  assert.equal((await request(alice.drive + '/mkdir', { auth: alice.deviceAuth, body: { path: '../outside' } })).status, 400);
  assert.equal((await request(alice.drive + '/mkdir', { auth: alice.deviceAuth, body: { path: 'node_modules' } })).status, 400);
  assert.equal((await request(alice.drive + '/mkdir', { auth: alice.deviceAuth, body: { path: 'Reports' } })).status, 200);
  const chunk = Buffer.alloc(4 * 1024 ** 2, 42);
  const last = Buffer.from('verified ending');
  const id = randomUUID();
  const body = { id, path: 'Reports/summary.txt', sha256: sha(Buffer.concat([chunk, last])), size: chunk.length + last.length };
  const init = () => request(alice.drive + '/uploads', { auth: alice.deviceAuth, body });
  const complete = () => request('/api/v1/drive/uploads/' + id + '/complete', { auth: alice.deviceAuth, body: {} });
  const part = (index, bytes, auth = alice.deviceAuth) => request('/api/v1/drive/uploads/' + id + '/chunks/' + index,
    { auth, body: bytes, binary: true });
  assert.equal((await init()).status, 200);
  assert.equal((await part(0, chunk, bob.deviceAuth)).status, 404);
  assert.equal((await part(0, chunk)).status, 200);
  assert.equal((await complete()).status, 409);
  assert.deepEqual((await (await init()).json()).uploaded, [0]);
  assert.equal((await part(1, Buffer.alloc(last.length))).status, 200);
  assert.equal((await complete()).status, 409);
  assert.deepEqual((await (await init()).json()).uploaded, []);
  assert.equal((await part(0, chunk)).status, 200);
  assert.equal((await part(1, last)).status, 200);
  const file = await (await complete()).json();
  assert.deepEqual(await (await complete()).json(), file);
  const q = new URLSearchParams({ path: file.path, etag: file.etag });
  const download = await request(alice.drive + '/file?' + q, { auth: alice.deviceAuth });
  assert.equal(sha(Buffer.from(await download.arrayBuffer())), body.sha256);
  assert.equal((await request(alice.drive + '/file?' + q, { auth: bob.auth })).status, 403);
  const { entries } = await (await request(alice.drive + '/tree', { auth: alice.auth })).json();
  const folder = entries.find(x => x.directory);
  assert.equal((await request(alice.drive + '/remove', { auth: alice.deviceAuth, body: { path: folder.path, etag: folder.etag } })).status, 409);
  assert.equal((await request(alice.drive + '/move', { auth: alice.deviceAuth, body: { path: folder.path, to: 'Renamed', etag: folder.etag } })).status, 200);
  const moved = (await (await request(alice.drive + '/tree', { auth: alice.auth })).json()).entries.find(x => !x.directory);
  assert.equal(moved.path, 'Renamed/summary.txt');
  assert.equal(moved.id, file.id);
  assert.notEqual(moved.etag, file.etag);
  assert.deepEqual((await (await request(bob.drive + '/tree', { auth: bob.auth })).json()).entries, []);
});

test('per-account brokers isolate conversation ids, tasks and skills and enforce device revocation', async t => {
  const { users: [alice, bob], request } = await fixture(t);
  const title = (id, title) => ({ id, mode: 'hybrid', title, cwd: '.', events: [], attachments: [] });
  assert.equal((await request(bob.sync + '/conversations', { auth: alice.syncAuth })).status, 403);
  assert.equal((await request(alice.sync + '/conversations', { auth: { ...alice.syncAuth, 'x-harness-device': bob.device.token } })).status, 401);
  for (const [user, chatTitle] of [[alice, 'Alice only'], [bob, 'Bob only']]) {
    assert.equal((await request(user.sync + '/conversations', { auth: user.syncAuth, body: title('shared-id', chatTitle) })).status, 200);
    assert.equal((await (await request(user.sync + '/conversations/shared-id', { auth: user.syncAuth })).json()).title, chatTitle);
  }
  const message = await request(alice.sync + '/conversations/shared-id/messages', { auth: alice.syncAuth,
    body: { id: 'queued-cloud-work', text: 'Run after the cloud starts' } });
  assert.deepEqual(await message.json(), { ok: true, queued: true });
  const claim = await request(alice.sync + '/messages/claim', { internal:true, auth: {
    Authorization: 'Bearer ' + alice.worker.workerToken, 'x-harness-device': alice.worker.workerDevice,
  }, body: {} });
  assert.equal((await claim.json()).id, 'queued-cloud-work');
  assert.equal((await request(alice.sync + '/conversations/shared-id/lock', { auth: alice.syncAuth, body: { turn: 1, prompt: 'Alice task' } })).status, 200);
  const bobChat = await (await request(bob.sync + '/conversations/shared-id', { auth: bob.syncAuth })).json();
  assert.equal(bobChat.lock, undefined);
  const skill = Buffer.from('# Alice skill');
  assert.equal((await request(alice.sync + '/skills', { auth: alice.syncAuth, body: { files: [
    { path: 'private/SKILL.md', body: skill.toString('base64'), sha256: sha(skill), size: skill.length },
  ] } })).status, 200);
  assert.equal(await (await request(bob.sync + '/skills', { auth: bob.syncAuth })).json(), null);
  assert.equal((await request('/api/v1/drive/devices/' + alice.device.id + '/revoke', { auth: bob.auth, body: {} })).status, 404);
  assert.equal((await request('/api/v1/drive/devices/' + alice.device.id + '/revoke', { auth: alice.auth, body: {} })).status, 200);
  assert.equal((await request(alice.sync + '/conversations', { auth: alice.syncAuth })).status, 401);
  assert.equal((await request(alice.drive + '/tree', { auth: alice.deviceAuth })).status, 401);
});

test('only the private listener admits cloud credentials; accounts and Web stay on the public listener', async t => {
  const {users:[u],request} = await fixture(t);
  const cloud = {Authorization:'Bearer ' + u.worker.workerToken};
  const device = {Authorization:'Bearer ' + u.worker.workerDevice};
  for (const [path, auth] of [[u.sync+'/health',cloud],[u.drive+'/tree',device]]) {
    assert.equal((await request(path,{auth})).status,403);
    assert.equal((await request(path,{auth,internal:true})).status,200);
  }
  assert.equal((await request(u.sync+'/health',{auth:u.syncAuth,internal:true})).status,403);
  assert.equal((await request('/account/login',{internal:true})).status,403);
  const page = await request('/account/login');
  assert.equal(page.headers.get('referrer-policy'),'no-referrer');
  assert.equal(page.headers.get('x-frame-options'),'DENY');
  assert.match(page.headers.get('strict-transport-security'),/max-age=/);
  const gateway = await request('/', {auth:u.auth});
  assert.equal(gateway.headers.get('x-frame-options'),null);
  assert.match(gateway.headers.get('strict-transport-security'),/max-age=/);
  const login = await request('/api/v1/login',{body:{email:u.account.email,password}});
  assert.match(login.headers.getSetCookie()[0],/^__Host-[^;]+; Path=\/; HttpOnly; SameSite=Lax;.*; Secure$/);
});

test('TOTP setup page generates a local QR and pairing requires a fresh session', async t => {
  const {users:[u],request} = await fixture(t);
  const refused = await request('/account/security/begin',{auth:u.auth,body:new URLSearchParams(),form:true});
  assert.equal(refused.status,401);
  assert.match(await refused.text(),/当前密码不正确/);
  const raw = await request('/account/security/begin',{auth:u.auth,body:new URLSearchParams({current_password:password}),form:true});
  assert.equal(raw.status,200);
  assert.match(await raw.text(),/data:image\/png;base64,/);
});

test('Mac dispatch and expired turn recovery use the originating Web session', async t => {
  const {users:[u],request,platform} = await fixture(t);
  // Signing in opens the window; expire it to exercise the verification path.
  platform.accounts.db.prepare('UPDATE session_security SET remote_until=0').run();
  const local = (path,body) => request(u.sync+path,{auth:u.syncAuth,body});
  const cloud = (path,body) => request(u.sync+path,{internal:true,auth:{
    Authorization:'Bearer '+u.worker.workerToken,'x-harness-device':u.worker.workerDevice,
  },body});
  const browserTicket = async () => {
    const response = await request('/api/company-os',{auth:{...u.auth,'x-harness-web-request':'forged','x-forwarded-for':'192.0.2.5, 198.51.100.2'},body:{}});
    assert.equal(response.status,200);
    const {ticket} = await response.json();
    assert.match(ticket,/^[a-f0-9-]{36}$/);
    return ticket;
  };
  const command = async (op,withTicket = true) => cloud('/control/request',{...op,...(withTicket ? {webRequest:await browserTicket()} : {})});
  const send = {op:'shared-send',session:'secure-session',text:'test',key:'message-id'};
  assert.equal((await command(send,false)).status,428);
  assert.equal((await command(send)).status,428);
  assert.equal((await request('/api/v1/security/verify',{auth:u.auth,body:{password,purpose:'mac'}})).status,200);
  for (const op of [
    send, {op:'send',session:'private-chat',key:'private-message',text:'test'},
    {op:'shared-decision',session:send.session,approval:'approval',allow:false},
    {op:'shared-upload',session:send.session,name:'file.txt',data:'Zg=='},
  ]) {
    const pending = command(op);
    const polled = await (await local('/control/poll',{guardVersion:1})).json();
    assert.equal(polled.command.op,op.op);
    assert.equal(polled.actor.ip,'198.51.100.2');
    assert.match(polled.actor.requestId,/^[a-f0-9-]{36}$/);
    await local('/control/reply',{id:polled.id,value:{ok:true}});
    assert.equal((await pending).status,200);
  }
  // Reading the computer needs a browser ticket too: the workspace token alone, which an injected agent in the
  // container holds, gets nothing back (the second-round report's V2).
  for (const op of [{op:'list'},{op:'read',session:'private-chat'},{op:'attachment',session:'private-chat',seq:1,index:0},
    {op:'app-messages',session:'private-chat',cursor:0,limit:10}]) {
    assert.equal((await command(op,false)).status,428,op.op+' without a ticket');
    assert.equal((await cloud('/control/request',{...op,webRequest:'00000000-0000-4000-8000-000000000000'})).status,428,op.op+' with a forged ticket');
    const pending = command(op);
    const polled = await (await local('/control/poll',{guardVersion:1})).json();
    assert.equal(polled.command.op,op.op);
    assert.equal(polled.actor,undefined,'a read does not open the execution window on the computer');
    await local('/control/reply',{id:polled.id,value:{ok:true}});
    assert.equal((await pending).status,200);
  }
  await local('/conversations',{id:send.session,mode:'hybrid',cwd:'.',title:'test',events:[],attachments:[]});
  await cloud('/conversations/'+send.session+'/lock',{turn:1,prompt:'test',webRequest:await browserTicket()});
  await cloud('/conversations/'+send.session+'/release',{handover:true});
  assert.equal((await (await local('/conversations/'+send.session+'/takeover-access')).json()).allowed,true);
  await request('/api/v1/logout',{auth:u.auth,body:{}});
  assert.equal((await (await local('/conversations/'+send.session+'/takeover-access')).json()).allowed,false);
  assert.equal((await local('/conversations/'+send.session+'/takeover',{turn:1})).status,428);
  assert.equal((await local('/conversations/'+send.session+'/takeover',{turn:1,localConfirm:true})).status,200);
});

test('device lists are scoped and revocation tears down open sync and web dispatch', async t => {
  const {users:[u,b],request} = await fixture(t);
  const local = (path,body) => request(u.sync+path,{auth:{...u.syncAuth,'x-forwarded-for':'192.0.2.18'},body});
  const cloud = (path,body) => request(u.sync+path,{internal:true,auth:{
    Authorization:'Bearer '+u.worker.workerToken,'x-harness-device':u.worker.workerDevice,
  },body});
  assert.equal((await local('/presence')).status,200);
  const list = await (await request('/api/v1/connections',{auth:u.auth})).json();
  assert.equal(list.devices[0].ip,'192.0.2.18');
  assert.equal(list.devices[0].id,u.device.id);
  assert.ok(list.sessions[0].current);
  assert.ok(!JSON.stringify(list).includes(u.device.token));
  assert.equal((await request('/api/v1/connections/devices',{auth:b.auth,body:{id:u.device.id}})).status,404);
  await request('/api/v1/security/verify',{auth:u.auth,body:{password,purpose:'mac'}});
  const caller = async () => {
    const {ticket} = await (await request('/api/company-os',{auth:u.auth,body:{}})).json();
    return cloud('/control/request',{op:'send',session:'private',key:'msg',text:'test',webRequest:ticket});
  };
  const polling = await local('/control/poll',{guardVersion:1}); // establishes online presence
  assert.equal(polling.status,200);
  const pending = caller();
  const operation = await (await local('/control/poll',{guardVersion:1})).json();
  assert.equal((await local('/control/admit',{id:operation.id})).status,200);
  assert.equal((await request('/api/v1/connections/sessions',{auth:u.auth,body:{id:list.sessions[0].id}})).status,200);
  assert.equal((await pending).status,409);
  assert.equal((await local('/control/admit',{id:operation.id})).status,401);
  const login = await request('/api/v1/login',{body:{email:u.account.email,password}});
  const auth = {Cookie:login.headers.getSetCookie()[0].split(';')[0]};
  const wait = local('/feed?after=10000&wait=1');
  const stopped = assert.rejects(wait);
  await new Promise(resolve=>setTimeout(resolve,100));
  assert.equal((await request('/api/v1/connections/devices',{auth,body:{id:u.device.id}})).status,200);
  await stopped;
  const revoked = await local('/presence');
  assert.equal(revoked.status,401);
  assert.match((await revoked.json()).error,/已被吊销/);
});

test('the immutable capability document is public without login and contains no account data', async t => {
  const { endpoint, platform } = await fixture(t);
  await platform.accounts.create('undisclosed@example.test',password);
  const response = await fetch(endpoint + '/api/v1/capabilities');
  assert.equal(response.status,200);
  assert.equal(response.headers.get('set-cookie'),null);
  assert.equal(response.headers.get('cache-control'),'no-store');
  const manifest = await response.json();
  assert.match(manifest.version,/^\d+\.\d+\.\d+/);
  assert.match(manifest.minPluginVersion,/^\d+\.\d+\.\d+/);
  assert.deepEqual(manifest.loginMethods,['password','browserPairing']);
  assert.equal(manifest.features.sync,true);
  assert.equal(manifest.features.cloudInstance,true);
  assert.equal(manifest.remoteExecutionWindowSeconds,7200);
  assert.equal(manifest.features.remoteControl,true);
  assert.equal(manifest.features.totp,true);
  assert.equal(manifest.features.billing,false);
  assert.equal(manifest.features.webPdf,false);
  assert.ok(!JSON.stringify(manifest).includes('undisclosed@example.test'));
});

test('single-account setup creates one account even when two users submit the link concurrently', async t => {
  let initial;
  const { endpoint, platform } = await fixture(t,{testUsers:[],mode:'single',initialize:{email:'admin@example.test',reportLink:url=>{initial=new URL(url);}}});
  const route = endpoint + initial.pathname;
  assert.equal((await fetch(route + '?ticket=invalid')).status,404);
  assert.match(await (await fetch(route + initial.search)).text(),/设置管理员密码/);
  const submit = () => fetch(route,{method:'POST',body:new URLSearchParams({ticket:initial.searchParams.get('ticket'),password}),redirect:'manual'});
  const results = await Promise.all([submit(),submit()]);
  assert.equal(results.filter(result=>result.status===303).length,1);
  assert.equal(platform.accounts.accountCount(),1);
  assert.equal((await fetch(route + initial.search)).status,404);
  await assert.rejects(platform.accounts.create('second@example.test',password),/单账号模式/);
});

test('the single-account password file initializes the account without a setup link', async t => {
  const root = await mkdtemp(join(tmpdir(),'harness-init-file-'));
  t.after(()=>rm(root,{force:true,recursive:true}));
  const file = join(root,'admin');
  const email = 'from-file@example.test';
  await writeFile(file,password+'\n',{mode:0o600});
  const opts = {testUsers:[],mode:'single',initialize:{email,passwordFile:file,reportLink:()=>assert.fail('Unexpected initialization link')}};
  const { platform, request } = await fixture(t,opts);
  assert.equal(platform.accounts.accountCount(),1);
  assert.equal((await request('/api/v1/login',{body:{email,password}})).status,200);
});

async function beginPairing(request) {
  const verifier = randomBytes(32).toString('base64url');
  const start = await request('/api/v1/pairing/start',{body:{challenge:sha(verifier),name:'Test Mac'}});
  assert.equal(start.status,201);
  const {id,code,authorizationUrl} = await start.json();
  assert.equal(authorizationUrl,publicOrigin+'/account/pair/'+id);
  return {id,code,path:new URL(authorizationUrl).pathname,verifier};
}

test('browser pairing issues one device after approval and preserves the legacy credential boundary', async t => {
  const {users:[alice,bob],request,platform} = await fixture(t);
  const pair = await beginPairing(request);
  const complete = verifier => request('/api/v1/pairing/complete',{body:{id:pair.id,verifier}});
  assert.equal((await complete(pair.verifier)).status,202);
  assert.equal((await complete(randomBytes(32).toString('base64url'))).status,403);
  const anonymous = await request(pair.path,{auth:{'sec-fetch-site':'cross-site'}});
  assert.equal(anonymous.headers.get('location'),'/account/login?pair='+pair.id);
  const loginPage = await request(anonymous.headers.get('location'));
  assert.match(await loginPage.text(),/name="pair"/);
  const review = await (await request(pair.path,{auth:alice.auth})).text();
  assert.match(review,/未验证的设备名称：Test Mac/);
  assert.match(review,/发起配对的网络：/);
  assert.doesNotMatch(review,/不是从你当前所在的网络发起的/);
  const elsewhere = await (await request(pair.path,{auth:{...alice.auth,'x-forwarded-for':'198.51.100.7'}})).text();
  assert.match(elsewhere,/不是从你当前所在的网络发起的/);
  assert.match(elsewhere,/你当前的网络：198\.51\.100\.7/);
  const approve = (code,auth=alice.auth) => request(pair.path,{auth,form:true,body:new URLSearchParams({pairingCode:code})});
  assert.equal((await approve(pair.code,{})).status,303);
  assert.equal((await approve(pair.code,{'Cookie':alice.auth.Cookie,Origin:'https://other.example.test'})).status,403);
  assert.equal((await approve('invalid')).status,400);
  assert.equal((await complete(pair.verifier)).status,202);
  assert.equal((await approve(pair.code)).status,200);
  assert.equal((await approve(pair.code,bob.auth)).status,409);
  const redemptions = await Promise.all([complete(pair.verifier),complete(pair.verifier)]);
  assert.deepEqual(redemptions.map(res=>res.status).sort(),[200,410]);
  const device = await redemptions.find(res=>res.ok).json();
  assert.deepEqual(Object.keys(device).sort(),['accountId','deviceId','deviceToken','spaceId']);
  assert.equal(device.accountId,alice.account.id);
  assert.equal(device.spaceId,alice.account.spaceId);
  assert.notEqual(device.deviceToken,alice.pairing.token);
  assert.equal(platform.accounts.devicesFor(alice.account.id).length,2);

  const native = {Authorization:'Bearer '+device.deviceToken,'x-harness-device':device.deviceToken};
  const legacyAsBrowser = {...alice.deviceAuth,'x-harness-device':alice.device.token};
  assert.equal((await request(alice.sync+'/health',{auth:native})).status,200);
  assert.equal((await request(alice.sync+'/conversations',{auth:native})).status,200);
  assert.equal((await request(alice.sync+'/conversations',{auth:alice.syncAuth})).status,200);
  assert.equal((await request(alice.sync+'/conversations',{auth:legacyAsBrowser})).status,403);
  assert.equal((await request(bob.sync+'/conversations',{auth:native})).status,401);
  assert.equal((await request(alice.sync+'/health',{auth:native,internal:true})).status,403);
  assert.equal((await request('/api/v1/pairing/device/revoke',{auth:native,body:{}})).status,200);
  const revoked = await request(alice.sync+'/conversations',{auth:native});
  assert.equal(revoked.status,401);
  assert.match(await revoked.text(),/吊销/);
});

test('enabled TOTP protects browser pairing and signs out every browser that predates it', async t => {
  const {users:[u],request,platform} = await fixture(t);
  const prior = await request('/api/v1/login',{body:{email:u.account.email,password}});
  const oldCookie = {Cookie:prior.headers.getSetCookie()[0].split(';')[0]};
  const setup = await platform.accounts.beginTotp(platform.accounts.session(u.auth.Cookie.split('=')[1]),password,'127.0.0.1');
  const step = Math.floor(Date.now()/30_000);
  platform.accounts.confirmTotp(platform.accounts.session(u.auth.Cookie.split('=')[1]),totpFixture(setup.secret,step-1),'127.0.0.1');
  const pair = await beginPairing(request);
  const approve = auth => request(pair.path,{auth,form:true,body:new URLSearchParams({pairingCode:pair.code})});
  // Enabling TOTP signs out the other browser, so its old cookie is sent back to the login page.
  const stale = await request(pair.path,{auth:oldCookie});
  assert.equal(stale.status,303);
  assert.equal(stale.headers.get('location'),'/account/login?pair='+pair.id);
  assert.equal((await approve(oldCookie)).status,303);

  const login = await request('/account/login',{form:true,body:new URLSearchParams({email:u.account.email,password,pair:pair.id})});
  const page = await login.text();
  assert.match(page,/二次验证/);
  assert.equal(login.headers.getSetCookie().length,0);
  const challenge = /name="challenge" value="([\w-]+)"/.exec(page)[1];
  const second = await request('/account/login/totp',{form:true,body:new URLSearchParams({challenge,code:totpFixture(setup.secret,step),pair:pair.id})});
  assert.equal(second.status,303);
  assert.equal(second.headers.get('location'),pair.path);
  assert.equal((await approve({Cookie:second.headers.getSetCookie()[0].split(';')[0]})).status,200);
  const result = await request('/api/v1/pairing/complete',{body:{id:pair.id,verifier:pair.verifier}});
  assert.equal(result.status,200);
});

test('pairing cancellation requires the initiation secret and invalidates the browser link', async t => {
  const {request} = await fixture(t,{testUsers:[]});
  const pair = await beginPairing(request);
  const cancel = verifier => request('/api/v1/pairing/cancel',{body:{id:pair.id,verifier}});
  assert.equal((await cancel(randomBytes(32).toString('base64url'))).status,403);
  assert.equal((await cancel(pair.verifier)).status,200);
  assert.equal((await request(pair.path)).status,410);
});

test('an expired pairing cannot be completed and its slot becomes reusable',async () => {
  const {DevicePairings} = await build('src/platform/pairing.ts');
  let now = 1_000;
  const pairings = new DevicePairings(()=>now);
  const verifier = randomBytes(32).toString('base64url');
  const first = pairings.begin(sha(verifier),'Expired Mac','127.0.0.1');
  for (let count = 1; count < 12; count++) pairings.begin(sha(verifier),'Mac','127.0.0.1');
  assert.throws(()=>pairings.begin(sha(verifier),'Mac','127.0.0.1'),{status:429});
  now = first.expires;
  assert.throws(()=>pairings.complete(first.id,verifier,()=>assert.fail('expired pairing issued a device')),{status:410});
  assert.ok(pairings.begin(sha(verifier),'Mac','127.0.0.1').id);
});

test('account navigation separates workspace, devices and security and returns to the requested task after verification', async t => {
  const {users:[user],request,platform}=await fixture(t,{testUsers:['navigation']});
  const {auth}=user;
  const home=await (await request('/account',{auth})).text();
  assert.match(home,/href="\/account\/connections"/);
  assert.match(home,/href="\/account\/security"/);
  assert.doesNotMatch(home,/name="password"|pairing\.json/);
  assert.equal((await request('/account/security')).headers.get('location'),'/account/login');
  const security=await (await request('/account/security',{auth})).text();
  assert.match(security,/设置验证器/);
  const devices=await (await request('/account/connections',{auth})).text();
  assert.match(devices,/连接新电脑/);
  const submit=(path,fields)=>request(path,{auth,form:true,body:new URLSearchParams(fields)});
  platform.accounts.db.exec('UPDATE session_security SET verified=0');
  const denied=await submit('/account/connections/devices',{id:user.device.deviceId});
  assert.equal(denied.status,428);
  assert.match(await denied.text(),/name="destination" value="connections"/);
  const verified=await submit('/account/security/verify',{password,destination:'connections'});
  assert.equal(verified.headers.get('location'),'/account/connections');
  assert.equal((await request(user.drive+'/tree',{auth:user.deviceAuth})).status,200);
});

test('client downloads are public, serve plain release files only, and audit signed-in downloads', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'harness-downloads-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const apk = randomBytes(2048), plugin = randomBytes(512);
  await writeFile(join(dir, 'harness-0.1.apk'), apk);
  await writeFile(join(dir, 'dsh-server-plugin-1.0.0.tgz'), plugin);
  await writeFile(join(dir, 'notes.txt'), 'private');
  await writeFile(join(dir, '.hidden.apk'), 'hidden');
  await mkdir(join(dir, 'folder.tgz'));
  await symlink('/etc/hosts', join(dir, 'escape.txt'));
  const {users:[user],request,platform}=await fixture(t,{testUsers:['downloader'],downloadsDir:dir});
  const {auth}=user;
  assert.match(await (await request('/account',{auth})).text(),/href="\/downloads"/);
  assert.equal((await request('/account/downloads')).headers.get('location'),'/downloads');
  assert.equal((await request('/account/downloads/harness-0.1.apk')).headers.get('location'),'/downloads/harness-0.1.apk');
  const englishDownloads=await (await request('/en/downloads')).text();
  assert.match(englishDownloads,/<html lang="en">/);
  assert.match(englishDownloads,/Download clients/);
  assert.match(englishDownloads,/href="\/downloads\/harness-0\.1\.apk"/);
  assert.match(englishDownloads,/class="back" href="\/"/);
  const anonymous=await request('/downloads/harness-0.1.apk');
  assert.equal(anonymous.status,200);
  assert.equal(sha(Buffer.from(await anonymous.arrayBuffer())),sha(apk));
  const listing=await (await request('/downloads')).text();
  assert.match(listing,/href="\/"/);
  assert.match(await (await request('/downloads',{auth})).text(),/href="\/account"/);
  assert.match(listing,/harness-0\.1\.apk/);
  assert.match(listing,/dsh-server-plugin-1\.0\.0\.tgz/);
  assert.ok(listing.includes(sha(apk)));
  assert.doesNotMatch(listing.slice(listing.indexOf('<main')),/notes\.txt|\.hidden|folder\.tgz|escape\.txt/);
  const got=await request('/downloads/harness-0.1.apk',{auth});
  assert.equal(got.status,200);
  assert.equal(got.headers.get('content-type'),'application/vnd.android.package-archive');
  assert.match(got.headers.get('content-disposition'),/attachment; filename="harness-0\.1\.apk"/);
  assert.equal(sha(Buffer.from(await got.arrayBuffer())),sha(apk));
  const tgz=await request('/downloads/dsh-server-plugin-1.0.0.tgz',{auth});
  assert.equal(sha(Buffer.from(await tgz.arrayBuffer())),sha(plugin));
  for (const name of ['notes.txt','.hidden.apk','folder.tgz','escape.txt','..%2Fnotes.txt','%2E%2E%2Fetc%2Fhosts','missing.apk'])
    assert.equal((await request('/downloads/'+name,{auth})).status,404,name);
  const audited=[...platform.accounts.auditSince(undefined,0)].filter(e=>e.action==='client.download');
  assert.equal(audited.length,2);
});

test('the downloads page says nothing is published when no directory is configured', async t => {
  const {users:[user],request}=await fixture(t,{testUsers:['nodownloads']});
  const page=await (await request('/downloads')).text();
  assert.equal((page.match(/暂未发布/g)??[]).length,2);
});

test('App drive uses the Web space, lists direct children and streams versioned byte ranges',async t=>{
  const {users:[alice,bob],request}=await fixture(t);
  const base='/api/v1/mobile/drive';
  const login=async user=>({Authorization:'Bearer '+(await (await request('/api/v1/mobile/login',{
    body:{email:user.account.email,password}})).json()).token});
  const auth=await login(alice), other=await login(bob);
  const post=(path,body,who=auth)=>request(base+path,{auth:who,body});
  const tree=async(path='',who=auth)=>(await request(base+'/tree?'+new URLSearchParams({path}),{auth:who})).json();
  const root=await tree();
  assert.deepEqual(root.entries,[]);
  assert.equal((await request(base+'/tree',{auth:alice.auth})).status,401);
  assert.equal((await post('/mkdir',{path:'资料'})).status,400);
  assert.equal((await post('/mkdir',{path:'资料',etag:root.etag})).status,200);
  assert.equal((await post('/mkdir',{path:'过期',etag:root.etag})).status,409);
  const filePath='资料/示例 文件.pdf', id=randomUUID(), payload=Buffer.from('%PDF-1.7\nfile bytes');
  const upload={id,path:filePath,size:payload.length,sha256:sha(payload)};
  assert.equal((await post('/uploads',upload)).status,200);
  const part=(who)=>request(base+'/uploads/'+id+'/chunks/0',{auth:who,body:payload,binary:true});
  assert.equal((await part(other)).status,404);
  assert.equal((await part(auth)).status,200);
  assert.deepEqual((await (await post('/uploads',upload)).json()).uploaded,[0]);
  const file=await (await post('/uploads/'+id+'/complete',{})).json();
  const fromWeb=await (await request(alice.drive+'/tree',{auth:alice.auth})).json();
  assert.ok(fromWeb.entries.some(e=>e.etag===file.etag));
  assert.deepEqual((await tree()).entries.map(e=>e.name),['资料']);
  const [entry]=(await tree('资料')).entries;
  assert.equal(entry.name,'示例 文件.pdf');
  assert.equal(entry.reference,'@"'+filePath+'"');
  const scoped=await (await request(base+'/tree?'+new URLSearchParams({path:'资料',cwd:'资料'}),{auth})).json();
  assert.equal(scoped.entries[0].reference,'@"示例 文件.pdf"');
  assert.equal(entry.size,payload.length);
  assert.ok(entry.modified);
  const url=base+'/file?'+new URLSearchParams({path:filePath,etag:file.etag});
  assert.equal((await request(url,{auth:other})).status,404);
  assert.deepEqual((await tree('',other)).entries,[]);
  for(const [range,expected] of [['bytes=0-3','%PDF'],['bytes=-5','bytes'],['bytes=9-','file bytes']]){
    const response=await request(url,{auth:{...auth,range}});
    assert.equal(response.status,206);
    assert.equal(response.headers.get('content-type'),'application/pdf');
    assert.match(response.headers.get('content-range'),/^bytes /);
    assert.equal(await response.text(),expected);
  }
  const full=await request(url,{auth});
  assert.equal(full.status,200);
  assert.equal(await full.text(),payload.toString());
  const invalid=await request(url,{auth:{...auth,range:'bytes=1000-'}});
  assert.equal(invalid.status,416);
  assert.equal(invalid.headers.get('content-range'),'bytes */'+payload.length);
  assert.equal((await post('/move',{path:filePath,to:'资料/新.pdf',etag:'stale'})).status,409);
  const moved=await (await post('/move',{path:filePath,to:'资料/新.pdf',etag:file.etag})).json();
  assert.equal((await post('/remove',{path:moved.path,etag:file.etag})).status,409);
  assert.equal((await post('/remove',{path:moved.path,etag:moved.etag})).status,200);
  assert.deepEqual((await tree('资料')).entries,[]);
});

test('mobile account management shares Web freshness, TOTP, password and immediate revocation rules',async t=>{
  const {request,users:[user,other],platform}=await fixture(t);
  const prefix='/api/v1/mobile';
  const login=async(u,pw=password)=>(await request(prefix+'/login',{body:{email:u.account.email,password:pw}})).json();
  const phone=await login(user), second=await login(user), stranger=await login(other);
  const auth={Authorization:'Bearer '+phone.token};
  const app=(path,body)=>request(prefix+path,{auth,body});
  assert.deepEqual(await (await app('/account')).json(),{email:user.account.email,totp:false});
  const catalog=await (await app('/connections')).json();
  assert.deepEqual(catalog.devices.filter(d=>d.current).map(d=>d.id),[phone.deviceId]);
  assert.ok(catalog.sessions.length>0 && catalog.sessions.every(s=>!s.current));
  platform.accounts.db.prepare('UPDATE session_security SET verified=0 WHERE session_key=(SELECT session_key FROM mobile_devices WHERE device_id=?)').run(phone.deviceId);
  for(const [route,body] of [['/connections/devices',{id:second.deviceId}],['/connections/sessions',{id:'others'}],['/security/begin',{}],['/security/password',{password:'new-test-password-123'}]]) {
    assert.equal((await app(route,body)).status,428);
  }
  const phoneKey=platform.accounts.db.prepare('SELECT session_key AS k FROM mobile_devices WHERE device_id=?').get(phone.deviceId).k;
  platform.accounts.db.prepare('UPDATE session_security SET remote_until=0 WHERE session_key=?').run(phoneKey);
  const macWindow=()=>platform.accounts.checkExecutionWindow(phoneKey,user.account.id,Date.now());
  assert.equal((await app('/verify',{password,purpose:'account'})).status,200);
  assert.equal(macWindow(),false,'verifying for an account change must not open the Mac window');
  assert.equal((await app('/verify',{password})).status,200);
  assert.equal(macWindow(),true,'Apps that predate the purpose field still verify for the Mac');
  assert.equal((await app('/connections/devices',{id:stranger.deviceId})).status,404);
  const next='changed-synthetic-password';
  // The report's one-field request no longer changes the password.
  assert.equal((await app('/security/password',{password:next})).status,401);
  assert.equal((await app('/security/password',{password:next,currentPassword:'wrong-synthetic-password'})).status,401);
  assert.equal((await app('/security/password',{password:next,currentPassword:password})).status,200);
  assert.equal((await request(prefix+'/login',{body:{email:user.account.email,password}})).status,401);
  // A password change signs out every other App and browser; the acting App stays signed in.
  assert.equal((await request(prefix+'/account',{auth:{Authorization:'Bearer '+second.token}})).status,401);
  assert.equal((await app('/account')).status,200);
  assert.equal((await app('/connections/sessions',{id:catalog.sessions[0].id})).status,404);
  const step=Math.floor(Date.now()/30000), setup=await (await app('/security/begin',{currentPassword:next})).json();
  assert.ok(setup.uri.startsWith('otpauth://'));
  const result=await app('/security/confirm',{code:totpFixture(setup.secret,step-1)});
  assert.ok((await result.json()).recoveryCodes.length>0);
  assert.equal((await (await app('/account')).json()).totp,true);
  assert.equal((await app('/security/disable',{password:next,code:totpFixture(setup.secret,step)})).status,200);
  assert.equal((await app('/connections/devices',{id:'others',keep:phone.deviceId})).status,200);
  const stream=await app('/events?scope=shared'), reader=stream.body.getReader();
  await reader.read();
  assert.equal((await app('/logout',{})).status,200);
  await assert.rejects(reader.read());
  assert.equal((await app('/account')).status,401);
  assert.equal(platform.accounts.db.prepare('SELECT count(*) AS n FROM mobile_devices WHERE device_id=?').get(phone.deviceId).n,0);
});

test('a shared question reopens with the active turn, closes on release and never repeats a committed reply as a draft',async t=>{
  const {users:[u],request}=await fixture(t,{testUsers:['alice']});
  const {token}=await (await request('/api/v1/mobile/login',{body:{email:u.account.email,password}})).json();
  const auth={Authorization:'Bearer '+token};
  const id='question-round', prefix='/api/v1/mobile/sessions/'+id;
  const sync=async(route,input)=>{
    const response=await request(u.sync+route,{auth:u.syncAuth,body:input});
    assert.equal(response.status,200,await response.text());
  };
  await sync('/conversations',{id,cwd:'.',mode:'local',events:[],attachments:[]});
  await sync('/conversations/'+id+'/lock',{turn:1,prompt:'测试提问'});
  const card={id:'original',questions:[{id:'format',question:'格式？',options:[{label:'PDF'}]}]};
  const activity={base:0,phase:'running',items:[{id:'reply-19',kind:'reply',text:'已经提交'},
    {id:'tool-20',kind:'tool',name:'ask_user_question',status:'running'}],questions:[card]};
  const cursor=(await (await request(prefix+'/live',{auth})).json()).eventId;
  await sync('/conversations/'+id+'/progress',{turn:1,prompt:'测试提问',text:'',activity});
  const snapshot=await (await request(prefix+'/live',{auth})).json();
  assert.deepEqual(snapshot.questions,[card]);assert.deepEqual(snapshot.items,activity.items);
  assert.equal(snapshot.prompt,'测试提问');assert.equal(snapshot.running,'local');
  assert.equal((await request(prefix+'/answer',{auth,body:{card:'original',answers:[{id:'format',selected:['无效']}]}})).status,400);
  await sync('/conversations/'+id+'/release',{});
  const after=await (await request(prefix+'/live',{auth})).json();
  assert.equal(after.running,null);assert.deepEqual(after.questions,[]);
  const stream=await request('/api/v1/mobile/events?scope=shared&after='+cursor,{auth});
  const reader=stream.body.pipeThrough(new TextDecoderStream()).getReader();
  let frames='';
  try {while(!frames.includes('event: question.closed'))frames+=(await reader.read()).value;}
  finally {await reader.cancel();}
  assert.match(frames,/event: question.open/);assert.match(frames,/event: push.question/);
  assert.doesNotMatch(frames,/event: text.delta/);
});

test('bearer ASR forwards raw audio to the matching account using the Web transcription handler',async t=>{
  const {transcribe}=await build('src/cloud-input.ts');
  const {PANEL_ASR_ROUTE}=await build('src/routes.ts');
  const requests=[];
  const realFetch=globalThis.fetch;
  t.mock.method(globalThis,'fetch',(url,init)=>{
    if(String(url).startsWith('https://dashscope.aliyuncs.com/')){
      requests.push(JSON.parse(init.body));
      return Promise.resolve(Response.json({output:{text:'你好，测试语音'}}));
    }
    return realFetch(url,init);
  });
  const {users:[alice,bob],request,endpoint}=await fixture(t,{async onWorkerRequest(account,req,res){
    assert.equal(req.url,'/'+PANEL_ASR_ROUTE);
    assert.equal(req.headers.authorization,undefined);
    assert.equal(req.headers.cookie,'instance='+account.id);
    const parts=[]; for await(const part of req) parts.push(part);
    const incoming=new Request('https://fixture.test/asr',{method:'POST',headers:{'Content-Type':req.headers['content-type']},body:Buffer.concat(parts)});
    try {res.end(JSON.stringify(await transcribe(incoming,async()=>account.email==='alice@example.test'?'fixture':undefined)));}
    catch(e){res.writeHead(400);res.end(JSON.stringify({error:e.message}));}
  }});
  const tokens=await Promise.all([alice,bob].map(async u=>(await (await request('/api/v1/mobile/login',{body:{email:u.account.email,password}})).json()).token));
  const bytes=Buffer.from('fixture-audio-payload');
  const mobile=(token,body=bytes,mime='audio/mp4')=>fetch(endpoint+'/api/v1/mobile/asr',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':mime},body});
  const expected=await transcribe(new Request('https://fixture.test/asr',{method:'POST',headers:{'Content-Type':'audio/mp4'},body:bytes}),async()=>'fixture');
  assert.deepEqual(await (await mobile(tokens[0])).json(),expected);
  assert.deepEqual(requests[1],requests[0]);
  assert.equal(requests[1].model,'qwen3-asr-flash');
  assert.match((await (await mobile(tokens[1])).json()).error,/当前云端账号配置/);
  assert.match((await (await mobile(tokens[0],bytes,'image/png')).json()).error,/录音格式不支持/);
  assert.match((await (await mobile(tokens[0],Buffer.alloc(0))).json()).error,/录音为空/);
  assert.equal((await mobile(tokens[0],Buffer.alloc(8*1024**2+1))).status,413);
});

test('workspace hosts keep the cloud workspace off the account origin and refuse every account API', async t => {
  const domain = 'harness.example.test';
  const {users:[alice,bob],request,port,platform} = await fixture(t,{workspaceDomain:domain});
  const {request:raw} = await import('node:http');
  const call = (hostname,path,{headers={},method='GET',body}={}) => new Promise((resolve,reject) => {
    const req = raw({host:'127.0.0.1',port,path,method,headers:{host:hostname+':'+port,...headers,...(body?{'content-type':'application/json'}:{})}},res => {
      const chunks=[]; res.on('data',c=>chunks.push(c)); res.on('end',()=>resolve({status:res.statusCode,headers:res.headers,text:Buffer.concat(chunks).toString()}));
    });
    req.on('error',reject); req.end(body ? JSON.stringify(body) : undefined);
  });
  const enter = async user => {
    const start = await call('127.0.0.1','/chat/1?x=1',{headers:{...user.auth,'sec-fetch-mode':'navigate'}});
    assert.equal(start.status,303,start.text);
    const target = new URL(start.headers.location);
    assert.match(target.hostname,/^w-[a-f0-9]{24}\.harness\.example\.test$/);
    assert.equal(target.searchParams.get('to'),'/chat/1?x=1');
    const landed = await call(target.hostname,target.pathname+target.search);
    assert.equal(landed.status,303,landed.text);
    assert.equal(landed.headers.location,'/chat/1?x=1');
    const cookie = landed.headers['set-cookie'][0];
    assert.match(cookie,/^__Host-harness_workspace=[\w-]+; Path=\/; HttpOnly; SameSite=Lax; Max-Age=\d+; Secure$/);
    assert.equal((await call(target.hostname,target.pathname+target.search)).headers.location,'https://harness.example.test/account/login','a ticket works once');
    return {host:target.hostname,origin:'https://'+target.hostname,Cookie:cookie.split(';')[0]};
  };
  const a = await enter(alice), b = await enter(bob);
  assert.notEqual(a.host,b.host);
  assert.ok(!a.host.includes(alice.account.id.slice(0,8)),'the label does not reveal the account');

  const served = JSON.parse((await call(a.host,'/anything',{headers:{Cookie:a.Cookie}})).text);
  assert.equal(served.who,alice.account.id);
  assert.equal(served.cookie,'instance='+alice.account.id,'no account or workspace cookie reaches the Harness');
  assert.equal((await call(a.host,'/anything',{headers:{Cookie:b.Cookie}})).status,401,'another account\'s workspace cookie is refused');
  assert.equal((await call(a.host,'/anything',{headers:{Cookie:alice.auth.Cookie}})).status,401,'the account cookie is not a workspace credential');

  // A compromised workspace page cannot reach account APIs from its own origin.
  const page = {Cookie:a.Cookie,Origin:a.origin};
  for (const [method,path,body] of [['POST','/api/v1/drive/devices',{name:'x',scopes:[alice.account.spaceId]}],['GET','/api/v1/drive/spaces'],
    ['POST','/api/v1/pairing/start',{challenge:'0'.repeat(64),name:'x'}],['GET','/api/v1/connections'],['POST','/api/v1/security/password',{password:'x'.repeat(16)}],
    ['GET','/sync/'+alice.account.id+'/v1/health'],['GET','/api/v1/mobile/account']]) {
    assert.equal((await call(a.host,path,{method,headers:page,body})).status,404,method+' '+path);
  }
  assert.equal((await call(a.host,'/account/security',{headers:page})).headers.location,'https://harness.example.test/account/security');
  assert.equal((await call(a.host,'/api/v1/security',{headers:page})).status,200);
  assert.equal((await call(a.host,'/api/company-os',{method:'POST',headers:{Cookie:a.Cookie,Origin:'https://harness.example.test'},body:{}})).status,403,
    'the workspace origin only accepts its own pages');
  const ticketed = JSON.parse((await call(a.host,'/api/company-os',{method:'POST',headers:page,body:{}})).text);
  assert.match(ticketed.ticket,/^[a-f0-9-]{36}$/);

  // The account origin no longer serves the workspace.
  assert.equal((await request('/api/company-os',{auth:alice.auth,body:{}})).status,404);
  assert.equal((await call('w-'+'0'.repeat(24)+'.'+domain,'/x',{headers:{Cookie:a.Cookie}})).status,404,'an unissued label is unknown');

  // Caddy may certify issued workspace hosts and the account host only.
  assert.equal((await request('/__harness/tls?domain='+a.host)).status,200);
  assert.equal((await request('/__harness/tls?domain=harness.example.test')).status,200);
  assert.equal((await request('/__harness/tls?domain=w-'+'1'.repeat(24)+'.'+domain)).status,404);
  assert.notEqual((await request('/__harness/tls?domain='+a.host,{auth:{'x-forwarded-for':'203.0.113.9'}})).status,200,'only Caddy itself, not a proxied visitor');

  const upgrade = (hostname,headers) => new Promise(resolve => {
    const socket = connect(port,'127.0.0.1',() => socket.write(['GET /socket HTTP/1.1','Host: '+hostname+':'+port,'Connection: Upgrade','Upgrade: websocket',
      'Sec-WebSocket-Version: 13','Sec-WebSocket-Key: '+randomBytes(16).toString('base64'),...Object.entries(headers).map(([k,v])=>k+': '+v),'',''].join('\r\n')));
    let text=''; socket.on('data',c=>{text+=c;}); socket.on('close',()=>resolve(text)); setTimeout(()=>socket.destroy(),500);
  });
  assert.match(await upgrade(a.host,page),/^HTTP\/1\.1 101[\s\S]*/);
  assert.match(await upgrade('127.0.0.1',{...alice.auth,Origin:'https://harness.example.test'}),/^HTTP\/1\.1 403/,'no workspace socket on the account origin');
  assert.match(await upgrade(a.host,{Cookie:a.Cookie,Origin:'https://harness.example.test'}),/^HTTP\/1\.1 403/);

  // Signing out of the account ends the workspace cookie too.
  await request('/api/v1/logout',{auth:alice.auth,body:{}});
  assert.equal((await call(a.host,'/anything',{headers:{Cookie:a.Cookie}})).status,401);
  const back = await call(a.host,'/anything',{headers:{Cookie:a.Cookie,'sec-fetch-mode':'navigate'}});
  assert.equal(back.headers.location,'https://harness.example.test/account/workspace?to=%2Fanything');
  assert.ok(platform);
});

test('workspace labels issued before a restart resolve again for accounts that have a workspace', async () => {
  const {WorkspaceHosts} = await build('src/platform/workspace-hosts.ts');
  const secret = Buffer.alloc(32, 7);
  let now = 1_000_000;
  const before = new WorkspaceHosts('harness.example.test', secret, () => now);
  const host = before.hostname('account-a') + ':443';
  const after = new WorkspaceHosts('harness.example.test', secret, () => now, () => ['account-a']);
  assert.equal(after.account(host), 'account-a');
  assert.equal(after.certifiable(before.hostname('account-a')), true);
  const stranger = new WorkspaceHosts('harness.example.test', secret, () => now, () => []);
  assert.equal(stranger.account(host), undefined, 'an account without a workspace stays unknown');
});

test('a workspace cookie survives a platform restart but not tampering or another account', async () => {
  const {WorkspaceHosts} = await build('src/platform/workspace-hosts.ts');
  const secret = Buffer.alloc(32, 9);
  const now = 1_000_000;
  const before = new WorkspaceHosts('harness.example.test', secret, () => now);
  const ticket = before.ticket('session-token', 'account-a');
  const {cookie} = before.redeem(ticket, 'account-a', () => now + 60_000);
  const after = new WorkspaceHosts('harness.example.test', secret, () => now);
  assert.equal(after.session(cookie, 'account-a'), 'session-token');
  assert.equal(after.session(cookie, 'account-b'), undefined);
  const flipped = Buffer.from(cookie, 'base64url'); flipped[flipped.length - 1] ^= 1;
  assert.equal(after.session(flipped.toString('base64url'), 'account-a'), undefined);
  assert.equal(new WorkspaceHosts('harness.example.test', Buffer.alloc(32, 1), () => now).session(cookie, 'account-a'), undefined);
  assert.equal(new WorkspaceHosts('harness.example.test', secret, () => now + 60_001).session(cookie, 'account-a'), undefined, 'expired');
});

test('refused internal requests and cloud credentials on the public entrance are audited', async t => {
  const { users: [alice, bob], request, platform } = await fixture(t);
  const cloud = { Authorization: 'Bearer ' + alice.worker.workerToken, 'x-harness-device': alice.worker.workerDevice };
  const actions = () => [...platform.accounts.auditSince(undefined, 0)].map(e => e.action + ' ' + (e.target ?? ''));
  // A healthy worker: its own token, its own account, on the internal listener. Nothing recorded.
  assert.notEqual((await request(alice.sync + '/health', { auth: cloud, internal: true })).status, 401);
  assert.equal(actions().filter(a => /internal\.denied|cloud-token\.public/.test(a)).length, 0);
  // Inside the container: no token, a guessed account, a path the internal entrance does not serve.
  assert.equal((await request('/api/v1/drive/spaces/x/tree', { internal: true })).status, 403);
  assert.equal((await request('/sync/00000000-0000-4000-8000-000000000000/v1/health', { auth: cloud, internal: true })).status, 404);
  assert.equal((await request('/account/security', { internal: true })).status, 403);
  // Outside: the worker token and the cloud device token on the public entrance.
  assert.equal((await request(alice.sync + '/health', { auth: cloud })).status, 403);
  assert.equal((await request(alice.drive + '/tree', { auth: { Authorization: 'Bearer ' + alice.worker.workerDevice } })).status, 403);
  const recorded = actions();
  assert.equal(recorded.filter(a => a.startsWith('internal.denied')).length, 3);
  assert.equal(recorded.filter(a => a.startsWith('cloud-token.public')).length, 2);
  assert.ok(recorded.some(a => a.includes('/sync/00000000-0000-4000-8000-000000000000')));
  void bob;
});

test('an operator-supplied home page is served at / and /en with strict headers, and only those two files are read', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'harness-site-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, 'index.html'), '<!doctype html><html lang="zh-CN"><title>首页</title><a href="/en">English</a></html>');
  await writeFile(join(dir, 'en.html'), '<!doctype html><html lang="en"><title>Home</title></html>');
  await writeFile(join(dir, 'secret.html'), 'private');
  const {users:[user],request}=await fixture(t,{testUsers:['visitor'],siteDir:dir});
  const home=await request('/');
  assert.equal(home.status,200);
  assert.match(home.headers.get('content-security-policy'),/default-src 'none'/);
  assert.match(await home.text(),/<title>首页<\/title>/);
  const english=await request('/en');
  assert.equal(english.status,200);
  assert.match(await english.text(),/<title>Home<\/title>/);
  assert.match(await (await request('/en/downloads')).text(),/class="back" href="\/en"/);
  // Signed-in visitors still go to their workspace rather than the home page.
  assert.doesNotMatch(await (await request('/',{auth:user.auth})).text(),/<title>首页<\/title>/);
  for (const path of ['/secret.html','/index.html','/en.html','/site/secret.html']) assert.doesNotMatch(await (await request(path)).text(),/private/);
});
