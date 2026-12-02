// Exercise the packaged entrypoint, real per-account Docker instances and native Web clients.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { build } from './bundle.mjs';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';

const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-platform-e2e-')));
const pkg = JSON.parse(await readFile(new URL('../packages/plugin/package.json', import.meta.url), 'utf8'));
const entry = fileURLToPath(new URL('../packages/server/dist/platform.js', import.meta.url));
const plugin = fileURLToPath(new URL(`../${pkg.name}-${pkg.version}.tgz`, import.meta.url));
const password = 'synthetic-test-password';
const image = process.env.SYNC_CLOUD_IMAGE;
const run = promisify(execFile);
const closers = [];
let logs = '';

async function until(label, probe, ms = 30_000) {
  const end = Date.now() + ms;
  let last;
  do {
    const result = await probe().catch((error) => { last = error; });
    if (result) return result;
    await delay(250);
  } while (Date.now() < end);
  throw new Error(`${label} timed out${last ? ': ' + last.message : ''}`);
}

function platform(config, args = []) {
  const child = spawn(process.execPath, [entry, ...args], {
    env: { ...process.env, HARNESS_PLATFORM_CONFIG: config }, stdio: ['pipe', 'pipe', 'pipe'],
  });
  const closed = once(child, 'close');
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (chunk) => { logs = (logs + chunk).slice(-8_000); });
  return { child, closed };
}

