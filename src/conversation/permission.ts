import type { Session } from '../handoff/harness.js';
import type { SessionEvent } from '../handoff/protocol.js';
import { ProtocolError, validId } from '../handoff/protocol.js';

const presets = ['read-only', 'workspace-write', 'danger-full-access', 'auto'] as const;
export type SharedPreset = typeof presets[number];
export interface PermissionChoice { preset: SharedPreset; time: number; id: string }
export function permissionChoice(value: unknown): PermissionChoice {
  const c = value as PermissionChoice | undefined;
  if (!c || !presets.includes(c.preset) || !validId(c.id) || !Number.isSafeInteger(c.time) || c.time <= 0)
    throw new ProtocolError(400, '无效的共享权限选择');
  return { preset:c.preset, time:c.time, id:c.id };
}

export function newer(a: Pick<PermissionChoice,'time'|'id'>, b?: Pick<PermissionChoice,'time'|'id'>) {
  return !b || a.time > b.time || (a.time === b.time && a.id > b.id);
}

// Only a successful native user command with its own preset event can publish a choice.
// Replicated history omits preset events. Boot defaults and plugin unloads have no user command.
export function lastPermissionChoice(events: readonly SessionEvent[]): PermissionChoice | undefined {
  const commands = new Map<string, {preset:SharedPreset; selected:boolean}>();
  let choice: PermissionChoice | undefined;
  for (const e of events) {
    const data = e.data as {commandId?: string; name?: string; args?: string; source?: {kind?: string}; preset?: SharedPreset; kind?:string} | null;
    if (!data) continue;
    if (e.type === 'command/run' && data.name === 'permission' && data.source?.kind === 'user' && validId(data.commandId)) {
      const preset = data.args?.trim() as SharedPreset;
      if (presets.includes(preset)) commands.set(data.commandId, {preset,selected:false});
    } else if (e.type === 'permission/preset') {
      for (const item of commands.values()) if (item.preset === data.preset) item.selected = true;
    } else if (e.type === 'command/done' && data.commandId) {
      const item = commands.get(data.commandId);
      commands.delete(data.commandId);
      if (item?.selected && data.kind === 'success') choice = {preset:item.preset,time:e.time,id:data.commandId};
    }
  }
  return choice;
}

export function applyPermission(service: {current(s:Session):string; set(s:Session,preset:string):void} | undefined, session:Session, preset:SharedPreset) {
  if (!service) throw new Error('此端未加载 Harness 权限服务');
  if (service.current(session) === preset) return;
  try { service.set(session,preset); }
  catch (error) { throw new Error('无法在此端启用权限模式 '+preset+'：'+(error instanceof Error ? error.message : '预设不可用')); }
  if (service.current(session) !== preset) throw new Error('此端尚未应用权限模式 '+preset);
}
