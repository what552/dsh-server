import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from './bundle.mjs';

const { shareable, toShared, appendShared, asSeed, sideOnly } = await build('src/conversation/events.ts');

const turn = (start, n, extra = [], reason = 'completed') => [
  { type: 'turn/start', seq: start, time: 1, data: { turn: n } },
  ...extra.map((event, index) => ({ seq: start + 1 + index, time: 1, ...event })),
  { type: 'turn/end', seq: start + 1 + extra.length, time: 1, data: { turn: n, reason: { kind: reason } } },
];

test('only finished, unblocked turns and events between turns are shared, without one-side events', () => {
  const events = [
    { type: 'permission/preset', seq: 0, time: 1, data: {} },
    ...turn(1, 1, [{ type: 'user/message', data: { text: 'hi' } }, { type: 'agent/inbox/spliced', data: {} }]),
    { type: 'session/title', seq: 5, time: 1, data: { title: 'Hi', messageSeqs: [2] } },
    ...turn(6, 2, [{ type: 'agent/inbox/spliced', data: {} }], 'blocked'),
    ...turn(9, 3, [{ type: 'user/message', data: { text: 'open' } }]).slice(0, 2),
  ];
  const { items, end } = shareable(events, 0);
  assert.deepEqual(items.map((event) => event.type), ['turn/start', 'user/message', 'turn/end', 'session/title']);
  assert.equal(end, 9);
  assert.equal(sideOnly({ type: 'job/settled' }), true);
});

test('sequence references follow events into the shared history and back into another session', () => {
  const events = [
    { type: 'company-os/foreign-delivery', seq: 0, time: 1, data: {}, ignorable: true },
    ...turn(1, 1, [{ type: 'tool/call', data: {} }, { type: 'tool/result', data: {}, sourceEventSeqs: [2] }]),
    { type: 'session/title', seq: 5, time: 1, data: { title: 'T', messageSeqs: [2] } },
  ];
  const { items } = shareable(events, 0);
  const shared = toShared(items, 10, () => undefined);
  assert.deepEqual(shared[2].sourceEventSeqs, [11]);
  assert.deepEqual(shared[4].data.messageSeqs, [11]);
  const appended = [];
  const session = { append: (type, data, options) => { appended.push({ type, data, ...options }); return { seq: 100 + appended.length - 1 }; } };
  const toLocal = Array.from({ length: 10 }, (_, index) => index);
  appendShared(session, shared, toLocal);
  assert.deepEqual(appended[2].sourceEventSeqs, [101]);
  assert.deepEqual(appended[4].data.messageSeqs, [101]);
  assert.equal(toLocal[14], 104);
});

test('a recovered crash tail is skipped and shared turns follow the receiving journal numbering', () => {
  const { items } = shareable([...turn(0, 1, [], 'interrupted'), ...turn(2, 2, [
    { type: 'step/start', data: { turn: 2, step: 1 } },
    { type: 'step/end', data: { turn: 2, step: 1 } },
  ])], 0);
  const shared = toShared(items, 0, () => undefined);
  assert.deepEqual(asSeed(shared).map((event) => event.data.turn), [1, 1, 1, 1]);
  const applied = [];
  appendShared({ append: (_type, data) => ({ seq: applied.push(data.turn) - 1 }) }, shared, [], 9);
  assert.deepEqual(applied, [10, 10, 10, 10]);
});

test('a system prompt replacement keeps its surface range and source reference on each side', () => {
  const replacement = { type: 'system/message', seq: 31, time: 2, data: {}, sourceEventSeqs: [12],
    surfaceOp: { op: 'replace', startSeq: 12, endSeq: 12 } };
  const [shared] = toShared([replacement], 1, (seq) => seq === 12 ? 0 : undefined);
  assert.deepEqual(shared.surfaceOp, { op: 'replace', startSeq: 0, endSeq: 0 });
  const toLocal = [7];
  appendShared({ append: (type, _data, options) => {
    assert.equal(type, 'system/message');
    assert.deepEqual(options, { sourceEventSeqs: [7], surfaceOp: { op: 'replace', startSeq: 7, endSeq: 7 } });
    return { seq: 14 };
  } }, [shared], toLocal);
  assert.deepEqual(toLocal, [7, 14]);
});
