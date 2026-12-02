// A Harness plugin for the end-to-end sync test: a fake model that says which side answered, and a
// command channel (JSON files in the coordinator directory) to create conversations, type into them and read them.
import { readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export const name = 'sync-fixture';
export const inject = ['agents', 'sessions', 'sessionPersistence', 'llm', 'approval'];

const side = process.env.SYNC_SIDE;
const coordinator = process.env.SYNC_COORDINATOR;
const cwd = process.env.SYNC_WORKSPACE;
const home = process.env.DSH_HOME;
const agentOptions = { provider: `sync-test-${side}`, model: 'fixture' };

function lastUserText(messages) {
  for (const message of [...messages].reverse()) {
    if (message.role !== 'user' || !['user','harness-sync/handoff'].includes(message.source?.kind)) continue;
    const text = (message.content ?? []).filter((block) => block.type === 'text').map((block) => block.text).join('\n');
    if (text) return text;
  }
  return '';
}

function provider(ctx) {
  const resolveModel = async (provider, id) => ({ provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 128_000 } });
  return ctx.llm.registerAdapter([agentOptions.provider], {
    providerInfo: (id) => ({ id, name: 'Sync Fixture' }), providerRetryPolicy: () => undefined, imageRequestPricing: () => undefined,
    imageRequestTarget: (_p, _m, image) => ({ width: image.width, height: image.height, maxBytes: image.bytes }),
    listModels: () => Promise.all([resolveModel(agentOptions.provider, agentOptions.model)]), resolveModel,
    async prepareCall(p, m) {
      return { model: await resolveModel(p, m), context: { contextWindow: 128_000 }, async *stream(options) {
        if (options.purpose === 'compaction') {
          if (options.messages.some(m => m.content?.some(block => block.text?.includes('COMPACT_TEST_PROVIDER_FAILURE')))) {
            yield {type:'finish',reason:{kind:'error',failure:{message:'Fixture provider rejected summary',code:'TEST_ERROR'}}};
          } else {
            yield {type:'text-delta',index:0,text:'Checkpoint from '+side};
            yield {type:'finish',reason:{kind:'stop'}};
          }
          return;
        }
        const full = lastUserText(options.messages);
        if (full.startsWith('QA read uploaded files')) {
          const paths = [...full.matchAll(/@"([^"]+)"/g)].map(match => match[1]);
          if (paths.length !== 2 || paths.some(p => !p.startsWith(cwd+'/上传-'))) throw new Error('Missing workspace uploads');
          const bodies = await Promise.all(paths.map(path => readFile(path,'utf8')));
          yield {type:'text-delta',index:0,text:side+':'+bodies.join('|')};
          yield {type:'finish',reason:{kind:'stop'}};
          return;
        }
        const text = lastUserText(options.messages).split('\n')[0];
        if (/^在(本地|云端)执行：路由实测/.test(text)) {
          if (text.includes('第二轮') && !options.messages.some(m => m.content?.some(b => b.text === 'LOCAL:在本地执行：路由实测第一轮')))
            throw new Error('Missing preceding local response');
          await delay(4500,undefined,{signal:options.signal});
        }
        const markerRequest = text === '去我电脑上读取 DSH_QA_MARKER';
        if (markerRequest || text === '去我电脑上找验收文稿' || text === '把验收文稿交给云上处理') {
          const target = text.startsWith('去我电脑') ? 'local' : 'cloud';
          const id = markerRequest ? 'delegate-offline-marker' : 'delegate-to-' + target;
          const task = markerRequest ? '读取 DSH_QA_MARKER' : '核对验收文稿-' + target;
          if (!options.tools.some(t=>t.name==='handoff_turn')) throw new Error('缺少原生接力工具');
          if (options.messages.some(m=>m.content?.some(b=>b.type==='tool-call' && b.id===id))) {
            yield {type:'text-delta',index:0,text:'错误：原端在移交后继续运行'};
          } else {
            yield {type:'tool-call-delta',index:0,name:'handoff_turn',id,argumentsDelta:JSON.stringify({target,task})};
          }
          yield {type:'finish',reason:{kind:'stop'}};
          return;
        }
        if (text.startsWith('提问卡片测试')) {
          const id = 'question-' + (text.endsWith('Web') ? 'web' : 'local');
          if (!options.messages.some(m => m.content?.some(b => b.type === 'tool-call' && b.id === id))) {
            yield {type:'tool-call-delta',index:0,id,name:'ask_user_question',argumentsDelta:JSON.stringify({
              questions:[...(text.endsWith('Web') ? [{id:'format',question:'用哪种文件格式？',options:[{label:'PDF'},{label:'Markdown'}]}] : []),
                {id:'filename',question:'文件叫什么名字？'}]})};
          } else {
            const results = JSON.stringify(options.messages.filter(m => m.role === 'tool'));
            const expected = text.endsWith('Web') ? ['测试文稿','PDF'] : ['测试文稿（本机）'];
            yield {type:'text-delta',index:0,text:expected.every(value => results.includes(value)) ? '收到卡片回答' : '提问已结束'};
          }
          yield {type:'finish',reason:{kind:'stop'}};
          return;
        }
        if (text === '文件链接测试 ' + side) {
          const id = 'linked-file-write-' + side;
          const path = join(cwd, `对话 总结 (${side}).md`);
          const usedTool = options.messages.some((message) => message.content?.some((block) => block.type === 'tool-call' && block.id === id));
          if (!usedTool) {
            yield { type: 'tool-call-delta', index: 0, id, name: 'write',
              argumentsDelta: JSON.stringify({ file_path: path, content: `# FILE_PREVIEW_${side}\n` }) };
          } else {
            yield { type: 'text-delta', index: 0, text: `[打开 ${side} 文件](<${path}>)` };
          }
          yield { type: 'finish', reason: { kind: 'stop' } };
          return;
        }
        if (text === '镜像测试 ' + side) {
          const id = 'mirror-write-' + side;
          const usedTool = options.messages.some((message) => message.content?.some((block) => block.type === 'tool-call' && block.id === id));
          if (!usedTool) {
            yield { type: 'text-delta', index: 0, text: '准备写入 ' + side };
            yield { type: 'tool-call-delta', index: 1, id, name: 'write',
              argumentsDelta: JSON.stringify({ file_path: `mirror-${side}.txt`, content: side }) };
          } else {
            yield { type: 'text-delta', index: 0, text: '正在生成 ' + side };
            const signal = AbortSignal.any([options.signal, AbortSignal.timeout(45_000)]);
            while (!await readFile(join(coordinator, 'mirror-advance-' + side), 'utf8').catch(() => '')) await delay(100, undefined, { signal });
            yield { type: 'text-delta', index: 0, text: '，仍在生成' };
            while (!await readFile(join(coordinator, 'mirror-release-' + side), 'utf8').catch(() => '')) await delay(100, undefined, { signal });
            yield { type: 'text-delta', index: 0, text: '，已完成' };
          }
          yield { type: 'finish', reason: { kind: 'stop' } };
          return;
        }
        if (text.includes('SLOW') && side === process.env.SYNC_SLOW_SIDE) {
          yield { type: 'text-delta', index: 0, text: 'fixture in progress' };
          await writeFile(join(coordinator, `${side}-slow-started`), 'started');
          await delay(120_000, undefined, { signal: options.signal });
        }
        if (text === 'hybrid cloud five' && !options.messages.some((message) => message.content?.some((block) => block.text === 'LOCAL:hybrid mac four'))) {
          throw new Error('The cloud model did not receive the preceding Mac answer');
        }
        if (text === 'write before switching') await writeFile(join(cwd, 'completed-before-switch.txt'), text);
        if (text.startsWith('APPROVE')) {
          const agent = ctx.agents.currentInitiator();
          const outcome = await ctx.approval.request({ agent, toolName: 'fixture-write', reason: text, signal: options.signal });
          if (outcome === 'allowed-once') await writeFile(join(cwd, `${text}.txt`), text);
          yield { type: 'text-delta', index: 0, text: `${side.toUpperCase()}:${text}:${outcome}` };
          yield { type: 'finish', reason: { kind: 'stop' } };
          return;
        }
        yield { type: 'text-delta', index: 0, text: `${side.toUpperCase()}:${text}` };
        yield { type: 'finish', reason: { kind: 'stop' } };
      } };
    },
  });
}

