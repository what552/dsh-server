import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apply } from '../packages/plugin/dist/index.js';

const userId = 'e945d25a-8c48-43ef-916b-09b9c86121ef';
const spaceId = 'ef05ba0c-b2f4-49c3-8e69-d73b7e34832f';
const token = 'synthetic-device-token';

async function eventually(probe) {
  const deadline = Date.now() + 12_000;
  do {
    if (await probe()) return;
    await setTimeout(30);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for synchronization');
}

function entry(path, content) {
  const sha256 = createHash('sha256').update(content).digest('hex');
  return { id: path, path, etag: sha256, sha256, size: Buffer.byteLength(content), directory: false };
}

test('the mounted plugin reconciles both ways, handles a concurrent cloud rename, and stops on unload', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-company-sync-'));
  const home = join(root, 'harness');
  const workspace = join(root, 'workspace');
  const oldHome = process.env.DSH_HOME;
  let dispose;
  t.after(async () => {
    try {
      await dispose?.();
    } finally {
      if (oldHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = oldHome;
      await rm(root, { recursive: true, force: true });
    }
  });

  await Promise.all([mkdir(home), mkdir(workspace)]);
  process.env.DSH_HOME = home;
  await writeFile(join(home, 'company-os-sync.json'), JSON.stringify({
    server: 'https://sync.example', root: workspace, userId, spaceId, deviceToken: token,
  }), { mode: 0o600 });
  await writeFile(join(workspace, 'local.md'), 'local draft');
  await writeFile(join(workspace, '.env'), 'SYNTHETIC_SECRET=excluded');

  const remote = new Map([['cloud.md', 'cloud draft']]);
  // A local link must neither stall ordinary files nor overwrite or delete its cloud counterpart.
  await writeFile(join(root, 'outside.txt'), 'outside');
  await symlink(join(root, 'outside.txt'), join(workspace, 'linked.txt'));
  remote.set('linked.txt', 'cloud-only');
  const uploads = new Map();
  let rejectDevice = false, revoked = false;
  t.mock.method(globalThis, 'fetch', async (request, options) => {
    const { pathname, searchParams } = new URL(request);
    if (pathname === '/api/v1/capabilities') {
      assert.equal(options.credentials, 'omit');
      assert.equal(options.headers, undefined);
      return Response.json({name:'Fixture',version:'1.0.0',minPluginVersion:'0.0.0',features:{sync:true},loginMethods:['password']});
    }
    const path = pathname.replace(/^\/api\/v1\/drive/, '');
    assert.equal(options.headers.Authorization, `Bearer ${token}`);
    assert.equal(options.redirect, 'error');
    if (path === '/spaces' && revoked) return Response.json({error:'这台 Mac 已被吊销，请重新配对'}, {status:401});
    if (path === '/spaces') return rejectDevice ? Response.json({}, { status: 401 }) : Response.json({ spaces: [{ id: spaceId, writable: true }] });
    if (path === `/spaces/${spaceId}/tree`) {
      return Response.json({ complete: true, entries: [...remote].map(([name, value]) => entry(name, value)) });
    }
    if (path === `/spaces/${spaceId}/file`) {
      const name = searchParams.get('path');
      if (name === 'before-rename.md') {
        remote.set('after-rename.md', remote.get(name));
        remote.delete(name);
        return Response.json({ error: '文件底座暂不可用或访问已被撤销' }, { status: 403 });
      }
      const content = remote.get(name);
      return new Response(content, { headers: { 'x-content-sha256': entry(name, content).sha256 } });
    }
    if (path === `/spaces/${spaceId}/uploads`) {
      const payload = JSON.parse(options.body);
      uploads.set(payload.id, { ...payload, chunks: new Map() });
      return Response.json({ chunkSize: 4 * 1024 * 1024, uploaded: [] });
    }
    const uploadPath = /^\/uploads\/([^/]+)\/(?:chunks\/(\d+)|(complete))$/.exec(path);
    if (uploadPath) {
      const [, id, index, complete] = uploadPath;
      const upload = uploads.get(id);
      if (complete) {
        const parts = [...upload.chunks.entries()].sort(([a], [b]) => a - b).map(([, body]) => body);
        const content = Buffer.concat(parts).toString();
        const result = entry(upload.path, content);
        assert.equal(result.sha256, upload.sha256);
        remote.set(upload.path, content);
        return Response.json(result);
      }
      upload.chunks.set(Number(index), options.body);
      return Response.json({ ok: true });
    }
    assert.fail(`Unexpected request: ${path}`);
  });

  let panel;
  apply({
    effect(effect) { dispose = effect(); },
    inject(_keys, effect) {
      effect({
        effect: fn => fn(),
        get: () => ({ fetch: { register: route => { if (route.path === '/api/company-os') panel = route.fetch; } } }),
      });
    },
  });
  await eventually(() => remote.get('local.md') === 'local draft');
  assert.equal(remote.get('linked.txt'), 'cloud-only');
  assert.equal(await readFile(join(root, 'outside.txt'), 'utf8'), 'outside');
  const testSaved = async () => (await panel(new Request('https://harness.example/api/company-os', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ action: 'test-saved-configuration' }),
  }))).json();
  const saved = await testSaved();
  assert.equal(saved.ok, true);
  assert.equal(saved.checks.length, 3);
  rejectDevice = true;
  const expired = await testSaved();
  rejectDevice = false;
  assert.equal(expired.ok, false);
  assert.match(expired.checks[2].message, /HTTP 401/);
  assert.ok(!JSON.stringify(expired).includes(token));
  assert.equal(await readFile(join(workspace, 'cloud.md'), 'utf8'), 'cloud draft');
  assert.equal(remote.has('.env'), false);
  remote.set('before-rename.md', 'renamed on the server');
  await eventually(() => readFile(join(workspace, 'after-rename.md'), 'utf8').then((text) => text === 'renamed on the server', () => false));
  await assert.rejects(readFile(join(workspace, 'before-rename.md')), { code: 'ENOENT' });

  revoked = true;
  const config = async () => (await panel(new Request('https://harness.example/api/company-os',{
    method:'POST', headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'configuration'}),
  }))).json();
  await eventually(async () => (await config()).error === '这台 Mac 已被吊销，请重新配对');
  assert.equal((await config()).configured,false);
  const settings = JSON.parse(await readFile(join(home,'company-os-sync.json'),'utf8'));
  assert.equal(settings.revoked,true);
  assert.equal(settings.deviceToken,undefined);
  assert.equal(await readFile(join(workspace,'local.md'),'utf8'),'local draft');
  await dispose();
  dispose = undefined;
  await assert.rejects(readFile(join(workspace, '.company-os.nosync', 'lock.json')), { code: 'ENOENT' });
});

