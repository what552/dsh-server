import { transcribe, uploadToMac, remoteAttachment } from './cloud-input.js';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { SyncEngine, type Space, type SyncStatus } from './sync/engine.js';
import { ApiError, type HttpRemote } from './sync/remote.js';
import { setTimeout as delay } from 'node:timers/promises';
import { mountSync } from './conversation/engine.js';
import { enroll, httpBase, privateJson, readSettings, revokedSettings, startBrowserEnrollment, testEnrollment, testSavedEnrollment, workspaceRoot, type Settings } from './enrollment.js';
import type { Context } from './handoff/harness.js';
import { mountDrive, WorkspaceRemote } from './drive.js';
import { mountPanel, type DriveListing, type PanelFiles } from './panel.js';
import { mountCloudWorkspacePicker } from './cloud-workspace-picker.js';
import { DEVICE_REVOKED } from './routes.js';
import { CapabilitiesUnavailable, discoverCapabilities, upgradeMessage, type Capabilities } from './capabilities.js';
import { mountWebPdf } from './web-pdf-tool.js';

export const name = 'dsh-server-plugin';
export const inject = ['sessions', 'agents', 'sessionPersistence', 'agentDefaultModel'];

async function assignedSpace(remote: HttpRemote, signal: AbortSignal): Promise<Space> {
  const response = await fetch(`${remote.baseURL}/api/v1/drive/spaces`, {
    headers: { Authorization: `Bearer ${remote.token}`, 'x-company-os': '1' },
    redirect: 'error',
    signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
  });
  if (!response.ok) {
    const error = await response.json().catch(() => null);
    throw new ApiError(response.status, response.status === 401 && error?.error === DEVICE_REVOKED ? DEVICE_REVOKED :
      `无法读取设备授权空间（HTTP ${response.status}）`);
  }
  const data = await response.json() as { spaces?: Space[] };
  const space = Array.isArray(data.spaces) && data.spaces.find((entry) => entry.id === remote.spaceId);
  if (!space || typeof space.writable !== 'boolean') throw new ApiError(403, '设备未获此空间授权');
  return space;
}

