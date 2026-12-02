import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { DriveEntry, DriveListing, PanelCall } from './panel.js';
import { PANEL_FILE_ROUTE, PANEL_UPLOAD_ROUTE } from './routes.js';
import { PdfPreview } from './pdf-preview.js';
import { HtmlPreview } from './html-preview.js';
import { HTML_PREVIEW_LIMIT, OFFICE_PREVIEW_EXTENSIONS, PDF_PREVIEW_LIMIT } from './preview.js';
import { CloseIcon, DownloadIcon, FileIcon, FolderIcon, GridIcon, ImageIcon, ListIcon, NewFolderIcon, PencilIcon, ResizeIcon, SearchIcon,
  TextFileIcon, UploadIcon, errorText } from './ui.js';

export { FolderIcon, errorText };

const textPattern = /\.(txt|md|csv|json)$/i;
const imagePattern = /\.(png|jpg|jpeg|gif|webp)$/i;

export type PreviewEntry = DriveEntry & {attachmentUrl?:string};
function fileUrl(entry: PreviewEntry, preview = false) {
  if (entry.attachmentUrl) return entry.attachmentUrl + (preview ? '&preview=1' : '');
  return PANEL_FILE_ROUTE + '?' + new URLSearchParams({ path: entry.path, etag: entry.etag, ...(preview ? { preview: '1' } : {}) });
}

