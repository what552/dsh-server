import React, { useEffect, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import type { RemoteRow } from './conversation/mac-control.js';
import type { DriveLayout } from './drive-browser.js';
import type { PanelCall } from './panel.js';
import { ChatIcon, ChevronIcon, FolderIcon, errorText } from './ui.js';

export const remotePanelId = 'company-os-mac';
export function remoteNavigation() {
  let selected: RemoteRow | undefined;
  const listeners = new Set<() => void>();
  return {
    snapshot: () => selected,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    select(row: RemoteRow) { selected = row; for (const notify of listeners) notify(); },
  };
}
export type RemoteNavigation = ReturnType<typeof remoteNavigation>;

export function RemoteWorkspace({call, layout, navigation}: {
  call: PanelCall; layout: DriveLayout & { selectPanel(id: string): void }; navigation: RemoteNavigation;
}) {
  const [host, setHost] = useState<HTMLDivElement>();
  const [expanded, setExpanded] = useState(false);
  const [sessions, setSessions] = useState<RemoteRow[]>([]);
  const [recommendTotp,setRecommendTotp] = useState(false);
  const [notice, setNotice] = useState('');
  const current = useSyncExternalStore(navigation.subscribe, navigation.snapshot);
  const active = useSyncExternalStore(layout.panelInfo.subscribe, layout.panelInfo.getSnapshot).activePanelId;
  useEffect(() => {
    // Harness owns the workspace browser. Mount next to its header, outside its virtualized rows.
    const anchor = document.createElement('div');
    function attach() {
      const header = document.querySelector('[data-sidebar-workspace-header]');
      if (!header || !header.querySelector('input')) {
        if (anchor.isConnected) anchor.remove();
        setHost(undefined);
        return;
      }
      if (header.nextElementSibling !== anchor) header.after(anchor);
      setHost(anchor);
    }
    attach();
    const observer = new MutationObserver(attach);
    observer.observe(document.body, {subtree:true, childList:true});
    return () => { observer.disconnect(); anchor.remove(); };
  }, []);
  useEffect(() => {
    if (!expanded) return;
    const life = new AbortController();
    void fetch('/api/v1/security',{signal:life.signal}).then(async response => {
      if (!response.ok) return;
      const result = await response.json();
      if (!life.signal.aborted) setRecommendTotp(result.totp === false);
    }).catch(() => {});
    return () => life.abort();
  },[expanded]);
  useEffect(() => {
    if (!host || !expanded) return;
    const life = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const result = await call<{enabled:boolean; sessions:RemoteRow[]}>('remote-control', {op:'list'}, life.signal);
        if (life.signal.aborted) return;
        setSessions(result.sessions);
        setNotice(!result.enabled ? '请先在 Mac 网盘设置中开启远程控制。' : result.sessions.length ? '' : '还没有开放的本机对话。');
      } catch (e) {
        if (!life.signal.aborted) { setSessions([]); setNotice(errorText(e)); }
      } finally { if (!life.signal.aborted) timer = setTimeout(load, 2500); }
    }
    setSessions([]); setNotice('正在连接本机…'); void load();
    return () => { life.abort(); clearTimeout(timer); };
  }, [expanded, host, call]);
  if (!host) return null;
  return createPortal(<section className="cos-remote-workspace">
    <style>{styles}</style>
    <button type="button" className="cos-remote-group" aria-expanded={expanded}
      onClick={() => setExpanded(v => !v)}><FolderIcon size={16}/>远程控制<ChevronIcon size={13}/></button>
    {expanded && <div role="group" aria-label="远程控制对话">{sessions.map(row =>
      <button type="button" key={row.id} title={row.project + ' / ' + row.title}
        aria-current={current?.id === row.id && active === remotePanelId ? 'page' : undefined}
        onClick={() => { navigation.select(row); layout.selectPanel(remotePanelId); }}>
        <ChatIcon size={14}/><span>{row.title}</span></button>)}
      {notice && <p role="status">{notice}</p>}{recommendTotp && <p><a href="/account">建议开启二次验证</a></p>}</div>}
  </section>, host);
}
const styles = `
.cos-remote-workspace { padding:0 var(--dsh-sidebar-row-padding,8px) 2px; min-width:0; }
.cos-remote-workspace button { display:flex; align-items:center; gap:8px; font:inherit; color:inherit; text-align:start; background:transparent; border:0; border-radius:8px; min-height:34px; width:100%; padding:4px 8px; cursor:pointer; }
.cos-remote-workspace button:hover,.cos-remote-workspace button[aria-current] { background:color-mix(in srgb,currentColor 7%,transparent); }
.cos-remote-workspace svg { flex:none; }
.cos-remote-group svg:last-child { margin-inline-start:auto; opacity:.6; }
.cos-remote-group[aria-expanded=true] svg:last-child { transform:rotate(90deg); }
.cos-remote-workspace [role=group] { padding-inline-start:14px; max-height:38vh; overflow:auto; }
.cos-remote-workspace [role=group] button {font-size:13px;}
.cos-remote-workspace button span { text-overflow:ellipsis; overflow:hidden; white-space:nowrap; }
.cos-remote-workspace p { margin:4px 8px 8px; font-size:12px; opacity:.7; }
`;