try {
  assert.ok(image, 'Set SYNC_CLOUD_IMAGE to the Harness runtime image');
  const reserve = createServer();
  reserve.listen(Number(process.env.SYNC_PLATFORM_PORT ?? 0),'127.0.0.1');
  await once(reserve, 'listening');
  const port = reserve.address().port;
  await new Promise((resolve) => reserve.close(resolve));
  const internal = createServer();
  internal.listen(0,'127.0.0.1');
  await once(internal,'listening');
  const internalPort = internal.address().port;
  await new Promise(done => internal.close(done));
  const origin = new URL(process.env.SYNC_PLATFORM_PUBLIC_URL ?? `http://127.0.0.1:${port}`).origin;
  const profile = join(root, 'profile');
  const dataDir = join(root, 'data');
  const config = join(root, 'platform.json');
  await mkdir(profile);
  await copyFile(new URL('./platform-model.mjs', import.meta.url), join(profile, 'platform-model.mjs'));
  await writeFile(join(profile, 'cordis.patch.yml'), `- id: agent-default-model
  config:
    provider: platform-fixture
    model: fixture
- id: session-log-deepseek
  disabled: true
- id: session-title-llm
  disabled: true
- insert:
    - id: platform-fixture
      name: /opt/harness-profile/platform-model.mjs
`);
  await writeFile(config, JSON.stringify({ dataDir, publicUrl: origin, port, internalPort, host: '127.0.0.1', image, plugin, profile,
    chromiumSeccompProfile: process.env.SYNC_CHROMIUM_SECCOMP_PROFILE,
    workspacePath: '/workspace/shared-workspace' }), { mode: 0o600 });
  for (const username of ['alice', 'bob','fresh']) {
    const command = platform(config, ['add-user', `${username}@example.test`]);
    command.child.stdin.end(password + '\n');
    assert.equal((await command.closed)[0], 0, logs);
  }

  // DockerWorkers intentionally preserves account networks across a real restart.
  // Release only the networks belonging to this throw-away database after stop.
  const fixtureAccounts = new DatabaseSync(join(dataDir,'platform.sqlite'),{readOnly:true});
  const fixtureIds = fixtureAccounts.prepare('SELECT id FROM accounts ORDER BY rowid').all().map(row=>row.id);
  fixtureAccounts.close();
  closers.push(async () => {
    for (const id of fixtureIds) {
      const name='harness-net-'+id;
      const owner=await run('docker',['network','inspect','--format','{{index .Labels "io.harness-sync.account"}}',name]).catch(()=>undefined);
      if (owner?.stdout.trim()===id) await run('docker',['network','rm',name]);
    }
  });

  if (process.env.SYNC_TEST_ACCOUNT_SUBNETS) {
    const subnets=process.env.SYNC_TEST_ACCOUNT_SUBNETS.split(',');
    assert.ok([2,3].includes(subnets.length),'provide subnets for the two regular accounts and optionally the empty account');
    const {workerNetwork}=await build('src/platform/worker-network.ts');
    for (const [index,subnet] of subnets.entries()) {
      const id = fixtureIds[index];
      const {name,bridge}=workerNetwork(id);
      await run('docker',['network','create','--driver','bridge','--subnet',subnet,
        '--label','io.harness-sync.account='+id,'--opt','com.docker.network.bridge.enable_icc=false',
        '--opt','com.docker.network.bridge.name='+bridge,name]);
    }
  }

  async function launch() {
    const { child, closed } = platform(config);
    child.stdin.end();
    const stop = async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const force = setTimeout(() => child.kill('SIGKILL'), 30_000);
      child.kill('SIGTERM');
      try { await closed; } finally { clearTimeout(force); }
    };
    closers.push(stop);
    await until('platform', async () => (await fetch(origin + '/healthz')).ok);
    return stop;
  }
  const stop = await launch();
  const cdp = process.env.SYNC_BROWSER_CDP;
  const browser = cdp ? await chromium.connectOverCDP(cdp) : await chromium.launch({executablePath:process.env.SYNC_BROWSER});
  closers.push(() => browser.close());

  async function open(username, viewport, withoutModel = false) {
    const context = await browser.newContext({viewport,locale:'zh-CN'});
    const page = await context.newPage();
    if (cdp) await page.bringToFront();
    await page.goto(origin);
    const email = `${username}@example.test`;
    await page.getByLabel('邮箱').fill(email);
    await page.getByLabel('密码').fill(password);
    const [login] = await Promise.all([
      page.waitForResponse((response) => response.url() === origin + '/account/login' && response.request().method() === 'POST'),
      page.getByRole('button', { name: '登录', exact: true }).click(),
    ]);
    assert.equal(login.status(), 303, 'browser account login');
    if (origin.startsWith('https:')) {
      assert.match((await login.allHeaders())['strict-transport-security'] ?? '',/max-age=/);
      const accountCookie = (await context.cookies()).find(cookie => cookie.name === '__Host-harness_account');
      assert.ok(accountCookie?.secure && accountCookie.httpOnly);
      assert.equal(accountCookie.sameSite,'Lax');
    }
    await page.getByText(email, { exact: true }).waitFor();
    const pairing = await page.request.get(origin + '/account/pairing.json');
    assert.ok(pairing.ok());
    const ticket = await pairing.json();
    const [web] = await Promise.all([
      page.waitForResponse((response) => response.url() === origin + '/' && response.request().isNavigationRequest(), { timeout: 85_000 }),
      page.getByRole('link', { name: '打开云端工作区' }).click({ timeout: 85_000 }),
    ]);
    assert.ok(web.ok(), `Harness instance returned HTTP ${web.status()}`);
    const workspace = page.getByRole('treeitem', { name: /同步工作区/ }).first();
    if (viewport.width < 500) {
      await page.setViewportSize({ width: 1200, height: 844 });
    }
    await workspace.waitFor({ timeout: 45_000 });
    for (const name of [/^(继续|Continue)$/i, /^(知道了|Got it)$/i]) {
      const button = page.getByRole('button', { name }).first();
      if (await button.isVisible()) await button.click();
    }
    try {
      const chosen = page.getByRole('button',{name:/选择工作区|Choose workspace/i}).filter({hasText:'同步工作区'});
      if (!await chosen.waitFor({timeout:5000}).then(()=>true,()=>false)) {
        if (await workspace.getAttribute('aria-expanded') !== 'true') await workspace.click({timeout:8000});
        await workspace.hover();
        await workspace.getByRole('button',{name:/新建会话|New session/i}).click({timeout:12000});
      }
    } catch (error) {
      const screenshots = process.env.SYNC_TEST_ARTIFACTS ?? root;
      await page.screenshot({path:join(screenshots,`${username}.png`)}).catch(() => {});
      if (process.env.SYNC_TEST_ARTIFACTS) console.error(await page.locator('body').ariaSnapshot().catch(() => ''));
      throw error;
    }
    const more = page.getByRole('button',{name:/^(More|更多)$/}).last();
    await more.waitFor();
    if (withoutModel) {
      const notice = page.getByRole('button',{name:/云端尚未配置模型/});
      await notice.click({timeout:15_000});
      await page.getByRole('dialog').waitFor();
      assert.equal(await page.getByText(/Could not sign in|无法完成登录/).count(),0);
      await page.keyboard.press('Escape');
      await more.click();
      const menu = page.getByRole('menu');
      assert.equal(await menu.getByRole('menuitem',{name:/^(Sign in|登录)$/i}).count(),0);
      await menu.getByRole('menuitem',{name:/^(平台账号|Platform account)$/i}).click();
      await page.waitForURL(origin+'/account');
      await page.getByText(email,{exact:true}).waitFor();
      await context.close();
      return;
    }
    await page.locator('[contenteditable="true"]').last().fill('private-' + username);
    await page.getByRole('button', { name: /^(发送消息|Send message)$/i }).click();
    const answer = page.getByText('OK private-' + username, { exact: true });
    await answer.waitFor({ timeout: 30_000 });
    assert.equal(await page.getByRole('button',{name:/云端尚未配置模型/}).count(),0);
    await page.setViewportSize(viewport);
    await answer.waitFor();
    return { page, ticket, username };
  }

  async function checkMobileStream(page) {
    const r=await fetch(origin+'/api/v1/mobile/login',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({email:'alice@example.test',password})});
    assert.equal(r.status,200);
    const device=await r.json();
    const headers={Authorization:'Bearer '+device.token};
    const cursor=(await (await fetch(origin+'/api/v1/mobile/sessions',{headers})).json()).eventId;
    async function observe(after,expected) {
      const cancel=new AbortController();
      try {
        const response=await fetch(origin+'/api/v1/mobile/events',{headers:{...headers,'Last-Event-ID':String(after)},
          signal:AbortSignal.any([cancel.signal,AbortSignal.timeout(20000)])});
        assert.equal(response.status,200);
        let buffer='';
        for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
          buffer+=chunk;
          for (let end;(end=buffer.indexOf('\n\n'))>=0;) {
            const frame=buffer.slice(0,end); buffer=buffer.slice(end+2);
            if (frame.includes('event: '+expected+'\n') && frame.includes('streaming')) return Number(/^id: (\d+)/m.exec(frame)[1]);
          }
        }
        throw new Error('stream ended before '+expected);
      } finally { cancel.abort(); }
    }
    await page.locator('[contenteditable="true"]').last().fill('private-stream');
    await page.getByRole('button',{name:/^(发送消息|Send message)$/i}).click();
    const partial=await observe(cursor,'text.delta');
    await page.getByText('streaming complete',{exact:true}).waitFor();
    assert.ok(await observe(partial,'message')>partial);
    assert.ok((await page.request.post(origin+'/api/v1/connections/devices',{data:{id:device.deviceId}})).ok());
    assert.equal((await fetch(origin+'/api/v1/mobile/sessions',{headers})).status,401);
    console.log('Native Web turn reached the App via SSE during execution and replayed its final message after disconnect');
  }

  const db = new DatabaseSync(join(dataDir,'platform.sqlite'),{readOnly:true});
  const freshId = db.prepare('SELECT id FROM accounts WHERE email=?').get('fresh@example.test').id;
  db.close();
  const freshHome = join(dataDir,'instances',freshId,'home');
  await mkdir(freshHome,{recursive:true});
  await writeFile(join(freshHome,'cloud.patch.yml'),'[]\n');
  await open('fresh',{width:1200,height:850},true);
  console.log('Fresh account without model credentials can open its workspace and model settings.');
  const desktopViewport = {width:1200,height:850};
  const mobileViewport = {width:390,height:844};
  // With an external CDP browser, keep pointer interactions on its front tab.
  const [alice,bob] = cdp ? [await open('alice',desktopViewport), await open('bob',mobileViewport)] :
    await Promise.all([open('alice',desktopViewport),open('bob',mobileViewport)]);
  assert.notEqual(alice.ticket.spaceId, bob.ticket.spaceId);
  assert.notEqual(alice.ticket.url, bob.ticket.url);
  for (const current of [alice, bob]) {
    if (cdp) await current.page.bringToFront();
    const title = `手动改名 ${current.username}`;
    const editor = current.page.locator('[contenteditable="true"]').last();
    await editor.fill('/rename ' + title);
    await editor.press('Enter');
    await current.page.getByText(title, { exact: true }).first().waitFor({ timeout: 20_000,
      state: current === bob ? 'attached' : 'visible' });
    const other = current === alice ? bob : alice;
    assert.equal(await other.page.getByText(title, { exact: true }).count(), 0);
  }
  console.log('Both cloud accounts can rename their own sessions with /rename');
  await checkMobileStream(alice.page);
  for (const [current, other] of [[alice, bob], [bob, alice]]) {
    const path = (id, route) => `${origin}/api/v1/drive/spaces/${id}/${route}`;
    const request = current.page.request;
    const denied = await request.get(path(other.ticket.spaceId, 'tree'));
    assert.equal(denied.status(), 403);
    const response = await until('own agent file uploaded', async () => {
      const tree = await request.get(path(current.ticket.spaceId, 'tree'));
      assert.ok(tree.ok());
      const file = (await tree.json()).entries.find((entry) => entry.path === 'tenant-note.txt');
      if (!file) return;
      const query = new URLSearchParams({ path: file.path, etag: file.etag });
      const result = await request.get(path(current.ticket.spaceId, 'file?' + query));
      return result.ok() && result;
    });
    assert.equal(await response.text(), 'private-' + current.username);
    assert.equal(await current.page.getByText('OK private-' + other.username, { exact: true }).count(), 0);
  }

  if (process.env.SYNC_PLATFORM_MAC || process.env.SYNC_PLATFORM_SECURITY) {
    const macHome = join(root, 'mac-home');
    const macDir = join(root, 'mac-workspace');
    const coordinator = join(root, 'mac-coordinator');
    await Promise.all([mkdir(macHome), mkdir(macDir), mkdir(coordinator)]);
    const pairingFile = join(root, 'local.json');
    await writeFile(pairingFile, JSON.stringify(alice.ticket), { mode: 0o600 });
    const enroll = spawn('python3', [fileURLToPath(new URL('./tty-enroll.py', import.meta.url))], { stdio: ['pipe', 'inherit', 'inherit'] });
    enroll.stdin.end(JSON.stringify({ email: 'alice@example.test', password, command: [process.execPath,
      fileURLToPath(new URL('../packages/plugin/dist/setup.js', import.meta.url)), 'enroll', '--server', origin,
      '--workspace', macDir, '--dsh-home', macHome, '--ticket', pairingFile] }));
    assert.equal((await once(enroll, 'close'))[0], 0, 'Mac enrollment');
    const settings = JSON.parse(await readFile(join(macHome, 'company-os-sync.json'), 'utf8'));
    const headers = { Authorization: 'Bearer ' + alice.ticket.token, 'x-harness-device': settings.deviceToken };
    const list = async () => {
      const result = await fetch(alice.ticket.url + '/v1/conversations', { headers });
      assert.ok(result.ok, `conversation list HTTP ${result.status}`);
      return result.json();
    };
    const conversation = await until('cloud conversation registered', async () => (await list())[0]);
    assert.equal((await fetch(bob.ticket.url + '/v1/conversations', { headers })).status, 403);
    const cli = process.env.DSH_CLI ?? '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
    const patch = join(root, 'mac.yml');
    const macFixture = join(root,'mac-fixture.mjs');
    await copyFile(new URL('./sync-host.mjs',import.meta.url),macFixture);
    await writeFile(patch, `- id: agent-default-model
  config: { provider: sync-test-local, model: fixture }
- id: session-log-deepseek
  disabled: true
- id: session-title
  disabled: true
- insert:
    - id: sync-fixture
      name: ${JSON.stringify(macFixture)}
`);
    const options = { cwd: macDir, env: { ...process.env, DSH_HOME: macHome, HOME: macHome,
      DSH_AGENTS_HOME: join(macHome, 'empty-user-agents'), DSH_TELEMETRY_MODE: 'DISABLED',
      SYNC_SIDE: 'local', SYNC_COORDINATOR: coordinator, SYNC_WORKSPACE: macDir } };
    const macSurface = process.env.SYNC_PLATFORM_SECURITY ? 'web' : 'sdk';
    await run(cli, [macSurface, '--dump-config'], { ...options, timeout: 25_000 });
    await run(cli, ['plugin', '--profile', macSurface, 'add', plugin], { ...options, timeout: 25_000 });
    const mac = spawn(cli,[macSurface,'--patch',patch,...(macSurface === 'web' ? ['--host','127.0.0.1','--port','0','--no-open'] : [])],
      { ...options, stdio:['pipe','pipe','pipe'] });
    let macOutput = '';
    for (const stream of [mac.stdout,mac.stderr]) stream.setEncoding('utf8').on('data',chunk=>{macOutput = (macOutput + chunk).slice(-8000);});
    mac.stderr.setEncoding('utf8').on('data', (chunk) => { logs = (logs + chunk).slice(-8_000); });
    const macClosed = once(mac, 'close');
    closers.push(async () => {
      const force = setTimeout(() => mac.kill('SIGKILL'), 12_000);
      mac.kill('SIGTERM');
      try { await macClosed; } finally { clearTimeout(force); }
    });
    assert.equal(await until('cloud file downloaded on Mac', () => readFile(join(macDir, 'tenant-note.txt'), 'utf8')), 'private-alice');
    async function macCommand(op,payload) {
      const id = randomUUID();
      await writeFile(join(coordinator,`local-cmd-${id}.json`),JSON.stringify({op,id,...payload}));
      return until('Mac fixture replied',async () => JSON.parse(await readFile(join(coordinator,`local-res-${id}.json`),'utf8')),5000);
    }
    async function macHasText(text) {
      return (await macCommand('read',{conversationId:conversation.id})).texts?.includes(text);
    }
    await until('cloud chat restored on Mac', () => macHasText('OK private-alice'));
    await writeFile(join(macDir, 'from-mac.txt'), 'same account');
    await until('Mac file synchronized to Linux', async () => {
      const content = await readFile(join(dataDir, 'instances', new URL(alice.ticket.url).pathname.split('/').at(-1), 'workspace', 'from-mac.txt'), 'utf8');
      return content === 'same account';
    });
    console.log('Native Mac paired to the independent platform and synced cloud files and history');

    // The cloud must mount the native preset on a Mac-origin replica, with no Web tab opening it first.
    const toolSession = 'mac-tools-' + randomUUID();
    const post = (path, body) => fetch(alice.ticket.url + '/v1/conversations' + path, {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const seeded = await post('', { id: toolSession, title: 'Mac native tool regression', mode: 'cloud', cwd: '.', attachments: [],
      events: [{ type: 'working-directory/change', time: Date.now(), data: { cwd: macDir } }] });
    assert.ok(seeded.ok, `Mac conversation registered (HTTP ${seeded.status})`);
    async function verifyCloudTools(marker) {
      const message = await post(`/${toolSession}/messages`, { id: randomUUID(), text: marker });
      assert.ok(message.ok, `Mac task submitted (HTTP ${message.status})`);
      assert.equal(await until('native write result synced to Mac', () => readFile(join(macDir, marker + '.txt'), 'utf8'), 45_000), marker);
    }
    await verifyCloudTools('private-tools');

    if (process.env.SYNC_PLATFORM_SECURITY) {
      if (cdp) await alice.page.bringToFront();
      const macUrl = await until('isolated Mac Web entry',async () => /dsh web:\s*(http:\/\/127\.0\.0\.1:\d+\/[^\s]*)/i.exec(macOutput)?.[1]);
      const macBrowser = cdp ? await chromium.launch({executablePath:process.env.SYNC_BROWSER}) : browser;
      if (macBrowser !== browser) closers.push(() => macBrowser.close());
      const macPage = await macBrowser.newPage();
      await macPage.goto(macUrl);
      const panel = (page,action,payload) => page.request.post(new URL('/api/company-os',page.url()).href,{data:{action,...payload}});
      const selected = await alice.page.waitForRequest(r => r.url().endsWith('/api/company-os') &&
        r.method() === 'POST' && r.postDataJSON()?.action === 'conversation');
      const id = selected.postDataJSON().id;
      assert.ok((await panel(alice.page,'set-mode',{id,mode:'local'})).ok());
      await alice.page.getByRole('button',{name:'执行位置：本机'}).waitFor();
      await until('Mac remote poll available',async () => {
        const response = await fetch(alice.ticket.url + '/v1/presence',{headers});
        return (await response.json()).macReady;
      });
      const blocked = await panel(alice.page,'relay-input',{id,key:randomUUID(),text:'never without verify'});
      assert.equal(blocked.status(),428);
      const input = alice.page.locator('[contenteditable="true"]').last();
      await input.fill('protected Web message');
      await input.press('Enter');
      const dialog = alice.page.getByRole('dialog',{name:'验证身份'});
      await dialog.getByLabel('账号密码').fill(password);
      await dialog.getByRole('button',{name:'验证',exact:true}).click();
      await until('protected message executed on Mac',()=>macHasText('LOCAL:protected Web message'));
      const match = await until('Mac log has request',async () => (await readFile(join(macHome,'company-os-sync/remote-control.log'),'utf8'))
        .split('\n').filter(Boolean).map(JSON.parse).find(item=>item.op==='shared-send' && item.result==='ok'));
      const account = new URL(alice.ticket.url).pathname.split('/').at(-1);
      assert.ok(match.requestId && account);
      if (process.env.SYNC_PLATFORM_EXPECT_IP) assert.ok(process.env.SYNC_PLATFORM_EXPECT_IP.split(',').includes(match.ip),'actual reverse-proxy client IP was not forwarded');
      const rows = await platform(config,['audit','--account','alice@example.test','--since','1d']).closed;
      assert.equal(rows[0],0);
      assert.ok(logs.includes(match.requestId));
      const presence = await panel(alice.page,'relay-input',{id,key:randomUUID(),text:'second protected message'});
      assert.ok(presence.ok());
      const localLinks = join(macHome,'company-os-sync/links');
      const {sessionId} = JSON.parse(await readFile(join(localLinks,createHash('sha256').update(conversation.id).digest('hex').slice(0,40)+'.json'),'utf8'));
      assert.ok((await panel(macPage,'mac-disconnect',{id:sessionId})).ok());
      assert.equal((await panel(alice.page,'relay-input',{id,key:randomUUID(),text:'denied after disconnect'})).status(),409);
      const privateDir = join(root,'mac-private');
      await mkdir(privateDir);
      const privateId = 'private-control-e2e';
      assert.equal((await macCommand('create',{cwd:privateDir,sessionId:privateId,text:'Private workspace'})).sessionId,privateId);
      assert.ok((await panel(macPage,'mac-grant',{kind:'enabled',enabled:true})).ok());
      assert.ok((await panel(macPage,'mac-grant',{kind:'session',key:privateId,enabled:true})).ok());
      assert.ok((await alice.page.request.post(origin+'/api/v1/logout',{data:{}})).ok());
      assert.ok((await alice.page.request.post(origin+'/api/v1/login',{data:{email:'alice@example.test',password}})).ok());
      await alice.page.goto(origin);
      const group = alice.page.getByRole('button',{name:'远程控制',exact:true});
      await group.click();
      const row = alice.page.getByRole('group',{name:'远程控制对话'}).getByRole('button',{name:'Private workspace',exact:true});
      await row.click();
      const privatePanel = alice.page.getByRole('region',{name:'远程控制对话'});
      await privatePanel.getByText('本机在线',{exact:true}).waitFor();
      assert.equal((await panel(alice.page,'remote-control',{op:'send',session:privateId,key:randomUUID(),text:'before private verification'})).status(),428);
      await privatePanel.getByRole('textbox',{name:'发送给本机'}).fill('protected private control');
      await privatePanel.getByRole('textbox',{name:'发送给本机'}).press('Enter');
      await dialog.getByLabel('账号密码').fill(password);
      await dialog.getByRole('button',{name:'验证',exact:true}).click();
      await until('private Web message executed on Mac',async () =>
        (await macCommand('read',{sessionId:privateId})).texts?.includes('LOCAL:protected private control'));
      assert.ok((await panel(macPage,'mac-disconnect',{id:privateId})).ok());
      assert.equal((await panel(alice.page,'remote-control',{op:'send',session:privateId,key:randomUUID(),text:'after disconnect'})).status(),409);
      const {devices} = await (await alice.page.request.get(origin+'/api/v1/connections')).json();
      assert.equal(devices.length,1);
      assert.ok((await alice.page.request.post(origin+'/api/v1/connections/devices',{data:{id:devices[0].id}})).ok());
      await until('revoked device credentials removed',async () => JSON.parse(await readFile(join(macHome,'company-os-sync.json'),'utf8')).revoked);
      assert.equal(await readFile(join(macDir,'tenant-note.txt'),'utf8'),'private-alice');
      await macPage.close();
      console.log('Managed Web required verification, executed on Mac, matched the audit, enforced disconnect, and revoked the paired device');
    }
    if (process.env.SYNC_PLATFORM_RESTART) {
      await Promise.all([alice.page.goto(origin + '/account'), bob.page.goto(origin + '/account')]);
      await stop();
      await launch();
      await verifyCloudTools('private-toolsagain');
      console.log('Native tools wrote a relative file on a Mac-origin replica before and after restart');
      const relayed = await fetch(alice.ticket.url + `/v1/conversations/${conversation.id}/messages`, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: randomUUID(), text: 'private-resumed' }),
      });
      assert.ok(relayed.ok, `cloud message accepted after restart (HTTP ${relayed.status})`);
      await until('cloud agent resumed after restart', () => macHasText('OK private-resumed'), 60_000);
      assert.equal(await until('resumed cloud file synced to Mac', async () => {
        const content = await readFile(join(macDir, 'tenant-note.txt'), 'utf8');
        return content === 'private-resumed' && content;
      }), 'private-resumed');
      console.log('Cloud resumed after platform restart and ran a Mac request without a Web visit');
    }
  }

  await alice.page.goto(origin + '/account');
  await alice.page.getByRole('button', { name: '退出登录' }).click();
  await alice.page.getByRole('heading', { name: '登录 Harness 工作区' }).waitFor();
  assert.equal((await alice.page.request.get(origin + '/account/pairing.json')).status(), 401);
  assert.ok((await bob.page.request.get(origin + '/account/pairing.json')).ok());
  console.log('Platform end-to-end passed: independent logins, native agents, Drive and logout');
} catch (error) {
  console.error(logs);
  throw error;
} finally {
  for (const close of closers.reverse()) await close().catch(() => {});
  if (process.env.SYNC_KEEP) console.error('kept', root); else await rm(root, { recursive: true, force: true });
}