const fileName = (path: string) => path.split('/').at(-1)!;
const parentOf = (path: string) => path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 1 });
function fileSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${number.format(bytes / 1024)} KB`;
  if (bytes < 1024 ** 3) return `${number.format(bytes / 1024 ** 2)} MB`;
  return `${number.format(bytes / 1024 ** 3)} GB`;
}

const day = new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' });
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' });
const fullDate = new Intl.DateTimeFormat('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric' });
export function when(value: string | number | undefined) {
  if (value === undefined) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  if (date.toDateString() === now.toDateString()) return '今天 ' + clock.format(date);
  return date.getFullYear() === now.getFullYear() ? day.format(date) : fullDate.format(date);
}

function EntryIcon({ entry, size }: { entry: DriveEntry; size?: number }) {
  if (entry.directory) return <FolderIcon size={size} />;
  if (imagePattern.test(entry.path)) return <ImageIcon size={size} />;
  if (textPattern.test(entry.path)) return <TextFileIcon size={size} />;
  return <FileIcon size={size} />;
}

async function fileError(response: Response) {
  const body = await response.json().catch(() => ({}));
  return new Error(typeof body.error === 'string' ? body.error : '文件操作没有完成');
}

function PreviewContent({ entry }: { entry: DriveEntry }) {
  const extension = entry.path.match(/\.[^./]+$/)?.[0].toLowerCase();
  if ((extension === '.pdf' || (extension && OFFICE_PREVIEW_EXTENSIONS.has(extension))) && entry.size <= PDF_PREVIEW_LIMIT) {
    return <PdfPreview url={fileUrl(entry, true)} name={fileName(entry.path)} />;
  }
  if ((extension === '.htm' || extension === '.html') && entry.size <= HTML_PREVIEW_LIMIT) {
    return <HtmlPreview url={fileUrl(entry, true)} name={fileName(entry.path)} />;
  }
  return <BasicPreview entry={entry} />;
}

function BasicPreview({ entry }: { entry: DriveEntry }) {
  const [text, setText] = useState<string>();
  const [image, setImage] = useState<string>();
  const [failure, setFailure] = useState('');
  const textFile = textPattern.test(entry.path);
  const canPreview = (textFile && entry.size <= 1024 ** 2) || (imagePattern.test(entry.path) && entry.size <= 15 * 1024 ** 2);
  useEffect(() => {
    if (!canPreview) return;
    const lifetime = new AbortController();
    let objectUrl: string | undefined;
    (async () => {
      try {
        const response = await fetch(fileUrl(entry, true), { signal: lifetime.signal });
        if (!response.ok) throw await fileError(response);
        if (textFile) {
          const content = await response.text();
          if (!lifetime.signal.aborted) setText(content);
        } else {
          const blob = await response.blob();
          if (!lifetime.signal.aborted) { objectUrl = URL.createObjectURL(blob); setImage(objectUrl); }
        }
      } catch (error) { if (!lifetime.signal.aborted) setFailure(errorText(error)); }
    })();
    return () => { lifetime.abort(); if (objectUrl) URL.revokeObjectURL(objectUrl); };
  }, [entry, canPreview, textFile]);
  return <div className="cos-preview-stage">
    {failure ? <p role="alert">{failure}</p> : text !== undefined ? <pre>{text || '这个文件是空的。'}</pre> :
      image ? <img src={image} alt={fileName(entry.path)} onError={() => setFailure('这张图片无法预览，请下载后打开。')} /> :
        <p className="cos-muted" role="status">{canPreview ? '正在读取…' : '这种文件需要下载后打开。'}</p>}
  </div>;
}

export interface DriveLayout {
  openRightbar(track: boolean, fullscreen: boolean): void;
  closeRightbar(): void;
  panelInfo: { getSnapshot(): { activePanelId: string | null }; subscribe(listener: () => void): () => void };
}

export function FilePreview({ entry, layout, panelId, close }: {
  entry: PreviewEntry; layout: DriveLayout; panelId: string; close(): void;
}) {
  const closeButton = useRef<HTMLButtonElement>(null);
  const column = document.querySelector<HTMLElement>('[data-rightbar-col]');
  // Match the Harness frame's minimum widths for its center and right columns.
  const canDock = () => window.innerWidth >= 768 && column !== null &&
    (column.previousElementSibling?.getBoundingClientRect().width ?? 0) + column.getBoundingClientRect().width >= 700;
  const [dock, setDock] = useState(canDock);
  const [expanded, setExpanded] = useState(false);
  const fullscreen = expanded || !dock;

  useLayoutEffect(() => {
    if (!column) return;
    const observer = new ResizeObserver(() => setDock(canDock()));
    observer.observe(column);
    if (column.previousElementSibling) observer.observe(column.previousElementSibling);
    return () => observer.disconnect();
  }, [column]);

  useLayoutEffect(() => {
    if (!column) return;
    // Release the shared frame as soon as navigation hands it back to Harness.
    const unsubscribe = layout.panelInfo.subscribe(() => {
      if (layout.panelInfo.getSnapshot().activePanelId !== panelId) layout.closeRightbar();
    });
    return () => {
      unsubscribe();
      if (layout.panelInfo.getSnapshot().activePanelId === panelId) layout.closeRightbar();
    };
  }, [column, layout, panelId]);

  useLayoutEffect(() => {
    if (column) layout.openRightbar(dock, fullscreen);
  }, [column, layout, dock, fullscreen]);

  useEffect(() => {
    if (!dock) closeButton.current?.focus();
  }, [dock]);

  useEffect(() => {
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || document.querySelector('dialog[open]')) return;
      event.preventDefault();
      close();
    }
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [close]);

  const resizeLabel = expanded ? '还原预览侧栏' : '全屏预览';
  const pane = <aside className="company-os-panel cos-preview-sidebar" aria-label="文件预览"
    data-fullscreen={fullscreen || undefined}>
    <header className="cos-preview-header">
      <div className="cos-preview-title">
        <EntryIcon entry={entry} />
        <h2 title={fileName(entry.path)}>{fileName(entry.path)}</h2>
      </div>
      <div className="cos-icon-row">
        <a className="cos-button cos-icon" href={fileUrl(entry)} download={fileName(entry.path)} aria-label="下载文件" title="下载文件"><DownloadIcon /></a>
        {dock && <button type="button" className="cos-icon" aria-label={resizeLabel} title={resizeLabel}
          onClick={() => setExpanded(!expanded)}><ResizeIcon inward={expanded} /></button>}
        <button type="button" className="cos-icon" aria-label="关闭预览" title="关闭预览" ref={closeButton} onClick={close}><CloseIcon /></button>
      </div>
    </header>
    <div className="cos-preview-body">
      <p className="cos-muted cos-preview-meta"><span>{entry.attachmentUrl ? '对话附件' : parentOf(entry.path) ? '/' + parentOf(entry.path) : '网盘根目录'}</span>
        {!entry.attachmentUrl && <span>{fileSize(entry.size)}</span>}{entry.modified && <span>{when(entry.modified)}</span>}</p>
      <PreviewContent key={entry.path + ':' + entry.etag} entry={entry} />
    </div>
  </aside>;
  return column ? createPortal(pane, column) : pane;
}

type Edit = { kind: 'folder' } | { kind: 'rename'; entry: DriveEntry };

function NameDialog({ edit, initial, working, failure, submit, close }: {
  edit: Edit; initial: string; working: boolean; failure: string; submit(name: string): void; close(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(initial);
  useEffect(() => { dialog.current?.showModal(); }, []);
  const title = edit.kind === 'folder' ? '新建文件夹' : '重命名';
  return <dialog ref={dialog} className="cos-dialog" aria-labelledby="cos-name-title" onClose={close}
    onCancel={(event) => { if (working) event.preventDefault(); }}>
    <form method="dialog" onSubmit={(event) => { event.preventDefault(); if (name.trim()) submit(name.trim()); }}>
      <div className="cos-dialog-head"><h2 id="cos-name-title">{title}</h2>
        <button type="button" className="cos-icon" aria-label="关闭" disabled={working} onClick={() => dialog.current?.close()}><CloseIcon /></button></div>
      <div className="cos-dialog-body">
        <label className="cos-field"><span>{edit.kind === 'folder' ? '文件夹名称' : '新名称'}</span>
          <input autoFocus required maxLength={255} value={name} disabled={working} onChange={(event) => setName(event.target.value)}
            onFocus={(event) => { const dot = event.target.value.lastIndexOf('.'); if (edit.kind === 'rename' && dot > 0) event.target.setSelectionRange(0, dot); }} /></label>
        {failure && <p role="alert" className="cos-banner cos-inline">{failure}</p>}
        <div className="cos-dialog-actions">
          <button type="button" className="cos-ghost" disabled={working} onClick={() => dialog.current?.close()}>取消</button>
          <button type="submit" className="cos-primary" disabled={working || !name.trim()}>
            {working ? '正在保存…' : edit.kind === 'folder' ? '新建' : '重命名'}</button>
        </div>
      </div>
    </form>
  </dialog>;
}

interface BrowserProps {
  path: string;
  query: string;
  page: number;
  listing?: DriveListing;
  error: string;
  call: PanelCall;
  layout: DriveLayout;
  panelId: string;
  navigate(path: string): void;
  search(text: string): void;
  setPage(page: number): void;
  refresh(): void;
}

export function DriveBrowser({ path, query, page, listing, error, call, layout, panelId, navigate, search, setPage, refresh }: BrowserProps) {
  const [view, setView] = useState<'list' | 'grid'>(() => {
    try { return localStorage.getItem('company-os-drive-view') === 'grid' ? 'grid' : 'list'; } catch { return 'list'; }
  });
  const [searchDraft, setSearchDraft] = useState(query);
  const [selected, setSelected] = useState<DriveEntry>();
  const [edit, setEdit] = useState<Edit>();
  const [working, setWorking] = useState(false);
  const [notice, setNotice] = useState('');
  const [failure, setFailure] = useState('');
  const [editFailure, setEditFailure] = useState('');
  const [dragging, setDragging] = useState(false);
  const uploadField = useRef<HTMLInputElement>(null);
  const previewTrigger = useRef<HTMLButtonElement>(null);
  const uploadInProgress = useRef<AbortController>();
  const crumbs = path === '.' ? [] : path.split('/');
  const canEdit = Boolean(listing?.writable) && !working;

  useEffect(() => { setSearchDraft(query); setSelected(undefined); setEdit(undefined); }, [path, query, page]);
  useEffect(() => () => uploadInProgress.current?.abort(), []);
  useEffect(() => { try { localStorage.setItem('company-os-drive-view', view); } catch { /* Storage can be unavailable. */ } }, [view]);

  async function submitName(name: string) {
    if (!canEdit || !edit) return;
    setWorking(true); setEditFailure(''); setNotice(''); setFailure('');
    try {
      if (edit.kind === 'folder') await call('new-folder', { folder: path, name });
      else {
        await call('rename', { path: edit.entry.path, etag: edit.entry.etag, name });
        setSelected((entry) => entry?.path === edit.entry.path ? undefined : entry);
      }
      setEdit(undefined); refresh();
      setNotice(edit.kind === 'folder' ? `已新建文件夹「${name}」。` : `已重命名为「${name}」。`);
    } catch (cause) { setEditFailure(errorText(cause)); }
    finally { setWorking(false); }
  }

  async function upload(file?: File) {
    if (!file || !canEdit) return;
    const lifetime = new AbortController();
    uploadInProgress.current = lifetime;
    setWorking(true); setFailure(''); setNotice(`正在上传「${file.name}」…`);
    try {
      const params = new URLSearchParams({ folder: path, name: file.name, size: String(file.size), id: crypto.randomUUID() });
      const result = await fetch(PANEL_UPLOAD_ROUTE + '?' + params, { method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' }, body: file, signal: lifetime.signal });
      if (!result.ok) throw await fileError(result);
      setNotice(`已上传「${file.name}」。`);
      refresh();
    } catch (cause) {
      if (!lifetime.signal.aborted) { setNotice(''); setFailure(errorText(cause)); }
    } finally { uploadInProgress.current = undefined; setWorking(false); }
  }

  function open(entry: DriveEntry, trigger: HTMLButtonElement) {
    if (entry.directory) navigate(entry.path);
    else {
      previewTrigger.current = trigger;
      setSelected(entry);
    }
  }

  function closePreview() {
    setSelected(undefined);
    previewTrigger.current?.focus({ preventScroll: true });
  }

  const droppable = canEdit && !query;
  const entries = listing?.entries ?? [];
  return <section className={'cos-drive' + (dragging ? ' cos-dragging' : '')} aria-label="网盘文件"
    onDragOver={(event) => { if (droppable && event.dataTransfer.types.includes('Files')) { event.preventDefault(); setDragging(true); } }}
    onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setDragging(false); }}
    onDrop={(event) => { if (!droppable) return; event.preventDefault(); setDragging(false); void upload(event.dataTransfer.files[0]); }}>
    <div className="cos-toolbar">
      <form className="cos-search" role="search" onSubmit={(event) => { event.preventDefault(); if (!working) search(searchDraft.trim()); }}>
        <SearchIcon />
        <input aria-label="搜索网盘" placeholder="搜索文件名或路径" type="search" maxLength={160} value={searchDraft}
          disabled={working} onChange={(event) => { setSearchDraft(event.target.value); if (!event.target.value && query) search(''); }} />
      </form>
      <div className="cos-segment" role="group" aria-label="显示方式">
        <button type="button" aria-pressed={view === 'list'} aria-label="列表" title="列表" onClick={() => setView('list')}><ListIcon /></button>
        <button type="button" aria-pressed={view === 'grid'} aria-label="网格" title="网格" onClick={() => setView('grid')}><GridIcon /></button>
      </div>
      {listing?.writable && !query && <>
        <button type="button" disabled={!canEdit} onClick={() => { setEditFailure(''); setEdit({ kind: 'folder' }); }}><NewFolderIcon />新建文件夹</button>
        <button type="button" className="cos-primary" disabled={!canEdit} onClick={() => uploadField.current?.click()}><UploadIcon />上传</button>
        <input ref={uploadField} type="file" hidden onChange={(event) => {
          const file = event.target.files?.[0]; event.target.value = ''; void upload(file);
        }} />
      </>}
    </div>

    {!query ? crumbs.length > 0 && <nav className="cos-crumbs" aria-label="当前位置">
      <button type="button" aria-current={!crumbs.length ? 'location' : undefined} disabled={working} onClick={() => navigate('.')}>
        {listing?.spaceName ?? '网盘'}</button>
      {crumbs.map((name, index) => <React.Fragment key={index}><span aria-hidden="true" className="cos-crumb-gap">/</span>
        <button type="button" aria-current={index === crumbs.length - 1 ? 'location' : undefined} disabled={working}
          onClick={() => navigate(crumbs.slice(0, index + 1).join('/'))}>{name}</button></React.Fragment>)}
    </nav> : <div className="cos-crumbs cos-search-summary">
      <span>「{query}」的搜索结果{listing ? `，共 ${listing.total} 项` : ''}</span>
      <button type="button" className="cos-ghost" onClick={() => search('')} disabled={working}>清除搜索</button>
    </div>}

    {failure && <p role="alert" className="cos-banner">{failure}</p>}
    {notice && <p role="status" className="cos-banner">{notice}</p>}
    {error && <p role="alert" className="cos-banner">{error}</p>}
    {!error && !listing && <div className="cos-empty"><p>正在读取网盘…</p></div>}

    {listing && entries.length > 0 && view === 'list' && <div className="cos-table">
      <div className="cos-table-head" aria-hidden="true"><span>名称</span><span>修改时间</span><span>大小</span><span /></div>
      <ul aria-label={query ? '搜索结果' : '当前文件夹'}>{entries.map((entry) => <li className="cos-row" key={entry.path}>
        <button type="button" className="cos-row-main" onClick={(event) => open(entry, event.currentTarget)} disabled={Boolean(entry.directory && working)}
          aria-current={selected?.path === entry.path || undefined}
          aria-label={(entry.directory ? '打开文件夹 ' : '预览 ') + fileName(entry.path)}>
          <span className={'cos-entry-icon' + (entry.directory ? ' cos-folder' : '')}><EntryIcon entry={entry} /></span>
          <span className="cos-entry-name">{fileName(entry.path)}
            {query && <small className="cos-muted">{entry.attachmentUrl ? '对话附件' : parentOf(entry.path) ? '/' + parentOf(entry.path) : '网盘根目录'}</small>}</span>
        </button>
        <span className="cos-muted">{when(entry.modified)}</span>
        <span className="cos-muted">{entry.directory ? '' : fileSize(entry.size)}</span>
        <span className="cos-row-actions">{listing.writable && entry.etag &&
          <button type="button" className="cos-icon" aria-label={'重命名 ' + fileName(entry.path)} title="重命名" disabled={!canEdit}
            onClick={() => { setEditFailure(''); setEdit({ kind: 'rename', entry }); }}><PencilIcon /></button>}</span>
      </li>)}</ul>
    </div>}

    {listing && entries.length > 0 && view === 'grid' && <ul className="cos-grid" aria-label={query ? '搜索结果' : '当前文件夹'}>
      {entries.map((entry) => <li key={entry.path}>
        <button type="button" className="cos-tile" onClick={(event) => open(entry, event.currentTarget)} disabled={Boolean(entry.directory && working)}
          aria-current={selected?.path === entry.path || undefined}>
          <span className={'cos-tile-icon' + (entry.directory ? ' cos-folder' : '')}><EntryIcon entry={entry} size={28} /></span>
          <span className="cos-entry-name">{fileName(entry.path)}</span>
          <span className="cos-muted">{entry.directory ? '文件夹' : fileSize(entry.size)}</span>
        </button>
        {listing.writable && entry.etag && <button type="button" className="cos-icon cos-tile-edit" aria-label={'重命名 ' + fileName(entry.path)} title="重命名"
          disabled={!canEdit} onClick={() => { setEditFailure(''); setEdit({ kind: 'rename', entry }); }}><PencilIcon /></button>}
      </li>)}
    </ul>}

    {listing?.total === 0 && <div className="cos-empty">{query ? <SearchIcon /> : <FolderIcon />}
      <p>{query ? '没有找到匹配的文件。' : listing.writable ? '这个文件夹还是空的。把文件拖到这里，或点「上传」。' : '这个文件夹还是空的。'}</p></div>}

    {listing && (page > 0 || listing.pages > 1) && <nav className="cos-pager" aria-label="分页">
      <button type="button" className="cos-ghost" disabled={page < 1 || working} onClick={() => setPage(page - 1)}>上一页</button>
      <span className="cos-muted">第 {page + 1} 页，共 {Math.max(1, listing.pages)} 页</span>
      <button type="button" className="cos-ghost" disabled={page + 1 >= listing.pages || working} onClick={() => setPage(page + 1)}>下一页</button>
    </nav>}

    {dragging && <div className="cos-drop" aria-hidden="true"><UploadIcon size={22} /><span>松开即可上传到当前文件夹</span></div>}
    {selected && <FilePreview entry={selected} layout={layout} panelId={panelId} close={closePreview} />}
    {edit && <NameDialog key={edit.kind === 'rename' ? edit.entry.path : 'folder'} edit={edit} working={working} failure={editFailure}
      initial={edit.kind === 'rename' ? fileName(edit.entry.path) : ''} submit={(name) => void submitName(name)} close={() => { if (!working) setEdit(undefined); }} />}
  </section>;
}

export const driveStyles = `
.cos-drive { position:relative; container-type:inline-size; }
.cos-toolbar { display:flex; flex-wrap:wrap; align-items:center; gap:8px; margin-bottom:14px; }
.cos-search { position:relative; flex:1 1 220px; display:flex; align-items:center; }
.cos-search > svg { position:absolute; left:11px; color:var(--cos-muted); pointer-events:none; }
.company-os-panel .cos-search input { padding-left:34px; height:36px; background:var(--cos-wash); border-color:transparent; }
.cos-segment { display:inline-flex; padding:2px; border-radius:10px; background:var(--cos-wash); }
.company-os-panel .cos-segment button { height:30px; width:34px; padding:0; border:0; border-radius:8px; color:var(--cos-muted); }
.company-os-panel .cos-segment button[aria-pressed="true"] { background:color-mix(in srgb,currentColor 11%,transparent); color:inherit; }
.cos-crumbs { display:flex; flex-wrap:wrap; align-items:center; gap:2px; min-height:32px; margin-bottom:8px; font-size:13px; }
.company-os-panel .cos-crumbs button { height:28px; padding:0 7px; border:0; color:var(--cos-muted); font-weight:400; overflow-wrap:anywhere; }
.company-os-panel .cos-crumbs button[aria-current="location"] { color:inherit; font-weight:600; }
.cos-crumb-gap { color:var(--cos-line-strong); }
.cos-search-summary { justify-content:space-between; color:var(--cos-muted); }
.cos-table ul { list-style:none; margin:0; padding:0; }
.cos-table-head, .cos-row { display:grid; grid-template-columns:minmax(0,1fr) 116px 84px 40px; align-items:center; }
.cos-table-head { margin-bottom:4px; padding:0 0 8px; font-size:12px; color:var(--cos-muted); border-bottom:1px solid var(--cos-line); }
.cos-table-head span { padding:0 10px; }
.cos-row { border-radius:10px; }
.cos-row:hover { background:var(--cos-wash); }
.cos-row > span { padding:0 10px; }
.company-os-panel .cos-row-main { justify-content:flex-start; height:auto; min-height:46px; gap:11px; padding:6px 10px; border:0; border-radius:10px;
  text-align:left; white-space:normal; }
