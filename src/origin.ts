/**
 * Marks every conversation in the Harness sidebar with where it runs: this Mac, the cloud, or both.
 *
 * The shipped sidebar draws session rows as `[role="treeitem"][data-row-key="session:<id>"]` with a
 * `…title` span; the mark goes right before that title. Rows that do not match are left alone, so a
 * future sidebar change only drops the marks instead of breaking the page.
 */

import type { Side as Role } from './conversation/protocol.js';
import type { ConversationBadge } from './panel.js';

const MARK = 'data-company-os-origin';

const laptop = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4.5" y="5" width="15" height="10" rx="1.5"/><path d="M2.5 18.5h19"/></svg>';
const cloud = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M7 18.5a4.5 4.5 0 0 1-.6-8.96 5.75 5.75 0 0 1 11.1 1.06A3.95 3.95 0 0 1 17 18.5z"/></svg>';

export type Mode = 'local' | 'cloud' | 'hybrid';
const LABEL: Record<Mode, string> = { local: '在本机运行', cloud: '在云端运行', hybrid: '云+端：哪端打字就在哪端运行' };

function rowId(row: Element) {
  const key = row.getAttribute('data-row-key');
  return key?.startsWith('session:') ? key.slice('session:'.length) || undefined : undefined;
}

function titleOf(row: Element) {
  for (const span of row.querySelectorAll('span')) {
    if ([...span.classList].some((name) => name.endsWith('title'))) return span;
  }
  return null;
}

function decorate(role: Role, modes: Record<string, ConversationBadge>) {
  for (const row of document.querySelectorAll('[role="treeitem"][data-row-key^="session:"]')) {
    try {
      const id = rowId(row);
      const title = titleOf(row);
      if (!id || !title) continue;
      const mode = modes[id]?.mode ?? role;
      const running = modes[id]?.running ?? '';
      const existing = row.querySelector<HTMLElement>(`span[${MARK}]`);
      const mark = existing ?? document.createElement('span');
      if (mark.getAttribute(MARK) !== mode) {
        mark.setAttribute(MARK, mode);
        mark.setAttribute('role', 'img');
        mark.innerHTML = mode === 'local' ? laptop : mode === 'cloud' ? cloud : laptop + cloud;
      }
      if (mark.getAttribute('data-remote-running') !== running) {
        mark.setAttribute('data-remote-running', running);
        const label = running === 'cloud' ? '云端正在执行' : running === 'local' ? '本机正在执行' : LABEL[mode];
        mark.title = label;
        mark.setAttribute('aria-label', label);
      } else if (!running && mark.title !== LABEL[mode]) {
        mark.title = LABEL[mode];
        mark.setAttribute('aria-label', LABEL[mode]);
      }
      if (mark.nextElementSibling !== title) title.insertAdjacentElement('beforebegin', mark);
    } catch { /* A row this code does not understand keeps its native look. */ }
  }
}

const styles = `
span[${MARK}] { display:inline-flex; align-items:center; flex:none; margin:0 6px 0 2px; line-height:0; opacity:.55; }
span[${MARK}="cloud"], span[${MARK}="hybrid"] { color:#c96442; opacity:.85; }
span[${MARK}="hybrid"] { gap:1px; }
[role="treeitem"]:hover span[${MARK}] { opacity:1; }
span[${MARK}][data-remote-running]:not([data-remote-running=""])::before { content:""; width:9px; height:9px; margin-inline-end:4px;
  box-sizing:border-box; border-radius:50%; border:1px solid currentColor; border-inline-end-color:transparent; animation:cos-badge-spin 1s linear infinite; }
@keyframes cos-badge-spin { to { transform:rotate(360deg); } }
@media(prefers-reduced-motion:reduce) { span[${MARK}]::before { animation:none !important; } }
`;

export function mountOriginBadges(role: Role, load: () => Promise<Record<string, ConversationBadge>>) {
  if (typeof document === 'undefined') return () => {};
  const style = document.createElement('style');
  style.setAttribute('data-company-os-origin-style', '');
  style.textContent = styles;
  document.head.append(style);
  let modes: Record<string, ConversationBadge> = {};
  let frame = 0;
  let pending = false;
  let disposed = false;
  const schedule = () => {
    if (frame) return;
    frame = requestAnimationFrame(() => { frame = 0; observer.disconnect(); decorate(role, modes); observer.observe(document.body, { childList: true, subtree: true }); });
  };
  const observer = new MutationObserver(schedule);
  observer.observe(document.body, { childList: true, subtree: true });
  async function refresh() {
    if (pending || disposed) return;
    pending = true;
    try {
      const next = await load();
      if (!disposed) { modes = next; schedule(); }
    } catch { /* Keep the last visible labels. */ }
    finally { pending = false; }
  }
  const timer = setInterval(() => void refresh(), 1_800);
  void refresh();
  schedule();
  return () => {
    disposed = true;
    clearInterval(timer);
    observer.disconnect();
    if (frame) cancelAnimationFrame(frame);
    style.remove();
    for (const mark of document.querySelectorAll(`span[${MARK}]`)) mark.remove();
  };
}
