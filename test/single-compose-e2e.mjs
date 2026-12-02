import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { build } from './bundle.mjs';
import {checkPrivateMobile} from './mobile-private-e2e.mjs';
import manifestFile from '../package.json' with {type:'json'};

const {version} = manifestFile;
const execute = promisify(execFile);
const repo = fileURLToPath(new URL('../',import.meta.url));
const imagePrefix = process.env.SINGLE_COMPOSE_IMAGE_PREFIX;
const nextVersion = process.env.SINGLE_COMPOSE_UPGRADE_VERSION ?? version;
if (!imagePrefix) throw new Error('Set SINGLE_COMPOSE_IMAGE_PREFIX to the locally built paired images');
const dsh = process.env.DSH_CLI ?? '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
const root = await mkdtemp(join(tmpdir(),'harness-single-e2e-'));
const macHome = join(root,'mac-home'), workspace = join(root,'mac-workspace'), coordinator = join(root,'coordinator');
const patch = join(root,'cloud.patch.yml');
const caddy = join(root,'Caddyfile');
const override = join(root,'override.yml');
const email = 'single@example.test', password = 'synthetic-harness-compose-password';
const project = 'harness-single-' + randomUUID().slice(0,8);
const migratedVolume = project + '_migration';
let createdMigration = false;
const lab = process.env.MOBILE_ACCEPTANCE_DIR;
const labPort = Number(process.env.MOBILE_ACCEPTANCE_PORT ?? 18443);
const subnet = lab ? (labPort === 18443 ? 237 : 236) : 238;
const listener = createServer().listen(lab ? labPort : 0,'127.0.0.1');
await once(listener,'listening');
const port = listener.address().port;
await new Promise(done=>listener.close(done));
const origin = 'https://127.0.0.1:' + port;
let mac;
const env = {...process.env,HARNESS_DOMAIN:'127.0.0.1:'+port,HARNESS_ADMIN_EMAIL:email,HARNESS_IMAGE_PREFIX:imagePrefix,HARNESS_VERSION:''};
const docker = (...cmd) => execute('docker',['compose','-p',project,'-f',join(repo,'deploy/single/docker-compose.yml'),'-f',override,...cmd],{env,timeout:120_000});
const json = (path, input, cookie) => fetch(origin+path,{redirect:'manual',method:input?'POST':'GET',headers:{
  ...(input ? {'Content-Type':'application/json'} : {}),...(cookie ? {cookie} : {}),
},body:input && JSON.stringify(input)});
async function until(label, fn, ms=40_000) {
  const end = Date.now()+ms;
  let error;
  do {
    try { const output = await fn(); if (output) return output; }
    catch (cause) { error = cause; }
    await delay(350);
  } while (Date.now() < end);
  throw new Error('Timed out: '+label,{cause:error});
}