.company-os-panel .cos-row-main:hover:not(:disabled) { background:transparent; }
.cos-row:has(.cos-row-main[aria-current="true"]), .company-os-panel .cos-tile[aria-current="true"] { background:var(--cos-hover); }
.cos-entry-icon, .cos-tile-icon { display:inline-flex; color:var(--cos-muted); flex-shrink:0; }
.cos-folder { color:var(--cos-accent); }
.cos-entry-name { min-width:0; overflow-wrap:anywhere; }
.cos-entry-name small { display:block; font-size:12px; }
.cos-row-actions { display:flex; justify-content:flex-end; padding:0 2px !important; }
.cos-row-actions .cos-icon { opacity:0; }
.cos-row:hover .cos-row-actions .cos-icon, .cos-row-actions .cos-icon:focus-visible { opacity:1; }
@media (hover:none) { .cos-row-actions .cos-icon { opacity:1; } }
.cos-grid { list-style:none; margin:0; padding:0; display:grid; grid-template-columns:repeat(auto-fill,minmax(150px,1fr)); gap:10px; }
.cos-grid li { position:relative; }
.company-os-panel .cos-tile { width:100%; height:100%; justify-content:flex-start; flex-direction:column; align-items:flex-start; gap:4px; padding:14px; text-align:left;
  white-space:normal; border-radius:12px; border-color:var(--cos-line); }
