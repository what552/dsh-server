import { PLUGIN_NAME, type Capabilities } from './capabilities.js';
import { chooseUpdate, updateOutcome, type AvailableUpdate, type PluginManagerRemote } from './plugin-update.js';
import { CloudAccountMenu, CloudModelNotice } from './managed-account.js';
import { mountLocalAttachments } from './local-attachments.js';
import { withMacVerification } from './web-verify.js';
import { VoiceInput } from './web-input.js';
import React, { useEffect, useState } from 'react';
import { ProjectPicker } from './project-picker.js';
import { MacPermissions, RemoteMac } from './remote-ui.js';
import { RemoteWorkspace, remoteNavigation, remotePanelId } from './remote-workspace.js';
import { installMacRelay } from './mac-send.js';
import { ConversationControl } from './cloud-control.js';
import { DriveConfigurationForm, configStyles, type DriveConfiguration } from './drive-configuration.js';
import { DriveBrowser, driveStyles, type DriveLayout } from './drive-browser.js';
import type { ConversationBadge, DriveListing, PanelCall } from './panel.js';
import { PANEL_ROUTE } from './routes.js';
import { mountOriginBadges } from './origin.js';
import { ExternalIcon, FolderIcon, RefreshIcon, SettingsIcon, baseStyles, errorText } from './ui.js';

const driveId = 'company-os-drive';
type Role = 'local' | 'cloud';
type Environment = { managed?: boolean; role?: Role; capabilities?: Capabilities; upgrade?: string };

type SlotContext = {
  effect(apply: () => () => void): void;
  layout: DriveLayout & { selectPanel(id: string): void };
  conversation: any;
  get?(key: string): any;
  remote?: { pluginManager?: PluginManagerRemote };
  uiWorkspace: { openSession(id: string): void; view?: { setGroupBy(mode: string): void } };
  slots: {
    entriesOfSlot(name: string): any[];
    inject(name: string, apply: () => () => void): void;
    register(options: Record<string, unknown>, component: React.ComponentType<any>): () => void;
  };
};

export const inject = ['slots', 'uiWorkspace', 'layout', 'conversation'];

function syncState(status: DriveListing['status']): { tone: string; text: string } | undefined {
  if (!status) return;
  if (status.phase === 'error') return { tone: 'bad', text: '同步出错' };
  if (status.phase === 'idle' && status.lastSync && status.pending === 0) return { tone: 'good', text: '已同步' };
  return { tone: 'warn', text: status.pending ? `正在同步 ${status.pending} 项` : '正在同步' };
}

const UPDATE_CHECK_MS = 6 * 60 * 60 * 1000;

/**
 * Offers a newer published version of this plugin and installs it through Harness's plugin manager on one click.
 * Shown only where the person manages the plugin themselves: platform-managed cloud workspaces are updated by the server.
 */
function UpdateNotice({ manager }: { manager?: PluginManagerRemote }) {
  const [available, setAvailable] = useState<AvailableUpdate>();
  const [state, setState] = useState<{ phase: 'idle' | 'running' | 'done'; tone?: 'good' | 'bad'; text?: string }>({ phase: 'idle' });
  useEffect(() => {
    if (!manager) return;
    let stopped = false;
    const check = async () => {
      const answer = await manager.listVersions(PLUGIN_NAME, {}).catch(() => undefined);
      if (!stopped) setAvailable(answer?.ok ? chooseUpdate(answer.value) : undefined);
    };
    void check();
    const timer = setInterval(() => void check(), UPDATE_CHECK_MS);
    return () => { stopped = true; clearInterval(timer); };
  }, [manager]);
  if (!manager || (!available && state.phase !== 'done')) return null;
  const run = async () => {
    if (!available) return;
    setState({ phase: 'running' });
    const answer = await manager.updateBundle(PLUGIN_NAME, available.version, { registry: available.registry })
      .catch((error: unknown) => ({ ok: false as const, error: { message: errorText(error) } }));
    setState({ phase: 'done', ...updateOutcome(answer) });
    if (answer.ok && answer.value.result.application !== 'failed') setAvailable(undefined);
  };
  if (state.phase === 'done') return <p role={state.tone === 'bad' ? 'alert' : 'status'} className="cos-banner">{state.text}</p>;
  return <p role="status" className="cos-banner cos-update">
    <span>插件有新版本 {available!.version}（当前 {available!.installed}）。</span>
    <button type="button" className="cos-primary" disabled={state.phase === 'running'} onClick={() => void run()}>
      {state.phase === 'running' ? '正在更新…' : '更新'}</button>
  </p>;
}