async function sessionFor(ctx, { sessionId, conversationId }) {
  if (sessionId) return sessionId;
  const dir = join(home, 'company-os-sync', 'links');
  for (const name of await readdir(dir).catch(() => [])) {
    const link = JSON.parse(await readFile(join(dir, name), 'utf8').catch(() => 'null'));
    if (link?.conversationId === conversationId) return link.sessionId;
  }
  throw new Error(`no session for ${conversationId}`);
}

async function agentFor(ctx, id) {
  return ctx.agents.get(id) ?? (await ctx.agents.resume({ resumeSessionId: id, agentOptions })).agent;
}

function texts(events) {
  return events.flatMap((event) => {
    if (event.type === 'assistant/message') return (event.data?.message?.content ?? []).filter((block) => block.type === 'text').map((block) => block.text);
    if (event.type === 'user/message' && event.data?.source?.kind === 'user') return (event.data.content ?? []).filter((block) => block.type === 'text').map((block) => `USER:${block.text.split('\n')[0]}`);
    return [];
  });
}

async function run(ctx, command) {
  switch (command.op) {
    case 'model': {
      const agent=await agentFor(ctx,await sessionFor(ctx,command));
      const service=ctx.get('sessionController').agents;
      if (command.selection) {
        if (agent.model) agent.model.select(command.selection);
        else service.selectForNextRequest(agent,command.selection);
      }
      return agent.model?.current() ?? service.selectionFor(agent).current;
    }
    case 'permission': {
      const id = await sessionFor(ctx,command);
      const agent = await agentFor(ctx,id);
      if (command.preset) {
        const result = await ctx.get('commands').execute(agent,'/permission '+command.preset,[],new AbortController().signal);
        if (result?.result?.kind !== 'success') throw new Error(JSON.stringify(result));
      }
      return {preset:ctx.get('permissionPresets').current(agent.session)};
    }
    case 'archive': {
      const id = await sessionFor(ctx, command);
      const registry = ctx.get('workspaceRegistry');
      if (command.archived === true) await registry.archiveSession(id);
      if (command.archived === false) await registry.unarchiveSession(id);
      return { archived: registry.archivedSessionIds.includes(id) };
    }
    case 'workspace': {
      await ctx.get('workspaceRegistry').create(cwd, 'Shared test workspace');
      return {};
    }
    case 'create': {
      const directory = command.cwd ?? cwd;
      const native = command.native ? await ctx.get('sessionController').agents.composeAgent() : undefined;
      const { agent } = await ctx.agents.create({ sessionId: command.sessionId, meta: { cwd: directory,agentPreset:native?.agentPreset }, agentOptions,setup:native?.setup });
      if (command.teamHistory) agent.session.append('team/mode', { enabled: true });
      const workspace = await ctx.get('workspaceRegistry')?.create(directory, 'Shared test workspace');
      await workspace?.attachSession(command.sessionId);
      await ctx.sessions.flush(agent.session);
      if (command.text) agent.followup({ id: `fixture-${Date.now()}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: command.text }] });
      return { sessionId: command.sessionId };
    }
    case 'say': {
      const id = await sessionFor(ctx, command);
      (await agentFor(ctx, id)).followup({ id: `fixture-${Date.now()}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: command.text }] });
      return { sessionId: id };
    }
    case 'read': {
      const id = await sessionFor(ctx, command);
      const live = command.stored ? undefined : ctx.sessions.get(id);
      const events = live ? live.snapshotEvents() : await (async () => {
        const handle = await ctx.sessionPersistence.open(id, 'read');
        try { return (await handle.read()).events; } finally { await handle.close(); }
      })();
      return { sessionId: id, texts: texts(events), ...(command.compact && {
        surface:live?.surface.nodes.length, summaries:events.filter(e=>e.type==='compaction/summary').map(e=>e.data.provider),
        summaryIds:events.filter(e=>e.type==='compaction/summary').map(e=>e.data.compactionId),
        commandErrors:events.filter(e=>e.type==='command/done' && e.data.kind==='error' &&
          events.some(run=>run.type==='command/run' && run.data.name==='compact' && run.data.commandId===e.data.commandId)).map(e=>e.data.text),
        errors:events.filter(e=>e.type==='compaction/end' && e.data.error).map(e=>e.data.error),
      }), ...(command.stored && { teamHistory: events.some((event) =>
        event.type === 'team/mode' && event.data?.enabled === true) }), ...(command.fileCalls && {
        fileCalls: events.filter((event) => event.type === 'tool/call' && event.data?.callId?.startsWith('linked-file-write-'))
          .map((event) => {
            const advertised = events.flatMap((event) => event.type === 'assistant/message' ? event.data.message.content : [])
              .find((block) => block.type === 'tool-call' && block.id === event.data.callId);
            if (advertised?.arguments !== event.data.arguments) throw new Error('Stored invocation differs from the advertised call');
            return JSON.parse(event.data.arguments).file_path;
          }),
      }) };
    }
  }
  throw new Error(`unknown op ${command.op}`);
}

