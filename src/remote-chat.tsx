import {LiveQuestion,type SubmitQuestion} from './live-question.js';
import { FilePreview, driveStyles, type DriveLayout, type PreviewEntry } from './drive-browser.js';
import { PANEL_ATTACHMENT_ROUTE } from './routes.js';
import { remotePanelId } from './remote-workspace.js';
import { RemoteUpload, VoiceInput } from './web-input.js';
import React, { memo, useLayoutEffect, useRef, useState } from 'react';
import { DisclosureRow, IconCheckOutlineRegular, IconCopyOutlineRegular, IconSendOutlineRegular, MarkdownText, UserMessageBubble, useClipboardCopy } from '@deepseek-ai/dsh-client-ui-primitives';
import type { RemoteView } from './conversation/mac-control.js';
import { CloseIcon, FileIcon, LaptopIcon, baseStyles } from './ui.js';

const markdownLabels = {
  code: { copyLabel: '复制', copiedLabel: '已复制', toolbarLabels: { codeLabel: '代码', wrapLabel: '自动换行', unwrapLabel: '取消自动换行' } },
  footnotes: '脚注',
};
const Reply = memo(function Reply({text}: {text:string}) {
  return <MarkdownText text={text} labels={markdownLabels}/>;
});
type Row = RemoteView['rows'][number];

const HistoryMessage = memo(function HistoryMessage({text, user}: {text:string; user:boolean}) {
  const {copied, onCopy} = useClipboardCopy(text);
  const label = copied ? '已复制' : '复制';
  return <article className={user ? 'cos-remote-message cos-remote-user' : 'cos-remote-message'}>
    {user ? <UserMessageBubble>{text}</UserMessageBubble> : <Reply text={text}/>}
    <button className="cos-remote-copy" type="button" aria-label={label} title={label} onClick={onCopy}>
      {copied ? <IconCheckOutlineRegular size={14}/> : <IconCopyOutlineRegular size={14}/>}
    </button>
  </article>;
});

function ToolSteps({rows}: {rows:Row[]}) {
  const [open, setOpen] = useState(false);
  return <DisclosureRow title={rows.length === 1 ? '调用工具 · ' + rows[0].text : `调用了 ${rows.length} 个工具`}
    icon={<span aria-hidden="true">›_</span>} expandable open={open} expandOnRowClick onToggle={() => setOpen(v => !v)}>
    <ol className="cos-remote-tools">{rows.map(row => <li key={row.seq}><code>{row.text}</code></li>)}</ol>
  </DisclosureRow>;
}

function messages(rows: Row[], trace: boolean, preview:(row:Row,index:number)=>void) {
  const items: React.ReactNode[] = [];
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (row.role === 'tool') {
      const steps = [row];
      while (rows[i+1]?.role === 'tool') steps.push(rows[++i]);
      if (trace) items.push(<ol className="cos-remote-tools" key={row.seq}>{steps.map(s => <li key={s.seq}><code>{s.text}</code></li>)}</ol>);
      else items.push(<ToolSteps rows={steps} key={row.seq}/>);
    } else if (row.role === 'user') {
      items.push(<div key={row.seq} className="cos-remote-user-group">
        {row.files?.map((name,index) => <button key={index} type="button" className="cos-sent-file"
          aria-label={'预览 ' + name} onClick={() => preview(row,index)}><FileIcon size={17}/><span>{name}</span></button>)}
        {row.text && <HistoryMessage text={row.text} user/>}
      </div>);
    } else if (!trace) items.push(<HistoryMessage key={row.seq} text={row.text} user={false}/>);
  }
  return items;
}

