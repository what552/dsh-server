// End to end: two real Harness processes, the sync service, and either the independent or a simulated Drive.
// Covers remote control, cloud mode, hybrid mode, taking over a lost turn, and offline divergence.
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, lstat, writeFile } from 'node:fs/promises';
import { createServer as createHttp } from 'node:http';
import { createServer as createTcp, connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createHandoffServer } from '../packages/server/dist/server.js';
import { createPlatform } from '../packages/server/dist/platform.js';

const cli = process.env.DSH_CLI ?? '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
const withUi = Boolean(process.env.SYNC_UI);
const desktop = process.env.SYNC_DESKTOP;
const archiveOnly = process.env.SYNC_ARCHIVE === '1';
const pkg = JSON.parse(await readFile(new URL('../packages/plugin/package.json', import.meta.url), 'utf8'));
const packagePath = fileURLToPath(new URL(`../${pkg.name}-${pkg.version}.tgz`, import.meta.url));
const fixture = fileURLToPath(new URL('./sync-host.mjs', import.meta.url));
const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-sync-e2e-')));
const coordinator = join(root, 'coordinator');
let spaceId = 'ef05ba0c-b2f4-49c3-8e69-d73b7e34832f';
let userId = 'e945d25a-8c48-43ef-916b-09b9c86121ef';
let driveTokens = { local: 'synthetic-local-drive', cloud: 'synthetic-cloud-drive' };
const tokens = { local: 'synthetic-local-sync-token-32-chars-x', cloud: 'synthetic-cloud-sync-token-32-chars-x' };
const digest = (value) => createHash('sha256').update(value).digest('hex');
const run = promisify(execFile);
const processes = { local: undefined, cloud: undefined };
const closers = [];
let cloudContainer;

async function startLinuxCloud(drivePort, servicePort) {
  const image = process.env.SYNC_CLOUD_IMAGE;
  if (!image) return;
  const name = `dsh-sync-test-${randomUUID().slice(0, 12)}`;
  const bridge = `
    const { createServer, connect } = require('node:net');
    function forward(bindHost, bindPort, host, port) {
      createServer((client) => {
        const upstream = connect(port, host);
        client.on('error', () => upstream.destroy());
        upstream.on('error', () => client.destroy());
        client.on('close', () => upstream.destroy());
        upstream.on('close', () => client.destroy());
        client.pipe(upstream).pipe(client);
      }).listen(bindPort, bindHost);
    }
    for (const port of process.argv.slice(1).map(Number)) {
      forward('127.0.0.1', port, 'host.docker.internal', port);
    }
    if (${withUi}) forward('0.0.0.0', 3082, '127.0.0.1', 3081);
  `;
  await run('docker', ['run', '-d', '--rm', '--name', name, ...(withUi ? ['-p', '127.0.0.1::3082'] : []),
    '-v', `${root}:${root}`, '-v', `${packagePath}:${packagePath}:ro`, image, 'node', '-e', bridge,
    String(drivePort), String(servicePort)], { timeout: 20_000 });
  closers.push(() => run('docker', ['rm', '-f', name], { timeout: 10_000 }));
  cloudContainer = { name };
  if (withUi) {
    const { stdout } = await run('docker', ['port', name, '3082/tcp'], { timeout: 10_000 });
    cloudContainer.webUrl = 'http://' + stdout.trim();
  }
}

function invocation(side, config, args) {
  if (side !== 'cloud' || !cloudContainer) return { program: cli, args, options: { env: config.env, cwd: config.workspace } };
  const variables = Object.entries(config.env).filter(([key]) => key !== 'PATH').flatMap(([key, value]) => ['-e', key + '=' + value]);
  return { program: 'docker',
    args: ['exec', '-i', '-w', config.workspace, ...variables, cloudContainer.name, '/usr/local/bin/dsh', ...args], options: {} };
}

function drive() {
  const files = new Map();
  const uploads = new Map();
  const wire = (name, content) => ({ id: name, path: name, etag: digest(content), sha256: digest(content), size: content.length, directory: false });
  const reply = (response, value, status = 200) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
  return createHttp((request, response) => void (async () => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const path = url.pathname.replace(/^\/api\/v1\/drive/, '');
    if (path === '/spaces') return reply(response, { spaces: [{ id: spaceId, writable: true }] });
    if (path === `/spaces/${spaceId}/tree`) return reply(response, { complete: true, entries: [...files].map(([name, content]) => wire(name, content)) });
    if (path === `/spaces/${spaceId}/file`) {
      const content = files.get(url.searchParams.get('path'));
      if (!content) return reply(response, { error: 'missing' }, 404);
      return response.writeHead(200, { 'x-content-sha256': digest(content) }).end(content);
    }
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const bytes = Buffer.concat(chunks);
    if (path === `/spaces/${spaceId}/uploads`) {
      const file = JSON.parse(bytes.toString());
      if (!uploads.has(file.id)) uploads.set(file.id, { ...file, parts: new Map() });
      const current = uploads.get(file.id);
      return reply(response, { chunkSize: 4 * 1024 * 1024, uploaded: [...current.parts.keys()], ...(current.result ? { result: current.result } : {}) });
    }
    const match = /^\/uploads\/([^/]+)\/(?:chunks\/(\d+)|(complete))$/.exec(path);
    if (match) {
      const saved = uploads.get(match[1]);
      if (!match[3]) { saved.parts.set(Number(match[2]), bytes); return reply(response, { ok: true }); }
      if (saved.path === 'completed-before-switch.txt') {
        await until('completed turn file released for upload', () => stat(join(coordinator, 'allow-completed-upload')), 15_000);
      }
      const content = Buffer.concat([...saved.parts.entries()].sort(([a], [b]) => a - b).map(([, data]) => data));
      files.set(saved.path, content);
      saved.result = wire(saved.path, content);
      return reply(response, saved.result);
    }
    if (path === `/spaces/${spaceId}/mkdir`) return reply(response, { ok: true });
    reply(response, { error: `unknown ${path}` }, 404);
  })().catch((error) => reply(response, { error: String(error) }, 500)));
}

async function listen(server, port = 0) {
  const ready = once(server, 'listening');
  server.listen(port, '127.0.0.1');
  await ready;
  return server.address().port;
}

