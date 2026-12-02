import { isUploading } from './web-input.js';
import { turnLocation } from './conversation/turn-location.js';
// Both supported Harness versions submit keyboard and pointer input through this
// composer sink. Resolving successfully transfers ownership of the native draft.
import type { PanelCall } from './panel.js';

export function installMacRelay(conversation: any, call: PanelCall, local = false) {
  const native = conversation.sendSession;
  const pending = new Map<string, { text: string; key: string }>();
  async function send(this: unknown, session: { sessionId: string }, text: string, attachments: string[], mode: unknown, signal: AbortSignal, ...rest: unknown[]) {
    if (local && turnLocation(text) !== 'cloud') return native.call(this, session, text, attachments, mode, signal, ...rest);
    const id = session.sessionId;
    if (isUploading(id)) throw new Error('文件正在上传，请稍后发送');
    let attempt = pending.get(id);
    if (!attempt || attempt.text !== text) {
      attempt = { text, key: crypto.randomUUID() };
      pending.set(id, attempt);
    }
    const relay = () => call<{handled:boolean; syncPermissionFirst?:boolean}>('relay-input', { id, ...attempt, attached: attachments.length > 0 }, signal);
    let result = await relay();
    if (result.syncPermissionFirst) {
      await call('sync-permission',{id},signal);
      result = await relay();
      if (result.syncPermissionFirst) throw new Error('权限模式正在变化，请重试');
    }
    const {handled} = result;
    pending.delete(id);
    if (handled) return { kind: 'success' };
    return native.call(this, session, text, attachments, mode, signal, ...rest);
  }
  conversation.sendSession = send;
  return () => { if (conversation.sendSession === send) conversation.sendSession = native; pending.clear(); };
}

const sendButtons = ['发送消息','排队发送','插话发送','Send message','Queue message','Steer message']
  .map(label => 'button[aria-label="' + label + '"]').join(',');
export function markMacOffline(anchor: HTMLElement, report: () => void) {
  const replacement = document.createElement('button');
  replacement.type = 'button';
  replacement.textContent = '⊘';
  replacement.title = replacement.ariaLabel = '本机离线，无法访问';
  replacement.dataset.macOfflineSend = '';
  replacement.style.cssText = 'width:34px;height:34px;border-radius:50%;border:0;background:var(--dsw-fill-secondary,#e8e9eb);color:inherit;font:22px/1 sans-serif;cursor:pointer;';
  replacement.onclick = e => { e.preventDefault(); e.stopPropagation(); report(); };
  let original: HTMLElement | undefined;
  let scope: HTMLElement | undefined;
  function update() {
    let host = anchor.parentElement;
    while (host && host !== document.body && !host.querySelector(sendButtons)) host = host.parentElement;
    const button = host && host !== document.body && host.querySelector<HTMLElement>(sendButtons);
    if (original !== button) {
      original?.removeAttribute('data-mac-send-hidden');
      replacement.remove();
      original = button || undefined;
    }
    if (original && replacement.previousElementSibling !== original) {
      original.setAttribute('data-mac-send-hidden',''); original.after(replacement);
    }
    scope = host ?? undefined;
    while (scope && scope !== document.body && !scope.querySelector('[contenteditable="true"]')) scope = scope.parentElement ?? undefined;
  }
  const key = (e: KeyboardEvent) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && scope && scope !== document.body && e.target instanceof Element &&
        scope.contains(e.target) && e.target.closest('[contenteditable="true"]')) {
      const command = e.target.closest('[contenteditable="true"]')?.textContent?.trim();
      if (command === '/compact' || command === '/压缩') return;
      e.preventDefault(); e.stopImmediatePropagation(); report();
    }
  };
  const observer = new MutationObserver(update);
  observer.observe(document.body, { childList:true, subtree:true, attributes:true, attributeFilter:['aria-label'] });
  document.addEventListener('keydown', key, true); update();
  return () => { observer.disconnect(); document.removeEventListener('keydown', key, true); original?.removeAttribute('data-mac-send-hidden'); replacement.remove(); };
}