try {
  await Promise.all([macHome,workspace,coordinator].map(path=>mkdir(path,{mode:0o700})));
  await writeFile(caddy,`{\n auto_https disable_redirects\n default_sni 127.0.0.1\n skip_install_trust\n}\nhttps://127.0.0.1 {\n tls internal\n reverse_proxy platform-front:14443\n}\n`);
  await writeFile(patch,`- id: agent-default-model
  config: { provider: platform-fixture, model: fixture }
- id: session-log-deepseek
  disabled: true
- id: session-title
  disabled: true
- insert:
    - id: platform-fixture
      name: /opt/harness-profile/model.mjs
`);
  await writeFile(override,`services:
  caddy:
    ports: !override ["127.0.0.1:${port}:443"]
    volumes: [${JSON.stringify(caddy+':/etc/caddy/Caddyfile:ro')}]
  harness:
    environment: { HARNESS_BASE_PROFILE: "1" }
    volumes:
      - ${JSON.stringify(patch+':/opt/harness-profile/cordis.patch.yml:ro')}
      - ${JSON.stringify(join(repo,'test/platform-model.mjs')+':/opt/harness-profile/model.mjs:ro')}
networks:
  front: { ipam: { config: [{ subnet: 10.211.${subnet}.0/28 }] } }
  back: { ipam: { config: [{ subnet: 10.211.${subnet}.16/28 }] } }
  edge: { ipam: { config: [{ subnet: 10.211.${subnet}.32/28 }] } }
  egress: { ipam: { config: [{ subnet: 10.211.${subnet}.48/28 }] } }
`);
  const {stdout} = await docker('config','--format','json');
  const {services} = JSON.parse(stdout);
  assert.equal(services.platform.image, imagePrefix + '-platform:' + version);
  assert.equal(services.harness.image, imagePrefix + '-harness:' + version);
  assert.equal(services.harness.environment.HARNESS_PLUGIN_VERSION, version);
  await docker('up','-d','--no-build','--pull','never');
  const ca = await until('Caddy root',async ()=>(await docker('exec','-T','caddy','cat','/data/caddy/pki/authorities/local/root.crt')).stdout.trim());
  await assert.rejects(fetch(origin+'/healthz'), error => error.cause?.code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || error.cause?.code === 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY');
  setDefaultCACertificates([...getCACertificates("default"),ca]);
  const trust = join(root,'ca.crt');
  await writeFile(trust,ca);
  await until('trusted HTTPS health',async ()=>(await fetch(origin+'/healthz')).ok);
  console.log('Caddy IP SAN and strict CA verification passed');
  const initial = await until('one-time admin setup link',async ()=>
    /https:\/\/127\.0\.0\.1:\d+\/account\/setup\?ticket=[\w-]+/.exec((await docker('logs','--no-color','platform')).stdout)?.[0]);
  const configPage = await fetch(initial);
  assert.equal(configPage.status,200);
  assert.match(await configPage.text(),/设置管理员密码/);
  const setup = await fetch(origin+'/account/setup',{redirect:'manual',method:'POST',body:new URLSearchParams({
    ticket:new URL(initial).searchParams.get('ticket'),password,
  })});
  assert.equal(setup.status,303);
  assert.equal((await fetch(initial)).status,404);
  const manifest = await (await json('/api/v1/capabilities')).json();
  assert.equal(manifest.version,version);
  assert.equal(manifest.features.billing,false);
  await docker('exec','-T','platform','sh','-c','test ! -e /var/run/docker.sock && test ! -e /run/docker.sock && test "$(id -u)" = 1000');
  await docker('exec','-T','harness','sh','-c','test "$(id -u)" = 1000 && grep -Eq "^CapEff:[[:space:]]+0+$" /proc/self/status && grep -Eq "^NoNewPrivs:[[:space:]]+1$" /proc/self/status');
  assert.doesNotMatch((await docker('ps','--format','{{.Service}} {{.Ports}}')).stdout,/0.0.0.0|3081->|14443->|14444->/);
  const login = await json('/api/v1/login',{email,password});
  assert.equal(login.status,200);
  const cookie = login.headers.getSetCookie()[0].split(';')[0];
  const {startBrowserEnrollment} = await build('src/enrollment.ts');
  const pairingRequest = await startBrowserEnrollment(macHome,{server:origin,workspace,skillRoots:[],replace:false},
    AbortSignal.timeout(15_000));
  const authorized = await fetch(pairingRequest.authorizationUrl,{redirect:'manual',method:'POST',headers:{cookie},
    body:new URLSearchParams({pairingCode:pairingRequest.code})});
  assert.equal(authorized.status,200);
  assert.match(await authorized.text(),/已授权设备/);
  const paired = await pairingRequest.complete(AbortSignal.timeout(15_000));
  assert.ok(paired);
  const device = paired.settings;
  const pairing = {url:device.handoff.url,token:device.handoff.token,spaceId:device.spaceId};
  console.log('The Mac paired over trusted IP HTTPS without a downloaded file');
  const headers = {Authorization:'Bearer '+pairing.token,'x-harness-device':device.deviceToken};
  const broker = async (path, body) => {
    const res = await fetch(pairing.url+'/v1'+path,{method:body?'POST':'GET',headers:{
      ...headers,...(body?{'Content-Type':'application/json'}:{}),
    },body:body && JSON.stringify(body)});
    assert.ok(res.ok,`Broker HTTP ${res.status}: ${path}`);
    return res.json();
  };
  const macPatch = join(root,'mac.patch.yml');
  const fixture = join(root,'sync-host.mjs');
  await writeFile(fixture,await readFile(join(repo,'test/sync-host.mjs')));
  const peerModel = join(root,'peer-model.mjs');
  await writeFile(peerModel,await readFile(join(repo,'test/platform-model.mjs')));
  await writeFile(macPatch,`- id: agent-default-model
  config: { provider: sync-test-local, model: fixture }
- id: session-log-deepseek
  disabled: true
- id: session-title
  disabled: true
- insert:
    - id: sync-fixture
      name: ${JSON.stringify(fixture)}
    - id: platform-fixture
      name: ${JSON.stringify(peerModel)}
`);
  const local = {cwd:workspace,env:{...process.env,DSH_HOME:macHome,HOME:macHome,NODE_EXTRA_CA_CERTS:trust,
    DSH_AGENTS_HOME:join(macHome,'empty-agents'),DSH_TELEMETRY_MODE:'DISABLED',SYNC_SLOW_SIDE:'local',SYNC_SIDE:'local',SYNC_WORKSPACE:workspace,SYNC_COORDINATOR:coordinator}};
  await execute(dsh,['web','--dump-config'],{...local,timeout:30_000});
  await execute(dsh,['plugin','--profile','web','add',join(repo,'dsh-server-plugin-'+version+'.tgz')],{...local,timeout:30_000});
  mac = spawn(dsh,['web','--patch',macPatch,'--host','127.0.0.1','--port','0','--no-open'],{...local,stdio:['pipe','pipe','pipe']});
  let macOutput = '';
  for (const stream of [mac.stdout,mac.stderr]) stream.setEncoding('utf8').on('data',chunk=>{macOutput=(macOutput+chunk).slice(-12000);});
  const macUrl = await until('temporary Mac Harness Web',()=>/dsh web:\s*(http:\/\/127\.0\.0\.1:\d+\/[^\s]*)/i.exec(macOutput)?.[1]).catch(()=>{throw new Error('Mac test web failed: '+macOutput.replace(/([?&]token=)[^\\s&]+/g,'$1[redacted]').slice(-2400));});
  const macLogin = await fetch(macUrl,{redirect:'manual'});
  const macCookie = macLogin.headers.getSetCookie().map(c=>c.split(';')[0]).join('; ');
  await macLogin.body?.cancel();
  const id = 'single-' + randomUUID();
  await broker('/conversations',{id,title:'Single-account acceptance',cwd:'.',mode:'cloud',attachments:[],
    events:[{type:'working-directory/change',time:Date.now(),data:{cwd:workspace}}]});
  await broker('/conversations/'+id+'/messages',{id:randomUUID(),text:'private-alice'});
  const journal = async (marker) => JSON.stringify(await broker('/conversations/'+id+'/events?from=0')).includes(marker);
  await until('cloud turn',()=>journal('OK private-alice'),90_000);
  assert.equal(await until('cloud output on Mac',()=>readFile(join(workspace,'tenant-note.txt'),'utf8')),'private-alice');
  await writeFile(join(workspace,'from-mac.txt'),'synthetic Mac file');
  await until('Mac output in cloud',async ()=>(await docker('exec','-T','harness','cat','/instance/workspace/from-mac.txt')).stdout==='synthetic Mac file');
  const assertWeb = () => until('static worker accepts gateway Web token',async () => {
    const response = await json('/',null,cookie);
    const html = await response.text();
    if (response.ok && html.includes('<!')) return response;
  });
  assert.equal((await assertWeb()).headers.get('strict-transport-security'),'max-age=31536000');
  await broker('/conversations/'+id+'/mode',{mode:'local'});
  const action = randomUUID();
  await writeFile(join(coordinator,'local-cmd-'+action+'.json'),JSON.stringify({id:action,op:'say',conversationId:id,text:'single back on Mac'}));
  await until('Mac continuation',()=>journal('LOCAL:single back on Mac'));

  console.log('The same conversation and files reached both execution locations');
  const mobileBase = '/api/v1/mobile';
  const deviceLogin = await json(mobileBase+'/login',{email,password});
  assert.equal(deviceLogin.headers.get('set-cookie'),null);
  const app = await deviceLogin.json();
  const mobile = (path,input)=>fetch(origin+mobileBase+path,{method:input?'POST':'GET',
    headers:{Authorization:'Bearer '+app.token,'Content-Type':'application/json'},body:input && JSON.stringify(input)});
  if (lab) {
    await mkdir(lab,{recursive:true,mode:0o700});
    await writeFile(join(lab,'ca.crt'),ca);
    const directory=join(root,'手机私有会话测试');
    await mkdir(directory);
    const grant=async(input)=>{
      const response=await fetch(new URL('/api/company-os',macUrl),{method:'POST',headers:{cookie:macCookie,
        origin:new URL(macUrl).origin,'content-type':'application/json'},body:JSON.stringify({action:'mac-grant',...input})});
      assert.equal(response.status,200);
    };
    await grant({kind:'enabled',enabled:true});
    for(const client of ['iOS','Android']){
      const sessionId='private-'+client.toLowerCase()+'-'+randomUUID(), id=randomUUID();
      await writeFile(join(coordinator,'local-cmd-'+id+'.json'),JSON.stringify({
        id,op:'create',native:true,cwd:directory,sessionId,text:client+' 私有会话恢复验收'}));
      await until('native private fixture',()=>readFile(join(coordinator,'local-res-'+id+'.json')));
      await grant({kind:'session',key:sessionId,enabled:true});
    }
    await writeFile(join(lab,'ready.json'),JSON.stringify({origin,workspace,root,project}));
    console.log('Isolated mobile acceptance instance ready');
    await until('all mobile clients have finished',()=>readFile(join(lab,'finished'),'utf8'),4*60*60_000);
  }
  const listed = await (await mobile('/sessions?q=Single')).json();
  assert.ok(listed.workspaces.flatMap(w=>w.sessions).some(s=>s.id===id));
  const created = await mobile('/sessions',{cwd:'.',mode:'cloud',title:'Mobile acceptance',permission:'read-only',model:{provider:'platform-fixture',model:'fixture-alt'}});
  assert.equal(created.status,201,await created.clone().text());
  const appId = (await created.json()).id;
  const appRoute = '/sessions/'+appId;
  const appRequest = async (path,input,status=200) => {
    const response = await mobile(path,input);
    const body = await response.json();
    assert.equal(response.status,status,JSON.stringify(body)); return body;
  };
  const models=await appRequest('/models');
  assert.ok(models.items.some(m=>m.model==='fixture-alt' && m.label==='Alternate Fixture'));
  const presets=await appRequest('/permission-presets');
  assert.ok(presets.items.some(p=>p.id==='read-only' && p.label==='仅可查看'));
  assert.ok(!presets.items.some(p=>p.id==='auto'));
  const listedSession=async()=>(await appRequest('/sessions?catalog=deferred')).workspaces.flatMap(w=>w.sessions).find(s=>s.id===appId);
  await until('composer snapshot',async()=>{const s=await listedSession();return s.permission?.preset==='read-only' && s.model?.model==='fixture-alt';});
  await appRequest(appRoute+'/permission',{preset:'missing-preset'},400);
  await appRequest(appRoute+'/model',{provider:'platform-fixture',model:'missing-model'},400);
  await appRequest(appRoute+'/send',{text:'private-selected'});
  await until('chosen model actually ran',async()=>(await appRequest(appRoute+'/messages')).items.some(m=>m.text==='model=fixture-alt'));
  await appRequest(appRoute+'/model',{provider:'platform-fixture',model:'fixture'});
  await appRequest(appRoute+'/permission',{preset:'workspace-write'});
  await appRequest(appRoute+'/send',{text:'private-mobile',files:['missing-mobile-file.pdf']},404);
  await appRequest(appRoute+'/send',{text:'private-mobile',files:['from-mac.txt']});
  const texts = async ()=>(await appRequest(appRoute+'/messages')).items.flatMap(row=>typeof row.text==='string' ? [row.text] : []);
  await until('App cloud turn',async()=>(await texts()).includes('OK private-mobile'));
  assert.ok((await texts()).some(t=>t.includes('from-mac.txt')));
  await until('idle hybrid switch',async()=>(await mobile(appRoute+'/mode',{mode:'hybrid'})).ok);
  await appRequest(appRoute+'/send',{text:'本机执行'},428);
  assert.ok(!(await texts()).includes('本机执行'));
  const spokenLocal = '在本地电脑上，，看一下北京未来七天的天气。';
  await appRequest(appRoute+'/send',{text:spokenLocal},428);
  assert.ok(!(await texts()).includes(spokenLocal));
  await until('idle mode switch',async()=>(await mobile(appRoute+'/mode',{mode:'local'})).ok);
  await appRequest(appRoute+'/send',{text:'before verification'},428);
  await appRequest(appRoute+'/permission',{preset:'read-only'},428);
  await appRequest(appRoute+'/model',{provider:'sync-test-local',model:'fixture'},428);
  assert.equal((await listedSession()).permission.preset,'workspace-write');
  await appRequest(appRoute+'/mode',{mode:'hybrid'});
  await appRequest(appRoute+'/send',{text:'去我电脑上找验收文稿'});
  await until('agent handoff waits for verified device',async()=>(await listedSession()).handoffTarget==='local');
  assert.ok(!(await texts()).includes('LOCAL:待接手任务：本机核对验收文稿'));
  await appRequest('/verify',{password});
  await until('verified desktop accepted delegated task',async()=>(await texts()).includes('LOCAL:待接手任务：本机核对验收文稿'));
  assert.ok(!(await texts()).some(text=>text.startsWith('待接手任务：')), 'the handoff instruction must stay out of user messages');
  await until('agent handoff completed',async()=>!(await broker('/conversations/'+appId)).lock);

  await until('both shared replicas available',async()=>(await mobile(appRoute+'/send',{key:'hybrid-local-acceptance',text:'本机执行'})).ok);
  await until('hybrid mobile shortcut executed locally',async()=>(await texts()).includes('LOCAL:本机执行'));
  await until('directed local turn released',async()=>!(await broker('/conversations/'+appId)).lock);
  assert.equal((await listedSession()).mode,'hybrid');
  await appRequest(appRoute+'/send',{text:'private-followup'});
  await until('ordinary mobile followup executed in cloud',async()=>(await texts()).includes('OK private-followup'));
  await until('return to fixed local mode',async()=>(await mobile(appRoute+'/mode',{mode:'local'})).ok);
  const localModels=await appRequest('/models?sessionId='+appId);
  assert.ok(localModels.items.some(m=>m.provider==='sync-test-local'));
  const alternate={provider:'platform-fixture',model:'fixture-alt'};
  const nativeModel=async(selection)=>{
    const key=randomUUID();
    await writeFile(join(coordinator,'local-cmd-'+key+'.json'),JSON.stringify({id:key,op:'model',conversationId:appId,selection}));
    const response=await until('native model selector',async()=>JSON.parse(await readFile(join(coordinator,'local-res-'+key+'.json'),'utf8')));
    assert.ok(!response.error,response.error);
    return response;
  };
  await appRequest(appRoute+'/model',alternate);
  assert.equal((await nativeModel()).model,'fixture-alt');
  await appRequest(appRoute+'/mode',{mode:'cloud'});
  await until('cloud selector mirrors selected local model',async()=>(await listedSession()).model?.model==='fixture-alt');
  await appRequest(appRoute+'/send',{text:'private-selected'});
  await until('same model runs on peer',async()=>(await texts()).filter(t=>t==='model=fixture-alt').length===2);
  await appRequest(appRoute+'/model',{provider:'platform-fixture',model:'fixture'});
  await until('native local selector mirrors cloud choice',async()=>(await nativeModel()).model==='fixture');
  await nativeModel(alternate);
  await until('native desktop choice reaches mobile cloud session',async()=>(await listedSession()).model?.model==='fixture-alt');
  await appRequest(appRoute+'/mode',{mode:'local'});
  await appRequest(appRoute+'/model',{provider:'sync-test-local',model:'fixture'});
  await appRequest(appRoute+'/permission',{preset:'read-only'});
  await until('local permission accepted',async()=>{const s=await listedSession();return s.permission?.preset==='read-only' && !s.permission.pending;});
  await appRequest(appRoute+'/permission',{preset:'workspace-write'});
  await until('shared Mac replica ready',async()=>(await mobile(appRoute+'/send',{key:'fixture-mobile-1',text:'mobile Mac admitted'})).ok);
  await until('native Mac agent executed',async()=>(await texts()).includes('LOCAL:mobile Mac admitted'));
  await appRequest(appRoute+'/send',{text:'提问卡片测试Web'});
  const card = await until('live question after reopening',async()=>(await appRequest(appRoute+'/live')).questions[0]);
  assert.equal(card.questions.length,2);
  await appRequest(appRoute+'/answer',{card:card.id,answers:[{id:'format',selected:['unknown']}]},400);
  await appRequest(appRoute+'/answer',{card:card.id,answers:[{id:'format',selected:['PDF']},{id:'filename',selected:[],custom:'测试文稿'}]});
  await until('local native question resumed',async()=>(await texts()).includes('收到卡片回答'));
  assert.equal((await appRequest(appRoute+'/live')).questions.length,0);
  await appRequest(appRoute+'/answer',{card:card.id,skip:true},409);
  for (const outcome of ['allowed-once','rejected']) {
    const prompt = 'APPROVE-mobile-'+outcome;
    await appRequest(appRoute+'/send',{text:prompt});
    const approval = await until('native Mac approval',async()=>(await appRequest('/approvals')).items.find(a=>a.conversationId===appId && a.reason===prompt));
    await appRequest('/approvals/'+approval.id,{outcome});
    await until('Mac applied approval '+outcome,async()=>(await texts()).includes('LOCAL:'+prompt+':'+outcome));
    assert.ok(!(await broker('/conversations/'+appId+'/approvals')).some(a=>a.id===approval.id));
  }
  await appRequest(appRoute+'/send',{text:'mobile SLOW stop'});
  await until('slow Mac task entered model',()=>readFile(join(coordinator,'local-slow-started'),'utf8'));
  await appRequest(appRoute+'/stop',{});
  await until('App stopped running Mac turn',async()=>!(await broker('/conversations/'+appId)).lock);
  const links = join(macHome,'company-os-sync','links');
  const {readdir} = await import('node:fs/promises');
  const link = (await Promise.all((await readdir(links)).filter(n=>n.endsWith('.json')).map(async n=>JSON.parse(await readFile(join(links,n),'utf8'))))).find(l=>l.conversationId===appId);
  // Use the same verified browser session on both sides of the local disconnect.
  const verifiedBrowser = await json('/api/v1/security/verify',{password,purpose:'mac'},cookie);
  assert.equal(verifiedBrowser.status,200);
  const linkName = createHash('sha256').update(appId).digest('hex').slice(0,40) + '.json';
  const workerLink = await docker('exec','-T','harness','cat','/instance/home/company-os-sync/links/' + linkName);
  const cloudSessionId = JSON.parse(workerLink.stdout).sessionId;
  const webSend = text => fetch(origin+'/api/company-os',{method:'POST',
    headers:{cookie,origin,'content-type':'application/json'},
    body:JSON.stringify({action:'relay-input',id:cloudSessionId,key:randomUUID(),text})});
  const beforeDisconnect = await webSend('web before disconnect');
  assert.equal(beforeDisconnect.status,200);
  assert.equal((await beforeDisconnect.json()).handled,true);
  await until('verified Web turn ran on Mac',async()=>(await texts()).includes('LOCAL:web before disconnect'));
  const disconnected = await fetch(new URL('/api/company-os',macUrl),{method:'POST',headers:{cookie:macCookie,
    origin:new URL(macUrl).origin,'content-type':'application/json'},body:JSON.stringify({action:'mac-disconnect',id:link.sessionId})});
  assert.equal(disconnected.status,200,await disconnected.text());
  const webDenied = await webSend('blocked Web turn');
  assert.equal(webDenied.status,409);
  assert.match(await webDenied.text(),/断开/);
  const cloudAfter = await appRequest('/sessions',{cwd:'.',mode:'cloud',title:'Cloud after local disconnect'},201);
  const separate = '/sessions/'+cloudAfter.id;
  await appRequest(separate+'/send',{text:'private-independent'});
  await until('separate cloud session still works',async()=>(await appRequest(separate+'/messages')).items
    .some(row=>row.text==='OK private-independent'));
  assert.ok(!(await texts()).some(line=>line.includes('blocked Web turn')));
  const denial = await appRequest(appRoute+'/send',{text:'blocked mobile command'},409);
  assert.match(denial.error,/断开/);
  assert.ok(!(await texts()).some(t=>t.includes('blocked mobile command')));
  const macAudit = await readFile(join(macHome,'company-os-sync','remote-control.log'),'utf8');
  assert.match(macAudit,/"op":"disconnect"/); assert.match(macAudit,/"result":"denied"/);
  await checkPrivateMobile({origin,cookie,password,email,root,coordinator,macUrl,macCookie,until,broker,docker});
  const platformAudit = (await docker('exec','-T','platform','node','platform.js','audit','--account',email,'--since','1d')).stdout.trim().split('\n').map(JSON.parse);
  for (const localRecord of macAudit.trim().split('\n').map(JSON.parse).filter(r=>r.op==='shared-decision' || r.result==='denied')) {
    assert.ok(platformAudit.some(r=>r.action==='mac.'+localRecord.op && r.result===localRecord.result &&
      JSON.parse(r.target).requestId===localRecord.requestId));
  }
  console.log('App on trusted HTTPS: Docker and Mac turns, two approvals, native disconnect and denial passed');
  env.HARNESS_VERSION = nextVersion;
  await docker('up','-d','--force-recreate','--no-build','--pull','never','platform','harness');
  await until('recreated platform and saved browser session', async () => {
    const capabilities = await json('/api/v1/capabilities');
    if (!capabilities.ok || (await capabilities.json()).version !== nextVersion) return;
    return (await json('/account',null,cookie)).status === 200;
  });
  const spaces = await fetch(origin+'/api/v1/drive/spaces',{headers:{Authorization:'Bearer ' + device.deviceToken}});
  assert.ok(spaces.ok);
  assert.ok((await spaces.json()).spaces.some(space=>space.id===pairing.spaceId));
  assert.ok(await journal('LOCAL:single back on Mac'));
  await assertWeb();
  const presenceAfter = await until('recreated cloud worker online', async () => {
    const presence = await broker('/presence');
    if (typeof presence.cloud === 'number' && presence.cloud < 10_000) return presence;
  }, 75_000);
  assert.ok(presenceAfter.cloud >= 0);
  await broker('/conversations/'+id+'/mode',{mode:'cloud'});
  await broker('/conversations/'+id+'/messages',{id:randomUUID(),text:'private-resumed'});
  try {
    await until('Harness sees conversation after recreation',()=>journal('OK private-resumed'),25_000);
  } catch (error) {
    const meta = await broker('/conversations/'+id);
    const journalData = await broker('/conversations/'+id+'/events?from=0');
    console.error('Synthetic conversation diagnostics', { mode:meta.mode, count:meta.count, lockedBy:meta.lock?.side,
      eventTypes:journalData.events?.slice(-12).map(event=>event.type), lastTurn:JSON.stringify(journalData.events?.findLast(event=>event.type==='turn/end')?.data), newPrompt:JSON.stringify(journalData).includes('private-resumed') });
    throw error;
  }
  console.log('Single Compose: HTTPS, one-time setup, no Docker socket, Mac pairing, file sync both ways, shared execution switching, and persistence passed');

  // The same command users run against stopped named volumes, with an independent output volume.
  await docker('stop','platform','harness');
  const role = imagePrefix + '-platform:' + nextVersion;
  const run = (...args) => execute('docker',['run','--rm','--network','none',...args],{timeout:30_000});
  await execute('docker',['volume','create',migratedVolume]);
  createdMigration = true;
  const output = ['--mount','type=volume,src='+migratedVolume+',dst=/migration'];
  await run('--user','0:0',...output,role,'chown','1000:1000','/migration');
  await run(...output,
    '--mount','type=volume,src='+project+'_platform_data,dst=/data,readonly',
    '--mount','type=volume,src='+project+'_instance,dst=/instance,readonly',
    '-e','HARNESS_DEPLOYMENT_MODE=single',role,'node','platform.js','migrate','single-to-multi','/migration/data');
  const digest = createHash('sha256').update(device.deviceToken).digest('hex');
  await run(...output,role,'node','--input-type=module','-e',`
    import assert from 'node:assert/strict';
    import {DatabaseSync} from 'node:sqlite';
    import {existsSync,readdirSync,readFileSync} from 'node:fs';
    const [user,space,device,id] = process.argv.slice(1);
    const root = '/migration/data';
    const account = new DatabaseSync(root+'/platform.sqlite',{readOnly:true});
    assert.equal(account.prepare('select spaceId from accounts where id=?').get(user)?.spaceId,space);
    assert.equal(account.prepare('select 1 as existsFlag from devices where account_id=? and token=? and revoked=0').get(user,device)?.existsFlag,1);
    account.close();
    const journal = new DatabaseSync(root+'/sync/'+user+'.sqlite',{readOnly:true});
    assert.ok(journal.prepare('select count(*) as count from conversation_events where conversation_id=?').get(id).count > 0);
    journal.close();
    const instance = root+'/instances/'+user;
    assert.equal(readFileSync(instance+'/workspace/from-mac.txt','utf8'),'synthetic Mac file');
    assert.ok(readdirSync(instance+'/home/sessions').length > 0);
    assert.equal(existsSync(instance+'/run/web-token.json'),false);
  `,device.userId,pairing.spaceId,digest,id);
  console.log('The migration command preserved the paired device, shared journal, native session and workspace data');

} finally {
  mac?.kill('SIGTERM');
  await docker('down','--volumes').catch(()=>{});
  if (createdMigration) await execute('docker',['volume','rm',migratedVolume]).catch(()=>{});
  await rm(root,{recursive:true,force:true});
}
