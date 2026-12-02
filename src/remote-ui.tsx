import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { DriveLayout } from './drive-browser.js';
import { RemoteChat } from './remote-chat.js';
import type { PanelCall } from './panel.js';
import type { RemoteView } from './conversation/mac-control.js';
import type { RemoteNavigation } from './remote-workspace.js';
import { FolderIcon, errorText } from './ui.js';

type Props = { call: PanelCall };
export function MacPermissions({ call }: Props) {
  const [model, setModel] = useState<{enabled: boolean; folders: {path: string; title: string; selected: boolean}[]}>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const reload = async () => setModel(await call('mac-permissions', {}));
  useEffect(() => { void reload().catch(e => setError(errorText(e))); }, [call]);
  async function change(kind: string, key: string, enabled: boolean) {
    const before = model;
    if (model) setModel(kind === 'enabled' ? { ...model, enabled } : { ...model, folders: model.folders.map(f => f.path === key ? {...f, selected:enabled} : f) });
    setBusy(true); setError('');
    try { await call('mac-grant', { kind, key, enabled }); await reload(); }
    catch (e) { setModel(before); setError(errorText(e)); } finally { setBusy(false); }
  }
  return <section className="cos-config cos-mac-access" aria-labelledby="cos-mac-access-title">
    <div className="cos-config-head"><h2 id="cos-mac-access-title">远程控制</h2></div>
    <div className="cos-access-card">
      <label className="cos-access-row cos-access-master">
        <span>允许 Web 远程控制此 Mac</span>
        <input className="cos-access-switch" type="checkbox" role="switch" checked={model?.enabled ?? false}
          disabled={!model || busy} onChange={e => void change('enabled', '', e.target.checked)} />
      </label>
      {model?.enabled && <fieldset disabled={busy}><legend>允许访问的本机工作区</legend>
        {model.folders.map(f => <label key={f.path} className="cos-access-row cos-access-folder" title={f.path}>
          <FolderIcon size={16}/><span>{f.title}</span><input type="checkbox" checked={f.selected}
            onChange={e => void change('folder', f.path, e.target.checked)} /></label>)}
        {!model.folders.length && <p>暂无可授权的本机工作区。</p>}
      </fieldset>}
    </div>
    {model?.enabled && <p className="cos-access-note">只想开放一段对话？可以在该对话的输入栏单独授权。</p>}
    {error && <p role="alert" className="cos-banner">{error}</p>}</section>;
}

const offlineMessage = '本机离线，无法访问。';
type RemoteDraft = {text:string; files:string[]};
const emptyDraft: RemoteDraft = {text:'',files:[]};
export function RemoteMac({ call, navigation, layout }: Props & { navigation: RemoteNavigation; layout:DriveLayout }) {
  const row = useSyncExternalStore(navigation.subscribe, navigation.snapshot);
  const [drafts, setDrafts] = useState<Record<string, RemoteDraft>>({});
  const requests = useRef(new Map<string, {text:string; key:string}>());
  if (!row) return null;
  return <RemoteConversation layout={layout} key={row.id} call={call} session={row.id} title={row.title} draft={drafts[row.id] ?? emptyDraft}
    setDraft={edit => setDrafts(d => ({...d, [row.id]:edit(d[row.id] ?? emptyDraft)}))} requests={requests.current}/>;
}
function RemoteConversation({ call, layout, session, title, draft, setDraft, requests }: Props & {
  layout:DriveLayout; session:string; title:string; draft:RemoteDraft; setDraft(edit:(value:RemoteDraft)=>RemoteDraft):void;
  requests:Map<string,{text:string;key:string}>;
}) {
  const [view, setView] = useState<RemoteView>();
  const [before, setBefore] = useState<number>();
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [rev, refresh] = useState(0);
  const [online, setOnline] = useState(false);
  useEffect(() => {
    const life = new AbortController();
    let task: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const data = await call<RemoteView>('remote-control', { op:'read', session, before }, life.signal);
        if (!life.signal.aborted) setView(data);
        if (!life.signal.aborted) { setOnline(true); setStatus(''); }
      } catch (e) {
        if (!life.signal.aborted) { setStatus(errorText(e)); setOnline(false); setView(undefined); }
      } finally { if (!life.signal.aborted) task = setTimeout(load, before === undefined ? 1000 : 2500); }
    }
    setView(undefined); setOnline(false); setStatus(''); void load();
    return () => { life.abort(); clearTimeout(task); };
  }, [session, before, call, rev]);
  async function send() {
    if (!online) { setError(status || offlineMessage); return; }
    if (busy || (!draft.text.trim() && !draft.files.length)) return;
    const text = draft.files.length
      ? [draft.text.trim() || '请查看上传的文件。', ...draft.files.map(path => path.includes('"') ? path : '@"' + path + '"')].join('\n')
      : draft.text;
    setBusy(true); setError('');
    try {
      let req = requests.get(session);
      if (!req || req.text !== text) {
        const key = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2,'0')).join('');
        req = {text,key}; requests.set(session, req);
      }
      await call('remote-control', { op: 'send', session, ...req });
      setDraft(current => ({
        text:current.text === draft.text ? '' : current.text,
        files:current.files.filter(file => !draft.files.includes(file)),
      }));
      requests.delete(session);
    } catch (e) { setError(errorText(e)); } finally { setBusy(false); }
  }
  async function decide(approval: string, allow: boolean) {
    try { await call('remote-control', {op:'decision', session, approval, allow}); refresh(n=>n+1); }
    catch (e) { setError(errorText(e)); }
  }
  return <RemoteChat layout={layout} session={session} append={text => setDraft(d => ({...d,text:d.text ? d.text + '\n' + text : text}))}
    files={draft.files} attach={file => setDraft(d => ({...d,files:[...d.files,file]}))}
    remove={file => setDraft(d => ({...d,files:d.files.filter(path => path !== file)}))} title={title} view={view} online={online} status={status} error={error} busy={busy}
    before={before} setBefore={setBefore} draft={draft.text} change={text => setDraft(d => ({...d,text}))}
    send={send} decide={decide} answer={async(card,answers)=>{
      await call('remote-control',{op:'answer',session,card,answers});
      refresh(n=>n+1);
    }}/>;
}
