import { REMOTE_EXECUTION_WINDOW_SECONDS } from '../routes.js';
import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { WebActor } from '../platform/mac-execution.js';
import { privateJson } from '../enrollment.js';

const NOTICE_INTERVAL = 30 * 60_000;
const SESSION_MS = 12 * 60 * 60_000;

function systemNotice(title: string, ip: string, device?: 'app') {
  if (process.platform !== 'darwin') return;
  execFile('/usr/bin/osascript', ['-e',
    'on run argv\n display notification (item 1 of argv) with title "Harness · Web 操作"\nend run',
    '正在从' + (device==='app' ? '手机 App' : ' Web') + '（' + ip + '）向「' + title.slice(0,120) + '」发送'], {timeout:5000}, () => {});
}

export class MacWebGuard {
  private readonly blocked = new Map<string, {until:number; id:string}>();
  private readonly active = new Map<string, Map<string, {actor: WebActor; time: number}>>();
  private readonly notices = new Map<string, number>();
  private writes = Promise.resolve();

  constructor(private readonly state: string, private readonly now = Date.now, private readonly notify = systemNotice) {}

  async load() {
    const record = JSON.parse(await readFile(join(this.state,'web-blocks.json'),'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return '{}';
    })) as Record<string,{until:number;id:string}>;
    for (const [session, entry] of Object.entries(record)) {
      if (/^[a-f0-9]{64}$/.test(session) && entry?.until > this.now()) this.blocked.set(session,entry);
    }
  }

  allowed(actor: WebActor) { return (this.blocked.get(actor.session)?.until ?? 0) <= this.now(); }

  visible(id: string) {
    const sessions = this.active.get(id);
    for (const [key, record] of sessions ?? []) {
      if (record.time <= this.now() - REMOTE_EXECUTION_WINDOW_SECONDS * 1000 || !this.allowed(record.actor)) sessions?.delete(key);
    }
    return Boolean(sessions?.size);
  }

  async disconnect(id: string) {
    const sessions = this.active.get(id);
    if (!sessions?.size) return;
    this.active.delete(id);
    const now = this.now();
    for (const [key, end] of this.blocked) if (end.until <= now) this.blocked.delete(key);
    for (const [key,{actor}] of sessions) this.blocked.set(key,{until:actor.device==='app' ? Number.MAX_SAFE_INTEGER : now+SESSION_MS,id});
    await this.save();
    for (const {actor} of sessions.values()) await this.log(id,'disconnect',actor,'ok');
  }

  isBlocked(id: string) { return [...this.blocked.values()].some(entry => entry.id === id && entry.until > this.now()); }

  async reconnect(id: string) {
    for (const [key, entry] of this.blocked) if (entry.id === id) this.blocked.delete(key);
    await this.save();
  }

  private async save() {
    const snapshot = Object.fromEntries(this.blocked);
    const saved = this.writes.catch(() => {}).then(() => privateJson(join(this.state,'web-blocks.json'),snapshot,true));
    this.writes = saved;
    await saved;
  }

  async log(id: string, op: string, actor: WebActor, result: string, kind = 'control') {
    const file = await open(join(this.state,'remote-control.log'), constants.O_APPEND | constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW,0o600);
    try {
      await file.chmod(0o600);
      await file.writeFile(JSON.stringify({ts:this.now(), kind, op, conversation:id, ip:actor.ip, requestId:actor.requestId, result})+'\n');
    } finally { await file.close(); }
  }

  admit(id: string, title: string, actor: WebActor) {
    if (!this.allowed(actor)) throw new Error('Mac 已断开此 Web 登录。请在 Web 重新登录并验证身份。');
    const now = this.now();
    const sessions = this.active.get(id) ?? new Map();
    sessions.set(actor.session,{actor,time:now});
    this.active.set(id,sessions);
    for (const [key, time] of this.notices) if (time <= now - NOTICE_INTERVAL) this.notices.delete(key);
    const key = JSON.stringify([actor.session,id]);
    if (!this.notices.has(key)) {
      this.notices.set(key,now);
      this.notify(title,actor.ip,actor.device);
    }
  }
}
