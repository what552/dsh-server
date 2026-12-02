import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { MAC_OFFLINE, PANEL_ASR_ROUTE, PANEL_REMOTE_UPLOAD_ROUTE, REMOTE_INPUT_LIMIT } from './routes.js';
import { withMacVerification } from './web-verify.js';
import { errorText } from './ui.js';

async function postFile<T>(url: string, body: Blob, type:string, signal:AbortSignal):Promise<T> {
  const response = await withMacVerification(() => fetch(url,{method:'POST',body,headers:{'Content-Type':type},signal}),signal);
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || '请求失败，请重试');
  return result;
}

const styles = `
.cos-web-input { position:relative; display:inline-flex; align-items:center; flex:none; }
.cos-web-input .cos-input-action { border:0; background:transparent; box-shadow:none; color:var(--dsw-alias-label-secondary,currentColor);
  border-radius:8px; display:grid; place-items:center; padding:0; width:30px; height:30px; cursor:pointer; font:inherit; }
.cos-web-input .cos-input-action:hover { background:color-mix(in srgb,currentColor 7%,transparent); }
.cos-web-input .cos-input-action:focus-visible { outline:2px solid currentColor; }
.cos-web-input .cos-input-action:disabled { cursor:default; opacity:.5; }
.cos-web-input .cos-input-action[aria-pressed=true] { color:#c0443a; }
.cos-input-notice { position:absolute; bottom:calc(100% + 6px); inset-inline-start:0; z-index:4; width:max-content; max-width:min(220px,65vw);
  background:var(--dsw-alias-bg-base,Canvas); color:var(--dsw-alias-label-primary,CanvasText); box-shadow:var(--dsw-elevation-soft,0 2px 8px #0002);
  padding:6px 10px; border-radius:8px; font:inherit; font-size:12px; white-space:normal; overflow-wrap:anywhere; }
`;

export function VoiceInput({append}: {append:(text:string)=>void}) {
  const [phase, setPhase] = useState<'idle'|'asking'|'recording'|'processing'>('idle');
  const [notice,setNotice] = useState('');
  const life = useRef<AbortController>();
  const recorder = useRef<MediaRecorder>();
  const release = useRef<() => void>();
  useEffect(() => () => { life.current?.abort(); release.current?.(); }, []);
  async function toggle() {
    if (recorder.current?.state === 'recording') { recorder.current.stop(); return; }
    if (life.current && !life.current.signal.aborted) return;
    const controller = new AbortController();
    life.current = controller;
    const {signal} = controller;
    setNotice(''); setPhase('asking');
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('请用 HTTPS 或本机 localhost 打开网页以使用麦克风');
      if (!window.MediaRecorder) throw new Error('当前浏览器不支持录音');
      const stream = await navigator.mediaDevices.getUserMedia({audio:true});
      let timer:ReturnType<typeof setTimeout>;
      const close = () => { clearTimeout(timer); for (const track of stream.getTracks()) track.stop(); };
      release.current = close;
      if (signal.aborted) { close(); return; }
      const type = ['audio/webm;codecs=opus','audio/mp4','audio/ogg;codecs=opus'].find(t => MediaRecorder.isTypeSupported(t));
      if (!type) throw new Error('当前浏览器没有可用的录音格式');
      const audio = new MediaRecorder(stream,{mimeType:type,audioBitsPerSecond:64000});
      recorder.current = audio;
      const recorded = new Promise<Blob>((resolve,reject) => {
        const chunks:Blob[] = [];
        audio.ondataavailable = event => { if (event.data.size) chunks.push(event.data); };
        audio.onerror = () => reject(new Error('录音中断，请重试'));
        audio.onstop = () => resolve(new Blob(chunks,{type}));
        audio.start(1000);
        timer = setTimeout(() => { if (audio.state === 'recording') audio.stop(); }, 299000);
      });
      setPhase('recording');
      const blob = await recorded;
      close();
      if (signal.aborted) return;
      if (!blob.size || blob.size > REMOTE_INPUT_LIMIT) throw new Error('录音为空或超过 8 MiB，请重新录制');
      setPhase('processing');
      const {text} = await postFile<{text:string}>(PANEL_ASR_ROUTE,blob,type.split(';')[0],signal);
      if (!signal.aborted) append(text);
    } catch (e) {
      if (!signal.aborted) setNotice(e instanceof DOMException && e.name === 'NotAllowedError' ? '请允许网页使用麦克风' : errorText(e));
    } finally {
      release.current?.(); recorder.current = undefined; controller.abort();
      if (life.current === controller) { life.current = undefined; setPhase('idle'); }
    }
  }
  const label = phase === 'recording' ? '结束录音并转写' : '语音输入';
  return <div className="cos-web-input"><style>{styles}</style>
    <button className="cos-input-action" type="button" aria-label={label} title={label}
      aria-pressed={phase === 'recording'} disabled={phase === 'asking' || phase === 'processing'} onClick={() => void toggle()}>
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
        {phase === 'recording' ? <rect x="6" y="6" width="12" height="12" rx="3" fill="currentColor"/> :
          <><rect x="9" y="2" width="6" height="13" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v4"/></>}
      </svg></button>
    {(notice || phase !== 'idle') && <small className="cos-input-notice" role="status">{notice || (phase === 'processing' ? '正在转写…' : phase === 'asking' ? '等待麦克风…' : '录音中，点击结束')}</small>}
  </div>;
}

