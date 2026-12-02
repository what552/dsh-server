import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export const name = 'platform-fixture';
export const inject = ['llm'];

export function apply(ctx) {
  const id = 'platform-fixture';
  const model = { provider: id, id: 'fixture', name: 'Fixture', inputModalities: ['text'], context: { contextWindow: 128_000 } };
  const alternate = {...model,id:'fixture-alt',name:'Alternate Fixture'};
  return ctx.llm.registerAdapter([id], {
    providerInfo: () => ({ id, name: 'Platform Fixture' }),
    providerRetryPolicy: () => undefined,
    imageRequestPricing: () => undefined,
    imageRequestTarget: (_provider, _model, image) => ({width:image.width,height:image.height,maxBytes:image.bytes}),
    listModels: async () => [model,alternate],
    resolveModel: async (_provider, name) => name === alternate.id ? alternate : model,
    async prepareCall(_provider,name) {
      return { model:name===alternate.id?alternate:model, context: model.context, async *stream({ messages, tools }) {
        const input = messages.findLast((message) => message.role === 'user' && ['user','harness-sync/handoff'].includes(message.source?.kind));
        const marker = input?.content.find((block) => block.type === 'text')?.text.split('\n', 1)[0];
        if (marker==='去我电脑上找验收文稿') {
          const name='handoff_turn';
          if (!tools.some(t=>t.name===name)) throw new Error('Missing handoff_turn');
          if (messages.some(m=>m.content?.some(b=>b.id==='platform-delegate-local'))) throw new Error('Source resumed after delegation');
          yield {type:'tool-call-delta',index:0,id:'platform-delegate-local',name,argumentsDelta:JSON.stringify({target:'local',task:'本机核对验收文稿'})};
          yield {type:'finish',reason:{kind:'stop'}};return;
        }
        if (!/^private-[a-z]+$/.test(marker ?? '')) throw new Error('Unexpected test message');
        if (marker==='private-selected') {
          yield {type:'text-delta',index:0,text:'model='+name};
          yield {type:'finish',reason:{kind:'stop'}};
          return;
        }
        if (marker.startsWith('private-tools')) {
          const names = new Set(tools?.map((tool) => tool.name));
          if (!['bash', 'read', 'write', 'working_directory'].every((name) => names.has(name))) {
            throw new Error('The resumed agent did not mount the standard tools');
          }
          const context = messages.flatMap((message) => message.content).filter((block) => block.type === 'text').map((block) => block.text);
          if (!context.some((text) => text.includes('This turn is running on the Linux cloud workspace.'))) {
            throw new Error('The model did not receive the destination workspace context');
          }
          const path = `${marker}.txt`;
          const callId = `${marker}-native-write`;
          if (!messages.some((message) => message.content.some((block) => block.type === 'tool-call' && block.id === callId))) {
            yield { type: 'tool-call-delta', index: 0, id: callId, name: 'write', argumentsDelta: JSON.stringify({ file_path: path, content: marker }) };
            yield { type: 'finish', reason: { kind: 'stop' } };
            return;
          }
          yield { type: 'text-delta', index: 0, text: 'OK ' + marker };
          yield { type: 'finish', reason: { kind: 'stop' } };
          return;
        }
        if (marker === 'private-resumed' && !messages.some((message) => message.content.some((block) => block.text === 'OK private-alice'))) {
          throw new Error('Cloud did not retain its preceding turn');
        }
        if (marker === 'private-stream') {
          yield {type:'text-delta',index:0,text:'streaming'};
          await new Promise(done=>setTimeout(done,1800));
          yield {type:'text-delta',index:0,text:' complete'};
          yield {type:'finish',reason:{kind:'stop'}};
          return;
        }
        await writeFile(join(process.cwd(), 'tenant-note.txt'), marker);
        yield { type: 'text-delta', index: 0, text: 'OK ' + marker };
        yield { type: 'finish', reason: { kind: 'stop' } };
      } };
    },
  });
}