function DrivePanel({ call, layout, pickDirectory, onPaired, pluginManager }: {
  call: PanelCall; layout: DriveLayout; pickDirectory?: () => Promise<string | null>; onPaired(environment: Environment): void;
  pluginManager?: PluginManagerRemote;
}) {
  const [path, setPath] = useState('.');
  const [query, setQuery] = useState('');
  const [page, setPage] = useState(0);
  const [drive, setDrive] = useState<DriveListing>();
  const [error, setError] = useState('');
  const [revision, refresh] = useState(0);
  const [config, setConfig] = useState<DriveConfiguration>();
  const [editing, setEditing] = useState(false);
  const syncUnavailable = Boolean(config?.upgrade || config?.capabilities?.features.sync === false);
  const showConfig = editing || config?.configured === false || syncUnavailable;

  useEffect(() => {
    const lifetime = new AbortController();
    setError('');
    let pending = false;
    async function update() {
      if (pending) return;
      pending = true;
      try {
        const settings = await call<DriveConfiguration>('configuration', {}, lifetime.signal);
        if (!lifetime.signal.aborted) setConfig(settings);
        if (!settings.ready || editing) return;
        const data = await call<DriveListing>('drive', { path, query, page }, lifetime.signal);
        if (!lifetime.signal.aborted) { setDrive(data); setError(''); }
      } catch (cause) { if (!lifetime.signal.aborted) setError(errorText(cause)); }
      finally { pending = false; }
    }
    void update();
    const timer = setInterval(() => void update(), config?.ready ? 15_000 : 2_000);
    return () => { lifetime.abort(); clearInterval(timer); };
  }, [call, path, query, page, revision, editing, config?.ready]);

  useEffect(() => {
    if (!config?.ready || config.role !== 'local') return;
    const life = new AbortController();
    const timer = setInterval(async () => {
      const latest = await call<DriveConfiguration>('configuration',{},life.signal).catch(() => undefined);
      if (!life.signal.aborted && latest?.configured === false) setConfig(latest);
    },2200);
    return () => { life.abort(); clearInterval(timer); };
  },[config?.ready,config?.role,call]);

  const listing = drive?.path === path && drive.query === query && drive.page === page ? drive : undefined;
  const sync = syncState(drive?.status);
  const reload = () => refresh((value) => value + 1);
  return <div className="company-os-panel">
    <style>{baseStyles + driveStyles + configStyles + panelStyles}</style>
    <div className="cos-page-width">
      <header className="cos-title-row">
        <div>
          <h1>{showConfig ? '网盘设置' : '网盘'}</h1>
          {!showConfig && <p className="cos-subtitle">
            {drive?.spaceName && <span>{drive.spaceName}</span>}
            {config?.role && <span>{config.role === 'cloud' ? '云端' : '本机'}</span>}
            {sync && <span><span className="cos-dot" data-tone={sync.tone} />{sync.text}</span>}
          </p>}
        </div>
        <div className="cos-icon-row">
          {!config?.upgrade && config?.capabilities?.features.cloudInstance && config.webUrl && <a className="cos-button cos-icon" href={config.webUrl} target="_blank" rel="noopener noreferrer"
            aria-label="打开云端网页" title="打开云端网页"><ExternalIcon /></a>}
          {config?.configured && !syncUnavailable && <button type="button" className="cos-icon" aria-pressed={editing} aria-label={editing ? '返回文件' : '网盘设置'}
            title={editing ? '返回文件' : '网盘设置'} onClick={() => setEditing(!editing)}>{editing ? <FolderIcon size={16} /> : <SettingsIcon />}</button>}
          <button type="button" className="cos-icon" aria-label="刷新" title="刷新" onClick={reload}><RefreshIcon /></button>
        </div>
      </header>
      {config && !config.managed && config.role !== 'cloud' && <UpdateNotice manager={pluginManager} />}
      {config?.error && <p role="alert" className="cos-banner">{config.error}</p>}
      {config?.restartRequired && <p role="status" className="cos-banner">新配对已保存，重启 Harness 后生效。</p>}
      {sync?.tone === 'bad' && drive?.status?.error && !showConfig && <p role="status" className="cos-banner">{drive.status.error}</p>}
      {showConfig && config?.configured && !config.upgrade && config.capabilities?.features.sync && config.capabilities.features.remoteControl && config.role === 'local' && <MacPermissions call={call} />}
      {showConfig && config ? <DriveConfigurationForm current={config} call={call}
        onSave={result => { onPaired(result); reload(); }} pickDirectory={pickDirectory} /> :
        config?.ready ? <DriveBrowser path={path} query={query} page={page} listing={listing} error={error} call={call} layout={layout} panelId={driveId}
          navigate={(next) => { setPath(next); setQuery(''); setPage(0); }}
          search={(text) => { setQuery(text); setPage(0); }} setPage={setPage} refresh={reload} /> :
          error ? <p role="alert" className="cos-banner">{error}</p> :
            !config?.error && <div className="cos-empty"><p>{config?.configured ? '正在连接同步服务…' : '正在读取网盘设置…'}</p></div>}
    </div>
  </div>;
}

