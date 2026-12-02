import assert from 'node:assert/strict';
import test from 'node:test';
import {build} from './bundle.mjs';
import {ConversationStore} from '../packages/server/dist/server.js';
const {lastPermissionChoice,applyPermission} = await build('src/conversation/permission.ts');
const {controlCommand} = await build('src/conversation/control-broker.ts');
const {sharedEvents} = await build('src/conversation/protocol.ts');

test('only a completed native user selection is eligible for permission sync', () => {
  const events=[
    {type:'command/run',data:{commandId:'one',name:'permission',args:' auto',source:{kind:'user'}}},
    {type:'permission/preset',data:{preset:'auto'}},
    {type:'command/done',time:123,data:{commandId:'one',kind:'success'}},
  ];
  assert.deepEqual(lastPermissionChoice(events),{id:'one',time:123,preset:'auto'});
  assert.equal(lastPermissionChoice([events[0],events[2]]),undefined);
  assert.equal(lastPermissionChoice([events[1]]),undefined);
  assert.throws(()=>sharedEvents([{...events[1],time:123}]),/历史回放/);
  assert.throws(()=>controlCommand({op:'shared-permission',session:'s',choice:{preset:'unrestricted'}}));
  assert.throws(()=>applyPermission({current:()=> 'workspace-write',set(){throw Error('auto unavailable')}},{},'auto'),/auto unavailable/);
});
test('a stale or duplicate choice cannot overwrite the most recent preset in the same conversation', t=>{
  const store=new ConversationStore(':memory:'); t.after(()=>store.close());
  store.create({id:'s',origin:'local',mode:'hybrid',cwd:'.',title:'',events:[],attachments:[]});
  const latest={id:'cmd-b',time:123,preset:'workspace-write'};
  store.setPermission('s',latest);
  for (const old of [latest,{id:'cmd-a',time:122,preset:'auto'}]) assert.deepEqual(store.setPermission('s',old),latest);
  assert.deepEqual(store.get('s').permission,latest);
});

test('the mobile preset menu follows native registration and removal; dormant sessions report the native next model',async()=>{
  const {permissionCatalog,validateSelection,nativeCatalogs,composerState}=await build('src/conversation/composer.ts');
  const options=[{value:'workspace-write',name:'workspace-write'}];
  const ctx={get:()=>({catalog:()=>({options,defaultPreset:'workspace-write'})}),sessions:{get(){}},agents:{get(){}}};
  assert.deepEqual(permissionCatalog(ctx).items.map(p=>p.id),['workspace-write']);
  options.push({value:'auto',name:'auto'});
  assert.equal(permissionCatalog(ctx).items.at(-1).label,'自动审查');
  await validateSelection({preset:'auto'},nativeCatalogs(ctx));
  options.pop();
  await assert.rejects(validateSelection({preset:'auto'},nativeCatalogs(ctx)),e=>e.status===400);
  const model={provider:'cloud',model:'new'};
  const events=[{type:'model/selection',data:model},{type:'request/header',data:{header:{config:{provider:'old',model:'old'}}}}];
  assert.deepEqual(composerState(ctx,'dormant',events).model,model);
  assert.deepEqual(composerState(ctx,'dormant',events.slice(1)).model,{provider:'old',model:'old'});
});