export function apply(ctx) {
  const dispose = provider(ctx);
  const offApproval = process.env.SYNC_NATIVE_APPROVAL ? () => {} : ctx.on('approval/request', async (request, next) => {
    if (request.toolName !== 'fixture-write') return next();
    const asked = join(coordinator, `approval-${request.reason}-open`);
    const answer = join(coordinator, `approval-${request.reason}-answer`);
    await writeFile(asked, 'open');
    try {
      while (!request.signal?.aborted) {
        const value = await readFile(answer, 'utf8').catch(() => undefined);
        if (value) return value;
        await delay(100, undefined, { signal: request.signal });
      }
    } catch {
      return 'cancelled';
    } finally {
      await rename(asked, asked + '.closed');
    }
    return 'cancelled';
  });
  let stopped = false;
  const loop = (async () => {
    while (!stopped) {
      for (const name of (await readdir(coordinator).catch(() => [])).filter((item) => item.startsWith(`${side}-cmd-`) && item.endsWith(".json")).sort()) {
        const path = join(coordinator, name);
        const command = JSON.parse(await readFile(path, 'utf8'));
        await rename(path, `${path}.taken`);
        const result = await run(ctx, command).catch((error) => ({ error: String(error) }));
        await writeFile(join(coordinator, `${side}-res-${command.id}.json`), JSON.stringify(result));
      }
      await delay(100);
    }
  })();
  return async () => { stopped = true; await loop.catch(() => {}); offApproval(); dispose(); };
}
