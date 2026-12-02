import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from './bundle.mjs';

const {summaryTarget,summaryPolicy,runCompact} = await build('src/conversation/compact.ts');
const account = {provider:'deepseek-account',model:'account-model'};
const qwen = {provider:'qwen-token-plan-individual-cn',model:'qwen-test'};
const other = {provider:'other-api',model:'other-model'};

test('managed summaries use a routable account model without an official login', () => {
  assert.deepEqual(summaryTarget([account,qwen],[account],true),qwen);
  assert.deepEqual(summaryTarget([account,qwen,other],[other,qwen],true),other);
  assert.deepEqual(summaryTarget([account,qwen],[account],false),account);
  assert.throws(()=>summaryTarget([account],[account],true),/设置 → 模型/);
});

test('parallel native summaries keep their own target and preserve an explicit deployment override', async () => {
  const original = async function() {
    await Promise.resolve();
    return this.config.summarizationModel;
  };
  const service={config:{summarizationProvider:'',summarizationModel:''},summarize:original};
  const controller={modelCatalog:async()=>({default:account,groups:[qwen,other].map(m=>({id:m.provider,models:[{id:m.model,name:m.model}]}))})};
  const ctx={get:key=>({agentPresets:{serviceFor:(_agent,name)=>name==='compaction' && service},sessionController:controller})[key]};
  const agent=m=>({session:{id:m.provider},model:{current:()=>m}});
  const policy=summaryPolicy(ctx,true,new Set());
  policy.begin(agent(qwen));
  policy.begin(agent(other));
  assert.deepEqual(await Promise.all([qwen,other].map(m=>service.summarize({},agent(m)))),[qwen.model,other.model]);
  assert.equal(service.config.summarizationModel,'');
  policy.end(qwen.provider);
  assert.equal(await service.summarize({},agent(other)),other.model);
  service.config={summarizationProvider:'fixed',summarizationModel:'configured-summary'};
  assert.equal(await service.summarize({},agent(qwen)),'configured-summary');
  policy.dispose();
  assert.equal(service.summarize,original);
});

test('the desktop preset only overrides remotely requested compactions and restores inherited methods', async () => {
  const service=Object.create({summarize(){return this.config.summarizationModel;}});
  service.config={summarizationModel:'desktop-native'};
  const agent={session:{id:'shared'},model:{current:()=>qwen}};
  const jobs=new Set();
  const ctx={get:key=>({
    agentPresets:{serviceFor:()=>service},
    sessionController:{modelCatalog:async()=>({default:qwen,groups:[{id:qwen.provider,models:[{id:qwen.model}]}]})},
  })[key]};
  const policy=summaryPolicy(ctx,false,jobs);
  policy.begin(agent);
  assert.equal(Object.hasOwn(service,'summarize'),false);
  jobs.add('shared');
  policy.begin(agent);
  assert.equal(await service.summarize({},agent),qwen.model);
  assert.equal(await service.summarize({}, {session:{id:'private'}}),'desktop-native');
  policy.end('shared');
  assert.equal(Object.hasOwn(service,'summarize'),false);
});

test('native compact preserves the matching provider error in its command result', async () => {
  const events=[];
  const session={snapshotEvents:()=>events,append:(type,data)=>events.push({type,data})};
  const ctx={get:()=>({find:()=>({handler:async({commandId})=>{
    session.append('compaction/end',{sourceCommandId:commandId,error:'current provider error'});
    session.append('compaction/end',{sourceCommandId:'unrelated',error:'unrelated error'});
    return {kind:'error',text:'generic'};
  }})})};
  await assert.rejects(runCompact(ctx,{session},new AbortController().signal),/current provider error/);
  assert.equal(events[0].data.source.kind,'user');
  assert.deepEqual(events.at(-1),{type:'command/done',data:{commandId:events[0].data.commandId,kind:'error',text:'current provider error'}});
});

test('a provider with a missing key is skipped using credential metadata', async () => {
  const service={config:{},summarize(){return this.config.summarizationProvider;}};
  const ctx={get:key=>({
    compaction:service,
    sessionController:{modelCatalog:async()=>({default:other,groups:[other,qwen].map(m=>({id:m.provider,models:[{id:m.model}]}))})},
    settings:{describe:({redactSecrets})=>{assert.equal(redactSecrets,true);return [{ns:'models',value:{first:{apiKeyEnv:'missing'}}}];}},
    llm:{listConfigurableProviders:()=>[{provider:other.provider,settingsNs:'models',settingsPath:['first']}]},
    credentials:{describe:async ref=>{assert.equal(ref,'missing');return {configured:false};}},
  })[key]};
  const policy=summaryPolicy(ctx,true,new Set());
  policy.begin({session:{id:'test'}});
  assert.equal(await service.summarize({}, {session:{id:'test'},model:{current:()=>other}}),qwen.provider);
  policy.dispose();
});

test('native compact preserves the summary reference on success and rejects cancellation before entry', async () => {
  const events=[];
  const session={append:(type,data)=>events.push({type,data})};
  const ctx={get:()=>({find:()=>({handler:async()=>({kind:'success',text:'compacted',sourceEventSeq:17})})})};
  await assert.rejects(runCompact(ctx,{session},AbortSignal.abort()));
  assert.equal(events.length,0);
  await runCompact(ctx,{session},new AbortController().signal);
  assert.deepEqual(events[1],{type:'command/done',data:{commandId:events[0].data.commandId,kind:'success',text:'compacted',sourceEventSeq:17}});
});

test('shared compaction is a mutating remote operation', async () => {
  const {controlCommand,mutatesMac} = await build('src/conversation/control-broker.ts');
  const command = {op:'shared-compact',session:'session-test'};
  assert.deepEqual(controlCommand(command),command);
  assert.equal(mutatesMac(command),true);
});