type ChatProps = {
  layout:DriveLayout;
  files:string[]; attach(path:string):void; remove(path:string):void;
  session:string; append(text:string):void; title:string; view?:RemoteView; online:boolean; status:string; error:string; busy:boolean;
  before?:number; setBefore(value?:number):void; draft:string; change(value:string):void;
  answer:SubmitQuestion; send():void; decide(id:string, allow:boolean):void;
};
export function RemoteChat({layout, session, files, attach, remove, append, title, view, online, status, error, busy, before, setBefore, draft, change, send, decide, answer}:ChatProps) {
  const [selected,setSelected] = useState<PreviewEntry>();
  const trigger = useRef<HTMLElement | null>(null);
  function preview(row:Row, index:number) {
    const name = row.files?.[index];
    if (!name) return;
    trigger.current = document.activeElement as HTMLElement;
    const query = new URLSearchParams({session,seq:String(row.seq),index:String(index)});
    setSelected({path:name,size:0,etag:query.toString(),directory:false,attachmentUrl:PANEL_ATTACHMENT_ROUTE + '?' + query});
  }
  const [uploading, setUploading] = useState(false);
  const [trace, setTrace] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const following = useRef(true);
  useLayoutEffect(() => {
    if (!input.current) return;
    input.current.style.height = 'auto';
    input.current.style.height = Math.min(160, input.current.scrollHeight) + 'px';
  }, [draft]);
  const last = view?.rows.at(-1);
  useLayoutEffect(() => {
    if (following.current && list.current && before === undefined) list.current.scrollTop = list.current.scrollHeight;
  }, [last?.seq, view?.draft, view?.approvals.length, before, trace]);

  const connection = status || (online ? '本机在线' : '正在连接本机…');
  return <section className="cos-remote-chat" aria-label="远程控制对话">
    <style>{styles}</style>
    <header className="cos-remote-head">
      <h1 title={title}>{title}</h1>
      <nav aria-label="对话视图">{['对话','轨迹'].map((name,i) =>
        <button type="button" key={name} aria-pressed={trace === Boolean(i)} onClick={() => setTrace(Boolean(i))}>{name}</button>)}</nav>
    </header>
    <div className="cos-remote-scroll" ref={list} onScroll={e => {
      const el = e.currentTarget;
      following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    }}>
      <div className="cos-remote-flow">
        {view?.earlier !== undefined && <button className="cos-remote-page" onClick={() => {
          setBefore(view.earlier); list.current?.scrollTo(0,0);
        }}>查看更早的消息</button>}
        {before !== undefined && <button className="cos-remote-page" onClick={() => { following.current = true; setBefore(); }}>回到最新消息</button>}
        {view && messages(view.rows, trace, preview)}
        {view?.running && before === undefined && <div className="cos-remote-running">
          {!trace && view.draft && <Reply text={view.draft}/>}<span role="status">本机正在执行…</span></div>}
        {view?.questions?.map(card=><LiveQuestion key={card.id} card={card} location="本机" submit={answer}/>)}
        {view?.approvals.map(a => <div className="cos-remote-approval" key={a.id} role="alert">
          <strong>{a.tool}</strong> {a.reason}
          <div><button onClick={() => decide(a.id,false)}>拒绝</button><button onClick={() => decide(a.id,true)}>允许一次</button></div>
        </div>)}
      </div>
    </div>
    <footer className="cos-remote-foot">
      {error && <p role="alert">{error}</p>}
      <form className="cos-remote-composer" onSubmit={e => { e.preventDefault(); if (!uploading) send(); }}>
        {files.length > 0 && <ul className="cos-remote-files" aria-label="待发送附件">
          {files.map(path => {
            const name = path.split('/').at(-1);
            return <li key={path} title={path}><FileIcon size={15}/><span>{name}</span>
              <button type="button" aria-label={'移除 ' + name} onClick={() => remove(path)}><CloseIcon size={12}/></button></li>;
          })}
        </ul>}
        <textarea ref={input} aria-label="发送给本机" placeholder="发消息给本机" rows={1} maxLength={8000} value={draft}
          onChange={e => change(e.target.value)} onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              e.preventDefault(); if (!uploading) send();
            }
          }}/>
        <div className="cos-remote-bar"><RemoteUpload session={session} online={online && !busy} append={attach} onPending={setUploading}/><span role="status"><LaptopIcon size={15}/>{connection}</span>
          <VoiceInput append={append}/>
          <button type="submit" disabled={busy || uploading || (online && !draft.trim() && !files.length)} aria-label="发送消息" title={online ? '发送给本机' : connection}>
            <IconSendOutlineRegular size={18}/></button></div>
      </form>
    </footer>
    {selected && online && <><style>{baseStyles + driveStyles}</style>
      <FilePreview entry={selected} layout={layout} panelId={remotePanelId} close={() => {
        setSelected(undefined); trigger.current?.focus({preventScroll:true});
      }}/></>}
  </section>;
}
const styles = `
.cos-remote-chat { container-type:inline-size; display:flex; flex:1; flex-direction:column; height:100%; min-height:0; min-width:0;
  color:var(--dsw-alias-label-primary); background:var(--dsw-alias-bg-base); font-size:var(--dsh-content-font-size,14px); }
.cos-remote-chat * { box-sizing:border-box; }
.cos-remote-head { flex:none; border-bottom:1px solid var(--dsw-alias-border-l2); padding:0 24px; }
.cos-remote-head h1 { margin:0; padding:14px 0 9px; font:inherit; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.cos-remote-head nav { display:flex; gap:22px; }
.cos-remote-head button,.cos-remote-page { background:none; border:0; color:var(--dsw-alias-label-secondary); font:inherit; cursor:pointer; }
.cos-remote-head button { padding:8px 0; border-bottom:2px solid transparent; }
.cos-remote-head button[aria-pressed=true] { color:var(--dsw-alias-button-info-fill); border-bottom-color:currentColor; }
.cos-remote-scroll { flex:1; min-height:0; overflow:auto; overscroll-behavior:contain; }
.cos-remote-flow,.cos-remote-composer { --dsh-chat-content-width:var(--dsh-chat-user-width,clamp(680px,64cqw,920px)); margin-inline:auto; }
.cos-remote-flow { width:min(calc(100% - 48px),var(--dsh-chat-content-width)); display:flex; flex-direction:column;
  padding-block:20px; gap:14px; min-width:0; overflow-wrap:anywhere; }
.cos-remote-message { min-width:0; display:flex; flex-direction:column; gap:3px; }
.cos-remote-user-group { display:flex; flex-direction:column; gap:5px; align-items:flex-end; }
.cos-remote-user-group .cos-remote-message { width:100%; }
.cos-sent-file { display:inline-flex; align-items:center; gap:8px; max-width:85%; padding:8px 12px; border:1px solid var(--dsw-alias-border-l2); border-radius:10px; background:var(--dsw-alias-bg-base); color:inherit; cursor:pointer; font:inherit; }
.cos-sent-file:hover { background:var(--dsw-alias-bg-hover); }
.cos-sent-file span { overflow-wrap:anywhere; text-align:start; }
.cos-remote-user { align-items:flex-end; }
.cos-remote-copy { align-self:flex-start; display:grid; place-items:center; width:26px; height:24px; border:0; border-radius:6px;
  background:transparent; color:var(--dsw-alias-label-tertiary); cursor:pointer; }
.cos-remote-user .cos-remote-copy { align-self:flex-end; }
.cos-remote-copy:hover { background:var(--dsw-alias-bg-hover); }
@media(hover:hover) { .cos-remote-message:not(:hover):not(:focus-within) .cos-remote-copy { opacity:0; } }
.cos-remote-user > :first-child { max-width:min(82%,calc(var(--dsh-chat-content-width) * .702)); white-space:pre-wrap; }
.cos-remote-tools { margin:2px 0; padding-inline-start:28px; color:var(--dsw-alias-label-secondary); }
.cos-remote-page { align-self:center; }
.cos-remote-approval { border:1px solid var(--dsw-alias-border-l2); border-radius:12px; padding:12px; }
.cos-remote-approval button { font:inherit; margin:8px 8px 0 0; cursor:pointer; }
.cos-remote-running > span { color:var(--dsw-alias-label-secondary); font-size:var(--dsh-content-font-size-secondary,13px); }
.cos-remote-foot { flex:none; padding:4px 12px max(12px,env(safe-area-inset-bottom)); }
.cos-remote-foot > p { text-align:center; margin:0 0 6px; }
.cos-remote-composer { width:min(100%,calc(var(--dsh-chat-content-width) + 32px)); padding:12px 12px 8px;
  --dsw-elevation-stroke-color:var(--dsw-alias-border-l2); border-radius:var(--dsw-radius-panel,18px);
  box-shadow:var(--dsw-elevation-soft); background:var(--dsw-specific-input-major); }
.cos-remote-composer textarea { box-sizing:border-box; width:100%; padding:2px 4px; min-height:40px; max-height:160px; resize:none; display:block;
  border:0; outline:none; color:inherit; background:none; font:inherit; line-height:calc(24px + var(--dsh-content-font-delta,0px)); }
.cos-remote-composer textarea::placeholder { color:var(--dsw-alias-label-tertiary); }
.cos-remote-files { display:flex; flex-wrap:wrap; gap:5px; margin:0 0 5px; padding:0; list-style:none; max-height:110px; overflow:auto; }
.cos-remote-files li { display:inline-flex; align-items:center; gap:6px; max-width:100%; padding:4px 6px; font-size:13px; border-radius:8px; background:var(--dsw-alias-bg-hover); }
.cos-remote-files li span { overflow:hidden; white-space:nowrap; text-overflow:ellipsis; }
.cos-remote-files button { display:grid; place-items:center; padding:4px; background:none; border:0; color:inherit; cursor:pointer; }
.cos-remote-bar,.cos-remote-bar span { display:flex; align-items:center; gap:6px; }
.cos-remote-bar { justify-content:space-between; color:var(--dsw-alias-label-secondary); font-size:var(--dsh-content-font-size-secondary,13px); }
.cos-remote-bar > span { margin-inline-end:auto; }
.cos-remote-bar button[type=submit] { display:grid; flex:none; place-items:center; border:0; border-radius:100%; width:34px; height:34px; cursor:pointer;
  background:var(--dsw-alias-button-info-fill); color:var(--dsw-alias-label-on-color); }
.cos-remote-bar button[type=submit]:disabled { opacity:.4; cursor:default; }
@container (max-width:540px) { .cos-remote-head { padding-inline:16px; } .cos-remote-flow { width:calc(100% - 32px); } .cos-remote-foot { padding-inline:8px; } }
`;
