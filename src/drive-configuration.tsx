import type { Capabilities } from './capabilities.js';
import React, { useEffect, useRef, useState } from 'react';
import { errorText } from './ui.js';
import type { PanelCall } from './panel.js';
import { httpBase } from './service-url.js';

export interface DriveConfiguration {
  configured: boolean;
  capabilities?: Capabilities;
  upgrade?: string;
  managed?: boolean;
  server?: string;
  handoffUrl?: string;
  webUrl?: string;
  workspace?: string;
  role?: 'local' | 'cloud';
  skillRoots: string[];
  restartRequired: boolean;
  ready: boolean;
  error?: string;
}

type ConnectionTest = { ok: boolean; checks: { label: string; ok: boolean; message?: string }[]; error?: string };
type ServerInfo = { capabilities?: Capabilities; upgrade?: string };
type BrowserPairing = {id:string;code:string;authorizationUrl:string};
const hostedServer = 'https://harness.chatreg.online';
function HostedLogin() {
  return <a className="cos-button" href={hostedServer+'/account/login'} target="_blank" rel="noopener noreferrer">登录 harness.chatreg.online ↗</a>;
}
type SaveResult = ServerInfo & { restartRequired: boolean; oldDeviceRevoked: boolean; role?: 'local' | 'cloud' };

function WebAccountLink({server}: {server:string}) {
  let base: string;
  try { base = httpBase(server); } catch { return null; }
  return <a className="cos-button" href={base+'/account'} target="_blank" rel="noopener noreferrer">打开网页账号</a>;
}

type ConfigurationProps = {
  current: DriveConfiguration;
  call: PanelCall;
  onSave(result: SaveResult): void;
  pickDirectory?: () => Promise<string | null>;
};

function ConnectionChecks({ result }: { result?: ConnectionTest }) {
  if (!result?.checks.length) return null;
  return <ul className="cos-checks" aria-label="连接测试结果">{result.checks.map(({ label, ok, message }) =>
    <li key={label} data-ok={ok}><span className="cos-check-mark" aria-hidden="true">{ok ? '✓' : '!'}</span>
      <span>{label}</span><span className="cos-muted">{ok ? '正常' : message ?? '未通过'}</span></li>)}</ul>;
}

function PairedConfiguration({ current, call, notice, onReplace }: Pick<ConfigurationProps, 'current' | 'call'> & {
  notice: string; onReplace(): void;
}) {
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState<ConnectionTest>();
  const [error, setError] = useState('');
  async function testSaved() {
    setTesting(true); setError(''); setResult(undefined);
    try { setResult(await call<ConnectionTest>('test-saved-configuration', {})); }
    catch (cause) { setError(errorText(cause)); }
    finally { setTesting(false); }
  }
  return <section className="cos-config" aria-labelledby="cos-config-heading">
    <div className="cos-config-head">
      <div><h2 id="cos-config-heading">已配对</h2>
        <p className="cos-muted">{current.role === 'cloud' ? '这台 Harness 是云端执行端。' : '这台 Harness 是本机端。'}文件和对话会与另一端双向同步。</p></div>
      <span className="cos-badge"><span className="cos-dot" data-tone="good" />连接已保存</span>
    </div>
    <dl className="cos-facts">
      <div><dt>同步目录</dt><dd>{current.workspace}</dd></div>
      <div><dt>同步服务</dt><dd>{current.server}</dd></div>
      {current.capabilities && current.capabilities.version !== '0.0.0' && <div><dt>服务器</dt><dd>{current.capabilities.name} · {current.capabilities.version}</dd></div>}
      {current.handoffUrl && <div><dt>对话同步服务</dt><dd>{current.handoffUrl}</dd></div>}
      {current.capabilities?.features.cloudInstance && current.webUrl && <div><dt>云端网页</dt><dd>{current.webUrl}</dd></div>}
      {current.handoffUrl && <div><dt>对话同步</dt><dd>共享工作区内的对话自动同步</dd></div>}
      {current.skillRoots.length > 0 && <div><dt>技能目录</dt><dd>{current.skillRoots.join('\n')}</dd></div>}
    </dl>
    <div className="cos-form-actions">
      {current.managed && <a href="/account">账号与配对</a>}
      {!current.managed && current.server && current.capabilities?.loginMethods.includes('browserPairing') && <WebAccountLink server={current.server} />}
      {!current.managed && current.role !== 'cloud' && current.server !== hostedServer && <HostedLogin />}
      {!current.managed && <button type="button" className="cos-ghost" disabled={testing} onClick={onReplace}>更换配对</button>}
      <button type="button" disabled={testing} onClick={() => void testSaved()}>{testing ? '正在测试…' : '测试连接'}</button>
    </div>
    <ConnectionChecks result={result} />
    {result?.ok && <p role="status" className="cos-banner">连接正常。</p>}
    {result && !result.ok && <p role="alert" className="cos-banner">{result.checks.some(check => !check.ok) ? '有一项检查没有通过，见上方说明。' : result.error}</p>}
    {error && <p role="alert" className="cos-banner">{error}</p>}
    {notice && <p role="status" className="cos-banner">{notice}</p>}
  </section>;
}