/** A TCP proxy in front of the sync service for the Mac, so the test can take the Mac offline and back. */
function proxy(target) {
  let server;
  const sockets = new Set();
  let port = 0;
  return {
    async open() {
      server = createTcp((socket) => {
        const upstream = connect(target, '127.0.0.1');
        sockets.add(socket); sockets.add(upstream);
        socket.pipe(upstream).pipe(socket);
        for (const item of [socket, upstream]) item.on('error', () => { socket.destroy(); upstream.destroy(); }).on('close', () => sockets.delete(item));
      });
      port = await listen(server, port);
      return port;
    },
    async cut() {
      if (!server?.listening) return;
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function prepare(side, driveUrl, syncUrl) {
  const home = join(root, `${side}-home`);
  const workspace = join(root, `${side}-workspace`);
  await Promise.all([mkdir(home), mkdir(workspace)]);
  const skillRoot = join(root, 'mac-skills');
  if (side === 'local') {
    const skill = join(skillRoot, 'fixture-skill');
    await mkdir(join(skill, 'references'), { recursive: true });
    await writeFile(join(skill, 'SKILL.md'), '---\nname: fixture-skill\ndescription: Test only\n---\nUse the test reference.');
    await writeFile(join(skill, 'references', 'fixture.txt'), 'skill reference fixture');
    await writeFile(join(skill, '.env'), 'SYNTHETIC=excluded');
  }
  await writeFile(join(home, 'company-os-sync.json'), JSON.stringify({ server: driveUrl, root: workspace, userId, spaceId,
    deviceToken: driveTokens[side], handoff: { role: side, url: syncUrl, token: tokens[side],
      ...(side === 'local' ? { skillRoots: [skillRoot] } : {}) } }), { mode: 0o600 });
  const patch = join(root, `${side}.yml`);
  const fixtureCopy = join(root, 'sync-host.mjs');
  await copyFile(fixture, fixtureCopy);
  await writeFile(patch, `${withUi ? "- insert:\n    - id: auto-review\n      name: '@deepseek-ai/dsh-experimental-auto-review'\n" : ''}- id: agent-default-model\n  config:\n    provider: sync-test-${side}\n    model: fixture\n- id: session-log-deepseek\n  disabled: true\n- id: session-title\n  disabled: true\n- insert:\n    - id: sync-fixture\n      name: ${JSON.stringify(fixtureCopy)}\n`, { mode: 0o600 });
  const env = { PATH: process.env.PATH, DSH_HOME: home, DSH_AGENTS_HOME: join(home, 'empty-user-agents'), DSH_TELEMETRY_MODE: 'DISABLED',
    SYNC_SIDE: side, SYNC_COORDINATOR: coordinator, SYNC_WORKSPACE: workspace, SYNC_SLOW_SIDE: 'local',
    ...(withUi ? { SYNC_NATIVE_APPROVAL: '1' } : {}) };
  const profile = !withUi && !archiveOnly ? 'sdk' : side === 'local' && desktop ? 'desktop' : 'web';
  const config = { env, patch, workspace, profile };
  if (profile === 'desktop') await writeFile(join(home, 'cordis.patch.yml'), await readFile(patch));
  else {
    for (const command of [[profile, '--dump-config'], ['plugin', '--profile', profile, 'add', packagePath]]) {
      const { program, args, options } = invocation(side, config, command);
      await run(program, args, { ...options, timeout: 25_000 });
    }
  }
  return config;
}

function start(side, config) {
  const externalWeb = side === 'cloud' ? cloudContainer?.webUrl : undefined;
  const webArgs = externalWeb ? ['--no-open', '--port', '3081', '--public-url', externalWeb, '--trusted-host', new URL(externalWeb).host] :
    ['--no-open', '--port', '0'];
  const command = [config.profile, '--patch', config.patch, ...(config.profile === 'web' ? webArgs : [])];
  const { program, args, options } = invocation(side, config, command);
  const child = spawn(program, args, { ...options, stdio: ['pipe', 'pipe', 'pipe'] });
  let log = '';
  let ready = false;
  child.stderr.setEncoding('utf8').on('data', (chunk) => {
    log = (log + chunk).slice(-12_000);
    ready ||= log.includes('[Harness Sync] 对话同步已启动');
  });
  if (config.profile === 'sdk') child.stdout.resume();
  else child.stdout.setEncoding('utf8').on('data', (chunk) => { log = (log + chunk).slice(-12_000); });
  const closed = once(child, 'close');
  processes[side] = { child, log: () => log, ready: () => ready, async stop(signal = 'SIGTERM') {
    if (side === 'cloud' && cloudContainer) {
      await run('docker', ['stop', '--time', '8', cloudContainer.name], { timeout: 14_000 }).catch(() => {});
    }
    child.kill(signal);
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
    try { await closed; } finally { clearTimeout(timer); }
  } };
}

async function until(label, check, time = 60_000) {
  const deadline = Date.now() + time;
  let last;
  do {
    const result = await Promise.resolve().then(check).catch((error) => { last = error; return undefined; });
    if (result) return result;
    await delay(250);
  } while (Date.now() < deadline);
  throw new Error(`${label} timed out${last ? `: ${last.message}` : ''}\n--- local ---\n${processes.local?.log()}\n--- cloud ---\n${processes.cloud?.log()}`);
}

async function command(side, op, args) {
  const id = `${Date.now()}-${randomUUID().slice(0, 8)}`;
  await writeFile(join(coordinator, `${side}-cmd-${id}.json`), JSON.stringify({ id, op, ...args }));
  const result = await until(`${side} ${op}`, async () => JSON.parse(await readFile(join(coordinator, `${side}-res-${id}.json`), 'utf8')), 20_000);
  if (result.error) throw new Error(result.error);
  return result;
}

const sees = (side, target, text, time) => until(`${side} sees ${text}`, async () => {
  const { texts } = await command(side, 'read', target);
  return texts.includes(text) && texts;
}, time);

async function checkUi(local, cloud, api, macLink) {
  const { chromium, _electron } = await import('playwright');
  const browser = await chromium.launch({ executablePath: process.env.SYNC_BROWSER, args:['--use-fake-device-for-media-stream','--use-fake-ui-for-media-stream'] });
  closers.push(() => browser.close());
  const fixturePage = await browser.newPage();
  await fixturePage.setContent('<h1>Drive preview page one</h1><h1 style="break-before:page">Drive preview page two</h1>');
  const officeFiles = process.env.SYNC_OFFICE_PREVIEW ? await (await import('./office-fixtures.mjs')).makeOfficeFixtures(root, cloud.workspace) : [];
  await Promise.all([
    process.env.SYNC_PREVIEW_PDF ? copyFile(process.env.SYNC_PREVIEW_PDF, join(cloud.workspace, 'preview-document.pdf')) :
      fixturePage.pdf({ path: join(cloud.workspace, 'preview-document.pdf'), format: 'Letter' }),
    writeFile(join(cloud.workspace, 'preview-page.html'), '<!doctype html><h1 id="fixture">HTML preview content</h1>\n<script>document.getElementById("fixture").textContent="script ran"</script>'),
    writeFile(join(cloud.workspace, 'preview-sample.txt'), 'Drive preview fixture'),
    writeFile(join(cloud.workspace, 'preview-image.png'), Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jX1sAAAAASUVORK5CYII=', 'base64')),
  ]);
  await fixturePage.close();
  start('cloud', cloud);
  async function webPage(side, viewport) {
    const entry = await until(`${side} web server`, () => processes[side].log().match(/dsh web:\s*(http:\/\/127\.0\.0\.1:\d+\/[^\s]*)/i)?.[1]);
    const page = await browser.newPage({ viewport });
    await page.goto(entry);
    return page;
  }
  const cloudPage = await webPage('cloud', { width: 1200, height: 850 });
  let macPage;
  if (desktop) {
    const app = await _electron.launch({ executablePath: desktop, args: ['--user-data-dir=' + join(root, 'electron')],
      env: { ...process.env, ...local.env }, timeout: 30_000 });
    closers.push(async () => {
      const force = setTimeout(() => app.process().kill('SIGKILL'), 8_000);
      try { await app.close(); } finally { clearTimeout(force); }
    });
    macPage = await app.firstWindow();
  } else {
    start('local', local);
    macPage = await webPage('local', { width: 1200, height: 850 });
  }
  const pages = { local: macPage, cloud: cloudPage };
  try {
    for (const [side, page] of Object.entries(pages)) {
      for (const name of [/^(继续|Continue)$/i, /^(知道了|Got it)$/i]) {
        const button = page.getByRole('button', { name }).first();
        await page.addLocatorHandler(button, async (control) => control.click());
      }
      if (desktop && side === 'local') {
        await page.getByRole('button', { name: /^(插件|Plugins)$/i }).first().click({ timeout: 25_000 });
        await page.getByRole('button', { name: /^(添加插件|Add plugin)$/i }).first().click();
        const install = page.getByRole('dialog');
        await install.getByRole('textbox').first().fill(packagePath);
        await install.getByRole('button', { name: /^(安装|Install)$/i }).click();
        await install.getByRole('button', { name: /^(立即启用|Enable now)$/i }).click({ timeout: 25_000 });
        await install.getByRole('button', { name: /^(完成|Done)$/i }).click({ timeout: 2_000 }).catch(() => {});
      }
      await page.getByRole('button', { name: '网盘', exact: true }).waitFor({ timeout: 25_000 });
    }
    for (const [side, page] of Object.entries(pages)) {
      await page.getByRole('button', { name: '网盘', exact: true }).click();
      const text = page.getByRole('button', { name: '预览 preview-sample.txt', exact: true });
      const image = page.getByRole('button', { name: '预览 preview-image.png', exact: true });
      const pdf = page.getByRole('button', { name: '预览 preview-document.pdf', exact: true });
      const pane = page.locator('[data-rightbar-col]').getByRole('complementary', { name: '文件预览' });
      await text.waitFor({ timeout: 30_000 });
      await text.click();
      await pane.getByText('Drive preview fixture', { exact: true }).waitFor({ timeout: 15_000 });
      assert.equal(await page.locator('dialog[open]').count(), 0);
      assert.equal(await pane.getByRole('link', { name: '下载文件' }).getAttribute('download'), 'preview-sample.txt');

      if (await pane.getAttribute('data-fullscreen') === null) {
        const divider = page.locator('[data-side="rightbar"]');
        await divider.waitFor({ timeout: 10_000 });
        if (side === 'cloud') {
          await page.waitForFunction(() => {
            const handle = document.querySelector('[data-side="rightbar"]');
            if (!handle || handle.parentElement?.hasAttribute('data-animating')) return false;
            const bounds = handle.getBoundingClientRect();
            return document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + 90) === handle;
          });
          const width = (await pane.boundingBox()).width;
          const handle = await divider.boundingBox();
          await page.mouse.move(handle.x + handle.width / 2, handle.y + 90);
          await page.mouse.down();
          await page.mouse.move(handle.x + handle.width / 2 + 48, handle.y + 90, { steps: 8 });
          await page.mouse.up();
          await until('native divider resized the preview', async () => (await pane.boundingBox()).width < width - 15, 8_000);
        }
        await image.click();
        const preview = pane.getByRole('img', { name: 'preview-image.png' });
        await preview.waitFor({ timeout: 10_000 });
        await until('image loaded in the same pane', () => preview.evaluate((img) => img.naturalWidth > 0), 8_000);
        await pane.getByRole('button', { name: '全屏预览' }).click();
        assert.equal(await pane.getAttribute('data-fullscreen'), 'true');
        await pane.getByRole('button', { name: '还原预览侧栏' }).click();
        await page.keyboard.press('Escape');
        await pane.waitFor({ state: 'hidden' });
        assert.equal(await image.evaluate((element) => document.activeElement === element), true);
      } else {
        await pane.getByRole('button', { name: '关闭预览' }).click();
        await pane.waitFor({ state: 'hidden' });
      }

      if (side === 'cloud') {
        await page.setViewportSize({ width: 390, height: 844 });
        await text.click();
        await pane.getByText('Drive preview fixture', { exact: true }).waitFor({ timeout: 10_000 });
        assert.equal(await pane.getAttribute('data-fullscreen'), 'true');
        assert.ok((await pane.boundingBox()).width >= 389);
        await pane.getByRole('button', { name: '关闭预览' }).click();
        await pane.waitFor({ state: 'hidden' });
      }
      await pdf.click();
      const second = pane.getByRole('img', { name: 'preview-document.pdf，第 2 页' });
      await pane.getByRole('img', { name: 'preview-document.pdf，第 1 页' }).waitFor({ timeout: 20_000 });
      await pane.getByRole('button', { name: '下一页', exact: true }).click();
      await second.waitFor({ timeout: 20_000 });
      await until('PDF page content was rendered', () => second.evaluate((canvas) => {
        const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
        return pixels.some((channel, i) => i % 4 === 0 && channel < 200);
      }), 8_000);
      // A visible page must stay painted when the right column changes width.
      await second.evaluate(canvas => {
        canvas.dataset.hiddenTransitions = '0';
        new MutationObserver(records => {
          for (const change of records) if (change.oldValue === null) {
            canvas.dataset.hiddenTransitions = String(Number(canvas.dataset.hiddenTransitions) + 1);
          }
        }).observe(canvas, {attributes:true, attributeFilter:['hidden'], attributeOldValue:true});
      });
      if (!desktop || side === 'cloud') {
        for (const w of [1288, 1150, 1050, 980, 390, 1200]) {
          await page.setViewportSize({width:w, height:480});
          await page.waitForTimeout(180);
        }
        await second.waitFor();
        assert.equal(await second.getAttribute('data-hidden-transitions'),'0','visible PDF blinked while resizing');
        await page.setViewportSize({width:1200, height:850});
      }
      assert.equal(await pane.getByRole('link', { name: '下载文件' }).getAttribute('download'), 'preview-document.pdf');
      await pane.getByRole('button', { name: '关闭预览' }).click();
      await pane.waitFor({ state: 'hidden' });
      await page.getByRole('button', { name: '预览 preview-page.html', exact: true }).click();
      const html = pane.locator('iframe[title="preview-page.html，HTML 预览"]');
      await html.contentFrame().getByRole('heading', { name: 'HTML preview content', exact: true }).waitFor({ timeout: 15_000 });
      assert.equal(await html.getAttribute('sandbox'), '');
      await pane.getByRole('button', { name: '关闭预览' }).click();
      await pane.waitFor({ state: 'hidden' });
      for (const file of officeFiles) {
        await page.getByRole('button', { name: '预览 ' + file, exact: true }).click();
        const rendered = pane.getByRole('img', { name: `${file}，第 1 页`, exact: true });
        await rendered.waitFor({ timeout: 40_000 });
        assert.ok(await rendered.evaluate((canvas) => {
          const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
          return pixels.some((channel, index) => index % 4 === 0 && channel < 200);
        }), `${file} page content was rendered`);
        await pane.getByRole('button', { name: '关闭预览' }).click();
        await pane.waitFor({ state: 'hidden' });
      }
      if (officeFiles.length) console.log(`${side}: PDF, HTML and ${officeFiles.length} Office formats rendered`);
      if (side === 'cloud') {
        await page.setViewportSize({ width: 1200, height: 850 });
        await text.click();
        await pane.waitFor();
      }
    }
    console.log('Drive file preview passed in the native right column');
    await command('local', 'workspace');
    await command('cloud', 'workspace');
    const row = (page, id) => page.locator(`[role="treeitem"][data-row-key="session:${id}"]`);
    async function expandWorkspace(page) {
      const workspace = page.getByRole('treeitem', { name: /Shared test workspace/ }).first();
      if (await workspace.getAttribute('aria-expanded') !== 'true') await workspace.click();
    }
    async function open(page, id) {
      if (!await row(page, id).isVisible()) await expandWorkspace(page);
      await row(page, id).click({ timeout: 20_000 });
    }
    const seat = (page, label) => page.getByRole('button', { name: `执行位置：${label}` });
    const location = (page) => page.getByRole('dialog', { name: '执行位置', exact: true });
    async function checkLocationLayout(page, branch = false) {
      const dialog = location(page);
      await dialog.waitFor();
      assert.ok(await dialog.evaluate((element, expanded) => {
        const rows = [...element.querySelectorAll('.cos-mode')];
        const status = element.querySelector('.cos-location-status').getBoundingClientRect();
        const contains = (outer, inner) => inner.left >= outer.left - 1 && inner.right <= outer.right + 1;
        const fits = rows.length === 3 && rows.every((row, index) => {
          const button = row.getBoundingClientRect();
          const description = row.querySelector('.cos-mode-detail').getBoundingClientRect();
          return contains(button, description) && description.top >= button.top && description.bottom <= button.bottom + 1 &&
            button.bottom <= (rows[index + 1]?.getBoundingClientRect().top ?? status.top) + 1;
        });
        const field = element.querySelector('.cos-branch textarea');
        const branchFits = !expanded || (field.clientWidth > 0 && contains(element.getBoundingClientRect(), field.getBoundingClientRect()));
        return fits && branchFits && element.scrollWidth <= element.clientWidth + 1;
      }, branch), 'Mode labels, status, and branch controls fit inside the dialog');
    }
    async function choose(page, before, after) {
      await seat(page, before).click({ timeout: 20_000 });
      await checkLocationLayout(page);
      await location(page).getByRole('radiogroup', { name: '执行位置', exact: true }).getByRole('radio', { name: after, exact: true }).click();
      await seat(page, after).waitFor({ timeout: 20_000 });
    }
    async function type(page, text) {
      const input = page.locator('[contenteditable="true"]').last();
      const send = page.getByRole('button', { name: /^(发送消息|Send message)$/i });
      await until('native composer ready', async () => {
        if ((await input.innerText()) !== text) await input.fill(text);
        return send.isEnabled();
      }, 15000);
      await send.click();
    }
    await expandWorkspace(macPage);
    await macPage.getByRole('treeitem', {name:/^Shared test workspace/}).first().hover();
    await macPage.getByRole('button', { name: /Shared test workspace.*新建会话|New session.*Shared test workspace/i }).click();
    const request = macPage.waitForRequest((request) => {
      if (!request.url().endsWith('/api/company-os') || request.method() !== 'POST') return false;
      const payload = request.postDataJSON();
      return payload.action === 'set-mode' && payload.mode === 'cloud';
    });
    await choose(macPage, '本机', '云端');
    const target = { sessionId: (await request).postDataJSON().id };
    await type(macPage, 'UI first cloud prompt');
    await sees('local', target, 'CLOUD:UI first cloud prompt');
    console.log('Blank desktop conversation ran its first message in the cloud');
    const remote = await command('cloud', 'read', { conversationId: target.sessionId });
    await open(cloudPage, remote.sessionId);
    await cloudPage.getByRole('complementary', { name: '文件预览' }).waitFor({ state: 'hidden' });
    await cloudPage.setViewportSize({ width: 390, height: 844 });
    await cloudPage.getByText('CLOUD:UI first cloud prompt', { exact: true }).waitFor({ timeout: 20_000 });
    await choose(cloudPage, '云端', '本机');
    // Use a separate native conversation: compaction changes the model-visible surface.
    const compactLocal = {sessionId:'fixture-upload-compact'};
    const compactCloud = {conversationId:compactLocal.sessionId};
    await command('local','create',{...compactLocal,native:true,text:'first compaction fixture turn'});
    await sees('cloud',compactCloud,'LOCAL:first compaction fixture turn');
    await api('/v1/conversations/'+compactLocal.sessionId+'/mode',{mode:'local'});
    const replica = await command('cloud','read',compactCloud);
    await cloudPage.setViewportSize({width:1200,height:850});
    await open(cloudPage,replica.sessionId);
    await cloudPage.getByText('本机在线',{exact:true}).first().waitFor();
    await cloudPage.setViewportSize({width:375,height:812});
    const card=cloudPage.locator('[data-composer-card]').last();
    const plus=card.getByRole('button',{name:'添加文件或调用指令'});
    const editor=card.locator('[contenteditable=true]');
    async function selectCompact() {
      await plus.click();
      await cloudPage.getByRole('option',{name:/压缩|compact/i}).first().click();
    }
    assert.equal(await plus.count(),1);
    assert.equal(await card.getByRole('button',{name:/上传到 Mac/}).count(),0);
    await plus.click({trial:true});
    if (process.env.SYNC_COMPOSER_SCREENSHOT) await cloudPage.screenshot({path:process.env.SYNC_COMPOSER_SCREENSHOT,animations:'disabled'});
    await editor.fill('QA read uploaded files');
    await plus.click();
    const chooser=cloudPage.waitForEvent('filechooser');
    await cloudPage.getByRole('option',{name:/文件.*file|^文件$/i}).first().click();
    await (await chooser).setFiles([
      {name:'甲 A.txt',mimeType:'text/plain',buffer:Buffer.from('first-local')},
      {name:'过大.bin',mimeType:'application/octet-stream',buffer:Buffer.alloc(8*1024*1024+1)},
      {name:'乙 B.txt',mimeType:'text/plain',buffer:Buffer.from('second-local')},
      {name:'too-large.dat',mimeType:'application/octet-stream',buffer:Buffer.alloc(8*1024*1024+1)},
    ]);
    await card.getByText(/过大\.bin：单个文件最大为 8 MiB/).waitFor();
    await card.getByText(/too-large\.dat：单个文件最大为 8 MiB/).waitFor();
    await card.getByRole('button',{name:'发送消息',exact:true}).click();
    await sees('cloud',compactCloud,'local:first-local|second-local');

    async function compactState(side) {
      return command(side,'read',{...(side==='local'?compactLocal:compactCloud),compact:true});
    }
    const beforeCompact = await Promise.all(['local','cloud'].map(compactState));
    await selectCompact();
    await until('local native compaction mirrored',async()=>{
      const left=await compactState('local'), right=await compactState('cloud');
      return left.surface < beforeCompact[0].surface && right.surface < beforeCompact[1].surface && left.summaries.join() === 'sync-test-local' && right.summaries.join() === 'sync-test-local';
    });
    // The last routed request belongs to the paired computer. Compact in Web
    // hybrid mode before this replica has made any cloud model request.
    await type(cloudPage,'local-only history for hybrid summary');
    await sees('cloud',compactCloud,'LOCAL:local-only history for hybrid summary');
    await choose(cloudPage,'本机','云+端');
    await selectCompact();
    await until('hybrid summary uses cloud provider after a local-only turn',async()=>{
      const left=await compactState('local'), right=await compactState('cloud');
      assert.deepEqual(right.errors,[]);
      assert.deepEqual(left.summaries,['sync-test-local','sync-test-cloud']);
      assert.deepEqual(right.summaries,left.summaries);
      assert.deepEqual(right.summaryIds,left.summaryIds);
      assert.equal(new Set(left.summaryIds).size,2);
      return true;
    },20000);
    await choose(cloudPage,'云+端','云端');
    await type(cloudPage,'prepare a cloud compaction');
    await sees('local',compactLocal,'CLOUD:prepare a cloud compaction');
    await selectCompact();
    await until('cloud summary uses configured provider',async()=>{
      assert.deepEqual((await compactState('cloud')).summaries,['sync-test-local','sync-test-cloud','sync-test-cloud']);
      return true;
    });
    await type(cloudPage,'COMPACT_TEST_PROVIDER_FAILURE');
    await sees('local',compactLocal,'CLOUD:COMPACT_TEST_PROVIDER_FAILURE');
    await type(cloudPage,'/compact');
    await cloudPage.getByText(/Fixture provider rejected summary/).first().waitFor();
    assert.match((await compactState('cloud')).errors.at(-1),/Fixture provider rejected summary/);
    await until('cloud failure published to owner',async()=>(await compactState('local')).errors.length === 1);
    await choose(cloudPage,'云端','本机');
    await type(cloudPage,'COMPACT_TEST_PROVIDER_FAILURE local');
    await sees('cloud',compactCloud,'LOCAL:COMPACT_TEST_PROVIDER_FAILURE local');
    await type(cloudPage,'/compact');
    await until('owner summary error reached replica',async()=>{
      const left=await compactState('local'), right=await compactState('cloud');
      assert.deepEqual(right.errors,left.errors);
      assert.deepEqual(right.commandErrors,right.errors);
      assert.deepEqual(left.commandErrors,left.errors);
      assert.ok(left.errors.length >= 2,JSON.stringify(left.errors));
      assert.match(left.errors.at(-1),/Fixture provider rejected summary/);
      return true;
    });
    await card.getByRole('alert').filter({hasText:'Fixture provider rejected summary'}).waitFor();
    await macLink.cut();
    await card.locator('.cos-presence[data-online=false]').waitFor();
    await editor.fill('draft retained for offline actions');
    await plus.click();
    await cloudPage.getByRole('option',{name:/文件.*file|^文件$/i}).first().click();
    await card.getByText('本机离线，无法上传。草稿已保留。').waitFor();
    await selectCompact();
    await cloudPage.getByText('本机离线，无法压缩',{exact:true}).first().waitFor();
    assert.equal(await editor.innerText(),'draft retained for offline actions');
    await macLink.open();
    await cloudPage.setViewportSize({width:1200,height:850});
    await open(cloudPage,remote.sessionId);
    console.log('Native multi-file picker, owner compaction, cloud model, and offline composer passed');
    // A long permission notice competes with upload, location, model and send.
    const execution = cloudPage.locator('[data-composer-card] .cos-execution').last();
    await execution.evaluate(el => {
      const note = document.createElement('span');
      note.className = 'cos-seat-note';
      note.dataset.testPermissionNotice = '';
      note.textContent = '这段对话未开放远程控制，请在本机确认权限后重试';
      el.prepend(note);
    });
    for (const width of [320,375,390,430]) {
      await cloudPage.setViewportSize({width,height:844});
      const send = cloudPage.getByRole('button', {name:/^(发送消息|Send message)$/i});
      const inside = await send.evaluate(button => {
        const card = button.closest('[data-composer-card]').getBoundingClientRect();
        const rect = button.getBoundingClientRect();
        return rect.width >= 32 && rect.left >= card.left && rect.right <= Math.min(card.right,innerWidth)
          && rect.bottom <= card.bottom && rect.top >= card.top;
      });
      assert.ok(inside, 'Send button inside composer at '+width+'px');
    }
    await execution.locator('[data-test-permission-notice]').evaluate(el => el.remove());
    await cloudPage.setViewportSize({width:390,height:844});
    await type(cloudPage, 'UI remote Mac prompt');
    await sees('cloud', { conversationId: target.sessionId }, 'LOCAL:UI remote Mac prompt');
    await type(cloudPage, '提问卡片测试 Web');
    const question = cloudPage.getByRole('region',{name:'待回答的问题'});
    await question.getByText('用哪种文件格式？',{exact:true}).waitFor({timeout:20_000});
    await cloudPage.getByRole('button',{name:'收起实时进度'}).click();
    await question.getByRole('radio',{name:'PDF',exact:true}).check();
    await question.getByRole('textbox',{name:'文件叫什么名字？'}).fill('测试文稿');
    await question.getByRole('button',{name:'提交回答'}).click();
    await sees('local',target,'收到卡片回答');
    await sees('cloud',{conversationId:target.sessionId},'收到卡片回答');
    await question.waitFor({state:'hidden'});
    console.log('Web displayed a local question while progress was collapsed and answered its original tool call');
    await type(cloudPage, '提问卡片测试 本机');
    await question.getByText('文件叫什么名字？',{exact:true}).waitFor();
    const nativeAnswer = macPage.getByPlaceholder(/输入你的答案|Type your answer/i);
    await nativeAnswer.fill('测试文稿（本机）');
    await macPage.getByRole('button',{name:/^(提交|Submit)$/i}).click();
    await question.waitFor({state:'hidden'});
    await nativeAnswer.waitFor({state:'hidden'});
    await until('second question result reached cloud',async () => (await command('cloud','read',{conversationId:target.sessionId}))
      .texts.filter(value => value === '收到卡片回答').length === 2);
    console.log('A native answer closed the Web question and synchronized the final response');
    const nativeApprove = macPage.getByRole('button', { name: /允许一次|Allow once/i }).first();
    const cloudApproval = cloudPage.locator('.cos-approval');
    for (const answerer of ['Web', 'Mac']) {
      await type(cloudPage, `APPROVE UI ${answerer}`);
      await nativeApprove.waitFor({ timeout: 20_000 });
      await cloudApproval.waitFor({ timeout: 20_000 });
      if (answerer === 'Web') await cloudApproval.getByRole('button', { name: '允许一次' }).click();
      else await nativeApprove.click();
      await cloudApproval.waitFor({ state: 'hidden', timeout: 20_000 });
      await nativeApprove.waitFor({ state: 'hidden', timeout: 20_000 });
      await sees('local', target, `LOCAL:APPROVE UI ${answerer}:allowed-once`);
    }
    await choose(cloudPage, '本机', '云+端');
    const url = `/v1/conversations/${target.sessionId}`;
    await until('permission test target idle',async () => !(await api(url)).lock);
    const localTarget = {sessionId:target.sessionId};
    const cloudTarget = {conversationId:target.sessionId};
    // A protected background reconciliation must leave the cloud composer usable.
    // Only the explicit action opens the step-up form. Cancelling leaves the change pending.
    let passiveCalls = 0;
    const panelPattern='**/api/company-os';
    const gated = async route => {
      const action=route.request().postDataJSON()?.action;
      if (action==='sync-permission' || action==='sync-model') {
        passiveCalls++;
        return route.fulfill({status:428,json:{error:'让 Mac 执行前请验证身份'}});
      }
      if (action==='conversation') {
        const res=await route.fetch(), value=await res.json();
        if (value && value.role==='cloud') return route.fulfill({response:res,json:{...value,otherOnline:true,permissionPending:true,modelPending:true}});
        return route.fulfill({response:res});
      }
      return route.fallback();
    };
    await cloudPage.route(panelPattern,gated);
    const securityRoute='**/api/v1/security';
    await cloudPage.route(securityRoute,r=>r.fulfill({json:{totp:true,remoteExecutionWindowSeconds:21600}}));
    const confirmSync=cloudPage.getByRole('button',{name:'验证并同步'});
    const verifyDialog=cloudPage.getByRole('dialog',{name:'验证身份'});
    await confirmSync.waitFor({timeout:10000});
    assert.ok(passiveCalls>0);
    assert.equal(await verifyDialog.count(),0);
    await confirmSync.click();
    await verifyDialog.getByText(/6 小时/).waitFor();
    await verifyDialog.getByRole('button',{name:'取消'}).click();
    await confirmSync.waitFor();
    assert.equal(await verifyDialog.count(),0);
    await cloudPage.unroute(panelPattern,gated);
    await cloudPage.unroute(securityRoute);
    console.log('Background settings waited inline; only an explicit click asked for verification');
    const prior = (await command('local','permission',localTarget)).preset;
    await command('cloud','permission',{...cloudTarget,preset:'auto'});
    await until('native local agent accepts cloud Auto review',async () => (await command('local','permission',localTarget)).preset==='auto');
    await command('local','permission',{...localTarget,preset:prior});
    await until('native cloud agent restores the desktop preset',async () => (await command('cloud','permission',cloudTarget)).preset===prior);
    await macLink.cut();
    await until('paired device offline for permission sync',async () => (await api('/v1/presence')).macReady === false);
    await command('cloud','permission',{...cloudTarget,preset:'auto'});
    assert.equal((await command('local','permission',localTarget)).preset,prior);
    await macLink.open();
    await until('pending Auto review applied after reconnect',async () => (await command('local','permission',localTarget)).preset==='auto');
    await command('cloud','permission',{...cloudTarget,preset:prior});
    await until('cloud downgrade applied to local',async () => (await command('local','permission',localTarget)).preset===prior);
    console.log('Both native permission services applied user selections, including after reconnect');
    for (const [sender,executor,prompt] of [['cloud','local','在本地执行：路由实测第一轮'],['local','cloud','在云端执行：路由实测第二轮']]) {
      await until('previous turn released',async () => !(await api(url)).lock);
      await type(pages[sender],prompt);
      await until('directed turn running on requested host', async () => (await api(url)).lock?.side === executor);
      const label = executor === 'local' ? '本机' : '云端';
      await pages[executor].getByText('本轮正在'+label+'执行',{exact:true}).waitFor();
      await pages[sender].getByRole('region',{name:label+'实时进度'}).waitFor();
      const result = executor.toUpperCase()+':'+prompt;
      for (const s of ['cloud','local']) await sees(s,{conversationId:target.sessionId},result);
      assert.equal((await api(url)).mode,'hybrid');
      await until('override released',async () => !(await api(url)).lock);
      const next = '恢复默认 '+sender;
      await type(pages[sender],next);
      await sees(executor,{conversationId:target.sessionId},sender.toUpperCase()+':'+next);
    }
    for (const prompt of ['在本地电脑上，，看一下北京未来七天的天气。','那你在本机上执行一下。','你在本机执行，把这个表导成 CSV，Excel。']) {
      await until('previous turn released',async()=>!(await api(url)).lock);
      await type(cloudPage,prompt);
      for (const side of ['local','cloud']) await sees(side,{conversationId:target.sessionId},'LOCAL:'+prompt);
      assert.equal((await api(url)).mode,'hybrid');
    }
    console.log('Three spoken local requests from mobile Web history routed to the paired host');
    for (const [sender,executor,prompt] of [['cloud','local','去我电脑上找验收文稿'],['local','cloud','把验收文稿交给云上处理']]) {
      await until('prior UI turn released',async()=>!(await api(url)).lock);
      await type(pages[sender],prompt);
      for (const s of ['cloud','local']) await sees(s,{conversationId:target.sessionId},executor.toUpperCase()+':待接手任务：核对验收文稿-'+executor);
      assert.equal((await api(url)).mode,'hybrid');
    }
    console.log('Web and desktop agent tool delegated without a leading command in both directions');
    await until('previous delegation released',async () => !(await api(url)).lock);
    await macLink.cut();
    await until('paired host reports offline',async () => (await api('/v1/presence')).macReady === false);
    const markerPrompt = '去我电脑上读取 DSH_QA_MARKER';
    const markerReply = 'LOCAL:待接手任务：读取 DSH_QA_MARKER';
    await type(cloudPage,markerPrompt);
    await until('offline handoff is queued without a local lease',async () => {
      const meta = await api(url);
      return !meta.lock && meta.handover?.from === 'cloud' && meta.prompt === markerPrompt;
    });
    await cloudPage.getByText(/已申请交给本机，等待接手/).first().waitFor();
    assert.ok(!(await command('local','read',localTarget)).texts.includes(markerReply));
    await macLink.open();
    await sees('local',localTarget,markerReply);
    const mirrored = await sees('cloud',cloudTarget,markerReply);
    assert.equal(mirrored.filter(t => t === markerReply).length,1);
    assert.ok(!mirrored.includes('CLOUD:待接手任务：读取 DSH_QA_MARKER'));
    console.log('Hybrid Web queued a request for the offline host and resumed it once after reconnect');
    console.log('Explicit turn location passed in both directions with shared context, live labels and default routing restored');
    const typography = (locator) => locator.evaluate((element) => {
      const style = getComputedStyle(element);
      return { family: style.fontFamily, size: style.fontSize, lineHeight: style.lineHeight, weight: style.fontWeight,
        letterSpacing: style.letterSpacing };
    });
    for (const [side, source, receiver] of [['local', macPage, cloudPage], ['cloud', cloudPage, macPage]]) {
      await until('execution slot released', async () => !(await api(url)).lock);
      const base = (await api(url)).count;
      const liveRegion = receiver.getByRole('region', { name: (side === 'local' ? '本机' : '云端') + '实时进度' });
      const livePrompt = liveRegion.getByText('镜像测试 ' + side, { exact: true });
      const liveReply = liveRegion.getByText('正在生成 ' + side, { exact: true });
      const updatedReply = liveRegion.getByText(`正在生成 ${side}，仍在生成`, { exact: true });
      const finalReply = receiver.getByText(`正在生成 ${side}，仍在生成，已完成`, { exact: true });
      let liveTypography;
      await type(source, '镜像测试 ' + side);
      try {
        await livePrompt.waitFor({ timeout: 18_000 });
        await liveRegion.getByText('准备写入 ' + side, { exact: true }).waitFor();
        await liveRegion.getByText('写入文件', { exact: true }).waitFor();
        await liveRegion.getByText('已完成', { exact: true }).waitFor();
        await liveReply.waitFor();
        liveTypography = await Promise.all([typography(livePrompt), typography(liveReply)]);
        assert.ok(await liveRegion.evaluate((element) =>
          element.closest('[data-chat-flow]')?.nextElementSibling?.hasAttribute('data-chat-turn-spacer')), 'activity follows the native transcript');
        if (side === 'cloud') await row(macPage, target.sessionId).locator('[data-remote-running="cloud"]').waitFor();
        assert.equal(await source.locator('.cos-live-turn').count(), 0, 'owner uses its native timeline');
        assert.equal((await api(url)).count, base, 'live progress has not appended a turn yet');
        const collapse = liveRegion.getByRole('button', { name: '收起实时进度', expanded: true });
        await collapse.click();
        const expand = liveRegion.getByRole('button', { name: '展开实时进度', expanded: false });
        await expand.waitFor();
        await liveReply.waitFor({ state: 'hidden' });
        await liveRegion.getByText('写入文件', { exact: true }).waitFor({ state: 'hidden' });
        assert.ok(await liveRegion.getByRole('status').isVisible(), 'the execution status stays visible');
        assert.ok(await livePrompt.isVisible(), 'the current user prompt stays visible');
        await writeFile(join(coordinator, 'mirror-advance-' + side), 'ready');
        await updatedReply.waitFor({ state: 'attached', timeout: 12_000 });
        assert.equal(await updatedReply.isVisible(), false, 'incoming progress keeps the disclosure closed');
        await expand.press('Enter');
        await collapse.waitFor();
        await updatedReply.waitFor();
        await liveRegion.getByText('写入文件', { exact: true }).waitFor();
        if (side === 'cloud') await collapse.click();
      } finally {
        await Promise.all(['advance', 'release'].map((gate) => writeFile(join(coordinator, `mirror-${gate}-${side}`), 'ready')));
      }
      await liveRegion.waitFor({ state: 'hidden', timeout: 20_000 });
      await finalReply.waitFor({ timeout: 20_000 });
      assert.deepEqual(liveTypography, await Promise.all([
        typography(receiver.getByText('镜像测试 ' + side, { exact: true })), typography(finalReply),
      ]), 'live prompt and reply use native conversation typography');
      assert.equal(await finalReply.count(), 1);
    }
    console.log('Live progress matched native typography, updated while collapsed, and gave way to final history in both directions');
    await cloudPage.setViewportSize({ width: 1200, height: 850 });
    for (const [side, source, receiver, targetSide, work] of [
      ['local', macPage, cloudPage, 'cloud', cloud.workspace], ['cloud', cloudPage, macPage, 'local', local.workspace],
    ]) {
      await until('execution slot released before creating a linked file', async () => !(await api(url)).lock);
      await type(source, '文件链接测试 ' + side);
      const path = join(work, `对话 总结 (${side}).md`);
      const targetPath = path.split('/').map(encodeURIComponent).join('/').replace(/[()]/g, (c) => c === '(' ? '%28' : '%29');
      await sees(targetSide, { conversationId: target.sessionId }, `[打开 ${side} 文件](${targetPath})`);
      const saved = await command(targetSide, 'read', { conversationId: target.sessionId, fileCalls: true, stored: true });
      assert.ok(saved.fileCalls.includes(path), 'file tool call uses the receiving path');
      await until('linked file is present in the receiving workspace', async () => (await readFile(path, 'utf8')).includes(`FILE_PREVIEW_${side}`));
      await receiver.getByText('打开 ' + side + ' 文件', { exact: true }).click({ timeout: 15_000 });
      const preview = receiver.locator('[data-rightbar-col]');
      await preview.getByText(path, { exact: true }).waitFor({ timeout: 15_000 });
      await preview.getByRole('heading', { name: 'FILE_PREVIEW_' + side, exact: true }).waitFor({ timeout: 15_000 });
      await receiver.getByRole('button', { name: '收起右侧边栏', exact: true }).click();
    }
    console.log('Both directions opened the received agent message file link and previewed the synced Markdown');
    await cloudPage.setViewportSize({ width: 390, height: 844 });
    await choose(cloudPage, '云+端', '本机');
    await seat(cloudPage, '本机').click();
    await cloudPage.getByText('从这里新开分支', { exact: true }).click();
    await checkLocationLayout(cloudPage, true);
    await location(cloudPage).getByRole('radiogroup', { name: '分支的执行位置' }).getByRole('radio', { name: '云端', exact: true }).check();
    await cloudPage.getByLabel('第一个问题（可留空）').fill('UI branch prompt');
    await cloudPage.getByRole('button', { name: '新开分支', exact: true }).click();
    const branch = await until('UI branch', async () => (await api('/v1/conversations')).find((item) => item.parentId === target.sessionId));
    assert.equal(branch.mode, 'cloud');
    await sees('cloud', { conversationId: branch.id }, 'LOCAL:UI remote Mac prompt');
    await sees('local', { conversationId: branch.id }, 'CLOUD:UI branch prompt');
    assert.ok(!(await command('cloud', 'read', { conversationId: target.sessionId })).texts.includes('USER:UI branch prompt'));
    await cloudPage.getByText('CLOUD:UI branch prompt', { exact: true }).waitFor({ timeout: 20_000 });
    await cloudPage.setViewportSize({width:1200,height:850});
    const subdir = '测试 子项目';
    const longFolder = '子目录与长文件夹名称'.repeat(8);
    await mkdir(join(local.workspace, subdir, longFolder), { recursive:true });
    await until('subproject folder synced', () => stat(join(cloud.workspace, subdir, longFolder)));
    const projectRow = page => page.locator('[data-row-key^="workspace:"]').filter({hasText:'Shared test workspace'}).first();
    async function projectMenu(page) {
      const project = projectRow(page);
      await project.hover();
      await project.getByRole('button', {name:/工作区.*的操作|Workspace actions for/i}).click();
      return page.getByRole('menuitem', {name:'添加子项目',exact:true});
    }
    await (await projectMenu(macPage)).click();
    const macPicker = macPage.getByRole('dialog', {name:'添加子项目'});
    assert.ok(await macPicker.getByRole('button', {name:'添加', exact:true}).isDisabled());
    await macPicker.getByRole('button', {name:'进入 ' + subdir}).click();
    await macPicker.getByText(longFolder, {exact:true}).click();
    assert.ok(await macPicker.getByRole('radio', {name:longFolder}).isChecked());
    await macPicker.getByRole('button', {name:'返回上一级'}).click();
    await macPicker.getByText(subdir, {exact:true}).click();
    await macPage.getByRole('button', {name:'添加',exact:true}).click();
    for (const page of [macPage, cloudPage]) {
      await expandWorkspace(page);
      const parent = projectRow(page).locator('xpath=ancestor::*[contains(@class,"groupSection")][1]');
      await parent.getByRole('treeitem', {name: new RegExp(subdir)}).first().waitFor({timeout:20000});
    }
    await (await projectMenu(cloudPage)).click();
    const webPicker = cloudPage.getByRole('dialog', {name:'添加子项目'});
    assert.ok(await webPicker.getByRole('radio', {name:subdir}).isDisabled());
    await webPicker.getByRole('button', {name:'进入 ' + subdir}).click();
    await cloudPage.setViewportSize({width:320,height:568});
    await webPicker.getByText(longFolder, {exact:true}).click();
    assert.ok(await webPicker.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return rect.left >= 0 && rect.right <= innerWidth && rect.bottom <= innerHeight &&
        [el, el.querySelector('.project-list')].every(box => box.scrollWidth <= box.clientWidth + 1) &&
        el.querySelector('.project-name').scrollWidth > el.querySelector('.project-name').clientWidth;
    }), 'long folder names fit the mobile dialog');
    await cloudPage.keyboard.press('Escape');
    await webPicker.waitFor({state:'hidden'});
    await cloudPage.setViewportSize({width:1200,height:850});
    await (await projectMenu(cloudPage)).click();
    await webPicker.getByRole('button', {name:'取消'}).click();
    await macPage.locator('[data-row-key^="workspace:"]').filter({hasText:subdir}).first().hover();
    await macPage.getByRole('button',{name: new RegExp(subdir + '.*新建会话|New session.*' + subdir,'i')}).click();
    await seat(macPage, '本机').waitFor();
    await macPage.getByRole('button',{name:'选择工作区'}).filter({hasText:subdir}).waitFor();
    await type(macPage, 'child project task');
    const child = await until('subproject conversation relative cwd', async () =>
      (await api('/v1/conversations')).find(c => c.cwd === subdir && c.count > 0));
    await sees('cloud',{conversationId:child.id},'LOCAL:child project task');
    const panel = (page, action, payload = {}) => page.evaluate(async ({action,payload}) => {
      const res = await fetch('api/company-os',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action,...payload})});
      const value = await res.json(); if (!res.ok) throw Error(value.error); return value;
    },{action,payload});
    const privateDir = join(root,'remote-only');
    await mkdir(privateDir);
    await command('local','create',{cwd:privateDir,sessionId:'private-ui-chat',text:'private remote example'});
    await sees('local',{sessionId:'private-ui-chat'},'LOCAL:private remote example');
    assert.equal((await panel(cloudPage,'remote-control',{op:'list'})).enabled,false);
    await macPage.getByRole('button',{name:'网盘',exact:true}).click();
    await macPage.getByRole('button',{name:'网盘设置',exact:true}).click();
    await macPage.getByLabel('允许 Web 远程控制此 Mac').check();
    const folders = macPage.getByRole('group',{name:'允许访问的本机工作区'});
    const folder = folders.getByRole('checkbox',{name:'Shared test workspace',exact:true});
    await folder.check();
    await until('workspace grant saved', async () => (await panel(macPage,'mac-permissions')).folders.some(f => f.path === privateDir && f.selected));
    await folder.uncheck();
    await until('workspace grant removed', async () => !(await panel(macPage,'mac-permissions')).folders.some(f => f.selected));
    assert.ok(await folders.locator('label').evaluateAll(rows => rows.every((row,i) =>
      i === 0 || row.getBoundingClientRect().top >= rows[i-1].getBoundingClientRect().bottom)));

    await panel(macPage,'mac-grant',{kind:'session',key:'private-ui-chat',enabled:true});
    const remoteWorkspace = cloudPage.getByRole('button',{name:'远程控制',exact:true});
    assert.equal(await macPage.getByRole('button',{name:'远程控制',exact:true}).count(),0);
    assert.equal(await cloudPage.getByRole('button',{name:'我的 Mac',exact:true}).count(),0);
    assert.equal(await remoteWorkspace.evaluate(el => el.closest('section').parentElement.previousElementSibling.hasAttribute('data-sidebar-workspace-header')),true);
    await remoteWorkspace.click();
    const remoteChat = cloudPage.getByRole('group',{name:'远程控制对话'}).getByRole('button',{name:/private remote example/i});
    await remoteChat.waitFor();
    await remoteWorkspace.click();
    await remoteChat.waitFor({state:'hidden'});
    await cloudPage.setViewportSize({width:390,height:844});
    await cloudPage.locator('[data-shell-leading] button').first().click();
    await remoteWorkspace.click();
    await remoteChat.click();
    await cloudPage.getByRole('heading',{name:/private remote example/i}).waitFor();
    const remotePanel = cloudPage.getByRole('region',{name:'远程控制对话'});
    const composer = remotePanel.getByRole('textbox',{name:'发送给本机'});
    await remotePanel.getByLabel('选择要上传到 Mac 的文件').setInputFiles({name:'远程 资料.txt',mimeType:'text/plain',buffer:Buffer.from('remote bytes')});
    const attachment = remotePanel.getByRole('list',{name:'待发送附件'}).getByRole('listitem');
    await attachment.waitFor();
    const uploaded = await attachment.getAttribute('title');
    assert.ok(uploaded.startsWith(privateDir + '/上传-'));
    assert.equal(await composer.inputValue(),'');
    assert.equal(await readFile(uploaded,'utf8'),'remote bytes');
    await cloudPage.route('**/api/company-os-asr', async route => {
      assert.ok(route.request().postDataBuffer().length > 100);
      return route.fulfill({json:{text:'测试语音草稿'}});
    });
    await remotePanel.getByRole('button',{name:'语音输入'}).click();
    await remotePanel.getByRole('button',{name:'结束录音并转写'}).waitFor();
    await cloudPage.waitForTimeout(800);
    await remotePanel.getByRole('button',{name:'结束录音并转写'}).click();
    await until('transcript in draft with attachment',async () => (await composer.inputValue()) === '测试语音草稿' && await attachment.count() === 1);
    await composer.fill('remote private followup **Markdown 正文**');
    await remotePanel.getByRole('button',{name:'发送消息',exact:true}).click();
    await remotePanel.locator('strong').filter({hasText:'Markdown 正文'}).waitFor();
    const continued = await command('local','read',{sessionId:'private-ui-chat'});
    assert.ok(continued.texts.includes('LOCAL:remote private followup **Markdown 正文**'));
    const sentFile = remotePanel.getByRole('button',{name:'预览 远程 资料.txt',exact:true});
    await sentFile.click();
    const remotePreview = cloudPage.getByRole('complementary',{name:'文件预览'});
    await remotePreview.getByText('remote bytes',{exact:true}).waitFor();
    await remotePreview.getByRole('button',{name:'关闭预览'}).click();
    const ws = macPage.locator('[data-row-key^="workspace:"]').filter({hasText:'Shared test workspace'}).first();
    if (await ws.getAttribute('aria-expanded') !== 'true') await ws.click();
    await row(macPage,'private-ui-chat').click();
    const nativeFile = macPage.locator('[data-message-bubble]').getByText('远程 资料.txt',{exact:true});
    await nativeFile.last().click();
    await macPage.locator('[data-rightbar-col]').getByText('remote bytes',{exact:true}).first().waitFor();
    await macPage.getByRole('button',{name:'收起右侧边栏',exact:true}).click();
    await panel(cloudPage,'remote-control',{op:'send',session:'private-ui-chat',key:'old-attachment',text:'旧版附件\n附件\n' + uploaded});
    await until('legacy native attachment',async () => await nativeFile.count() >= 2);
    await nativeFile.last().click();
    await macPage.locator('[data-rightbar-col]').getByText('remote bytes',{exact:true}).first().waitFor();
    await macPage.getByRole('button',{name:'收起右侧边栏',exact:true}).click();
    console.log('New and legacy remote attachments opened from Mac messages; Web mobile received identical bytes');
    await macPage.getByRole('button',{name:'网盘',exact:true}).click();
    const settings = macPage.getByRole('button',{name:'网盘设置',exact:true});
    if (!await macPage.getByRole('switch',{name:'允许 Web 远程控制此 Mac'}).isVisible()) await settings.click();
    await attachment.waitFor({state:'hidden'});
    await cloudPage.setViewportSize({width:1200,height:850});
    await composer.fill('文件链接测试 local');
    await composer.press('Enter');
    await remotePanel.getByText('打开 local 文件',{exact:true}).waitFor();
    await remotePanel.getByRole('button',{name:'轨迹',exact:true}).click();
    await remotePanel.locator('li code').filter({hasText:/^write$/}).waitFor();
    await remotePanel.getByRole('button',{name:'对话',exact:true}).click();
    assert.ok(await remotePanel.evaluate(el => {
      const scroll = el.querySelector('.cos-remote-scroll').getBoundingClientRect();
      const input = el.querySelector('textarea').getBoundingClientRect();
      return scroll.bottom <= input.top && input.bottom <= innerHeight && el.scrollWidth <= el.clientWidth;
    }));
    assert.ok(!(await api('/v1/conversations')).some(c => c.id === 'private-ui-chat'));
    await macPage.getByRole('switch',{name:'允许 Web 远程控制此 Mac'}).uncheck();
    await macPage.getByRole('group',{name:'允许访问的本机工作区'}).waitFor({state:'hidden'});
    await cloudPage.setViewportSize({width:1200,height:850});
    await remoteChat.waitFor({state:'hidden'});
    await cloudPage.getByText('这段对话未开放远程控制',{exact:true}).waitFor();
    const original = await command('cloud','read',{conversationId:target.sessionId});
    await open(cloudPage,original.sessionId);
    await seat(cloudPage,'本机').waitFor();
    const draft = cloudPage.locator('[contenteditable="true"]').last();
    await draft.fill('原生草稿');
    const voice=cloudPage.getByRole('button',{name:'语音输入',exact:true});
    for (const width of [1200,390]) {
      await cloudPage.setViewportSize({width,height:850});
      await voice.waitFor();
      await until('model, microphone and send fit the Web composer at '+width,()=>voice.evaluate(button=>{
        const card=button.closest('[data-composer-card]');
        const menu=[...card.querySelectorAll('button[aria-haspopup="menu"]')].filter(b=>b.getBoundingClientRect().width).at(-1);
        const primary=card.querySelector('button[aria-label="发送消息"]');
        const mic=button.getBoundingClientRect(), send=primary?.getBoundingClientRect(), model=menu?.getBoundingClientRect();
        return model?.width && send?.width && model.right<=mic.left+1 && mic.right<=send.left+1 && send.right<=card.getBoundingClientRect().right+1;
      }));
    }
    await cloudPage.setViewportSize({width:1200,height:850});
    await cloudPage.getByRole('button',{name:'语音输入',exact:true}).click();
    await cloudPage.getByRole('button',{name:'结束录音并转写'}).waitFor();
    await cloudPage.waitForTimeout(800);
    await cloudPage.getByRole('button',{name:'结束录音并转写'}).click();
    await until('voice appended to native Web composer',async () => (await draft.innerText()).includes('原生草稿') && (await draft.innerText()).includes('测试语音草稿'));
    await draft.fill('offline retained draft');
    await macLink.cut();
    await draft.press('Enter');
    const unavailable = cloudPage.getByRole('button',{name:'本机离线，无法访问'});
    await unavailable.waitFor({timeout:20000});
    await until('draft retained after disconnect during admission', async () => (await draft.innerText()) === 'offline retained draft');
    await unavailable.click(); await draft.press('Enter');
    assert.equal(await draft.innerText(),'offline retained draft');
    await cloudPage.getByText('本机离线，无法访问。草稿已保留。',{exact:true}).waitFor();
    await macLink.open();
    await cloudPage.getByText('本机在线',{exact:true}).first().waitFor({timeout:20000});
    await draft.press('Enter');
    await sees('local',target,'LOCAL:offline retained draft');
    console.log('Native subproject, private Mac control/revocation and offline draft retry passed');
    const existingFolder = '已有网盘文件夹';
    const newFolder = '网页新建 子项目';
    await mkdir(join(local.workspace, existingFolder));
    await until('existing drive folder reaches worker', () => stat(join(cloud.workspace, existingFolder)));
    const addWorkspace = cloudPage.getByRole('button', { name: /^(添加工作区|Add workspace)$/i });
    const picker = cloudPage.getByRole('dialog', { name: /选择工作区目录|Select Workspace Directory/i });
    await addWorkspace.click();
    await picker.getByText('网盘', { exact: true }).first().waitFor();
    assert.equal(await picker.getByText('sessions', { exact:true }).count(), 0);
    await picker.getByText(existingFolder, { exact: true }).first().click();
    await picker.getByRole('button', {name: /^(打开|Open)$/i}).click();
    await until('existing folder registered', async () => (await api('/v1/projects')).includes(existingFolder));
    await addWorkspace.click();
    await picker.getByText(existingFolder, { exact:true }).first().click();
    await picker.getByRole('button', {name:/新建文件夹|New folder/i}).click();
    const createFolder = cloudPage.getByRole('dialog', { name: /^(新建文件夹|New folder)$/i });
    await createFolder.getByRole('textbox').fill(newFolder);
    await createFolder.getByRole('button', {name:/^(创建|Create)$/i}).click();
    await createFolder.waitFor({state:'hidden'});
    await picker.getByText(newFolder, {exact:true}).first().waitFor();
    await picker.getByRole('button', {name:/^(打开|Open)$/i}).click();
    await until('nested folder registered', async () => (await api('/v1/projects')).includes(existingFolder + '/' + newFolder));
    await until('Web-created folder synced to Mac', () => stat(join(local.workspace, existingFolder, newFolder)));
    console.log('Web native picker opened existing and new nested drive workspaces; new folder reached Mac');
    const environment = cloudPage.waitForResponse(response => {
      const request = response.request();
      return response.url().endsWith('/api/company-os') && request.method() === 'POST' && request.postDataJSON()?.action === 'environment';
    });
    await cloudPage.route('**/api/company-os', async route => {
      if (route.request().postDataJSON()?.action !== 'environment') return route.continue();
      return route.fulfill({json:{role:'cloud',capabilities:{name:'Drive-only fixture',version:'1.0.0',minPluginVersion:'0.0.0',
        features:{sync:true,cloudInstance:false,remoteControl:false,asr:false},loginMethods:['password']}}});
    });
    await cloudPage.reload();
    await environment;
    await cloudPage.getByRole('button',{name:'网盘',exact:true}).waitFor();
    assert.equal(await cloudPage.getByRole('button',{name:'远程控制',exact:true}).count(),0);
    assert.equal(await cloudPage.getByRole('button',{name:/^执行位置/}).count(),0);
    assert.equal(await cloudPage.getByRole('button',{name:/开始录音|语音输入/}).count(),0);
    console.log('Web displayed Drive and omitted locations, remote control and voice when the capability document disabled them');

    console.log(`UI end-to-end passed (${desktop ? 'Mac app' : 'desktop viewport'} and mobile Web viewport)`);
  } catch (error) {
    console.error(error.message);
    for (const [side, page] of Object.entries(pages)) {
      console.error(side, (await page.locator('body').ariaSnapshot().catch(() => '')).slice(0, 5500));
    }
    throw error;
  }
}

