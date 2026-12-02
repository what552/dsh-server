import { randomUUID } from 'node:crypto';
import { ProtocolError } from '../handoff/protocol.js';
import type { AuthProvider } from './adapters.js';
import type { Accounts, Login } from './accounts.js';

export interface WebActor {
  session: string;
  ip: string;
  requestId: string;
  device?: 'app';
}
import { MAC_REVERIFY } from '../routes.js';
const REQUEST_MS = 60_000;

export class MacExecution {
  private readonly pending = new Map<string, Set<() => void>>();
  private readonly tickets = new Map<string, { accountId: string; actor: WebActor; expires: number }>();
  constructor(private readonly accounts: Pick<AuthProvider, 'sessionActive' | 'checkExecutionWindow'> & Pick<Accounts, 'audit'>, private readonly now = Date.now) {}

  issue(login: Login, ip: string) {
    const now = this.now();
    for (const [key, value] of this.tickets) if (value.expires <= now) this.tickets.delete(key);
    if (this.tickets.size >= 2048) throw new ProtocolError(429, 'Web 请求过多，请稍后再试');
    const key = randomUUID();
    this.tickets.set(key, {accountId:login.account.id, actor:{session:login.key, ip, requestId:key,...('deviceId' in login ? {device:'app' as const} : {})}, expires:now+REQUEST_MS});
    return key;
  }

  consume(accountId: string, handle: unknown, required: boolean, reserve = false) {
    const entry = typeof handle === 'string' ? this.tickets.get(handle) : undefined;
    if (!entry || entry.accountId !== accountId || entry.expires <= this.now() || !this.accounts.sessionActive(entry.actor.session)) {
      if (required) throw new ProtocolError(428, MAC_REVERIFY);
      return;
    }
    if (!reserve) this.tickets.delete(entry.actor.requestId);
    return entry.actor;
  }

  /**
   * The window is fixed from the moment a person signed in or verified. Use by the cloud, an Agent hand-off or a
   * takeover never extends it, so a compromised cloud workspace cannot keep the computer open indefinitely.
   * `extend` is accepted for older callers and ignored.
   */
  check(actor: WebActor, _extend = false, accountId?: string) {
    return this.accounts.checkExecutionWindow(actor.session, accountId, this.now());
  }

  retain(actor: WebActor, cancel: () => void) {
    const set = this.pending.get(actor.session) ?? new Set<() => void>();
    set.add(cancel);
    this.pending.set(actor.session,set);
    return () => {
      set.delete(cancel);
      if (!set.size) this.pending.delete(actor.session);
    };
  }

  reconcile() {
    for (const [key,live] of this.pending) {
      if (!this.accounts.sessionActive(key)) for (const cancel of live) cancel();
    }
  }

  audit(accountId: string, operation: string, conversation: string, actor: WebActor, result: string) {
    this.accounts.audit('mac.'+operation,result,accountId,actor.ip,JSON.stringify({conversation,session:actor.session,requestId:actor.requestId}));
  }
}
