import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { ConversationStore, createHandoffServer } from '../packages/server/dist/server.js';
import { build } from './bundle.mjs';

const turn = (n, text) => [
  { type: 'turn/start', time: n, data: { turn: n } },
  { type: 'user/message', time: n, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] } },
  { type: 'turn/end', time: n, data: { turn: n, reason: { kind: 'completed' } } },
];
const create = (id, overrides = {}) => ({ id, origin: 'local', mode: 'local', cwd: '.', title: 'Chat', events: turn(1, 'hi'), attachments: [], ...overrides });

test('a conversation grows by whole turns from the side that may run it, and the feed carries every change', (t) => {
  let now = 1_000;
  const store = new ConversationStore(':memory:', () => now);
  t.after(() => store.close());
  assert.equal(store.create(create('c1')).count, 3);
  assert.equal(store.create(create('c1')).count, 3);
  assert.throws(() => store.create(create('c1', { origin: 'cloud' })), { status: 409 });
  assert.throws(() => store.append('c1', 'local', { base: 0, events: turn(2, 'late'), attachments: [] }), { status: 409 });
  assert.equal(store.append('c1', 'local', { base: 3, events: turn(2, 'more'), attachments: [], title: 'Renamed' }).count, 6);
  store.setMode('c1', 'hybrid');
  const feed = store.feed(0);
  assert.deepEqual(feed.map((item) => [item.kind, item.from]), [['events', 0], ['events', 3], ['meta', undefined]]);
  assert.equal(feed[2].meta.mode, 'hybrid');
  assert.equal(feed[2].meta.title, 'Renamed');
  assert.equal(store.history('c1', 3).events.length, 3);
});