export function apply(ctx: Context): void {
  const actions: Parameters<typeof mountPanel>[1] = {};
  const files: PanelFiles = {};
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  const configPath = join(home, 'company-os-sync.json');
  const initial = readSettings(configPath);
  let configurationError: string | undefined;
  let revoked: Awaited<ReturnType<typeof revokedSettings>>;
  let saved: Settings | undefined;
  let active: Settings | undefined;
  let capabilities: Capabilities | undefined;
  let discovery: Promise<Capabilities> | undefined;
  let initialized: Promise<void> | undefined;
  const environment = async () => {
    await initialized;
    await discovery?.catch(() => {});
    return { managed: saved?.managed === true, role: active?.handoff?.role, capabilities, upgrade: capabilities && upgradeMessage(capabilities) };
  };
  let work: Promise<void> | undefined;
  let pairing: Promise<unknown> | undefined;
  let picker: ReturnType<Parameters<typeof mountCloudWorkspacePicker>[2]> | undefined;
  mountCloudWorkspacePicker(ctx, async () => Boolean(process.env.HARNESS_WORKSPACE_PATH) ||
    (active ?? await initial)?.handoff?.role === 'cloud', () => {
    if (!picker) throw new Error('网盘正在连接，请稍后重试');
    return picker;
  });
  actions['environment'] = environment;
  actions['conversation'] = async () => null;
  mountPanel(ctx, actions, files);
  ctx.effect(() => {
    const lifetime = new AbortController();
    let run: AbortController | undefined;
    let browserPairing: {request: Awaited<ReturnType<typeof startBrowserEnrollment>>; stop: AbortController} | undefined;
    let engine: SyncEngine | undefined;
    let disposeBridge: (() => Promise<void>) | undefined;
    let previousReport: SyncStatus['phase'] | undefined;
    let syncStatus: DriveListing['status'];
    const start = async (settings: Settings, stop: AbortController, manifest: Capabilities) => {
      const harnessHome = await realpath(home);
      const root = await workspaceRoot(settings.root, harnessHome);
      const url = new URL(settings.server);
      if (url.username || url.password || url.search || url.hash || url.pathname !== '/') {
        throw new Error('服务地址只接受协议、主机和端口');
      }
      const remote = new WorkspaceRemote(url.origin, settings.deviceToken, settings.spaceId);
      let space: Space;
      for (;;) {
        try { space = await assignedSpace(remote, stop.signal); break; }
        catch (error) {
          stop.signal.throwIfAborted();
          if (error instanceof ApiError && error.status !== 429 && error.status < 500) throw error;
          await delay(3_000, undefined, { signal: stop.signal });
        }
      }
      stop.signal.throwIfAborted();
      engine = new SyncEngine(root, `${settings.server}|${settings.userId}|${space.id}`, remote, space.writable, (status) => {
        syncStatus = { phase: status.phase, lastSync: status.lastSync, pending: status.pending, error: status.error?.slice(0, 480) };
        if (status.phase !== 'error' && !(status.phase === 'idle' && status.lastSync)) return;
        if (status.phase === previousReport) return;
        previousReport = status.phase;
        if (status.phase === 'error') console.error('[Harness Sync] 同步遇到错误');
        if (status.phase === 'idle') console.error('[Harness Sync] 已对账');
      });
      await engine.init();
      if (!stop.signal.aborted) {
        engine.start();
        if (settings.managed) await ctx.get?.('workspaceRegistry')?.create(root, '同步工作区');
        const listFolders = mountDrive(remote, space, stop.signal, actions, files, () => syncStatus);
        if (settings.handoff?.role === 'cloud' && manifest.features.asr) {
          files.asr = request => transcribe(request, async ref => (await ctx.get?.('credentials')?.resolve(ref))?.value);
        }
        if (settings.handoff?.role === 'cloud' && manifest.features.remoteControl) {
          const relay = (input:object, signal:AbortSignal) => {
            if (!actions['remote-control']) throw new Error('远控连接尚未就绪');
            return actions['remote-control'](input as Record<string,unknown>, signal);
          };
          files.remoteUpload = request => uploadToMac(request,relay);
          files.attachment = request => remoteAttachment(request,relay);
        }
        if (settings.handoff) {
          try {
            disposeBridge = await mountSync(ctx, { home: harnessHome, root, spaceId: space.id, deviceToken: settings.deviceToken,
              remote, writable: space.writable, features: manifest.features, managed: settings.managed, settings: settings.handoff, signal: stop.signal,
              onCloudProjectReady(resolve) {
                picker = { list: listFolders, mkdir: async (folder, name) => {
                  await actions['new-folder']({ folder, name }, stop.signal);
                }, resolve: async folder => {
                  await listFolders(folder, stop.signal);
                  return resolve(folder);
                } };
              },
              authorize: async (signal, write = false) => {
                if (!(await assignedSpace(remote, signal)).writable && write) throw new Error('设备已失去工作区写权限');
              } }, actions);
          } catch (error) {
            if (!stop.signal.aborted) console.error('[Harness Sync] 无法启动对话同步', error instanceof Error ? error.message : '未知错误');
          }
        }
      }
    };
    async function revoke(settings: Settings, stop: AbortController) {
      stop.abort();
      await disposeBridge?.().catch(() => {});
      disposeBridge = undefined;
      await engine?.close().catch(() => {});
      engine = undefined;
      picker = undefined;
      delete files.handle; delete files.asr; delete files.remoteUpload; delete files.attachment;
      capabilities = undefined; discovery = undefined;
      for (const key of Object.keys(actions)) {
        if (!['environment','configuration','configure','test-configuration','test-saved-configuration','server-capabilities','start-browser-pairing',
          'finish-browser-pairing','cancel-browser-pairing'].includes(key)) delete actions[key];
      }
      actions['conversation'] = async () => null;
      await pairing?.catch(() => {});
      const current = await readSettings(configPath);
      if (current?.deviceToken !== settings.deviceToken) {
        active = undefined;
        if (current && !lifetime.signal.aborted) activate(current);
        return;
      }
      revoked = {server:settings.server,root:settings.root,webUrl:settings.webUrl};
      await privateJson(configPath,{revoked:true,...revoked},true);
      saved = active = undefined;
      configurationError = DEVICE_REVOKED;
    }

    const activate = (settings: Settings) => {
      active = settings;
      const stop = new AbortController();
      run = stop;
      const load = () => discoverCapabilities(httpBase(settings.server), stop.signal);
      work = (async () => {
        let manifest: Capabilities;
        for (;;) {
          discovery = load();
          try { manifest = await discovery; break; }
          catch (error) {
            if (!(error instanceof CapabilitiesUnavailable)) throw error;
            configurationError = error.message;
            await delay(3_000, undefined, {signal:stop.signal});
          }
        }
        configurationError = undefined;
        stop.signal.throwIfAborted();
        capabilities = manifest;
        const upgrade = upgradeMessage(manifest);
        if (upgrade) throw new Error(upgrade);
        if (!manifest.features.sync) throw new Error('此服务器未提供网盘同步');
        if (manifest.features.webPdf && process.env.HARNESS_WEB_PDF === '1') ctx.inject?.(['tools', 'sandboxPolicy'], scope => {
          mountWebPdf({tools:scope.get?.('tools'),sandboxPolicy:scope.get?.('sandboxPolicy')}, Promise.resolve(settings));
        });
        await start(settings, stop, manifest);
        if (settings.managed || !engine) return;
        const remote = new WorkspaceRemote(settings.server,settings.deviceToken,settings.spaceId);
        while (!stop.signal.aborted) {
          await delay(1800,undefined,{signal:stop.signal});
          try { await assignedSpace(remote,stop.signal); }
          catch (error) {
            if (error instanceof ApiError && error.message === DEVICE_REVOKED) return revoke(settings,stop);
          }
        }
      })().catch(async (error) => {
        if (stop.signal.aborted) return;
        if (error instanceof ApiError && error.message === DEVICE_REVOKED && !settings.managed) return revoke(settings,stop);
        configurationError = error instanceof Error ? error.message.slice(0,480) : '同步服务启动失败';
        console.error('[Harness Sync] 启动失败，请检查同步配置、设备授权和目录占用');
      }).catch(() => { configurationError = DEVICE_REVOKED; });
    };

    initialized = initial.then(async settings => {
      saved = settings;
      if (!settings) {
        revoked = await revokedSettings(configPath);
        if (revoked) configurationError = DEVICE_REVOKED;
        else console.error('[Harness Sync] 待配置');
      } else if (!lifetime.signal.aborted) activate(settings);
    }).catch(error => {
      configurationError = error instanceof Error ? error.message.slice(0,480) : '无法读取同步配置';
    });

    actions['configuration'] = async () => {
      await initialized;
      const server = await environment();
      return { ...server, configured: Boolean(saved), managed: saved?.managed === true, server: saved?.server ?? revoked?.server,
        workspace: saved?.root ?? revoked?.root, role: saved?.handoff?.role, handoffUrl: saved?.handoff?.url,
        webUrl: saved?.webUrl ?? revoked?.webUrl, skillRoots: saved?.handoff?.skillRoots ?? [],
        restartRequired: saved !== active, ready: Boolean(engine && actions['drive']), error: configurationError };
    };
    function pairingInput({server,workspace,skillRoots,replace}: Record<string,unknown>) {
      if (typeof server !== 'string' || server.length > 2048 || typeof workspace !== 'string' || workspace.length > 4096 ||
          typeof replace !== 'boolean' || !Array.isArray(skillRoots) || skillRoots.length > 24 ||
          skillRoots.some((path) => typeof path !== 'string' || path.length > 4096)) {
        throw new Error('请核对服务地址、同步目录和同步选项');
      }
      const expand = (path: string) => path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;
      const root = expand(workspace.trim());
      if (!isAbsolute(root)) throw new Error('请选择绝对路径或以 ~/ 开头的同步目录');
      return {server:server.trim(), workspace:root, skillRoots:skillRoots.map(path=>expand(path.trim())).filter(Boolean), replace};
    }

    function configurationInput(payload: Record<string,unknown>) {
      const {email,password,code,ticket,handoffUrl,webUrl} = payload;
      if (typeof email !== 'string' || !email.trim() || email.length > 254 || typeof password !== 'string' ||
          !password || password.length > 1024 || typeof handoffUrl !== 'string' || handoffUrl.length > 2048 ||
          typeof webUrl !== 'string' || webUrl.length > 2048) throw new Error('请核对同步账号和服务地址');
      return {...pairingInput(payload), email:email.trim(),password,code:typeof code === 'string' ? code.trim().slice(0,24) : undefined,
        ticket,handoffUrl:handoffUrl.trim(),webUrl:webUrl.trim()};
    }

    async function acceptEnrollment(result: Awaited<ReturnType<typeof enroll>>) {
      saved = result.settings;
      configurationError = undefined;
      revoked = undefined;
      if (!active && !lifetime.signal.aborted) activate(result.settings);
      return {...await environment(),restartRequired:saved !== active,oldDeviceRevoked:result.oldDeviceRevoked};
    }

    function cancelBrowserPairing() {
      const prior = browserPairing;
      if (!prior) return;
      browserPairing = undefined;
      prior.stop.abort();
      void prior.request.cancel().catch(()=>{});
    }

    actions['start-browser-pairing'] = async (payload,requestSignal) => {
      await initialized;
      if (saved?.managed) throw new Error('云端工作区由当前账号管理');
      if (pairing) throw new Error('已有配对操作正在进行');
      cancelBrowserPairing();
      const stop = new AbortController();
      const operation = startBrowserEnrollment(home,pairingInput(payload),
        AbortSignal.any([requestSignal,lifetime.signal,stop.signal]));
      pairing = operation;
      try {
        const request = await operation;
        browserPairing = {request,stop};
        return {id:request.id,code:request.code,authorizationUrl:request.authorizationUrl};
      } finally { pairing = undefined; }
    };

    actions['finish-browser-pairing'] = async ({id},requestSignal) => {
      await initialized;
      const pending = browserPairing;
      if (!pending || pending.request.id !== id) throw new Error('配对请求已关闭，请重新开始');
      if (pairing) return {pending:true};
      const signal = AbortSignal.any([lifetime.signal,requestSignal,pending.stop.signal]);
      const operation = pending.request.complete(signal).then(async result => {
        if (!result) return {pending:true};
        if (browserPairing === pending) browserPairing = undefined;
        return {pending:false,...await acceptEnrollment(result)};
      });
      pairing = operation;
      try { return await operation; }
      finally { pairing = undefined; }
    };

    actions['cancel-browser-pairing'] = async ({id}) => {
      if (browserPairing?.request.id === id) cancelBrowserPairing();
      return {ok:true};
    };

    actions['server-capabilities'] = async ({ server }, requestSignal) => {
      await initialized;
      if (saved?.managed) return environment();
      if (typeof server !== 'string' || server.length > 2048) throw new Error('请核对同步服务地址');
      const manifest = await discoverCapabilities(httpBase(server.trim()), AbortSignal.any([lifetime.signal, requestSignal]));
      return { capabilities: manifest, upgrade: upgradeMessage(manifest) };
    };

    actions['test-configuration'] = async (payload, requestSignal) => {
      await initialized;
      if (saved?.managed) throw new Error('云端工作区由当前账号管理');
      return testEnrollment(home, configurationInput(payload), AbortSignal.any([lifetime.signal, requestSignal]));
    };

    actions['test-saved-configuration'] = async (_payload, requestSignal) => {
      await initialized;
      if (!saved) throw new Error('请先完成网盘配对');
      return testSavedEnrollment(home, saved, AbortSignal.any([lifetime.signal, requestSignal]));
    };

    actions['configure'] = async (payload, requestSignal) => {
      await initialized;
      if (saved?.managed) throw new Error('云端工作区由当前账号管理');
      if (pairing) throw new Error('正在保存配对，请稍候');
      const signal = AbortSignal.any([lifetime.signal, requestSignal]);
      cancelBrowserPairing();
      const operation = enroll(home, configurationInput(payload), signal).then(acceptEnrollment);
      pairing = operation;
      try { return await operation; }
      finally { pairing = undefined; }
    };

    return async () => {
      const closing = disposeBridge?.();
      lifetime.abort();
      cancelBrowserPairing();
      run?.abort();
      await Promise.allSettled([initialized, work, pairing]);
      delete files.handle; delete files.asr; delete files.remoteUpload; delete files.attachment;
      for (const key of Object.keys(actions)) delete actions[key];
      try { await (closing ?? disposeBridge?.()); }
      finally { await engine?.close(); }
    };
  });
}