async function checkArchive(local, cloud, api, macLink) {
  start('local', local);
  start('cloud', cloud);
  await until('both plugins ready', () => processes.local.ready() && processes.cloud.ready());
  const id = 'archive-check';
  const mac = {sessionId:id}, web = {conversationId:id};
  await command('local', 'create', {...mac, text:'archive fixture'});
  await sees('cloud', web, 'LOCAL:archive fixture');
  async function expectArchive(side, target, archived) {
    await until(side + ' archive=' + archived, async () => (await command(side, 'archive', target)).archived === archived);
  }
  for (const [from, source, to, dest] of [['local',mac,'cloud',web],['cloud',web,'local',mac]]) {
    for (const archived of [true,false]) {
      await command(from, 'archive', {...source, archived});
      await expectArchive(to, dest, archived);
    }
  }
  await macLink.cut();
  await command('local', 'archive', {...mac, archived:true});
  await macLink.open();
  await expectArchive('cloud', web, true);
  await processes.local.stop();
  await command('cloud','archive',{...web,archived:false});
  await until('cloud published restore', async () => (await api('/v1/archives'))[id]?.archived === false);
  start('local',local);
  await expectArchive('local', mac, false);
  await sees('local', mac, 'LOCAL:archive fixture');
  console.log('Native archive and restore passed in both directions, including offline and restart catch-up');
}

