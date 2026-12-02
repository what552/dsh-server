import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { build } from './bundle.mjs';

const { Accounts } = await build('src/platform/accounts.ts');
const { StaticWorker } = await build('src/platform/workers.ts');
const { migrateSingleToMulti } = await build('src/platform/migrate.ts');
const password = 'synthetic-harness-single-password';

async function fixture(t) {
  const path = await mkdtemp(join(tmpdir(),'harness-single-test-'));
  t.after(() => rm(path,{force:true,recursive:true}));
  const instance = join(path,'instance'), data = join(path,'data');
  await Promise.all([mkdir(data),...['home','run','workspace'].map(name=>mkdir(join(instance,name),{recursive:true}))]);
  return {path,instance,data};
}

test('the static worker provisions only its owner and exchanges and refreshes private Web credentials', async t => {
  const {instance,data} = await fixture(t);
  const accounts = new Accounts(join(data,'platform.sqlite'));
  t.after(()=>accounts.close());
  const alice = await accounts.create('single@example.test',password);
  const bob = await accounts.create('wrong@example.test',password);
  let sentToken;
  let exchanges = 0;
  const upstream = createServer((req,res) => {
    assert.equal(req.headers.host,'sync.example.test');
    sentToken = new URL(req.url,'http://localhost').searchParams.get('token');
    exchanges++;
    res.writeHead(302,{'Set-Cookie':'upstream=exchanged; Path=/'}).end();
  }).listen(0,'127.0.0.1');
  await once(upstream,'listening');
  t.after(()=>upstream.close());
  const worker = new StaticWorker({root:instance,publicUrl:new URL('https://sync.example.test'),
    target:new URL('http://127.0.0.1:'+upstream.address().port),internalPort:8091,readyTimeout:1000});
  t.after(()=>worker.close());
  const writeToken = () => writeFile(join(instance,'run/web-token.json'),JSON.stringify({token:randomUUID()}),{mode:0o600});
  await writeToken();
  const provision = old=>accounts.provisionWorker(alice.id,old);
  const pending = worker.open(alice,provision);
  assert.equal(worker.open(alice,provision),pending);
  assert.equal((await pending).cookie,'upstream=exchanged');
  assert.ok(sentToken);
  await assert.rejects(worker.open(bob,old=>accounts.provisionWorker(bob.id,old)), /只允许一个账号/);
  const settings = JSON.parse(await readFile(join(instance,'home/company-os-sync.json'),'utf8'));
  assert.equal(settings.userId,alice.id);
  assert.equal(settings.root,'/instance/workspace');
  assert.equal(settings.server,'http://127.0.0.1:8091');
  await worker.restart(alice.id);
  await writeToken();
  await worker.open(alice,provision);
  assert.equal(exchanges,2);
  await worker.disable(alice.id);
  await assert.rejects(worker.open(alice,provision), /已停用/);
});

test('single-to-multi migration copies device, user, pairing and conversation data into an untouched destination', async t => {
  const {path,data,instance} = await fixture(t);
  const sqlite = dir=>join(dir,'platform.sqlite');
  const old = new Accounts(sqlite(data),undefined,Date.now,'single');
  const account = await old.create('migrate@example.test',password);
  const device = old.issueDevice(account,'Mac',[account.spaceId]);
  old.close();
  await mkdir(join(data,'sync'));
  await writeFile(join(data,'sync',account.id+'.fixture'),'shared conversation');
  await writeFile(join(instance,'home/session.fixture'),'native history');
  await writeFile(join(instance,'workspace/result.txt'),'workspace asset');
  await writeFile(join(instance,'run/web-token.json'),JSON.stringify({token:randomUUID()}),{mode:0o600});
  const target = join(path,'multi');
  await migrateSingleToMulti(data,instance,target);
  await assert.rejects(migrateSingleToMulti(data,instance,target),{code:'EEXIST'});
  const current = new Accounts(sqlite(target));
  t.after(()=>current.close());
  assert.equal(current.account(account.id).localToken,account.localToken);
  assert.equal(current.device(device.token).account.id,account.id);
  await current.create('second@example.test',password);
  assert.equal(current.accountCount(),2);
  const worker = join(target,'instances',account.id);
  assert.equal(await readFile(join(target,'sync',account.id+'.fixture'),'utf8'),'shared conversation');
  assert.equal(await readFile(join(worker,'home/session.fixture'),'utf8'),'native history');
  assert.equal(await readFile(join(worker,'workspace/result.txt'),'utf8'),'workspace asset');
  await assert.rejects(readFile(join(worker,'run/web-token.json')),{code:'ENOENT'});
});