.company-os-panel .cos-tile .cos-tile-icon { margin-bottom:10px; }
.company-os-panel .cos-tile .cos-entry-name { display:-webkit-box; -webkit-line-clamp:2; -webkit-box-orient:vertical; overflow:hidden; font-weight:500; }
.company-os-panel .cos-tile-edit { position:absolute; top:6px; right:6px; opacity:0; }
.cos-grid li:hover .cos-tile-edit, .cos-tile-edit:focus-visible { opacity:1; }
@media (hover:none) { .company-os-panel .cos-tile-edit { opacity:1; } }
.cos-pager { display:flex; align-items:center; justify-content:center; gap:12px; margin-top:16px; }
.cos-drop { position:absolute; inset:-6px; display:flex; flex-direction:column; align-items:center; justify-content:center; gap:8px; pointer-events:none;
  border:1.5px dashed var(--cos-accent); border-radius:14px; background:color-mix(in srgb,var(--cos-accent) 7%,Canvas); color:var(--cos-accent); font-weight:500; }
.company-os-panel.cos-preview-sidebar { display:flex; flex-direction:column; min-width:0; height:100%; overflow:hidden; padding:0;
  background:var(--dsw-alias-bg-base,Canvas); border-inline-start:1px solid var(--dsw-alias-border-l3,var(--cos-line)); }