async function checkEngine(local, cloud, api, macLink) {
  const idle = () => until('execution lock released', async () => !(await api('/v1/conversations/mac-chat-1')).lock);
  start('local', local);
  start('cloud', cloud);
  await until('both engines ready', () => processes.local.ready() && processes.cloud.ready());

  // A Mac conversation is shared and appears in the cloud.
  const teamHistory = process.env.SYNC_TEAM_HISTORY === '1';
  await command('local', 'create', { sessionId: 'mac-chat-1', text: 'hello one', teamHistory });
  const mac = { sessionId: 'mac-chat-1' };
  const inCloud = { conversationId: 'mac-chat-1' };
  await sees('local', mac, 'LOCAL:hello one');
  await sees('cloud', inCloud, 'LOCAL:hello one');
  if (teamHistory) {
    const stored = await command('cloud', 'read', { ...inCloud, stored: true });
    assert.equal(stored.teamHistory, true, 'the cloud can reload a replica containing team/mode from disk');
    assert.ok(stored.texts.includes('LOCAL:hello one'));
  }
  const outside = join(root, 'private-workspace');
  await mkdir(outside);
  await command('local', 'create', { cwd: outside, sessionId: 'private-chat', text: 'keep private' });
  await command('local', 'create', { sessionId: 'history-legacy', text: 'legacy history' });
  await sees('local', { sessionId: 'private-chat' }, 'LOCAL:keep private');
  await sees('local', { sessionId: 'history-legacy' }, 'LOCAL:legacy history');
  assert.deepEqual((await api('/v1/conversations')).map((value) => value.id), ['mac-chat-1']);
  await command('cloud', 'create', { sessionId: 'session-cloud-chat-1', text: 'cloud starts here' });
  await sees('local', { conversationId: 'session-cloud-chat-1' }, 'CLOUD:cloud starts here');
  assert.equal((await api('/v1/conversations/session-cloud-chat-1')).mode, 'cloud');

  // Remote control: typed in the cloud copy, run by the Mac.
  await command('cloud', 'say', { ...inCloud, text: 'from web two' });
  await sees('local', mac, 'LOCAL:from web two');
  await sees('cloud', inCloud, 'LOCAL:from web two');

  // Cloud mode: typed on the Mac, run in the cloud, appended to the Mac's own session.
  await api('/v1/conversations/mac-chat-1/mode', { mode: 'cloud' });
  await delay(1_000);
  await command('local', 'say', { ...mac, text: 'run in cloud three' });
  await sees('local', mac, 'CLOUD:run in cloud three');

  // Hybrid: each side runs what is typed on it.
  await api('/v1/conversations/mac-chat-1/mode', { mode: 'hybrid' });
  await delay(1_000);
  await command('local', 'say', { ...mac, text: 'hybrid mac four' });
  await sees('cloud', inCloud, 'LOCAL:hybrid mac four');
  await command('cloud', 'say', { ...inCloud, text: 'hybrid cloud five' });
  await sees('local', mac, 'CLOUD:hybrid cloud five');

  // Both workspaces can have local-only links (including broken directory links).
  // Their targets must neither block the handoff checkpoint nor cross the drive.
  await writeFile(join(outside, 'private.txt'), 'outside-test-marker');
  await symlink(outside, join(cloud.workspace, 'cloud-only-link'), 'dir');
  await symlink(join(outside, 'missing'), join(local.workspace, 'local-only-link'));
  for (const [source,target,prompt] of [['cloud','local','去我电脑上找验收文稿'],['local','cloud','把验收文稿交给云上处理']]) {
    await idle();
    await command(source,'say',{...(source==='local'?mac:inCloud),text:prompt});
    const answer=target.toUpperCase()+':待接手任务：核对验收文稿-'+target;
    await sees('local',mac,answer);
    await sees('cloud',inCloud,answer);
    assert.equal((await api('/v1/conversations/mac-chat-1')).mode,'hybrid');
    assert.ok(!(await command(source,'read',source==='local'?mac:inCloud)).texts.some(t=>t.includes('错误：原端在移交后继续运行')));
  }
  await assert.rejects(lstat(join(local.workspace, 'cloud-only-link')), { code: 'ENOENT' });
  await assert.rejects(lstat(join(cloud.workspace, 'local-only-link')), { code: 'ENOENT' });
  console.log('Native agent tool handed off in both directions while excluding local-only links from checkpoints');

  // The Mac dies mid-turn: the cloud redoes the turn once the lock runs out.
  await command('local', 'say', { ...mac, text: 'SLOW six' });
  await until('mac slow turn started', () => stat(join(coordinator, 'local-slow-started')));
  await processes.local.stop('SIGKILL');
  await sees('cloud', inCloud, 'CLOUD:SLOW six', 60_000);
  start('local', local);
  await sees('local', mac, 'CLOUD:SLOW six', 60_000);

  // When only the Mac moved on, its offline work appends to the existing conversation.
  await idle();
  await macLink.cut();
  await command('local', 'say', { ...mac, text: 'offline without divergence' });
  await sees('local', mac, 'LOCAL:offline without divergence');
  await macLink.open();
  await sees('cloud', inCloud, 'LOCAL:offline without divergence');
  assert.ok(!(await api('/v1/conversations')).some((item) => item.parentId === 'mac-chat-1'));

  // Offline divergence: both sides move on while apart, and the Mac's offline turn becomes a branch.
  await macLink.cut();
  await command('local', 'say', { ...mac, text: 'offline seven' });
  await sees('local', mac, 'LOCAL:offline seven');
  await command('cloud', 'say', { ...inCloud, text: 'cloud eight' });
  await sees('cloud', inCloud, 'CLOUD:cloud eight');
  await macLink.open();
  const branch = await until('offline branch registered', async () =>
    (await api('/v1/conversations')).find((item) => item.parentId === 'mac-chat-1' && item.title.includes('离线分支')));
  await sees('local', { conversationId: branch.id }, 'LOCAL:offline seven');
  await sees('local', inCloud, 'CLOUD:cloud eight');
  await sees('cloud', { conversationId: branch.id }, 'LOCAL:offline seven');
  const recovered = { conversationId: 'mac-chat-1' };
  await command('local', 'say', { ...recovered, text: 'after rebuilding replica' });
  await sees('cloud', recovered, 'LOCAL:after rebuilding replica');
  console.log('Shared history, both directions, hard disconnect and offline branch passed');

  for (const answerer of ['local', 'cloud']) {
    await idle();
    const text = `APPROVE ${answerer}`;
    const opened = join(coordinator, `approval-${text}-open`);
    await command('local', 'say', { ...recovered, text });
    await until('local approval displayed', () => stat(opened));
    const approval = await until('cloud approval displayed', async () =>
      (await api('/v1/conversations/mac-chat-1/approvals')).find((request) => request.reason === text));
    if (answerer === 'local') await writeFile(join(coordinator, `approval-${text}-answer`), 'allowed-once');
    else await api(`/v1/approvals/${approval.id}/decide`, { outcome: 'allowed-once' });
    await until('local approval dismissed', () => stat(opened + '.closed'));
    await until('cloud approval dismissed', async () => (await api('/v1/conversations/mac-chat-1/approvals')).length === 0);
    await sees('cloud', recovered, `LOCAL:${text}:allowed-once`);
    assert.equal(await readFile(join(local.workspace, text + '.txt'), 'utf8'), text);
    assert.equal(await until('approved file synced', () => readFile(join(cloud.workspace, text + '.txt'), 'utf8')), text);
  }
  console.log('Approvals resolved on either side and results synced through the drive');

  await writeFile(join(cloud.workspace, 'cloud-file.txt'), 'cloud edit without handover');
  assert.equal(await until('cloud file synced to Mac', () => readFile(join(local.workspace, 'cloud-file.txt'), 'utf8')), 'cloud edit without handover');

  if (!process.env.SYNC_STANDALONE_DRIVE) {
    await idle();
    try {
      await command('local', 'say', { ...recovered, text: 'write before switching' });
      await sees('cloud', recovered, 'LOCAL:write before switching');
      assert.equal((await api('/v1/conversations/mac-chat-1')).lock?.side, 'local');
      await api('/v1/conversations/mac-chat-1/mode', { mode: 'cloud' });
    } finally {
      await writeFile(join(coordinator, 'allow-completed-upload'), 'ready');
    }
    await idle();
    assert.equal((await api('/v1/conversations/mac-chat-1')).handover, undefined);
    await api('/v1/conversations/mac-chat-1/mode', { mode: 'hybrid' });
  }

  await idle();
  await rm(join(coordinator, 'local-slow-started'));
  await command('local', 'say', { ...recovered, text: 'SLOW switch' });
  await until('switch long turn started', () => stat(join(coordinator, 'local-slow-started')));
  await until('live streamed text visible on the other side', async () =>
    (await api('/v1/conversations/mac-chat-1/progress'))?.text === 'fixture in progress');
  await api('/v1/conversations/mac-chat-1/mode', { mode: 'cloud' });
  const continuation = 'CLOUD:从会话检查点继续完成用户原来的任务。沿用已完成步骤、工具结果和当前工作区中的落盘文件。以当前工作区的相对路径处理文件。对结果尚不确定的外部写入先核对，不重复执行。';
  await sees('cloud', recovered, continuation);
  await sees('local', recovered, continuation);
  await idle();
  await api('/v1/conversations/mac-chat-1/mode', { mode: 'hybrid' });

  await rm(join(coordinator, 'local-slow-started'));
  await command('local', 'say', { ...recovered, text: 'SLOW graceful' });
  await until('graceful long turn started', () => stat(join(coordinator, 'local-slow-started')));
  await until('remote progress visible', async () => (await api('/v1/conversations/mac-chat-1/progress'))?.prompt === 'SLOW graceful');
  await processes.local.stop();
  const countContinuations = async (side) => (await command(side, 'read', recovered)).texts.filter((text) => text === continuation).length;
  await until('cloud continued for a second time after graceful exit', async () => await countContinuations('cloud') === 2);
  start('local', local);
  await until('continuation synced to Mac', async () => await countContinuations('local') === 2);
  const cloudSkill = join(cloud.env.DSH_HOME, 'skills', 'fixture-skill');
  assert.equal(await until('skill synced into Linux Harness home', () => readFile(join(cloudSkill, 'references', 'fixture.txt'), 'utf8')), 'skill reference fixture');
  await assert.rejects(stat(join(cloudSkill, '.env')), { code: 'ENOENT' });
  console.log('Normal exit handed over the open conversation');
  console.log('Sync end-to-end passed');
}