export function DriveConfigurationForm(props: ConfigurationProps) {
  const [replacing, setReplacing] = useState(false);
  const [notice, setNotice] = useState('');
  if (props.current.configured && !replacing) return <PairedConfiguration current={props.current} call={props.call} notice={notice}
    onReplace={() => setReplacing(true)} />;
  return <PairingForm {...props} onCancel={props.current.configured ? () => setReplacing(false) : undefined}
    onSave={result => {
      setNotice(!result.oldDeviceRevoked ? '旧设备凭证仍有效，可在同步服务中撤销。' : '');
      setReplacing(false);
      props.onSave(result);
    }} />;
}

function PairingForm({ current, call, onSave, onCancel, pickDirectory }: ConfigurationProps & { onCancel?: () => void }) {
  const [connection, setConnection] = useState<'hosted' | 'custom'>(
    current.role === 'cloud' || (current.server && current.server !== hostedServer) ? 'custom' : 'hosted');
  const [customServer, setCustomServer] = useState(current.server === hostedServer ? '' : current.server ?? '');
  const hosted = connection === 'hosted';
  const server = hosted ? hostedServer : customServer;
  const [handoffUrl, setHandoffUrl] = useState(current.handoffUrl ?? '');
  const [webUrl, setWebUrl] = useState(current.webUrl ?? '');
  const [workspace, setWorkspace] = useState(current.workspace ?? '');
  const [email, setEmail] = useState('');
  // Conversations sync both ways by default; only an existing pairing keeps its own choice.
  const [skills, setSkills] = useState(current.skillRoots.join('\n'));
  const [working, setWorking] = useState<'test' | 'save' | 'authorize'>();
  const [pending,setPending] = useState<BrowserPairing>();
  const paired = useRef(onSave);
  paired.current = onSave;
  const [result, setResult] = useState<ConnectionTest>();
  const [failure, setFailure] = useState('');
  const [notice, setNotice] = useState('');
  const ticket = useRef<HTMLInputElement>(null);
  const otp = useRef<HTMLInputElement>(null);
  const password = useRef<HTMLInputElement>(null);
  const [discovered, setInfo] = useState<ServerInfo & {server:string}>();
  const info = discovered?.server === server ? discovered : undefined;
  const [discoveryError, setDiscoveryError] = useState('');
  useEffect(() => {
    setInfo(undefined);
    setDiscoveryError('');
    if (!server) return;
    try { new URL(server); } catch { return; }
    const active = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const manifest = await call<ServerInfo>('server-capabilities', {server}, active.signal);
        if (!active.signal.aborted) setInfo({...manifest,server});
      } catch (cause) {
        if (!active.signal.aborted) setDiscoveryError(errorText(cause));
      }
    }, 500);
    return () => { active.abort(); clearTimeout(timer); };
  }, [server, call]);
  const manifest = info?.capabilities;
  const browser = current.role !== 'cloud' && manifest?.loginMethods.includes('browserPairing');
  const legacy = !browser && manifest?.loginMethods.includes('password');
  const canPair = Boolean(manifest?.features.sync && (browser || legacy) && !info?.upgrade);

  useEffect(() => {
    if (!pending) return;
    const active = new AbortController();
    const {id} = pending;
    let timer: ReturnType<typeof setTimeout>;
    async function check() {
      try {
        const result = await call<{pending:true} | (SaveResult & {pending:false})>('finish-browser-pairing',{id},active.signal);
        if (active.signal.aborted) return;
        if (result.pending) {
          timer = setTimeout(check,1500);
          return;
        }
        setPending(undefined);
        paired.current(result);
      } catch (error) {
        if (!active.signal.aborted) { setPending(undefined); setFailure(errorText(error)); }
      }
    }
    timer = setTimeout(check,1000);
    return () => {
      active.abort();
      clearTimeout(timer);
      void call('cancel-browser-pairing',{id}).catch(()=>{});
    };
  },[pending,call]);

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (working || pending || !canPair) return;
    const selection = {server,workspace,skillRoots:skills.split('\n').map(line=>line.trim()).filter(Boolean),replace:current.configured};
    if (browser) {
      setWorking('authorize'); setFailure('');
      // Browsers need a user gesture to create the tab. Desktop sends HTTPS links to the OS browser.
      let tab: Window | null = null;
      try {
        if (!pickDirectory) {
          tab = window.open('about:blank','_blank');
          if (tab) tab.opener = null;
        }
        const request = await call<BrowserPairing>('start-browser-pairing',selection);
        setPending(request);
        if (tab && !tab.closed) tab.location.replace(request.authorizationUrl);
        else if (pickDirectory) window.open(request.authorizationUrl,'_blank','noopener,noreferrer');
      } catch (error) {
        tab?.close();
        setFailure(errorText(error));
      }
      finally { setWorking(undefined); }
      return;
    }
    const file = ticket.current?.files?.[0];
    if (!file || file.size > 16_384 || !password.current?.value) { setFailure('请选择有效的配对 JSON 文件并输入密码'); return; }
    const mode = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'test' ? 'test' : 'save';
    const capturedPassword = password.current.value;
    setWorking(mode); setFailure(''); setNotice(''); setResult(undefined);
    try {
      const pairing = JSON.parse(await file.text());
      const payload = {...selection,handoffUrl,webUrl,email,password:capturedPassword,code:otp.current?.value,ticket:pairing};
      if (mode === 'test') {
        const result = await call<ConnectionTest>('test-configuration', payload);
        setResult(result);
        if (result.ok) setNotice('检查通过，可以保存。');
        else if (!result.checks.some((check) => !check.ok)) setFailure(result.error ?? '检查失败');
        return;
      }
      const result = await call<SaveResult>('configure', payload);
      if (ticket.current) ticket.current.value = '';
      setNotice((result.restartRequired ? '配对已保存。请重启 Harness 以应用更新。' : '配对成功，正在启动同步。') +
        (result.oldDeviceRevoked ? '' : '旧凭证可在 同步服务的设备列表中撤销。'));
      onSave(result);
    } catch (error) {
      setFailure(error instanceof SyntaxError ? '配对文件不是有效的 JSON' : errorText(error));
    } finally {
      if (mode === 'save' && password.current) password.current.value = '';
      setWorking(undefined);
    }
  }

  async function selectFolder() {
    try {
      const chosen = await pickDirectory?.();
      if (chosen) { setWorkspace(chosen); setResult(undefined); setNotice(''); setFailure(''); }
    } catch (error) { setFailure(errorText(error)); }
  }

  async function readTicket(file: File | undefined) {
    setResult(undefined); setNotice(''); setFailure('');
    if (!file || file.size > 16_384) return;
    try {
      const data = JSON.parse(await file.text());
      if (typeof data?.url === 'string') setHandoffUrl((current) => current || data.url);
    } catch { setFailure('配对文件不是有效的 JSON'); }
  }

  return <section className="cos-config" aria-labelledby="cos-config-heading">
    <div className="cos-config-head"><div>
      <h2 id="cos-config-heading">{current.configured ? '更换配对' : '连接网盘'}</h2>
      <p className="cos-muted">{legacy ? '用同步账号和旧版配对文件连接网盘。密码只用于配对。' :
        '选择同步目录，在浏览器登录同步账号并授权这台设备。'}</p>
    </div></div>
    <form onSubmit={(event) => void save(event)}>
      <fieldset disabled={Boolean(working || pending)} onChange={() => { setResult(undefined); setNotice(''); setFailure(''); }}>
        {current.role !== 'cloud' && <div className="cos-form-group">
          <h3>云服务</h3>
          <div className="cos-service-choice" role="group" aria-label="选择云服务">
            <button type="button" aria-pressed={hosted} onClick={() => setConnection('hosted')}>Harness 托管服务</button>
            <button type="button" aria-pressed={!hosted} onClick={() => setConnection('custom')}>自建服务</button>
          </div>
          {hosted && <div><HostedLogin /></div>}
        </div>}
        <div className="cos-form-group">
          <h3>同步位置</h3>
          <div className="cos-config-path">
            <label className="cos-field"><span>同步目录</span><input value={workspace} required placeholder="~/Documents/Harness 工作区" onChange={(event) => setWorkspace(event.target.value)} /></label>
            {pickDirectory && <button type="button" onClick={() => void selectFolder()}>选择文件夹</button>}
          </div>
          {legacy && <><label className="cos-field"><span>配对文件</span><input type="file" accept=".json,application/json" ref={ticket} required aria-describedby="cos-ticket-help"
            onChange={(event) => void readTicket(event.target.files?.[0])} /></label>
          <p id="cos-ticket-help" className="cos-help">本机选 local.json，云端选 cloud.json。</p></>}
        </div>
        <div className="cos-form-group">
          <h3>账号</h3>
          {!hosted && <label className="cos-field"><span>同步服务地址</span><input value={server} type="url" required placeholder="https://sync.example.com" onChange={(event) => setCustomServer(event.target.value)} /></label>}
          {manifest?.version && manifest.version !== '0.0.0' && <p className="cos-muted">{manifest.name} · {manifest.version}</p>}
          {!hosted && browser && <div><WebAccountLink server={server} /></div>}
          {(info?.upgrade || discoveryError) && <p role="alert" className="cos-banner">{info?.upgrade ?? discoveryError}</p>}
          {manifest && !canPair && !info?.upgrade && <p role="alert" className="cos-banner">此服务器未开放网盘配对。</p>}
          {canPair && legacy && <div className="cos-config-account">
            <label className="cos-field"><span>邮箱</span><input value={email} type="email" autoComplete="username" required onChange={(event) => setEmail(event.target.value)} /></label>
            <label className="cos-field"><span>密码</span><input ref={password} type="password" autoComplete="current-password" required /></label>
            {manifest?.features.totp && <label className="cos-field"><span>验证码（启用二次验证时填写）</span><input ref={otp} autoComplete="one-time-code" inputMode="numeric" maxLength={6}/></label>}
          </div>}
        </div>
        <details className="cos-form-group cos-more" open={current.configured || undefined}>
          <summary>服务地址和同步选项</summary>
          {legacy && <label className="cos-field"><span>对话同步服务地址</span><input value={handoffUrl} type="url" placeholder="选好配对文件后会自动填入" onChange={(event) => setHandoffUrl(event.target.value)} /></label>}
          {legacy && manifest?.features.cloudInstance && <label className="cos-field"><span>云端网页地址（可选）</span><input value={webUrl} type="url" placeholder="https://harness.example" onChange={(event) => setWebUrl(event.target.value)} /></label>}
          {current.role !== 'cloud' &&
            <label className="cos-field"><span>技能目录（每行一个，可选）</span><textarea rows={2} value={skills} onChange={(event) => setSkills(event.target.value)} /></label>}
        </details>
        <div className="cos-form-actions">
          {onCancel && <button type="button" className="cos-ghost" onClick={onCancel}>取消</button>}
          {legacy && <button type="submit" value="test" disabled={!canPair}>{working === 'test' ? '正在测试…' : '测试连接'}</button>}
          <button type="submit" value="save" disabled={!canPair} className="cos-primary">{browser ? (working === 'authorize' ? '正在打开授权页…' : '网页登录并授权') :
            working === 'save' ? '正在保存…' : current.configured ? '保存新配对' : '保存并连接'}</button>
        </div>
      </fieldset>
    </form>
    {pending && <section className="cos-browser-pair" aria-label="浏览器授权">
      <p>在浏览器输入这个配对码。授权后这里会自动连接。</p>
      <code className="cos-pair-code" aria-label="Harness 配对码">{pending.code}</code>
      <div className="cos-form-actions">
        <button type="button" onClick={() => setPending(undefined)}>取消配对</button>
        <a className="cos-button cos-primary" href={pending.authorizationUrl} target="_blank" rel="noopener noreferrer">打开浏览器授权</a>
      </div>
    </section>}
    <ConnectionChecks result={result} />
    {notice && <p role="status" className="cos-banner">{notice}</p>}
    {failure && <p role="alert" className="cos-banner">{failure}</p>}
  </section>;
}