async function uploadFile(session:string,file:File,shared:boolean,signal:AbortSignal) {
  if (file.size > REMOTE_INPUT_LIMIT) throw new Error('单个文件最大为 8 MiB');
  const url = PANEL_REMOTE_UPLOAD_ROUTE + '?' + new URLSearchParams({session,name:file.name,...(shared ? {shared:'1'} : {})});
  return (await postFile<{path:string}>(url,file,'application/octet-stream',signal)).path;
}

const uploading = new Set<string>();
export const isUploading = (session:string) => uploading.has(session);

/** Keep the native File command and picker. Take ownership before React stages cloud-only attachments. */
export function SharedFileIntake({session,online,offlineHint,failure,append}:{
  session:string; online:boolean; offlineHint:boolean; failure?:string; append:(session:string,text:string)=>void;
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  const connected = useRef(online);
  connected.current = online;
  const [host,setHost] = useState<HTMLElement | null>(null);
  const [notice,setNotice] = useState('');
  useEffect(() => {
    const card = anchor.current?.closest<HTMLElement>('[data-composer-card]');
    if (!card) return;
    const status = document.createElement('div');
    status.className = 'cos-file-status';
    card.prepend(status); setHost(status);
    const life = new AbortController();
    const picker = (event:Event) => event.target instanceof HTMLInputElement &&
      event.target.matches('input[type=file][multiple]') && event.target.closest('[data-composer-card]') === card;
    const offline = '本机离线，无法上传。草稿已保留。';
    function click(event:Event) {
      if (!picker(event) || (connected.current && !uploading.has(session))) return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (!connected.current) setNotice(offline);
    }
    async function change(event:Event) {
      if (!picker(event)) return;
      event.stopImmediatePropagation();
      const input = event.target as HTMLInputElement;
      const files = Array.from(input.files ?? []); input.value = '';
      if (!files.length || uploading.has(session)) return;
      if (!connected.current) { setNotice(offline); return; }
      uploading.add(session);
      const errors:string[] = [];
      try {
        for (const file of files) {
          if (life.signal.aborted) return;
          setNotice('正在上传 ' + file.name);
          try {
            if (!connected.current) throw new Error(offline);
            const path = await uploadFile(session,file,true,life.signal);
            if (!life.signal.aborted) append(session,'@"' + path + '"');
          } catch (error) {
            const reason = errorText(error);
            errors.push(file.name + '：' + (reason === MAC_OFFLINE ? offline : reason));
          }
        }
        if (!life.signal.aborted) setNotice(errors.join('\n'));
      } finally { uploading.delete(session); }
    }
    card.addEventListener('click',click,true); card.addEventListener('change',change,true);
    return () => {
      life.abort(); status.remove();
      card.removeEventListener('click',click,true); card.removeEventListener('change',change,true);
    };
  },[session,append]);
  return <span ref={anchor} style={{display:'contents'}}>{host && createPortal(<>
    <small className="cos-presence" data-online={online} role="status">{online ? '本机在线' : '本机离线'}</small>
    {failure && <span role="alert">{failure}</span>}
    {(notice || offlineHint) && <span role="status">{notice || '本机离线，无法访问。草稿已保留。'}</span>}
  </>,host)}</span>;
}

export function RemoteUpload({shared = false,session,online,append,onPending}:{shared?:boolean;session:string;online:boolean;append:(path:string)=>void;onPending:(pending:boolean)=>void}) {
  const picker = useRef<HTMLInputElement>(null);
  const pending = useRef<AbortController>();
  const [busy,setBusy] = useState(false);
  const [notice,setNotice] = useState('');
  useEffect(() => () => pending.current?.abort(),[]);
  async function upload(file:File) {
    if (pending.current) return;
    if (file.size > REMOTE_INPUT_LIMIT) { setNotice('单个文件最大为 8 MiB'); return; }
    const life = new AbortController();
    pending.current = life;
    setBusy(true); onPending(true); setNotice('正在上传到 Mac…');
    try {
      const path = await uploadFile(session,file,shared,life.signal);
      if (!life.signal.aborted) { append(path); setNotice(''); }
    } catch(e) { if (!life.signal.aborted) setNotice(errorText(e)); }
    finally { pending.current = undefined; if (!life.signal.aborted) { setBusy(false); onPending(false); } }
  }
  return <div className="cos-web-input">
    <button type="button" className="cos-input-action" aria-label="上传到 Mac" title="上传到此对话的 Mac 工作区" disabled={!online || busy}
      onClick={() => picker.current?.click()}>
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" aria-hidden="true">
        <path d="M12 5v14M5 12h14"/></svg></button>
    <input hidden ref={picker} type="file" aria-label="选择要上传到 Mac 的文件" onChange={e => {
      const file=e.target.files?.[0]; e.target.value=''; if (file) void upload(file);
    }}/>
    {notice && <small className="cos-input-notice" role="status">{notice}</small>}
  </div>;
}
