import type { Capabilities } from './capabilities.js';
import React, { useEffect, useId, useRef, useState } from 'react';
import type { ConversationView, PanelCall } from './panel.js';
import type { Mode, Side } from './conversation/protocol.js';
import { CloseIcon, CloudIcon, LaptopIcon, baseStyles, errorText } from './ui.js';
import { MAC_OFFLINE, MAC_REVERIFY } from './routes.js';
import { verifyMacNow } from './web-verify.js';
import { SharedFileIntake } from './web-input.js';
import { markMacOffline } from './mac-send.js';
import { LiveTurn } from './live-turn.js';

export interface ConversationControlProps {
  sessionId: string;
  features: Capabilities['features'];
  call: PanelCall;
  openSession(id: string): void;
  appendToDraft?(session:string,text:string):void;
}

const NAME: Record<Side, string> = { local: '本机', cloud: '云端' };
const MODE: Record<Mode, { label: string; detail: string }> = {
  local: { label: '本机', detail: '在 Mac 上执行。Mac 在线时，网页也能发消息。' },
  cloud: { label: '云端', detail: '在云端执行，Mac 可以关机。' },
  hybrid: { label: '云+端', detail: '在哪端发消息就在哪端执行，断线后可由另一端接力。' },
};
const MODES = Object.keys(MODE) as Mode[];

function ModeIcon({ mode }: { mode: Mode }) {
  if (mode === 'local') return <LaptopIcon size={14} />;
  if (mode === 'cloud') return <CloudIcon size={14} />;
  return <span className="cos-pair"><LaptopIcon size={13} /><CloudIcon size={13} /></span>;
}

export function ConversationControl(props: ConversationControlProps) {
  return <ConversationLocation key={props.sessionId} {...props} />;
}

