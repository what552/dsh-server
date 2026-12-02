import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { build } from './bundle.mjs';

const { localWorkspacePaths } = await build('src/conversation/workspace-paths.ts');
const { sharedEvents } = await build('src/conversation/protocol.ts');
const mac = '/private/tmp/共享 项目/Mac同步目录';
const cloud = '/instance/workspace';
const file = '资料目录/对话 总结 (草稿).md';
const encoded = (path) => pathToFileURL(path).pathname.replace(/[()]/g, (c) => c === '(' ? '%28' : '%29');
const assistant = (text, workspaceRoot, stream) => ({ type: 'assistant/message', time: 1, workspaceRoot, data: {
  message: { role: 'assistant', content: [{ type: 'text', text }] }, ...(stream ? { stream } : {}),
} });
const answer = (events) => events[0].data.message.content[0].text;

test('conversation links, titles, file URIs and plain text use the receiving root in either direction', () => {
  for (const [from, to] of [[mac, cloud], [cloud, mac]]) {
    const absolute = `${from}/${file}`;
    const href = encoded(`${to}/${file}`);
    const original = `[总结](<${absolute}> "Markdown")\n` +
      `普通文本：\x60${absolute}\x60\n[编码](${encoded(absolute)})\n[URI](${pathToFileURL(absolute)})\n` +
      `外部文件 /etc/hosts /Users/user/私人.md ${from}-backup/old.md\n` +
      `[网页](https://example.com${encoded(absolute)})\n` +
      `[越界](${encoded(from)}/%2e%2e/old.md)\n${from}/../other.md\n\x60${from}/有空格 目录/../../other.md\x60`;
    const expected = `[总结](${href} "Markdown")\n` +
      `普通文本：\x60${to}/${file}\x60\n[编码](${href})\n[URI](${pathToFileURL(`${to}/${file}`)})\n` +
      `外部文件 /etc/hosts /Users/user/私人.md ${from}-backup/old.md\n` +
      `[网页](https://example.com${encoded(absolute)})\n` +
      `[越界](${encoded(from)}/%2e%2e/old.md)\n${from}/../other.md\n\x60${from}/有空格 目录/../../other.md\x60`;
    const events = sharedEvents([assistant(original, from)]);
    const mapped = localWorkspacePaths(events, to);
    assert.equal(answer(mapped), expected);
    assert.equal(answer(events), original);
    assert.equal(Object.hasOwn(mapped[0], 'workspaceRoot'), false);
  }
  assert.throws(() => sharedEvents([assistant('unsafe', '/a/../b')]));
  assert.equal(answer(localWorkspacePaths([assistant(mac + '/old.md')], cloud)), mac + '/old.md');
});

test('path-bearing file tool fields are projected without changing arguments content, tool ids, signatures or attachment references', () => {
  const source = mac + '/' + file;
  const dest = cloud + '/' + file;
  const call = { type: 'tool/call', time: 1, workspaceRoot: mac, data: { name: 'write', callId: 'call-1', arguments: JSON.stringify({ file_path: source, content: source }) } };
  const bash = { ...call, data: { name: 'bash', callId: 'call-2', arguments: JSON.stringify({ path: source, command: 'cat ' + source }) } };
  const attachment = { type: 'file', attachmentId: 'sha256:' + '1'.repeat(64), name: '共享 文件.md', bytes: 1 };
  const result = { type: 'tool/result', time: 1, workspaceRoot: mac, sourceEventSeqs: [0], surfaceOp: 'append', data: {
    meta: { path: source, diffs: [{ path: source, oldText: source, newText: source }] },
    message: { role: 'tool', content: [{ type: 'text', text: `<path>${source}</path>\n<content>${source}</content>` }, attachment] },
  } };
  const [mappedCall, mappedBash, mappedResult] = localWorkspacePaths([call, bash, result], cloud);
  assert.deepEqual(JSON.parse(mappedCall.data.arguments), { file_path: dest, content: source });
  assert.equal(mappedBash.data.arguments, bash.data.arguments);
  assert.deepEqual(mappedResult.data.meta, { path: dest, diffs: [{ path: dest, oldText: source, newText: source }] });
  assert.equal(mappedResult.data.message.content[0].text, `<path>${dest}</path>\n<content>${source}</content>`);
  assert.deepEqual(mappedResult.data.message.content[1], attachment);
  assert.deepEqual(mappedResult.sourceEventSeqs, result.sourceEventSeqs);
  assert.equal(mappedResult.surfaceOp, result.surfaceOp);
  assert.equal(mappedCall.data.callId, call.data.callId);
  assert.equal(result.data.meta.path, source);
});

