import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from './bundle.mjs';

const {turnLocation} = await build('src/conversation/turn-location.ts');
test('only a leading execution instruction designates a host', () => {
  assert.equal(turnLocation(' 在本地执行：生成报告'),'local');
  assert.equal(turnLocation('请在云端执行\n继续上一轮'),'cloud');
  assert.equal(turnLocation('在本机执行'),'local');
  assert.equal(turnLocation('本机执行'),'local');
  assert.equal(turnLocation('请本地执行：生成报告'),'local');
  assert.equal(turnLocation('云端执行 下一步'),'cloud');
  assert.equal(turnLocation('在本地电脑上，，看一下北京未来七天的天气。'),'local');
  assert.equal(turnLocation('那你在本机上执行一下。'),'local');
  assert.equal(turnLocation('在本地执行脚本'),'local');
  assert.equal(turnLocation('你在本机执行，把这个表导成 CSV，Excel。'),'local');
  assert.equal(turnLocation('那你在云上，查一下天气。'),'cloud');
  for (const plain of ['本机执行环境怎么样','本机执行了吗？','云端执行失败了','解释“在本地执行”的意思','> 在云端执行','不要在本地执行','帮我在云端执行吗？','在本地电脑上，这句话是什么意思？','你在本机执行了吗？','在本机执行还是在云端执行？'])
    assert.equal(turnLocation(plain),undefined);
});

const {transcribe} = await build('src/cloud-input.ts');
test('account ASR selects the matching provider, model, and audio format for each credential', async t => {
  const requests = [];
  t.mock.method(globalThis,'fetch',async (url,init) => {
    requests.push([new URL(url).host,JSON.parse(init.body),init.headers.Authorization]);
    return Response.json({output:{choices:[{message:{content:[{text:'你好'}]}}]}});
  });
  for (const dedicated of [true,false]) {
    const keys=[];
    assert.deepEqual(await transcribe(new Request('https://example.test',{method:'POST',headers:{'content-type':'audio/webm;codecs=opus'},body:'audio'}),
      async ref => {keys.push(ref); return ref === 'DASHSCOPE_API_KEY' ? (dedicated ? 'fixture-dash' : undefined) : 'fixture-plan';}),{text:'你好'});
    assert.deepEqual(keys,dedicated ? ['DASHSCOPE_API_KEY'] : ['DASHSCOPE_API_KEY','QWEN_TOKEN_PLAN_API_KEY']);
  }
  const [[dashHost,dash,dashAuth],[planHost,plan,planAuth]] = requests;
  assert.equal(dashHost,'dashscope.aliyuncs.com'); assert.equal(dash.model,'qwen3-asr-flash');
  assert.equal(dashAuth,'Bearer fixture-dash'); assert.match(dash.input.messages[0].content[0].audio,/^data:audio\/webm;base64,/);
  assert.equal(planHost,'token-plan.cn-beijing.maas.aliyuncs.com'); assert.equal(planAuth,'Bearer fixture-plan');
  assert.equal(plan.input.messages[0].content[0].type,'input_audio');
});
