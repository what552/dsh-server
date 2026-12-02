import { randomUUID } from 'node:crypto';
import { modelCatalog, type Model } from './composer.js';
import { sessionModel, type Agent, type Harness } from '../handoff/harness.js';

/** Choose only a target advertised by this worker. Managed Web has no DeepSeek account login. */
export function summaryTarget(items:Model[], preferred:(Model | undefined)[], managed:boolean) {
  const usable = items.filter(m => !managed || m.provider !== 'deepseek-account');
  for (const choice of preferred) {
    const match = usable.find(m => m.provider === choice?.provider && m.model === choice.model);
    if (match) return match;
  }
  // Prefer an explicitly installed provider over the bundled DeepSeek API-key adapter.
  const fallback = usable.find(m => m.provider !== 'deepseek' && m.provider !== 'deepseek-account') ?? usable[0];
  if (!fallback) throw new Error('没有可用于压缩的模型，请在执行端的「设置 → 模型」配置提供方');
  return fallback;
}

// The native model catalog can advertise a provider before its API key is configured.
// Use credential presence metadata, as the Models page does. Unkeyed adapters remain eligible.
async function configuredModels(ctx:Harness, items:Model[]) {
  const settings = ctx.get?.('settings');
  const credentials = ctx.get?.('credentials');
  const entries = ctx.get?.('llm')?.listConfigurableProviders?.();
  if (!settings || !credentials || !entries) return items;
  const namespaces = settings.describe({redactSecrets:true}) as {ns:string;value:unknown}[];
  const unavailable = new Set<string>();
  for (const entry of entries) {
    if (!items.some(m => m.provider === entry.provider)) continue;
    let profile = namespaces.find(n => n.ns === entry.settingsNs)?.value;
    for (const key of entry.settingsPath) profile = profile && typeof profile === 'object' ? Reflect.get(profile,key) : undefined;
    const ref = profile && typeof profile === 'object' && Reflect.get(profile,'apiKeyEnv');
    if (typeof ref === 'string' && ref && !(await credentials.describe(ref)).configured) unavailable.add(entry.provider);
  }
  return items.filter(m => !unavailable.has(m.provider));
}

type SummaryEngine = {
  config: {summarizationProvider?:string; summarizationModel?:string};
  summarize(input:unknown,agent:Agent,signal?:AbortSignal):Promise<unknown>;
};

/** The pinned BasicCompactionEngine exposes summarize as its policy extension point.
 * Set the native pair on a per-call receiver: simultaneous sessions never share mutable config.
 * The native summarizer records the exact provider/model used in compaction/summary. */
function bindSummaryTarget(ctx:Harness, service:SummaryEngine, managed:boolean, remoteManual:{has(sessionId:string):boolean}) {
  const previous = Object.getOwnPropertyDescriptor(service,'summarize');
  const native = service.summarize;
  async function summarize(this:typeof service,input:unknown,agent:Agent,signal?:AbortSignal) {
    if ((!managed && !remoteManual.has(agent.session.id)) || this.config.summarizationProvider)
      return native.call(this,input,agent,signal);
    const catalog = await modelCatalog(ctx);
    const selected = sessionModel(ctx,agent)?.current();
    const target = summaryTarget(await configuredModels(ctx,catalog.items),[selected,catalog.default],managed);
    const receiver = Object.create(this, {config:{value:{...this.config,
      summarizationProvider:target.provider,summarizationModel:target.model}}});
    return native.call(receiver,input,agent,signal);
  }
  Object.defineProperty(service,'summarize',{configurable:true,writable:true,value:summarize});
  return {
    hook:summarize, users:0,
    restore() {
      if (Object.getOwnPropertyDescriptor(service,'summarize')?.value !== summarize) return;
      if (previous) Object.defineProperty(service,'summarize',previous);
      else Reflect.deleteProperty(service,'summarize');
    },
  };
}

// Web/Desktop isolate the native compactor inside each preset generation. SDK
// profiles may instead provide it on the host. A single generation is shared
// by multiple live agents, so retain its hook until the last transaction ends.
export function summaryPolicy(ctx:Harness, managed:boolean, remoteManual:{has(sessionId:string):boolean}) {
  type Binding = ReturnType<typeof bindSummaryTarget>;
  const hooks = new Map<Binding['hook'],Binding>();
  const sessions = new Map<string,Binding>();
  function end(id:string) {
    const binding = sessions.get(id);
    if (!binding) return;
    sessions.delete(id);
    if (--binding.users === 0) {
      binding.restore();
      hooks.delete(binding.hook);
    }
  }
  return {
    begin(agent:Agent) {
      const id = agent.session.id;
      if (sessions.has(id) || (!managed && !remoteManual.has(id))) return;
      const service = ctx.get?.('agentPresets')?.serviceFor(agent,'compaction') ?? ctx.get?.('compaction');
      if (!service?.config || typeof service.summarize !== 'function') return;
      const existing = Object.getOwnPropertyDescriptor(service,'summarize')?.value;
      const binding = hooks.get(existing) ?? bindSummaryTarget(ctx,service,managed,remoteManual);
      hooks.set(binding.hook,binding);
      sessions.set(id,binding);
      binding.users++;
    },
    end,
    dispose() { for (const id of sessions.keys()) end(id); },
  };
}

function recordedFailure(agent:Agent,commandId:string) {
  const end = agent.session.snapshotEvents().findLast(e => e.type === 'compaction/end' &&
    (e.data as {sourceCommandId?:string}).sourceCommandId === commandId);
  return (end?.data as {error?:string} | undefined)?.error;
}

export async function runCompact(ctx:Harness,agent:Agent,signal:AbortSignal) {
  const command = ctx.get?.('commands')?.find(agent,'compact');
  if (!command) throw new Error('执行端没有启用压缩命令');
  signal.throwIfAborted();
  // Use the registered native handler for maintenance, cancellation and summary generation.
  // Settle its user command here so its journal entry carries the provider reason on both screens.
  const commandId = 'cmd-' + randomUUID();
  const session = agent.session;
  session.append('command/run',{commandId,name:'compact',args:'',source:{kind:'user'}});
  let result: {kind:'success'|'error'; text?:string; sourceEventSeq?:number};
  try {
    result = await command.handler({commandId,agent,rawInput:'',attachments:[],signal});
  } catch (error) {
    result = {kind:'error',text:error instanceof Error ? error.message : String(error)};
  }
  if (result.kind === 'error') {
    const text = recordedFailure(agent,commandId) || result.text || '压缩失败';
    session.append('command/done',{commandId,kind:'error',text});
    throw new Error(text);
  }
  session.append('command/done',{commandId,...result});
  return result.text;
}