export const configStyles = `
.cos-config { max-width:640px; }
.cos-service-choice { display:flex; gap:6px; flex-wrap:wrap; }
.cos-service-choice button[aria-pressed=true] { border-color:var(--cos-accent); color:var(--cos-accent); }
.cos-browser-pair { margin-top:20px; padding:16px; border:1px solid var(--cos-line); border-radius:12px; }
.cos-browser-pair p { margin:0 0 10px; }
.cos-pair-code { font-size:24px; font-variant-numeric:tabular-nums; letter-spacing:.14em; }
.cos-config-head { display:flex; justify-content:space-between; align-items:flex-start; gap:16px; margin-bottom:18px; }
.cos-config-head h2 { font-family:var(--cos-serif); font-weight:500; font-size:20px; }
.cos-config-head p { margin:6px 0 0; max-width:52ch; }
.cos-mac-access { margin:0 0 28px; }
.cos-mac-access .cos-config-head { margin-bottom:10px; }
.cos-access-card { border:1px solid var(--cos-line); border-radius:14px; overflow:hidden; }
.cos-access-row { display:flex; align-items:center; gap:10px; min-height:42px; padding:7px 16px; cursor:pointer; }
.cos-access-row span { min-width:0; flex:1; overflow-wrap:anywhere; }
.cos-access-master { min-height:50px; font-weight:500; }
.cos-access-row input { flex:none; margin:0; cursor:pointer; }
.cos-access-switch { appearance:none; box-sizing:border-box; width:34px; height:20px; padding:2px; border:1px solid var(--cos-line-strong);
  border-radius:12px; background:var(--cos-line-strong); display:inline-flex; align-items:center; }
.cos-access-switch:checked { background:var(--cos-accent); border-color:var(--cos-accent); }
.cos-access-switch::before { content:""; width:14px; height:14px; border-radius:50%; background:white; box-shadow:0 1px 2px #0003; }
.cos-access-switch:checked::before { margin-inline-start:auto; }
.cos-access-row input:disabled { opacity:.55; }
.cos-mac-access .cos-access-card fieldset { display:block; padding:0 0 5px; }
.cos-access-card legend { box-sizing:border-box; width:100%; padding:12px 16px 3px; border-top:1px solid var(--cos-line); font-size:12px; color:var(--cos-muted); }
.cos-access-folder svg { flex:none; color:var(--cos-muted); }
.cos-access-folder:hover { background:var(--cos-wash); }
.cos-access-folder input { width:16px; height:16px; accent-color:var(--cos-accent); }
.cos-access-note,.cos-access-card fieldset p { margin:8px 2px 0; font-size:12px; color:var(--cos-muted); }
.cos-access-card fieldset p { padding:0 14px 8px; }
.cos-badge { display:inline-flex; align-items:center; flex-shrink:0; height:26px; padding:0 10px; border-radius:999px; font-size:12px;
  background:color-mix(in srgb,var(--cos-good) 10%,transparent); color:var(--cos-good); }
.cos-config fieldset { min-width:0; margin:0; padding:0; border:0; display:grid; gap:14px; }
.cos-form-group { display:grid; gap:12px; padding:16px; border:1px solid var(--cos-line); border-radius:14px; }
.cos-form-group h3 { margin:0; font-size:13px; font-weight:600; }
.cos-config-path { display:flex; align-items:flex-end; gap:8px; }
.cos-config-path .cos-field { flex:1; }
.cos-config input[type=file] { font:inherit; font-size:13px; color:var(--cos-muted); }
.cos-config input[type=file]::file-selector-button { font:inherit; color:inherit; margin-right:10px; height:32px; padding:0 12px; border-radius:8px;
  border:1px solid var(--cos-line-strong); background:transparent; cursor:pointer; }
.cos-help { margin:-6px 0 0; font-size:12px; color:var(--cos-muted); }
.cos-config-account { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:12px; }
.cos-more summary { cursor:pointer; font-size:13px; font-weight:600; list-style:none; display:flex; align-items:center; gap:6px; }
.cos-more summary::before { content:"›"; display:inline-block; transition:transform .12s; color:var(--cos-muted); font-size:16px; line-height:1; }
.cos-more[open] summary::before { transform:rotate(90deg); }
.cos-more summary::-webkit-details-marker { display:none; }
.cos-form-actions { display:flex; flex-wrap:wrap; justify-content:flex-end; gap:8px; }
.cos-facts { margin:0 0 16px; border:1px solid var(--cos-line); border-radius:14px; }
.cos-facts > div { display:grid; grid-template-columns:120px minmax(0,1fr); gap:12px; padding:11px 16px; border-top:1px solid var(--cos-line); }
.cos-facts > div:first-child { border-top:0; }
.cos-facts dt { color:var(--cos-muted); font-size:13px; }
.cos-facts dd { margin:0; overflow-wrap:anywhere; white-space:pre-line; }
.cos-checks { list-style:none; margin:14px 0 0; padding:0; display:grid; gap:6px; }
.cos-checks li { display:grid; grid-template-columns:20px auto minmax(0,1fr); gap:8px; align-items:baseline; font-size:13px; }
.cos-checks li .cos-muted { overflow-wrap:anywhere; }
.cos-check-mark { display:inline-flex; align-items:center; justify-content:center; width:18px; height:18px; border-radius:50%; font-size:11px; font-weight:700;
  background:color-mix(in srgb,var(--cos-good) 14%,transparent); color:var(--cos-good); }
.cos-checks li[data-ok="false"] .cos-check-mark { background:color-mix(in srgb,var(--cos-bad) 14%,transparent); color:var(--cos-bad); }
.cos-config .cos-banner { margin-top:12px; }
@media(max-width:580px) { .cos-config-account { grid-template-columns:1fr; } .cos-facts > div { grid-template-columns:1fr; gap:2px; } }
`;