function ConversationLocation({ sessionId, call, openSession, appendToDraft, features }: ConversationControlProps) {
  const [view, setView] = useState<ConversationView | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');
  const [branchMode, setBranchMode] = useState<Mode>(features.cloudInstance ? 'cloud' : 'local');
  const [prompt, setPrompt] = useState('');
  const [revision, refresh] = useState(0);
  const id = useId();
  const dialog = useRef<HTMLDialogElement>(null);
  const approvalsPanel = useRef<HTMLDivElement>(null);
  const pendingApprovals = Boolean(view?.approvals?.length);
  const busyOther = Boolean(view?.running && view.running !== view.role);

  useEffect(() => {
    const panel = approvalsPanel.current;
    if (pendingApprovals && panel?.showPopover && !panel.matches(':popover-open')) panel.showPopover();
  }, [pendingApprovals]);

  useEffect(() => {
    const active = new AbortController();
    let pending = false;
    async function update() {
      if (pending) return;
      pending = true;
      try {
        const detail = await call<ConversationView | null>('conversation', { id: sessionId }, active.signal);
        if (!active.signal.aborted) setView(detail);
      } catch { /* The panel refreshes as soon as its backend is ready. */ }
      finally { pending = false; }
    }
    void update();
    // Poll quickly while the other side is working or something was just sent, slowly otherwise.
    const quick = expanded || busyOther || Boolean(view?.notice) || Boolean(view?.approvals?.length);
    const timer = setInterval(() => void update(), quick ? 500 : 1_500);
    return () => { active.abort(); clearInterval(timer); };
  }, [call, expanded, revision, sessionId, busyOther, view?.notice, view?.approvals?.length]);

  const [permissionError,setPermissionError] = useState('');
  const [syncRetry,retrySync] = useState(0);
  const [modelError,setModelError] = useState('');
  const pendingModel=view?.modelPending;
  useEffect(()=>{
    setModelError('');
    if (!pendingModel || view?.running || !view?.otherOnline) return;
    const life=new AbortController();
    void call('sync-model',{id:sessionId},life.signal,'background').catch(e=>{if (!life.signal.aborted) setModelError(errorText(e));});
    return ()=>life.abort();
  },[sessionId,pendingModel,view?.running,view?.otherOnline,call,syncRetry]);
  const pendingPermission = view?.permissionPending;
  const canSyncPermission = !!pendingPermission && !view?.running && (view?.role === 'local' || view?.otherOnline === true);
  useEffect(() => {
    setPermissionError('');
    if (!canSyncPermission) return;
    const life = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function sync() {
      try {
        await call('sync-permission',{id:sessionId},life.signal,'background');
        if (!life.signal.aborted) setPermissionError('');
      } catch (error) {
        if (life.signal.aborted) return;
        const message = errorText(error);
        setPermissionError(message === '这段对话未开放远程控制'
          ? '请更新本机插件并重启 Harness，再重试权限同步' : message);
        // Presence can recover before the desktop starts polling for control requests.
        if (message === MAC_OFFLINE) timer = setTimeout(sync, 3000);
      }
    }
    void sync();
    return () => { life.abort(); clearTimeout(timer); };
  },[sessionId,pendingPermission,canSyncPermission,syncRetry,call]);

  const anchor = useRef<HTMLDivElement>(null);
  const offline = view?.role === 'cloud' && view.mode === 'local' && !view.otherOnline;
  const [offlineHint, setOfflineHint] = useState(false);
  useEffect(() => {
    setOfflineHint(false);
    if (offline && anchor.current) return markMacOffline(anchor.current, () => setOfflineHint(true));
  }, [offline]);
  const localProtection = view && <>
    {view.webActive && <span className="cos-seat-note">Web 操作中 <button type="button" className="cos-seat" disabled={busy}
      onClick={() => void run('mac-disconnect',{id:sessionId})}>立即断开</button></span>}
    {view.webBlocked && <button type="button" className="cos-seat" disabled={busy}
      onClick={() => void run('mac-reconnect',{id:sessionId})}>重新允许 Web</button>}
    {features.remoteControl && view.waitingForMac && <span className="cos-seat-note">接力等待确认 <button type="button" className="cos-seat" disabled={busy}
      onClick={() => {
        if (view.role !== 'cloud') void run('mac-continue',{id:sessionId});
        else void verifyMacNow().catch(error => setFailure(errorText(error)));
      }}>{view.role === 'cloud' ? '验证后继续' : '在本机继续'}</button></span>}
  </>;
  if (!view) return null;
  if (view.privateMac) return view.enabled ? <div className="cos-execution"><style>{styles}</style>{localProtection}
    {view.folderGranted ? <span className="cos-seat cos-private-grant" title="此工作区已在网盘设置中开放远控">远控已开</span> :
    <button type="button" className="cos-seat cos-private-grant" title={view.selected ? '关闭此对话的单独远控授权' : '允许 Web 远控此对话'} aria-pressed={view.selected} disabled={busy} onClick={async () => {
      await run('mac-grant', {kind:'session', key:sessionId, enabled:!view.selected});
    }}>{view.selected ? '远控已开' : '开启远控'}</button>}{failure && <span role="alert">{failure}</span>}</div> : null;
  const modes = MODES.filter(mode => mode === 'local' ? view.role === 'local' || features.remoteControl :
    features.cloudInstance && (mode === 'cloud' || features.remoteControl));
  const other: Side = view.role === 'local' ? 'cloud' : 'local';

  async function run<T>(action: string, payload: object): Promise<T | undefined> {
    setBusy(true); setFailure('');
    try { return await call<T>(action, payload); }
    catch (error) { setFailure(errorText(error)); return undefined; }
    finally { setBusy(false); refresh((value) => value + 1); }
  }

  async function choose(mode: Mode) {
    if (await run('set-mode', { id: sessionId, mode }) !== undefined) dialog.current?.close();
  }

  async function branch() {
    const result = await run<{ sessionId: string }>('branch', { id: sessionId, mode: branchMode, ...(prompt.trim() ? { prompt: prompt.trim() } : {}) });
    if (result?.sessionId) { setPrompt(''); dialog.current?.close(); openSession(result.sessionId); }
  }

  const needsVerification = pendingModel && modelError === MAC_REVERIFY || pendingPermission && permissionError === MAC_REVERIFY;
  const confirmSync = async () => {
    try {
      await verifyMacNow();
      retrySync(n => n + 1);
    } catch { /* The pending setting stays visible and can be retried explicitly. */ }
  };
  const progress = view.progress;
  const activity = busyOther
    ? `${NAME[other]}正在执行${progress?.tool ? `：调用 ${progress.tool}` : progress?.text ? `：${progress.text.replace(/\s+/g, ' ').slice(-60)}` : '…'}`
    : view.running && view.mode === 'hybrid' ? `本轮正在${NAME[view.running]}执行` : '';
  const localInput = view.role === 'cloud' && view.mode === 'local' && Boolean(appendToDraft);
  const inputError = localInput && view.notice?.tone === 'bad' ? view.notice.text : undefined;
  const note = activity || (!inputError && view.notice?.text);

  return <div className="cos-execution" ref={anchor}>
    {view.role === 'cloud' && view.mode === 'local' && appendToDraft &&
      <SharedFileIntake session={sessionId} online={!offline} offlineHint={offlineHint} failure={inputError} append={appendToDraft}/>}
    <style>{baseStyles + styles}</style>{localProtection}
    {needsVerification && <span className="cos-seat-note" role="status">本机设置待同步 <button type="button" className="cos-seat" onClick={() => void confirmSync()}>验证并同步</button></span>}
    {pendingModel && modelError && modelError !== MAC_REVERIFY && <span className="cos-seat-note" role="status">{modelError}</span>}
    {pendingPermission && permissionError !== MAC_REVERIFY && <span className="cos-seat-note" role="status">{permissionError || (!view.otherOnline ? '权限模式待对端上线同步' : '权限模式待同步')}
      {permissionError && <button type="button" className="cos-seat" onClick={() => retrySync(n => n+1)}>重试</button>}</span>}
    {busyOther && (view.progress?.activity || !view.progress) &&
      <LiveTurn side={other} progress={view.progress} hasLivePrompt={view.hasLivePrompt}
        submitQuestion={other === 'local' && features.remoteControl ? async (card,answers) => {
          await call('answer-question',{id:sessionId,card,answers});
        } : undefined} />}
    {pendingApprovals && <div className="cos-approval" ref={approvalsPanel} popover="manual">
      {view.approvals?.map((approval) => <div className="cos-approval-item" key={approval.id} role="alert">
        <span>{NAME[approval.side]}请求审批：{approval.toolName}{approval.reason ? `（${approval.reason.slice(0, 80)}）` : ''}</span>
        <button type="button" disabled={busy} onClick={() => void run('decide-approval', { id: approval.id, outcome: 'rejected' })}>拒绝</button>
        <button type="button" className="cos-primary" disabled={busy} onClick={() => void run('decide-approval', { id: approval.id, outcome: 'allowed-once' })}>允许一次</button>
      </div>)}
    </div>}
    {note && <span className="cos-seat-note" role="status" title={note} data-tone={activity ? undefined : view.notice?.tone}>{note}</span>}
    <button type="button" className="cos-seat" aria-label={'执行位置：' + MODE[view.mode].label} aria-haspopup="dialog"
      onClick={() => { setFailure(''); setExpanded(true); dialog.current?.showModal(); }}>
      <ModeIcon mode={view.mode} />{MODE[view.mode].label}
      {busyOther && <span className="cos-seat-dot" aria-hidden="true" />}
    </button>
    <dialog ref={dialog} className="cos-dialog cos-location-dialog" aria-labelledby={`${id}-title`}
      onCancel={(event) => { if (busy) event.preventDefault(); }} onClose={() => setExpanded(false)}>
      <div className="cos-dialog-head"><h2 id={`${id}-title`}>执行位置</h2>
        <button type="button" className="cos-icon" aria-label="关闭" onClick={() => dialog.current?.close()} disabled={busy}><CloseIcon /></button></div>
      <div className="cos-dialog-body">
        <div className="cos-modes" role="radiogroup" aria-label="执行位置">
          {modes.map((mode) => <button key={mode} type="button" role="radio" aria-checked={view.mode === mode}
            aria-label={MODE[mode].label} aria-describedby={`${id}-${mode}`}
            className="cos-mode" data-selected={view.mode === mode || undefined} disabled={busy} onClick={() => void choose(mode)}>
            <span className="cos-mode-icon"><ModeIcon mode={mode} /></span>
            <span className="cos-mode-copy">
              <span className="cos-mode-title">{MODE[mode].label}</span>
              <span className="cos-mode-detail" id={`${id}-${mode}`}>{MODE[mode].detail}</span>
            </span>
            <span className="cos-mode-indicator" aria-hidden="true" />
          </button>)}
        </div>
        <div className="cos-location-status cos-muted" role="status">
          <span><span className="cos-dot" data-tone={view.otherOnline ? 'good' : undefined} />{NAME[other]}{view.otherOnline ? '在线' : '离线'}</span>
          {busyOther && <span>切换后，当前步骤完成时移交。</span>}
        </div>
        {!view.blank && <details className="cos-branch">
          <summary>从这里新开分支</summary>
          <div className="cos-branch-body">
            <div className="cos-branch-modes" role="radiogroup" aria-label="分支的执行位置">
              {modes.map((mode) => <label key={mode}>
                <input type="radio" name={`${id}-branch-mode`} checked={branchMode === mode} onChange={() => setBranchMode(mode)} disabled={busy} />{MODE[mode].label}
              </label>)}
            </div>
            <label className="cos-field" htmlFor={`${id}-branch-prompt`}><span>第一个问题（可留空）</span></label>
            <textarea id={`${id}-branch-prompt`} rows={3} value={prompt} maxLength={8_000} disabled={busy} onChange={(event) => setPrompt(event.target.value)} />
            <div className="cos-dialog-actions"><button type="button" className="cos-primary" disabled={busy} onClick={() => void branch()}>{busy ? '正在新开…' : '新开分支'}</button></div>
          </div>
        </details>}
        {failure && <p role="alert" className="cos-banner cos-inline">{failure}</p>}
      </div>
    </dialog>
  </div>;
}

