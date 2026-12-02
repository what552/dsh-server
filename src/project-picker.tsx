import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { PanelCall } from './panel.js';
import { addSubprojectMenu, type WorkspaceMenus } from './workspace-menu.js';
import { ChevronIcon, CloseIcon, FolderIcon, errorText } from './ui.js';

type Folder = { path: string; registered: boolean };
const parentOf = (path: string) => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.';
const nameOf = (path: string) => path.slice(path.lastIndexOf('/') + 1);

export function ProjectPicker({call, treeMode, menus}: {call: PanelCall} & {treeMode(): void; menus?: WorkspaceMenus}) {
  const [options, setOptions] = useState<Folder[]>();
  const [root, setRoot] = useState('.');
  const [folder, setFolder] = useState('.');
  const [selected, setSelected] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const pending = useRef<AbortController | null>(null);
  const children = useMemo(() => {
    const byParent = new Map<string, Folder[]>();
    for (const entry of options ?? []) {
      const parent = parentOf(entry.path);
      if (!byParent.has(parent)) byParent.set(parent, []);
      byParent.get(parent)!.push(entry);
    }
    for (const entries of byParent.values()) entries.sort((a,b) => a.path.localeCompare(b.path, 'zh-CN', { numeric:true }));
    return byParent;
  }, [options]);
  const rows = children.get(folder) ?? [];
  useEffect(() => {
    const life = new AbortController();
    const projects = new Map<string,string>();
    let timer: ReturnType<typeof setTimeout>;
    async function open(parent: string) {
      pending.current?.abort();
      const load = new AbortController();
      pending.current = load;
      setOptions(undefined); setRoot(parent); setFolder(parent); setSelected(''); setError('');
      dialog.current?.showModal();
      try {
        const folders = await call<Folder[]>('project-folders', {}, AbortSignal.any([life.signal, load.signal]));
        if (!load.signal.aborted && !life.signal.aborted) setOptions(folders);
      } catch(e) { if (!load.signal.aborted && !life.signal.aborted) setError(errorText(e)); }
    }
    const remove = addSubprojectMenu(menus, projects, path => void open(path));
    async function refresh() {
      try {
        const registered = await call<{id:string;path:string}[]>('project-root', {}, life.signal);
        if (life.signal.aborted) return;
        projects.clear();
        for (const {id,path} of registered) projects.set(id,path);
        const root = registered.find(p => p.path === '.');
        if (root && projects.size > 1 && !localStorage.getItem('sync.tree.' + root.id)) {
          treeMode(); localStorage.setItem('sync.tree.' + root.id,'1');
        }
      } catch { /* Pairing or the workspace registry can still be starting. */ }
      finally { if (!life.signal.aborted) timer = setTimeout(refresh, 2500); }
    }
    void refresh();
    return () => { life.abort(); clearTimeout(timer); remove(); };
  }, [call, treeMode, menus]);
  async function add() {
    if (!selected || busy) return;
    setBusy(true); setError('');
    try { await call('project-add', {path:selected}); treeMode(); dialog.current?.close(); }
    catch(e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  function navigate(path: string) {
    setFolder(path);
    setSelected(path !== root && options?.some(entry => entry.path === path && !entry.registered) ? path : '');
    setError('');
  }
  return <dialog ref={dialog} className="cos-project-picker" aria-label="添加子项目"
    onClose={() => pending.current?.abort()} onCancel={e => { if (busy) e.preventDefault(); }}>
    <style>{pickerStyles}</style>
    <header><h2>添加子项目</h2>
      <button type="button" className="project-icon" aria-label="关闭" disabled={busy} onClick={() => dialog.current?.close()}><CloseIcon/></button>
    </header>
    <div className="project-location">
      {folder !== root && <button type="button" className="project-icon project-back" aria-label="返回上一级" disabled={busy}
        onClick={() => navigate(parentOf(folder))}><ChevronIcon/></button>}
      <span title={folder === '.' ? '网盘' : '网盘 / ' + folder}>网盘{folder !== '.' && ' / ' + folder.split('/').join(' / ')}</span>
    </div>
    <div key={folder} className="project-list" role="group" aria-label="项目文件夹">
      {rows.map(entry => <div key={entry.path} className="project-row" data-selected={selected === entry.path}>
        <label title={nameOf(entry.path)}>
          <input type="radio" name="cos-project-folder" value={entry.path} aria-label={nameOf(entry.path)} checked={selected === entry.path}
            disabled={entry.registered || busy} onChange={() => { setSelected(entry.path); setError(''); }}/>
          <FolderIcon/><span className="project-name">{nameOf(entry.path)}</span>
          {entry.registered && <small>已添加</small>}
          {selected === entry.path && <span aria-hidden="true" className="project-check">✓</span>}
        </label>
        {children.has(entry.path) && <button type="button" className="project-icon" disabled={busy}
          aria-label={'进入 ' + nameOf(entry.path)} onClick={() => navigate(entry.path)}><ChevronIcon/></button>}
      </div>)}
      {!rows.length && !error && <p role="status">{options ? '此目录下没有子文件夹' : '正在读取文件夹…'}</p>}
    </div>
    {error && <p className="project-error" role="alert">{error}</p>}
    <footer>
      <button type="button" disabled={busy} onClick={() => dialog.current?.close()}>取消</button>
      <button type="button" className="project-add" disabled={!selected || busy} onClick={() => void add()}>{busy ? '添加中…' : '添加'}</button>
    </footer>
  </dialog>;
}

const pickerStyles = `
.cos-project-picker {
  --line:var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 14%, transparent));
  --muted:var(--dsw-alias-label-secondary, GrayText);
  --hover:var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 6%, transparent));
  --accent:var(--dsw-alias-state-business-primary, #4076ee);
  box-sizing:border-box; width:min(480px, calc(100% - 24px)); max-height:calc(100dvh - 24px);
  margin:auto; padding:0; overflow:hidden; border:1px solid var(--line); border-radius:16px;
  background:var(--dsw-alias-bg-base, Canvas); color:var(--dsw-alias-label-primary, CanvasText);
  font:14px/1.45 system-ui, sans-serif; box-shadow:0 14px 48px rgb(0 0 0 / .16);
}
.cos-project-picker[open] { display:flex; flex-direction:column; }
.cos-project-picker::backdrop { background:rgb(0 0 0 / .28); }
.cos-project-picker * { box-sizing:border-box; }
.cos-project-picker header, .cos-project-picker footer, .cos-project-picker .project-location { display:flex; align-items:center; flex:none; }
.cos-project-picker header { padding:16px 16px 4px 20px; justify-content:space-between; }
.cos-project-picker h2 { margin:0; font:600 17px/1.4 system-ui,sans-serif; }
.cos-project-picker button { appearance:none; font:inherit; cursor:pointer; color:inherit; background:transparent; border:0; }
.cos-project-picker button:disabled { opacity:.45; cursor:default; }
.cos-project-picker button:focus-visible, .cos-project-picker label:has(input:focus-visible) { outline:2px solid var(--accent); outline-offset:-2px; }
.cos-project-picker .project-icon { width:32px; height:32px; flex:none; display:grid; place-items:center; padding:0; border-radius:7px; color:var(--muted); }
.cos-project-picker button:hover:enabled, .cos-project-picker .project-row:hover { background:var(--hover); }
.cos-project-picker .project-location { gap:4px; min-height:38px; padding:0 20px 9px; border-bottom:1px solid var(--line); color:var(--muted); font-size:13px; }
.cos-project-picker .project-location span, .cos-project-picker .project-name { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.cos-project-picker .project-back { margin-left:-6px; }
.cos-project-picker .project-back svg { transform:rotate(180deg); }
.cos-project-picker .project-list { min-height:0; max-height:50dvh; overflow:auto; overscroll-behavior:contain; padding:8px; }
.cos-project-picker .project-row { display:flex; align-items:center; border-radius:8px; }
.cos-project-picker .project-row[data-selected=true] { background:var(--dsw-alias-interactive-bg-active, var(--hover)); }
.cos-project-picker .project-row label { display:flex; position:relative; min-width:0; flex:1; align-items:center; gap:10px; padding:0 10px; min-height:40px; cursor:pointer; border-radius:8px; }
.cos-project-picker label:has(:disabled) { color:var(--muted); cursor:default; }
.cos-project-picker label input { position:absolute; inline-size:1px; block-size:1px; opacity:0; }
.cos-project-picker .project-row svg { flex:none; color:var(--muted); }
.cos-project-picker .project-name { flex:1; }
.cos-project-picker small { flex:none; color:var(--muted); font-size:12px; }
.cos-project-picker .project-check { color:var(--accent); }
.cos-project-picker .project-list p { margin:24px 12px; text-align:center; color:var(--muted); }
.cos-project-picker .project-error { margin:6px 18px; overflow:auto; overflow-wrap:anywhere; color:var(--dsw-alias-state-error-primary, #b54232); }
.cos-project-picker footer { padding:12px 16px; gap:8px; justify-content:flex-end; border-top:1px solid var(--line); }
.cos-project-picker footer button { min-width:64px; height:34px; border:1px solid var(--line); border-radius:8px; }
.cos-project-picker footer .project-add { background:var(--dsw-alias-label-primary, CanvasText); color:var(--dsw-alias-bg-base, Canvas); border:0; }
.cos-project-picker footer .project-add:hover:enabled { background:var(--dsw-alias-label-primary, CanvasText); opacity:.86; }
`;