try {
  await mkdir(coordinator);
  let driveUrl, cloudDriveUrl;
  if (process.env.SYNC_STANDALONE_DRIVE) {
    const platform = await createPlatform({ dataDir: join(root, 'standalone'), publicUrl: 'https://harness.example.test',
      workerFactory: async () => { throw new Error('Harness processes are owned by the end-to-end fixture'); } });
    const account = await platform.accounts.create('sync-fixture@example.test', 'synthetic-strong-password');
    ({ spaceId, id: userId } = account);
    driveTokens = { local: platform.accounts.issueDevice(account, 'Mac acceptance test', [spaceId]).token, cloud: platform.accounts.provisionWorker(account.id).workerDevice };
    driveUrl = `http://127.0.0.1:${await listen(platform.server)}`;
    cloudDriveUrl = `http://127.0.0.1:${await listen(platform.internalServer)}`;
    closers.push(platform.close);
  } else {
    const driveServer = drive();
    driveUrl = `http://127.0.0.1:${await listen(driveServer)}`;
    closers.push(() => new Promise((resolve) => driveServer.close(resolve)));
  }
  const service = createHandoffServer({ spaceId, localToken: tokens.local, workerToken: tokens.cloud, database: join(root, 'sync.sqlite'), lockMs: 4_000 });
  const servicePort = await listen(service);
  closers.push(() => new Promise((resolve) => { service.closeAllConnections?.(); service.close(resolve); }));
  const macLink = proxy(servicePort);
  const macPort = await macLink.open();
  closers.push(() => macLink.cut());
  await startLinuxCloud(Number(new URL(cloudDriveUrl ?? driveUrl).port), servicePort);
  const api = async (path, body) => {
    const response = await fetch(`http://127.0.0.1:${servicePort}${path}`, { method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${tokens.local}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
    assert.ok(response.ok, `${path}: ${response.status}`);
    return response.json();
  };
  const local = await prepare('local', driveUrl, `http://127.0.0.1:${macPort}`);
  const cloud = await prepare('cloud', cloudDriveUrl ?? driveUrl, `http://127.0.0.1:${servicePort}`);
  if (archiveOnly) await checkArchive(local, cloud, api, macLink);
  else if (withUi) await checkUi(local, cloud, api, macLink);
  else await checkEngine(local, cloud, api, macLink);
} finally {
  await Promise.allSettled(Object.values(processes).filter(Boolean).map((item) => item.stop()));
  for (const close of closers.reverse()) await close().catch(() => {});
  if (process.env.SYNC_KEEP) console.error('kept', root); else await rm(root, { recursive: true, force: true });
}