test('replay text may split a path across several stream frames', () => {
  const source = `[报告](<${mac}/${file}>)`;
  const parts = [source.slice(0, 15), source.slice(15, 23), source.slice(23)];
  const events = [assistant(source, mac, [
    { type: 'chunk', time: 1, chunk: { type: 'text-delta', index: 1, text: parts[0] } },
    { type: 'text-chunks', time0: 2, index: 1, dt: [0, 1], texts: parts.slice(1) },
  ])];
  const mapped = localWorkspacePaths(events, cloud);
  const replay = mapped[0].data.stream;
  assert.equal(replay[0].chunk.text + replay[1].texts.join(''), answer(mapped));
  assert.deepEqual(replay[1].dt, [0, 1]);
  assert.equal(answer(mapped), `[报告](${encoded(cloud + '/' + file)})`);
});

test('the advertised, dispatched and streamed arguments of one tool call are identical after localization', () => {
  for (const [source, destination] of [[mac, cloud], [cloud, mac]]) {
    const original = JSON.stringify({ file_path: source + '/' + file, content: source }, null, 1);
    const expected = JSON.stringify({ file_path: destination + '/' + file, content: source });
    const block = { type: 'tool-call', id: 'call-file', name: 'write', arguments: original };
    const delta = { type: 'chunk', time: 1, chunk: { type: 'tool-call-delta', index: 2,
      id: block.id, name: block.name, argumentsDelta: original.slice(0, 15) } };
    const group = { type: 'tool-call-chunks', index: 2, time0: 2, id: block.id, name: block.name,
      dt: [1], args: [original.slice(15, 25), original.slice(25)] };
    const end = { type: 'chunk', time: 4, chunk: { type: 'block-end', index: 2, block } };
    const events = [
      { type: 'assistant/message', time: 4, workspaceRoot: source,
        data: { message: { role: 'assistant', content: [block] }, stream: [delta, group, end] } },
      { type: 'tool/call', time: 5, workspaceRoot: source, data: { callId: block.id, name: block.name, arguments: original } },
    ];
    const [advertised, invoked] = localWorkspacePaths(events, destination);
    assert.equal(advertised.data.message.content[0].arguments, expected);
    assert.equal(invoked.data.arguments, expected);
    const [first, packed, last] = advertised.data.stream;
    assert.equal(first.chunk.argumentsDelta + packed.args.join(''), expected);
    assert.equal(last.chunk.block.arguments, expected);
    assert.deepEqual(packed.dt, group.dt);
    assert.equal(events[0].data.message.content[0].arguments, original);
  }
});

test('a completed Windows turn passes the Linux append validator without changing stored events', async () => {
  const { toShared } = await build('src/conversation/events.ts');
  const { parseAppend } = await build('src/conversation/protocol.ts');
  const root = 'D:\\工作 文件\\同步';
  const turn = ['turn/start', 'user/message', 'assistant/message', 'turn/end'].map((type, seq) =>
    ({ seq, time: seq + 1, type, data: { turn: 1 } }));
  const events = toShared(turn, 0, () => undefined, root);
  assert.equal(events[2].workspaceRoot, root);
  assert.deepEqual(parseAppend({ base: 0, events }).events, events);
  for (const invalid of ['D:', 'D:\\', 'D:relative', 'D:\\sync\\..\\other', 'D:\\sync\\.', '\\\\?\\C:\\sync',
    '\\\\server\\share', 'D:\\sync\\', 'D:\\sync:stream', 'D:\\sync\\a\0b']) {
    assert.throws(() => sharedEvents([assistant('test', invalid)]));
  }
});

test('drive-letter paths in prose, Markdown, file URLs and tool arguments map both ways', () => {
  const win = 'D:\\工作 文件\\同步';
  const wfile = win + '\\子目录\\测试 文稿.md';
  const cfile = cloud + '/子目录/测试 文稿.md';
  for (const [from, to, original, target] of [[win, cloud, wfile, cfile], [cloud, win, cfile, wfile]]) {
    const href = pathToFileURL(target, { windows: to === win });
    const fileURL = pathToFileURL(original, { windows: from === win });
    const text = '"'+original+'" [文件](<'+original+'>) [URI]('+fileURL.href+'#page=1)';
    const data = { callId: 'check', name: 'read', arguments: JSON.stringify({path: original}) };
    const batch = sharedEvents([assistant(text, from), {type:'tool/call',time:2,workspaceRoot:from,data}]);
    const mapped = localWorkspacePaths(batch,to);
    assert.equal(answer(mapped), '"'+target+'" [文件]('+(to === win ? href.href : href.pathname)+') [URI]('+href.href+'#page=1)');
    assert.deepEqual(JSON.parse(mapped[1].data.arguments), {path:target});
    assert.deepEqual(JSON.parse(batch[1].data.arguments), {path:original});
  }
  const outside = 'D:\\其他\\test.md';
  const traversal = win + '\\..\\private.md';
  assert.equal(answer(localWorkspacePaths([assistant('"'+traversal+'" '+outside,win)],cloud)), '"'+traversal+'" '+outside);
});
