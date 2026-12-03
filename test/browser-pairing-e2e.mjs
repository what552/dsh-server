import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import manifest from '../package.json' with {type:'json'};
import { createPlatform } from '../packages/server/dist/platform.js';
import { totpFixture } from './totp-fixture.mjs';

const exec = promisify(execFile);
const dsh = process.env.DSH_CLI ?? '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
const plugin = fileURLToPath(new URL('../dsh-server-plugin-'+manifest.version+'.tgz',import.meta.url));
const root = await mkdtemp(join(tmpdir(),'harness-browser-pairing-'));
const home = join(root,'home'), workspace = join(root,'workspace');
const masterKeyFile = join(root,'test.key');
const coordinator = join(root,'coordinator'), patch = join(root,'web.patch.yml');
const email = 'pairing-fixture@example.test', password = 'synthetic-harness-pairing-password';
let platform, browser, harness, harnessClosed;

async function until(label, fn, timeout = 40_000) {
  const deadline = Date.now()+timeout;
  do {
    const result = await fn();
    if (result) return result;
    await delay(350);
  } while (Date.now()<deadline);
  throw new Error('Timed out: '+label);
}

try {
  await Promise.all([mkdir(home),mkdir(workspace),mkdir(coordinator),writeFile(masterKeyFile,Buffer.alloc(32,23),{mode:0o600})]);
  const reservation = createServer().listen(0,'127.0.0.1');
  await once(reservation,'listening');
  const {port} = reservation.address();
  await new Promise(done=>reservation.close(done));
  const publicUrl = 'http://127.0.0.1:'+port;
  platform = await createPlatform({dataDir:join(root,'platform'),masterKeyFile,publicUrl,
    workerFactory:async()=>{throw new Error('This pairing fixture uses only its local worker');}});
  platform.server.listen(port,'127.0.0.1');
  await once(platform.server,'listening');
  const account = await platform.accounts.create(email,password);
  const fixture = join(root,'sync-host.mjs');
  await copyFile(new URL('./sync-host.mjs',import.meta.url),fixture);
  await writeFile(patch,`- id: agent-default-model
  config: { provider: sync-test-local, model: fixture }
- id: session-log-deepseek
  disabled: true
- id: session-title
  disabled: true
- insert:
    - id: sync-fixture
      name: ${JSON.stringify(fixture)}
`,{mode:0o600});
  const env = {...process.env,DSH_HOME:home,HOME:home,DSH_TELEMETRY_MODE:'DISABLED',
    DSH_AGENTS_HOME:join(home,'empty-agents'),SYNC_SIDE:'local',SYNC_WORKSPACE:workspace,SYNC_COORDINATOR:coordinator};
  await exec(dsh,['web','--dump-config'],{cwd:workspace,env,timeout:30_000});
  await exec(dsh,['plugin','--profile','web','add',plugin],{cwd:workspace,env,timeout:30_000});
  harness = spawn(dsh,['web','--patch',patch,'--host','127.0.0.1','--port','0','--no-open'],{cwd:workspace,env,stdio:['ignore','pipe','pipe']});
  harnessClosed = once(harness,'close');
  let output = '';
  for (const stream of [harness.stdout,harness.stderr]) stream.setEncoding('utf8').on('data',chunk=>{output=(output+chunk).slice(-12_000);});
  const local = await until('isolated native Harness Web',()=>{
    if (harness.exitCode !== null) throw new Error('Fixture exit '+harness.exitCode+'\n'+output.replace(/([?&]token=)[^\s&]+/g,'$1[redacted]'));
    return /dsh web:\s*(http:\/\/127\.0\.0\.1:\d+\/[^\s]*)/i.exec(output)?.[1];
  });
  browser = await chromium.launch({executablePath:process.env.SYNC_BROWSER});
  const context = await browser.newContext({locale:'zh-CN',viewport:{width:1200,height:850}});
  const page = await context.newPage();
  for (const name of [/^(继续|Continue)$/i,/^(知道了|Got it)$/i]) {
    await page.addLocatorHandler(page.getByRole('button',{name}).first(),button=>button.click());
  }
  await page.goto(local);
  await page.getByRole('button',{name:'网盘设置',exact:true}).click();
  assert.equal(await page.getByRole('link',{name:/登录 harness/}).getAttribute('href'),'https://harness.chatreg.online/account/login');
  assert.equal(await page.getByLabel('同步服务地址').count(),0);
  await page.getByRole('button',{name:'自建服务',exact:true}).click();
  await page.getByLabel('同步服务地址').fill(publicUrl);
  const [accountTab] = await Promise.all([
    context.waitForEvent('page'),page.getByRole('link',{name:'打开网页账号'}).click(),
  ]);
  await accountTab.getByLabel('邮箱').waitFor();
  assert.equal(new URL(accountTab.url()).pathname,'/account/login');
  await accountTab.close();
  await page.getByLabel('同步目录').fill(workspace);
  const setup = page.locator('.cos-config');
  assert.equal(await setup.locator('input[type=file],input[type=password]').count(),0);
  const [authorize] = await Promise.all([
    context.waitForEvent('page'),page.getByRole('button',{name:'网页登录并授权'}).click(),
  ]);
  const pairingCode = await page.locator('.cos-pair-code').innerText();
  assert.match(pairingCode,/^\d{6}$/);

  const logged = await platform.accounts.login(email,password,'127.0.0.1');
  const login = platform.accounts.session(logged.token);
  const {secret} = await platform.accounts.beginTotp(login,password,'127.0.0.1');
  const step = Math.floor(Date.now()/30_000);
  platform.accounts.confirmTotp(login,totpFixture(secret,step-1),'127.0.0.1');
  platform.accounts.logout(login);
  await authorize.setViewportSize({width:360,height:780});
  await authorize.getByLabel('邮箱').waitFor();
  assert.equal(await authorize.evaluate(()=>window.opener),null);
  assert.equal(new URL(authorize.url()).origin,publicUrl);
  await authorize.getByLabel('邮箱').fill(email);
  await authorize.getByLabel('密码').fill(password);
  await authorize.getByRole('button',{name:'登录',exact:true}).click();
  await authorize.getByRole('heading',{name:'二次验证'}).waitFor();
  assert.ok(await authorize.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await authorize.getByText('使用恢复码',{exact:true}).click();
  await authorize.getByLabel('恢复码',{exact:true}).fill('example-code');
  await authorize.getByText('使用恢复码',{exact:true}).click();
  await authorize.getByLabel('验证码',{exact:true}).fill(totpFixture(secret));
  await authorize.getByRole('button',{name:'登录',exact:true}).click();
  await authorize.getByRole('heading',{name:'授权 Harness 设备'}).waitFor();
  await authorize.getByLabel('Harness 配对码').fill(pairingCode);
  await authorize.getByRole('button',{name:'授权设备'}).click();
  await authorize.getByRole('heading',{name:'已授权设备'}).waitFor();

  await page.bringToFront();
  await until('saved pairing and ready drive',async () => {
    const response = await page.request.post(new URL('/api/company-os',page.url()).href,{data:{action:'configuration'}});
    if (!response.ok()) return;
    const config = await response.json();
    if (config.error) throw new Error(config.error);
    return config.ready && config.configured;
  });
  await page.getByRole('button',{name:'网盘',exact:true}).click();
  await page.getByRole('button',{name:'网盘设置',exact:true}).click();
  await page.getByRole('heading',{name:'已配对',exact:true}).waitFor();
  assert.equal(await page.getByRole('link',{name:'打开网页账号'}).getAttribute('href'),publicUrl+'/account');
  await page.getByRole('button',{name:'测试连接',exact:true}).click();
  await page.getByText('连接正常。',{exact:true}).waitFor();
  const settings = JSON.parse(await readFile(join(home,'company-os-sync.json'),'utf8'));
  assert.equal(settings.userId,account.id);
  assert.equal(settings.handoff.token,settings.deviceToken);
  assert.notEqual(settings.handoff.token,account.localToken);
  assert.equal(settings.password,undefined);
  const auth = {Authorization:'Bearer '+settings.deviceToken};
  await writeFile(join(workspace,'browser-pairing-fixture.txt'),'browser pairing works');
  await until('paired drive file',async () => {
    const response = await fetch(publicUrl+'/api/v1/drive/spaces/'+settings.spaceId+'/tree',{headers:auth});
    return response.ok && (await response.json()).entries.some(entry=>entry.path==='browser-pairing-fixture.txt');
  });
  const conversation = await fetch(settings.handoff.url+'/v1/conversations',{headers:{...auth,'x-harness-device':settings.deviceToken}});
  assert.ok(conversation.ok);
  console.log('Native Harness Web browser pairing passed: no JSON, password plus TOTP, saved connection test, synchronized file and conversation access');
} finally {
  if (harness) {
    const force = setTimeout(()=>harness.kill('SIGKILL'),8_000);
    harness.kill('SIGTERM');
    try { await harnessClosed; } finally { clearTimeout(force); }
  }
  await browser?.close();
  await platform?.close();
  await rm(root,{recursive:true,force:true});
}