test('mobile history indexes pre-upgrade messages once and replays from the same cursor after reopening',async t=>{
  const {DatabaseSync}=await import('node:sqlite');
  const {mkdtemp,rm}=await import('node:fs/promises');
  const {join}=await import('node:path');
  const {tmpdir}=await import('node:os');
  const root=await mkdtemp(join(tmpdir(),'mobile-history-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const path=join(root,'conversation.sqlite');
  let store=new ConversationStore(path);
  store.create(create('old'));
  store.close();
  const legacy=new DatabaseSync(path);
  for (const row of legacy.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'mobile_%'").all())
    legacy.exec('DROP TRIGGER '+row.name);
  legacy.exec('DROP TABLE mobile_feed'); legacy.close();
  store=new ConversationStore(path);
  assert.deepEqual(store.mobile.history('old',false,Number.MAX_SAFE_INTEGER,10).items.map(e=>e.text),['hi']);
  const id=store.mobile.head();
  store.append('old','local',{base:3,events:turn(2,'persisted'),attachments:[]});
  const expected=store.mobile.after(id);
  store.close();
  store=new ConversationStore(path);
  t.after(()=>store.close());
  assert.deepEqual(store.mobile.after(id),expected);
  assert.equal(store.mobile.history('old',false,Number.MAX_SAFE_INTEGER,10).items.length,2);
});

test('catching up after the feed cursor has passed selects attachments for the missing events', async (t) => {
  const { importAttachments } = await build('src/handoff/attachments.ts');
  const digest = (value) => createHash('sha256').update(value).digest('hex');
  const makeAttachment = (name, text) => {
    const data = Buffer.from(text);
    const sha256 = digest(data);
    const ref = { attachmentId: 'sha256:' + sha256, name, bytes: data.length };
    return { ref, file: { path: digest(JSON.stringify([ref.attachmentId, '', name])), sha256, size: data.length, body: data.toString('base64') } };
  };
  const first = makeAttachment('previous.txt', 'one');
  const later = makeAttachment('missing.txt', 'two');
  const withAttachment = (n, ref) => {
    const events = turn(n, 'Attached');
    events[1].data.content.push({ type: 'file', ...ref });
    return events;
  };
  const store = new ConversationStore(':memory:');
  t.after(() => store.close());
  store.create(create('with-files', { events: withAttachment(1, first.ref), attachments: [first.file] }));
  store.append('with-files', 'local', { base: 3, events: turn(2, 'Text only'), attachments: [] });
  assert.deepEqual(store.history('with-files', 3).attachments, []);
  assert.throws(() => store.append('with-files', 'local', { base: 6, events: withAttachment(3, later.ref), attachments: [] }), { status: 400 });
  assert.equal(store.get('with-files').count, 6);
  assert.equal(store.feed(0).length, 2);
  store.append('with-files', 'local', { base: 6, events: withAttachment(3, later.ref), attachments: [later.file] });
  store.append('with-files', 'local', { base: 9, events: withAttachment(4, later.ref), attachments: [] });

  const suffix = store.history('with-files', 3);
  assert.equal(suffix.events.length, 9);
  assert.deepEqual(suffix.attachments, [later.file]);
  assert.deepEqual(store.feed(0).at(-1).attachments, [later.file]);
  const saved = [];
  const ctx = { get: () => ({ saveFile({ data, name }) {
    saved.push(name);
    return { attachmentId: 'sha256:' + digest(data), name, bytes: data.length };
  } }) };
  const signal = new AbortController().signal;
  await assert.rejects(importAttachments(ctx, suffix.events, [first.file], signal), /附件不完整/);
  await assert.rejects(importAttachments(ctx, suffix.events, [{ ...later.file, body: first.file.body }], signal), /未通过校验/);
  assert.deepEqual(saved, []);
  // Compatibility with older servers, and feed notifications containing already-applied events.
  await importAttachments(ctx, suffix.events, store.history('with-files').attachments, signal);
  assert.deepEqual(saved, [later.ref.name]);
});

test('agent delegation is fenced by conversation, turn and checkpoint and preserves the original actor',t=>{
  let now=1000;
  const store=new ConversationStore(':memory:',()=>now);
  t.after(()=>store.close());
  store.create(create('c1',{mode:'cloud'}));
  const actor={session:'test-login',ip:'127.0.0.1',requestId:'test-request'};
  store.lock('c1','cloud',2,'请去我电脑上找文件',actor);
  const delegate=()=>store.delegate('c1','cloud',2,'local','找验收文件');
  assert.throws(delegate,{status:409});
  store.setMode('c1','hybrid');
  assert.throws(()=>store.delegate('c1','local',2,'cloud','抢占任务'),{status:409});
  assert.throws(()=>store.delegate('c1','cloud',1,'local','上一轮'),{status:409});
  delegate(); delegate();
  store.release('c1','cloud',true,1);
  assert.equal(store.get('c1').lock.side,'cloud');
  assert.throws(()=>store.takeover('c1','local',3),{status:409});
  now+=31000;
  assert.throws(()=>store.takeover('c1','local',3),{status:409});
  store.release('c1','cloud',true,2);
  assert.throws(()=>store.lock('c1','cloud',3,'抢占'),{status:409});
  assert.deepEqual(store.turnOrigin('c1'),actor);
  assert.equal(store.takeover('c1','local',3).task,'找验收文件');
  assert.throws(()=>store.takeover('c1','local',3),{status:409});
  store.release('c1','local',false,3);
  store.lock('c1','cloud',4,'在云端执行：仅云端',actor);
  assert.throws(()=>store.delegate('c1','cloud',4,'local','改在本机执行'),{status:409});
});

test('only one side runs a turn; the other takes over a lost or handed-over turn', (t) => {
  let now = 1_000;
  const store = new ConversationStore(':memory:', () => now);
  t.after(() => store.close());
  store.create(create('c1', { mode: 'hybrid' }));
  store.lock('c1', 'local', 2, 'Write the report');
  assert.throws(() => store.lock('c1', 'cloud', 2, 'other'), { status: 409 });
  assert.throws(() => store.append('c1', 'cloud', { base: 3, events: turn(2, 'x'), attachments: [] }), { status: 409 });
  assert.throws(() => store.takeover('c1', 'cloud', 2), { status: 409 });
  now += 10_000;
  store.heartbeat('c1', 'local', 2);
  now += 31_000;
  assert.equal(store.get('c1').lock.expired, true);
  const taken = store.takeover('c1', 'cloud', 2);
  assert.equal(taken.prompt, 'Write the report');
  assert.equal(taken.handover, false);
  assert.equal(taken.meta.lock.side, 'cloud');
  assert.throws(() => store.heartbeat('c1', 'local', 2), { status: 409 });
  store.release('c1', 'cloud', true);
  assert.deepEqual(store.get('c1').handover, { from: 'cloud', prompt: 'Write the report' });
  assert.equal(store.takeover('c1', 'local', 3).handover, true);
  assert.equal(store.get('c1').handover, undefined);
});

test('announcing a graceful exit preserves exclusivity and a pending approval closes on takeover', (t) => {
  let now = 1_000;
  const store = new ConversationStore(':memory:', () => now, 4_000);
  t.after(() => store.close());
  store.create(create('c1', { mode: 'hybrid' }));
  store.lock('c1', 'local', 2, 'Write the report');
  store.requestApproval({ id: 'open', conversationId: 'c1', side: 'local', toolName: 'write' });
  assert.throws(() => store.prepareHandover('c1', 'cloud', 2), { status: 409 });
  assert.equal(store.prepareHandover('c1', 'local', 2).lock.side, 'local');
  assert.throws(() => store.takeover('c1', 'cloud', 2), { status: 409 });
  now += 4_001;
  assert.equal(store.takeover('c1', 'cloud', 2).handover, true);
  assert.equal(store.openApprovals('c1').length, 0);
});

test('messages reach the running side once; the first answer to an approval wins', (t) => {
  const store = new ConversationStore(':memory:');
  t.after(() => store.close());
  store.create(create('c1', { mode: 'cloud' }));
  store.postMessage('c1', 'm1', 'Next question', 'local', 'cloud');
  store.postMessage('c1', 'm1', 'Next question', 'local', 'cloud');
  assert.equal(store.claimMessage('local'), null);
  assert.deepEqual(store.claimMessage('cloud'), { id: 'm1', conversationId: 'c1', text: 'Next question', to: 'cloud', from: 'local' });
  assert.equal(store.claimMessage('cloud'), null);
  store.requestApproval({ id: 'a1', conversationId: 'c1', side: 'cloud', toolName: 'bash', reason: 'Run tests' });
  assert.equal(store.openApprovals('c1').length, 1);
  assert.equal(store.decideApproval('a1', 'rejected').outcome, 'rejected');
  assert.equal(store.decideApproval('a1', 'allowed-once').outcome, 'rejected');
  assert.equal(store.openApprovals('c1').length, 0);
  store.lock('c1', 'cloud', 2, 'Next question');
  store.setProgress({ conversationId: 'c1', side: 'cloud', turn: 2, prompt: 'Next question', text: 'Working', tool: 'bash' });
  assert.equal(store.progress('c1').tool, 'bash');
  store.clearProgress('c1', 'cloud');
  assert.equal(store.progress('c1'), null);
});

test('live activity belongs to the current lease and stays out of the finished history', (t) => {
  let now = 10_000;
  const store = new ConversationStore(':memory:', () => now, 200);
  t.after(() => store.close());
  store.create(create('live', { mode: 'hybrid', events: [] }));
  store.lock('live', 'cloud', 1, 'Run');
  const activity = { base: 0, phase: 'running', items: [{ id: 'draft', kind: 'reply', text: 'Live', streaming: true }] };
  const snapshot = { conversationId: 'live', side: 'cloud', turn: 1, prompt: 'Run', text: 'Live', activity };
  store.setProgress(snapshot);
  assert.deepEqual(store.progress('live').activity, activity);
  assert.deepEqual(store.history('live', 0).events, []);
  assert.throws(() => store.setProgress({ ...snapshot, side: 'local' }), { status: 409 });
  store.append('live', 'cloud', { base: 0, events: [{ type: 'turn/end', time: now, data: {} }], attachments: [] });
  store.setProgress({ ...snapshot, text: 'Old update' });
  assert.equal(store.progress('live').text, 'Live');
  store.release('live', 'cloud', false);
  assert.equal(store.progress('live'), null);
  store.lock('live', 'local', 2, 'Continue');
  store.setProgress({ ...snapshot, side: 'local', turn: 2, activity: { ...activity, base: 1 } });
  now += 201;
  assert.equal(store.progress('live'), null);
});

test('the service tells each side apart, waits on the feed, and keeps sides to their own lock', async (t) => {
  const localToken = 'synthetic-local-token-for-conversations';
  const workerToken = 'synthetic-worker-token-for-conversation';
  const server = createHandoffServer({ spaceId: 'space-1', localToken, workerToken, database: ':memory:' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const call = async (token, path, body) => {
    const response = await fetch(url + path, { method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body) });
    return { status: response.status, body: await response.json() };
  };
  const waiting = call(workerToken, '/v1/feed?after=0&wait=1');
  await new Promise((resolve) => setTimeout(resolve, 100));
  const { origin, ...input } = create('c1');
  assert.equal((await call(localToken, '/v1/conversations', input)).body.origin, 'local');
  const fed = await waiting;
  assert.equal(fed.body[0].conversationId, 'c1');
  assert.equal(fed.body[0].events.length, 3);
  assert.equal((await call(workerToken, '/v1/conversations/c1/lock', { turn: 2, prompt: 'go' })).status, 409);
  await call(localToken, '/v1/conversations/c1/mode', { mode: 'hybrid' });
  assert.equal((await call(workerToken, '/v1/conversations/c1/lock', { turn: 2, prompt: 'go' })).status, 200);
  assert.equal((await call(localToken, '/v1/conversations/c1/events', { base: 3, events: turn(2, 'x') })).status, 409);
  assert.equal((await call(localToken, '/v1/conversations/c1/messages', { id: 'm1', text: 'Run this' })).status, 200);
  assert.equal((await call(workerToken, '/v1/messages/claim', {})).body.text, 'Run this');
  assert.equal((await call(localToken, '/v1/presence')).body.cloud >= 0, true);
});

test('archive and restore are versioned independently of the journal and reject stale changes', t => {
  const store = new ConversationStore(':memory:');
  t.after(() => store.close());
  store.create(create('c1'));
  assert.deepEqual(store.archives(), {});
  const original = store.history('c1');
  assert.deepEqual(store.setArchived('c1', true, 0), {archived:true, revision:1});
  assert.deepEqual(store.setArchived('c1', true, 0), {archived:true, revision:1});
  assert.throws(() => store.setArchived('c1', false, 0), {status:409});
  assert.deepEqual(store.setArchived('c1', false, 1), {archived:false, revision:2});
  assert.deepEqual(store.archives(), {c1:{archived:false, revision:2}});
  assert.deepEqual(store.history('c1'), original);
  assert.throws(() => store.setArchived('private', true, 0), {status:404});
});

test('mobile history and SSE use user provenance, including mixed inbox entries and existing replay cursors', t => {
  const store = new ConversationStore(':memory:');
  t.after(() => store.close());
  const msg = (kind,text) => ({id: 'native-' + text, source:kind ? {kind} : undefined,content:[{type:'text',text}]});
  const event = (type,data) => ({type,time:100,data});
  const hidden = msg('system','Time sampled while preparing turn; skills and <system-reminder>');
  store.create(create('mobile-filter',{events:[event('user/message',msg('user','<system-reminder> 用户自己输入'))]}));
  const cursor = store.mobile.head();
  const items = [
    ...Array.from({length:45},() => event('user/message',hidden)),
    event('user/message',msg(undefined,'unknown source')),
    event('agent/inbox/spliced',{inserted:[hidden]}),
    event('agent/inbox/spliced',{inserted:[hidden,msg('user','补充一'),msg('plugin','技能目录'),msg('user','补充二')]}),
    event('assistant/message',msg('assistant','收到')),
  ];
  store.append('mobile-filter','local',{base:1,events:items,attachments:[]});
  const history = store.mobile.history('mobile-filter',false,Number.MAX_SAFE_INTEGER,2);
  assert.deepEqual(history.items.map(e=>[e.source,e.text]),[['assistant','收到'],['user','补充一\n补充二']]);
  assert.deepEqual(store.mobile.history('mobile-filter',false,history.nextBefore,2).items.map(e=>e.text),['<system-reminder> 用户自己输入']);
  assert.deepEqual(history.items[1].userMessages.map(m => m.id), ['native-补充一','native-补充二']);
  const sse = store.mobile.after(cursor).filter(e=>e.type==='message');
  assert.deepEqual(sse.map(e=>e.data),history.items.toReversed().map(({cursor,...message})=>message));
  assert.deepEqual(store.mobile.after(sse[0].id).filter(e=>e.type==='message'),sse.slice(1));
});
