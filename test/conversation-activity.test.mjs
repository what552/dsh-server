import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from './bundle.mjs';

const { turnActivity } = await build('src/conversation/activity.ts');
const { parseActivity } = await build('src/conversation/protocol.ts');
const event = (type, seq, data) => ({ type, seq, time: 100 + seq, data });

test('live projection retains answer and step order without serializing tool bodies or reasoning', () => {
  const events = [
    event('assistant/message', 1, { message: { content: [
      { type: 'text', text: 'Visible' }, { type: 'thinking', text: 'Private context' },
    ] } }),
    event('tool/call', 2, { callId: 'c1', name: 'bash', arguments: '{"description":"Check a file","command":"private value"}' }),
    event('job/registered', 3, { jobId: 'j1', label: 'Build' }),
    event('tool/result', 4, { message: { toolCallId: 'c1', content: ['hidden'] }, error: { code: 'EXIT' } }),
    event('job/settled', 5, { jobId: 'j1', status: 'killed' }),
    event('tool/call', 6, { callId: 'c2', name: 'read' }),
  ];
  const snapshot = turnActivity(12, 'running', events, 'Draft');
  assert.deepEqual(parseActivity(snapshot), snapshot);
  assert.deepEqual(snapshot.items, [
    { id: 'reply-1', kind: 'reply', text: 'Visible' },
    { id: 'tool-2', kind: 'tool', name: 'bash', status: 'failed', detail: 'Check a file' },
    { id: 'job-3', kind: 'job', name: 'Build', status: 'stopped' },
    { id: 'tool-6', kind: 'tool', name: 'read', status: 'running' },
    { id: 'draft', kind: 'reply', text: 'Draft', streaming: true },
  ]);
  assert.ok(!turnActivity(12, 'finishing', events, 'Draft').items.some((item) => item.id === 'draft'));
});

test('ordinary questions retain visible fields and answers are checked against the pending batch', async () => {
  const {checkAnswers} = await build('src/conversation/questions.ts');
  const {controlCommand, mutatesMac} = await build('src/conversation/control-broker.ts');
  const question = {id:'format',question:'哪种格式？',options:[{label:'PDF',description:'适合打印'}]};
  const activity = {base:0, phase:'running',items:[],questions:[{id:'card-1', questions:[{...question, internal:'secret'}]}]};
  const [card] = parseActivity(activity).questions;
  assert.deepEqual(card.questions,[question]);
  const cmd = controlCommand({op:'shared-answer',session:'A',card:card.id,answers:[{id:'format',selected:['PDF']}]});
  assert.equal(mutatesMac(cmd),true);
  assert.deepEqual(checkAnswers(card,cmd.answers),cmd.answers);
  assert.throws(() => checkAnswers(card,[{id:'other',selected:[]}]));
  assert.throws(() => checkAnswers(card,[{id:'format',selected:['HTML']}]));
  assert.throws(() => checkAnswers(card,[{id:'format',selected:['PDF'],custom:'HTML'}]));
  for (const kind of ['approval','plan-review']) {
    assert.throws(() => parseActivity({...activity,questions:[{id:'card-1',questions:[{...question,intent:{kind}}]}]}));
  }
});
