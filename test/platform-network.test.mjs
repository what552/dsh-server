import test from 'node:test';
import assert from 'node:assert/strict';
import {build} from './bundle.mjs';
const {clientIp,trustedPeers} = await build('src/platform/network.ts');
test('login peer accepts only the immediate trusted proxy and its rightmost IP', () => {
  const request = (peer, header) => ({socket:{remoteAddress:peer},headers:{'x-forwarded-for':header}});
  const trusted = trustedPeers();
  assert.equal(clientIp(request('127.0.0.1','192.0.2.20, 198.51.100.9'),trusted),'198.51.100.9');
  assert.equal(clientIp(request('192.0.2.12','198.51.100.9'),trusted),'192.0.2.12');
  assert.equal(clientIp(request('::ffff:127.0.0.1','invalid'),trusted),'127.0.0.1');
  assert.throws(() => trustedPeers(['*']));
});

test('legacy worker credentials migrate transactionally, survive reopen, and only the provisioned values authenticate', async () => {
  const {Accounts, matchesDigest} = await build('src/platform/accounts.ts');
  const {randomBytes}=await import('node:crypto');
  const {mkdtemp,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const directory=await mkdtemp(join(tmpdir(),'worker-migration-'));
  const file=join(directory,'accounts.sqlite');
  let accounts=new Accounts(file);
  try {
    const a=await accounts.create('migration@example.test','synthetic-password-123');
    const device=accounts.issueDevice(a,'original Mac',[a.spaceId]);
    const previous={workerToken:randomBytes(32).toString('base64url'),workerDevice:randomBytes(32).toString('base64url')};
    accounts.db.prepare('UPDATE accounts SET workerToken=?,workerDevice=? WHERE id=?').run(previous.workerToken,previous.workerDevice,a.id);
    accounts.close(); accounts=new Accounts(file);
    const row=accounts.account(a.id);
    assert.ok(matchesDigest('Bearer ' + previous.workerToken,row.workerToken));
    assert.ok(matchesDigest(previous.workerDevice,row.workerDevice));
    assert.deepEqual(accounts.provisionWorker(a.id,previous),previous);
    assert.equal(accounts.device(row.workerDevice),undefined);
    assert.equal(accounts.device(previous.workerDevice)?.role,'cloud');
    assert.equal(accounts.device(device.token)?.role,'local');
    accounts.close(); accounts=new Accounts(file);
    assert.deepEqual(accounts.provisionWorker(a.id,previous),previous);
  } finally {accounts.close(); await rm(directory,{recursive:true,force:true});}
});

test('development URL and worker callback bind the intended network boundary', async () => {
  const {publicBase} = await build('src/platform/network.ts');
  const {workerNetwork,workerCallbackHost} = await build('src/platform/worker-network.ts');
  assert.equal(publicBase('http://127.0.0.1:4319').origin,'http://127.0.0.1:4319');
  assert.throws(() => publicBase('http://192.0.2.4:4319'));
  assert.equal(publicBase('https://example.test').protocol,'https:');
  assert.equal(workerCallbackHost('192.0.2.1','darwin'),'host.docker.internal');
  assert.equal(workerCallbackHost('192.0.2.1','linux'),'192.0.2.1');
  const id='e945d25a-8c48-43ef-916b-09b9c86121ef';
  assert.equal(workerNetwork(id).name,'harness-net-'+id);
  assert.match(workerNetwork(id).bridge,/^hsw[a-f0-9]{12}$/);
});

test('private data tree tightens old directories without following symlinks', async t => {
  const {secureDataTree} = await build('src/platform/private-dir.ts');
  const {mkdir,mkdtemp,rm,stat,symlink,chmod} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const root=await mkdtemp(join(tmpdir(),'data-mode-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  for (const sub of ['data','data/legacy','external']) {
    await mkdir(join(root,sub));
    await chmod(join(root,sub),0o755);
  }
  await symlink(join(root,'external'),join(root,'data/link'));
  await secureDataTree(join(root,'data'));
  assert.equal((await stat(join(root,'data/legacy'))).mode & 0o777,0o700);
  assert.equal((await stat(join(root,'external'))).mode & 0o777,0o755);
});
