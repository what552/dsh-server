import type { Accounts } from './accounts.js';
import type { DriveStore } from './storage.js';
import type { HandoffStore } from '../handoff/store.js';
import type { ConversationStore } from '../conversation/store.js';

export type AuthProvider = Omit<Accounts, 'db' | 'append' | 'auditSince'>;
export type Store = Omit<DriveStore, never>;

export interface BrokerStore {
  handoff: Omit<HandoffStore, never>;
  conversations: Omit<ConversationStore, 'onChange' | 'mobile'> & {
    mobile: Pick<ConversationStore['mobile'],'head' | 'after' | 'history' | 'record'>;
  };
}

export interface AuditEvent {
  timestamp: number;
  accountId?: string;
  action: string;
  ip: string;
  target: string;
  result: string;
}

export interface AuditSink { append(event: AuditEvent): void }

export interface StateBus {
  publish(topic: string): void;
  subscribe(topic: string, callback: () => void): () => void;
}

export class MemoryStateBus implements StateBus {
  private readonly subscriptions = new Map<string, Set<() => void>>();

  publish(topic: string) {
    for (const callback of [...(this.subscriptions.get(topic) ?? [])]) callback();
  }

  subscribe(topic: string, callback: () => void) {
    const listeners = this.subscriptions.get(topic) ?? new Set<() => void>();
    this.subscriptions.set(topic, listeners);
    listeners.add(callback);
    return () => {
      listeners.delete(callback);
      if (!listeners.size && this.subscriptions.get(topic) === listeners) this.subscriptions.delete(topic);
    };
  }
}