export function apply(ctx: SlotContext) {
  const call: PanelCall = async (endpoint, payload, signal, verification) => {
    const send = () => fetch(PANEL_ROUTE, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, action: endpoint }), signal });
    const response = verification === 'background' ? await send() : await withMacVerification(send,signal);
    const reply = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(typeof reply.error === 'string' ? reply.error : '请求没有完成，请重试。');
    return reply;
  };
  const openSession = (id: string) => ctx.uiWorkspace.openSession(id);
  const desktop = (window as Window & { __DSH_DIRECTORY_PICKER__?: { pick(): Promise<string | null> } }).__DSH_DIRECTORY_PICKER__;
  const pickDirectory = desktop ? () => desktop.pick() : undefined;
  let cleanups: (() => void)[] = [];
  let previous = '';
  // /compact is decorated once and kept: the command service disposes decorations asynchronously, so
  // re-decorating on every environment change would collide with the one still being removed.
  let compactDecoration: (() => void) | undefined;
  let cloudRole = false;
  const navigation = remoteNavigation();
  const onPaired = ({ managed, role, capabilities, upgrade }: Environment) => {
    const next = JSON.stringify([managed,role,!!upgrade,capabilities?.features]);
    if (next === previous) return;
    for (const cleanup of cleanups.splice(0)) {
      try { cleanup(); } catch (error) { console.warn('[Harness Sync] 界面清理失败', error); }
    }
    // Each entry registers on its own, so one failure cannot hide the rest; any failure leaves this
    // environment unrecorded and the next poll registers everything again.
    let failed = false;
    const add = (register: () => (() => void) | undefined) => {
      try { const cleanup = register(); if (cleanup) cleanups.push(cleanup); }
      catch (error) { failed = true; console.warn('[Harness Sync] 界面注册失败，稍后重试', error); }
    };
    const features = capabilities?.features;
    const sync = !upgrade && features?.sync === true;
    cloudRole = role === 'cloud' && sync;
    add(() => ctx.slots.register({ name: 'sidebar.panellist', id: driveId, locale: 'common',
      label: () => sync ? '网盘' : '网盘设置', order: 1 }, sync ? FolderIcon : SettingsIcon));
    if (managed) {
      add(() => ctx.slots.register({ name: 'settings.launcher', id: 'harness-platform-account', locale: 'common' }, CloudAccountMenu));
      add(() => ctx.slots.register({ name: 'conversation.input.left', id: 'harness-model-status', locale: 'common',
        inject: () => ({
          controller: ctx.slots.entriesOfSlot('settings.section').find(entry => entry.options.id === 'models')?.inject?.().controller,
          openModels: () => ctx.slots.entriesOfSlot('sidebar.settings').find(entry => entry.store)?.store.create().actions.openSection('models'),
        }) }, CloudModelNotice));
    }
    if (role && sync && features) {
      if (role === 'local' && features.remoteControl) add(() => mountLocalAttachments(ctx));
      if (role === 'cloud' && features.asr) {
        add(() => ctx.slots.register({name:'conversation.input.activity',id:'company-os-cloud-voice',locale:'common'}, ({sessionId}) =>
          <VoiceInput key={sessionId} append={text => {
            const shell = ctx.conversation.input.shell(sessionId);
            if (shell.requestDraftInitialization({prompt:text, whenDraftExists:'append'}) !== 'applied') throw new Error('草稿暂不可编辑。转写结果：' + text);
          }}/>));
      }
      const commands = role === 'cloud' && !compactDecoration ? ctx.get?.('commandUi') : undefined;
      if (commands) {
        try {
          compactDecoration = commands.decorate({
            name:'compact', available:() => cloudRole,
            ui:{kind:'action', run:({sessionId}:{sessionId:string}) => {
              void call('compact-session',{id:sessionId}).catch(error =>
                ctx.conversation.input.shell(sessionId).notify('error',errorText(error)));
            }},
          });
        } catch (error) { failed = true; console.warn('[Harness Sync] /compact 注册失败，稍后重试', error); }
      }
      if (role === 'local' && features.cloudInstance) add(() => installMacRelay(ctx.conversation, call, true));
      if (role === 'cloud' && features.remoteControl) {
        add(() => installMacRelay(ctx.conversation, call));
        add(() => ctx.slots.register({ name: 'shell.overlay', id: 'company-os-remote-workspace', locale: 'common', inject: facade }, RemoteWorkspace));
        add(() => ctx.slots.register({ name: 'main', key: remotePanelId, locale: 'common', inject: facade }, RemoteMac));
      }
      add(() => ctx.slots.register({ name: 'shell.overlay', id: 'company-os-subproject', locale: 'common', inject: facade }, ProjectPicker));
      add(() => mountOriginBadges(role, () => call<Record<string, ConversationBadge>>('badges', { live: true })));
      if (features.cloudInstance || features.remoteControl) {
        add(() => ctx.slots.register({ name: 'conversation.input.right', id: 'company-os-execution',
          locale: 'common', inject: () => ({...facade(), features}) }, ConversationControl));
      }
    }
    previous = failed ? '' : next;
  };
  const treeMode = () => {
    const actions = ctx.uiWorkspace.view ?? ctx.slots.entriesOfSlot('sidebar.workspaces').find(e => e.options.store)?.options.store.create().actions;
    if (!actions?.setGroupBy) throw new Error('请在侧栏「视图选项」中选择「按工作区树」');
    actions.setGroupBy('workspace-tree');
  };
  const appendToDraft = (session:string,text:string) => {
    if (ctx.conversation.input.shell(session).requestDraftInitialization({prompt:text,whenDraftExists:'append'}) !== 'applied') {
      throw new Error('草稿暂不可编辑。文件已保存在工作区。');
    }
  };
  // Looked up when used rather than injected: a required inject would keep this plugin from loading in a Harness
  // without the plugin manager, such as a platform-managed web profile.
  const pluginManager = (): PluginManagerRemote | undefined => {
    const remote = ctx.remote ?? ctx.get?.('remote');
    const manager = remote?.pluginManager ?? ctx.get?.('remote.pluginManager');
    return typeof manager?.listVersions === 'function' && typeof manager?.updateBundle === 'function' ? manager : undefined;
  };
  const facade = () => ({ call, appendToDraft, navigation, treeMode, menus: ctx.get?.('contextMenus'), openSession, layout: ctx.layout, pickDirectory, onPaired,
    pluginManager: pluginManager() });
  ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: driveId, locale: 'common', inject: facade }, DrivePanel));
  ctx.slots.inject('sidebar.panellist', () => {
    const lifetime = new AbortController();
    onPaired({});
    let pending = false;
    async function refreshCapabilities() {
      if (pending) return;
      pending = true;
      try {
        const environment = await call<Environment>('environment', {}, lifetime.signal);
        if (!lifetime.signal.aborted) onPaired(environment);
      } catch { /* The Harness server may still be starting. */ }
      finally { pending = false; }
    }
    void refreshCapabilities();
    const timer = setInterval(refreshCapabilities, 5_000);
    return () => {
      lifetime.abort();
      clearInterval(timer);
      for (const cleanup of cleanups.splice(0)) cleanup();
      compactDecoration?.();
      compactDecoration = undefined;
      previous = '';
    };
  });
}

const panelStyles = `
.cos-update { display:flex; align-items:center; justify-content:space-between; gap:12px; }
.cos-update button { flex:none; }
.cos-narrow { max-width:760px; }
.cos-conversations { list-style:none; margin:0; padding:0; display:grid; gap:2px; }
.company-os-panel .cos-conversation { width:100%; height:auto; justify-content:flex-start; gap:12px; padding:11px 12px; border:0; border-radius:12px;
  text-align:left; white-space:normal; }
.cos-conversation-icon { display:inline-flex; align-items:center; justify-content:center; width:32px; height:32px; flex-shrink:0; border-radius:9px;
  background:var(--cos-wash); color:var(--cos-muted); }
.cos-conversation-text { display:grid; gap:2px; min-width:0; flex:1; }
.cos-conversation-title { font-weight:500; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.cos-conversation-meta { display:flex; flex-wrap:wrap; gap:2px 14px; }
.cos-open-label { font-size:13px; color:var(--cos-muted); opacity:0; flex-shrink:0; }
.cos-conversation:hover .cos-open-label, .cos-conversation:focus-visible .cos-open-label { opacity:1; }
@media (hover:none) { .cos-open-label { opacity:1; } }
`;