test('a saved pairing blocks credentialed requests when the plugin must be upgraded', async t => {
  const root = await mkdtemp(join(tmpdir(),'dsh-capability-gate-'));
  const home = join(root,'harness'), workspace = join(root,'workspace');
  const oldHome = process.env.DSH_HOME;
  let dispose;
  t.after(async () => {
    await dispose?.();
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    await rm(root,{recursive:true,force:true});
  });
  await Promise.all([mkdir(home),mkdir(workspace)]);
  process.env.DSH_HOME = home;
  const file = join(home,'company-os-sync.json');
  const pairing = {server:'https://sync.example',root:workspace,userId,spaceId,deviceToken:token};
  await writeFile(file,JSON.stringify(pairing),{mode:0o600});
  const requests = [];
  t.mock.method(globalThis,'fetch',async (url, options) => {
    requests.push(new URL(url).pathname);
    assert.equal(options.headers,undefined);
    return Response.json({name:'Updated server',version:'100.0.0',minPluginVersion:'99.0.0',
      features:{sync:true},loginMethods:['password']});
  });
  let panel;
  apply({effect:fn=>{dispose=fn();},inject:(_keys,fn)=>fn({
    effect:run=>run(),get:()=>({fetch:{register:route=>{if (route.path==='/api/company-os') panel=route.fetch;}}}),
  })});
  const settings = await (await panel(new Request('https://harness.example/api/company-os',{
    method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'configuration'}),
  }))).json();
  assert.equal(settings.configured,true);
  assert.equal(settings.ready,false);
  assert.match(settings.upgrade,/99.0.0.*升级/);
  assert.deepEqual(requests,['/api/v1/capabilities']);
  assert.deepEqual(JSON.parse(await readFile(file,'utf8')),pairing);
});