[data-rightbar-col] > .cos-preview-sidebar { position:absolute; inset:0 0 0 auto; width:100%; z-index:10; }
[data-rightbar-col] > .cos-preview-sidebar[data-fullscreen] { width:100vw; z-index:40; }
.cos-preview-header { flex:none; min-width:0; display:flex; align-items:center; justify-content:space-between; gap:8px;
  min-height:44px; padding:4px 10px 4px 13px; border-bottom:1px solid var(--dsw-alias-border-l3,var(--cos-line)); }
[data-platform="darwin"]:not([data-fullscreen]) .cos-preview-sidebar[data-fullscreen] .cos-preview-header { padding-inline-start:88px; }
.cos-preview-title { display:flex; align-items:center; gap:8px; min-width:0; }
.cos-preview-title > svg { flex:none; color:var(--cos-muted); }
.company-os-panel .cos-preview-title h2 { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:13px; font-weight:500; }
.company-os-panel .cos-preview-header .cos-icon { width:28px; height:28px; border-radius:6px; }
.cos-preview-body { min-height:0; flex:1; overflow:auto; padding:12px 14px 24px; }
.cos-preview-meta { display:flex; flex-wrap:wrap; gap:3px 12px; margin:0 0 10px; font-size:12px; overflow-wrap:anywhere; }
.cos-preview-stage pre { margin:0; font-size:13px; line-height:1.6; white-space:pre-wrap; overflow-wrap:anywhere; }
.cos-preview-stage img { display:block; max-width:100%; max-height:calc(100dvh - 130px); margin:0 auto; object-fit:contain; }
.cos-preview-stage > p { margin:0; padding:24px 0; }
.cos-preview-body:has(.cos-pdf) { scrollbar-gutter:stable; }
.cos-pdf { min-width:0; }
.cos-pdf canvas:not([hidden]) { display:block; max-width:100%; height:auto; margin:0 auto; box-shadow:0 1px 5px #0002; }
.cos-pdf-pages { display:flex; flex-wrap:wrap; justify-content:center; align-items:center; gap:10px; margin:0 0 10px; font-size:12px; }
.cos-preview-html { display:block; width:100%; height:calc(100dvh - 125px); min-height:280px; border:1px solid var(--cos-line); border-radius:8px; background:white; color:black; }
.cos-field { display:grid; gap:6px; font-size:13px; }
.cos-field > span { color:var(--cos-muted); }
.cos-inline { margin:12px 0 0; }
@container (max-width:510px) {
  .cos-table-head, .cos-row { grid-template-columns:minmax(0,1fr) 72px 40px; }
  .cos-table-head span:nth-child(2), .cos-row > :nth-child(2) { display:none; }
}
@media (max-width:640px) {
  .company-os-panel .cos-toolbar > button:not(.cos-primary) { width:36px; padding:0; font-size:0; gap:0; }
}
`;