const styles = `
[data-mac-send-hidden] { display:none !important; }
.cos-file-status { display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin:6px 12px 0; font-size:12px; white-space:pre-line; overflow-wrap:anywhere; }
.cos-presence { display:inline-flex; align-items:center; gap:5px; font:inherit; color:var(--dsw-alias-label-secondary,currentColor); }
.cos-presence::before { content:''; width:6px; height:6px; border-radius:50%; background:#93979d; }
.cos-presence[data-online=true]::before { background:#418557; }
.cos-execution { display:inline-flex; align-items:center; gap:6px; position:relative; }
.cos-seat { display:inline-flex; align-items:center; gap:5px; height:28px; padding:0 9px; border:0; border-radius:8px; background:transparent;
  color:inherit; font:inherit; font-size:12px; white-space:nowrap; cursor:pointer; opacity:.8; }
.cos-seat.cos-private-grant { appearance:none; font-size:var(--dsh-content-font-size-secondary,13px); color:var(--dsw-alias-label-secondary,currentColor); padding:0 5px; }
.cos-seat:hover { opacity:1; background:color-mix(in srgb,currentColor 8%,transparent); }
.cos-seat:focus-visible { outline:2px solid #c96442; outline-offset:1px; }
.cos-pair { display:inline-flex; gap:1px; }
.cos-seat-dot { width:6px; height:6px; border-radius:50%; background:#b7791f; }
.cos-seat-note { font-size:12px; opacity:.75; white-space:nowrap; max-width:280px; overflow:hidden; text-overflow:ellipsis; }
.cos-seat-note[data-tone="bad"] { color:#c2410c; opacity:1; }
.cos-approval { position:fixed; inset:auto 16px max(90px,env(safe-area-inset-bottom)) auto; width:max-content;
  max-width:min(480px,calc(100vw - 32px)); max-height:45dvh; overflow:auto; margin:0; padding:8px 10px; border:0; border-radius:10px;
  color:inherit; background:var(--cos-surface,Canvas); box-shadow:0 4px 18px rgba(0,0,0,.14); font-size:12px; z-index:5; }
.cos-approval:popover-open { display:grid; gap:8px; }
.cos-approval-item { display:flex; align-items:center; gap:8px; }
.cos-approval-item span { min-width:0; overflow-wrap:anywhere; }
.cos-approval button { height:26px; padding:0 10px; border-radius:7px; border:1px solid var(--cos-line,#ddd); background:transparent; font:inherit; cursor:pointer; }
.cos-approval .cos-primary { background:#c96442; border-color:#c96442; color:#fff; }
@media (max-width: 540px) {
  /* The native trailing group also owns the model selector and the send button.
     Keep it inside the composer and let plugin controls wrap in the remaining space. */
  [data-composer-card] > div > div:has(.cos-execution) { max-width:100%; }
  .cos-execution { flex-wrap:wrap; min-width:0; max-width:100%; justify-content:flex-end; row-gap:2px; }
  .cos-execution > .cos-seat-note { max-width:100%; white-space:normal; overflow-wrap:anywhere; }
  .cos-approval { inset:auto 12px max(112px,env(safe-area-inset-bottom)) 12px; width:auto; max-width:none; }
  .cos-approval-item { flex-wrap:wrap; }
  .cos-approval-item span { flex-basis:100%; }
}
.cos-location-dialog { max-height:calc(100dvh - 24px); overflow-y:auto; }
.cos-modes { display:grid; grid-template-columns:minmax(0,1fr); gap:8px; }
.cos-dialog .cos-mode { display:grid; grid-template-columns:26px minmax(0,1fr) 16px; align-items:start;
  width:100%; min-width:0; height:auto; gap:9px; padding:11px 12px; border:1px solid var(--cos-line);
  border-radius:10px; text-align:left; white-space:normal; line-height:1.35; }
.cos-dialog .cos-mode[data-selected] { border-color:var(--cos-accent); background:color-mix(in srgb,var(--cos-accent) 8%,transparent); }
.cos-mode-icon { display:grid; place-items:center; min-height:18px; color:var(--cos-muted); }
.cos-mode-copy { display:grid; min-width:0; gap:4px; }
.cos-mode-title { font-size:13px; font-weight:600; }
.cos-mode-detail { color:var(--cos-muted); font-size:12px; line-height:1.45; overflow-wrap:anywhere; }
.cos-mode-indicator { box-sizing:border-box; width:15px; height:15px; margin-top:1px; border-radius:50%; border:1px solid var(--cos-line-strong); }
.cos-mode[data-selected] .cos-mode-indicator { border:4px solid var(--cos-accent); }
.cos-location-status { display:flex; flex-wrap:wrap; align-items:center; gap:4px 10px; margin-top:12px; font-size:12px; }
.cos-branch { margin-top:12px; padding-top:12px; border-top:1px solid var(--cos-line); }
.cos-branch summary { cursor:pointer; font-size:13px; font-weight:500; }
.cos-branch-body { margin-top:12px; }
.cos-branch-modes { display:flex; flex-wrap:wrap; gap:8px 16px; font-size:13px; margin:0 0 12px; }
.cos-branch-modes label { display:inline-flex; align-items:center; gap:5px; cursor:pointer; }
.cos-location-dialog .cos-branch-modes input { width:auto; margin:0; padding:0; accent-color:var(--cos-accent); }
.cos-dialog .cos-field { display:grid; gap:6px; font-size:13px; margin-bottom:6px; }
.cos-dialog .cos-field > span { color:var(--cos-muted); }
.cos-dialog textarea { resize:vertical; min-height:64px; }
.cos-dialog .cos-inline { margin:12px 0 0; }
`;
