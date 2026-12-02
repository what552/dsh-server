import { ProtocolError, validId, type SessionEvent } from '../handoff/protocol.js';
import { sessionModel, type Agent, type Harness } from '../handoff/harness.js';

export type Model = {provider: string; model: string; reasoningEffort?: string};
export type ComposerState = {preset?: string; model?: Model};
export type ComposerChange = ComposerState;
type Preset = {value: string; name: string; description?: string};
type NativeModel = {id: string; name: string; reasoning?: {efforts: {id:string}[]; defaultEffort?: string}};

const labels: Record<string,string> = {
  'read-only': '仅可查看', 'workspace-write': '工作区内修改', 'danger-full-access': '完全权限', auto: '自动审查',
};
const name = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 256 && !/[\x00-\x1f]/.test(v);

export function parseChange(input: Record<string,unknown>): ComposerChange {
  const change: ComposerChange = {};
  if (input.preset !== undefined) {
    if (!name(input.preset) || !/^[\w-]+$/.test(input.preset)) throw new ProtocolError(400,'权限预设无效');
    change.preset = input.preset;
  }
  if (input.model !== undefined) {
    const m = input.model as Partial<Model> | null;
    if (!m || !name(m.provider) || !name(m.model) || (m.reasoningEffort !== undefined && !name(m.reasoningEffort)))
      throw new ProtocolError(400,'模型或推理强度无效');
    change.model = {provider:m.provider, model:m.model, ...m.reasoningEffort && {reasoningEffort:m.reasoningEffort}};
  }
  return change;
}

export function permissionCatalog(ctx: Harness) {
  const service = ctx.get?.('permissionPresets');
  if (!service) throw new ProtocolError(503,'此端权限服务未就绪');
  const {options,defaultPreset} = service.catalog() as {options: Preset[]; defaultPreset: string};
  return {defaultPreset, items:options.map(option => ({
    id:option.value, label:Object.hasOwn(labels,option.value) ? labels[option.value] : option.name,
    description:option.value === 'auto' ? '无沙箱运行；每次原生工具调用和 PTC 内层调用前由同一模型进行实验性审查。' : option.description ?? '',
  }))};
}

export async function modelCatalog(ctx: Harness) {
  const catalog = await ctx.get?.('sessionController')?.modelCatalog();
  if (!catalog) throw new ProtocolError(503,'此端模型目录未就绪');
  const groups = catalog.groups as {id:string; models:NativeModel[]}[];
  return {default:catalog.default as Model, items:groups.flatMap(group => group.models.map(m => ({
    provider:group.id, model:m.id, label:m.name,
    ...m.reasoning && {reasoningEfforts:m.reasoning.efforts.map(e=>e.id), defaultEffort:m.reasoning.defaultEffort},
  })))};
}

export async function validateSelection(input: ComposerChange, catalogs: {
  permissions(): Promise<ReturnType<typeof permissionCatalog>> | ReturnType<typeof permissionCatalog>;
  models(): ReturnType<typeof modelCatalog>;
}) {
  if (input.preset && !(await catalogs.permissions()).items.some(p => p.id === input.preset))
    throw new ProtocolError(400,'此端没有该权限预设');
  if (!input.model) return input;
  const pick = input.model;
  const entry = (await catalogs.models()).items.find(m => m.provider === pick.provider && m.model === pick.model);
  if (!entry || (pick.reasoningEffort && !entry.reasoningEfforts?.includes(pick.reasoningEffort)))
    throw new ProtocolError(400,'此账号没有该模型或推理强度');
  return {...input, model:{...pick, reasoningEffort:pick.reasoningEffort ?? entry.defaultEffort}};
}

export function nativeCatalogs(ctx: Harness) {
  return {permissions:()=>permissionCatalog(ctx), models:()=>modelCatalog(ctx)};
}

export async function setComposer(ctx: Harness, agent: Agent, input: ComposerChange, signal: AbortSignal, admit:()=>Promise<void>) {
  const change = await validateSelection(input,nativeCatalogs(ctx));
  const model = sessionModel(ctx,agent);
  const commands = ctx.get?.('commands');
  if ((change.model && !model) || (change.preset && !commands)) throw new ProtocolError(503,'会话设置服务未就绪');
  await admit();
  signal.throwIfAborted();
  if (change.preset) {
    const result = await commands.execute(agent,'/permission '+change.preset,[],signal);
    if (result?.result?.kind !== 'success') throw new ProtocolError(409,'Harness 未接受此次权限切换');
  }
  if (change.model) model!.select(change.model);
  return composerState(ctx,agent.session.id,agent.session.snapshotEvents());
}

// Mirror the pinned Harness modelSelection projection for sessions without a live agent.
// A header only retires the pending selection when it uses that exact selection.
function recordedModel(events: readonly SessionEvent[]) {
  let next: Model | undefined, used: Model | undefined;
  for (const e of events) {
    if (e.type === 'model/selection') next = e.data as Model;
    if (e.type !== 'request/header') continue;
    const header = (e.data as {header?:{config?: Model; adapterDefaults?:{reasoningEffort?:boolean}}})?.header;
    if (!header?.config?.provider || !header.config.model) continue;
    const {provider,model,reasoningEffort} = header.config;
    used = {provider,model, ...!header.adapterDefaults?.reasoningEffort && reasoningEffort && {reasoningEffort}};
    if (next?.provider === used.provider && next.model === used.model && next.reasoningEffort === used.reasoningEffort) next = undefined;
  }
  return next ?? used;
}

export function composerState(ctx: Harness, id: string, events: readonly SessionEvent[]): ComposerState {
  const session = ctx.sessions.get(id), agent = ctx.agents.get(id);
  const service = ctx.get?.('permissionPresets');
  const preset = session && service ? service.current(session) :
    (events.findLast(e=>e.type==='permission/preset')?.data as {preset?:string})?.preset ?? service?.catalog().defaultPreset;
  const model = (agent && sessionModel(ctx,agent)?.current()) ?? recordedModel(events) ?? ctx.agentDefaultModel?.currentSelection();
  return {preset,model};
}


export type ModelChoice = {id:string; time:number; model:Model};
export function modelChoice(value:unknown):ModelChoice {
  const choice=value as Partial<ModelChoice> | null;
  const model=choice && parseChange({model:choice.model}).model;
  if (!model || !validId(choice?.id) || !Number.isSafeInteger(choice?.time) || choice!.time!<=0)
    throw new ProtocolError(400,'模型选择无效');
  return {id:choice!.id!,time:choice!.time!,model};
}
