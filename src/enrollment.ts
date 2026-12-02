import { randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { access, link, lstat, mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { isAbsolute, join, relative, sep } from 'node:path';
import { discoverCapabilities, upgradeMessage } from './capabilities.js';
import { httpBase } from './service-url.js';
export { httpBase } from './service-url.js';
import type { SyncSettings } from './conversation/engine.js';
import { digest, validId } from './handoff/protocol.js';

export interface Settings {
  server: string;
  root: string;
  userId: string;
  spaceId: string;
  deviceId?: string;
  deviceToken: string;
  handoff?: SyncSettings;
  webUrl?: string;
  managed?: true;
}

const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

export async function privateJson(path: string, data: unknown, replace = false) {
  const temporary = path + '.' + randomBytes(12).toString('hex') + '.tmp';
  try {
    const file = await open(temporary, 'wx', 0o600);
    try { await file.writeFile(JSON.stringify(data, null, 2) + '\n'); await file.sync(); }
    finally { await file.close(); }
    if (replace) await rename(temporary, path);
    else await link(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

export async function loadPrivate(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 16_384 || (process.platform !== 'win32' && (info.mode & 0o077))) {
      throw new Error('配置文件须为仅本用户可读写的普通文件（0600）');
    }
    return JSON.parse(await file.readFile('utf8'));
  } finally { await file.close(); }
}

export async function readSettings(path: string): Promise<Settings | undefined> {
  const settings = await loadPrivate(path).catch((error) => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (settings === undefined || settings?.revoked === true) return;
  if (!settings || !isAbsolute(settings.root ?? '') || !uuid.test(settings.userId ?? '') ||
      !uuid.test(settings.spaceId ?? '') || typeof settings.server !== 'string' ||
      typeof settings.deviceToken !== 'string' || !/^[\w.-]+$/.test(settings.deviceToken)) {
    throw new Error('配置缺少有效的服务地址、账号、空间、本地绝对路径或设备凭证');
  }
  const handoff = settings.handoff;
  if (handoff && (!['local', 'cloud'].includes(handoff.role) || typeof handoff.url !== 'string' ||
      typeof handoff.token !== 'string' || !/^[\w.-]{32,200}$/.test(handoff.token) ||
      (handoff.skillRoots !== undefined && (!Array.isArray(handoff.skillRoots) || handoff.skillRoots.length > 24 ||
        handoff.skillRoots.some((path: unknown) => typeof path !== 'string' || !isAbsolute(path)))))) {
    throw new Error('移交角色、地址、凭证或技能目录配置无效');
  }
  if (settings.webUrl !== undefined) httpBase(settings.webUrl, true);
  return settings;
}

export async function revokedSettings(path: string) {
  const settings = await loadPrivate(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  return settings?.revoked === true ? {server:String(settings.server),root:String(settings.root),webUrl:settings.webUrl as string | undefined} : undefined;
}

function contains(dir: string, path: string) {
  const from = relative(dir, path);
  return from === '' || (!isAbsolute(from) && from !== '..' && !from.startsWith('..' + sep));
}

export async function workspaceRoot(value: string, home: string) {
  const root = await realpath(value).catch((error) => {
    if (error.code === 'ENOENT') throw new Error('同步目录不存在，请选择已有文件夹');
    throw error;
  });
  if (!(await lstat(root)).isDirectory() || contains(root, await realpath(homedir())) ||
      contains(root, home) || contains(home, root)) {
    throw new Error('请选择与 Harness 数据目录分开的工作区子目录');
  }
  await access(root, constants.R_OK | constants.W_OK | constants.X_OK).catch(() => {
    throw new Error('Harness 需要同步目录的读取、写入和访问权限');
  });
  return root;
}

async function api(base: string, path: string, parameters: { cookie?: string; token?: string; device?: string; body?: unknown; signal?: AbortSignal }) {
  const signal = AbortSignal.any([AbortSignal.timeout(15_000), ...(parameters.signal ? [parameters.signal] : [])]);
  const response = await fetch(base + path, { method: parameters.body === undefined ? 'GET' : 'POST',
    headers: { 'x-company-os': '1', ...(parameters.cookie ? { Cookie: parameters.cookie } : {}),
      ...(parameters.device ? { 'x-harness-device': parameters.device } : {}),
      ...(parameters.token ? { Authorization: 'Bearer ' + parameters.token } : {}),
      ...(parameters.body === undefined ? {} : { 'Content-Type': 'application/json' }) },
    body: parameters.body === undefined ? undefined : JSON.stringify(parameters.body), redirect: 'error', signal,
  });
  if (response.status === 410 && path === '/api/v1/pairing/complete') throw new Error('配对已过期或已使用，请重新开始');
  if (!response.ok) throw new Error('配置请求失败（HTTP ' + response.status + '，' + path + '）');
  return response;
}

interface EnrollmentInput {
  server: string; workspace: string; ticket: unknown; handoffUrl?: string; webUrl?: string;
  email: string; password: string; code?: string; skillRoots?: string[]; replace?: boolean;
}

interface Connection {
  base: string; root: string; target: string; url: string; webUrl?: string; previous?: Settings;
  ticket: { role: 'local' | 'cloud'; url: string; token: string; spaceId: string };
  cookie: string; user: { id: string }; space: { id: string; writable: boolean };
}
type Check = { label: string; ok: boolean; message?: string };
type CheckStep = <T>(label: string, step: () => Promise<T>) => Promise<T>;

async function verifyHandoff(url: string, token: string, role: 'local' | 'cloud', spaceId: string, signal?: AbortSignal, device?: string) {
  const health = await (await api(url, '/v1/health', { token, signal, device })).json();
  if (health.spaceId !== spaceId || health.role !== role) throw new Error('服务的空间或角色与配对凭证不符');
}

async function checkWeb(address: string, signal?: AbortSignal) {
  const url = httpBase(address, true);
  const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.any([
    AbortSignal.timeout(8_000), ...(signal ? [signal] : []),
  ]) });
  await response.body?.cancel();
  if (response.status >= 400 && ![401, 403].includes(response.status)) throw new Error('Web 入口返回 HTTP ' + response.status);
  return url;
}

async function withConnection<T>(home: string, input: EnrollmentInput, check: CheckStep, use: (connection: Connection) => Promise<T>,
  signal?: AbortSignal, replacing = false) {
  const root = await check('同步目录', async () => workspaceRoot(input.workspace, await realpath(home)));
  const target = join(home, 'company-os-sync.json');
  const previous = await readSettings(target);
  if (replacing && previous && !input.replace) throw new Error('请确认替换已有配对');
  const base = httpBase(input.server);
  const capabilities = await check('服务器能力', async () => {
    const manifest = await discoverCapabilities(base, signal);
    const upgrade = upgradeMessage(manifest);
    if (upgrade) throw new Error(upgrade);
    if (!manifest.features.sync) throw new Error('此服务器未提供网盘同步');
    if (!manifest.loginMethods.includes('password')) throw new Error('此服务器未提供密码配对');
    return manifest;
  });
  const { ticket, url } = await check('移交服务与配对凭证', async () => {
    const ticket = input.ticket as Connection['ticket'] | undefined;
    if (!ticket || !['local', 'cloud'].includes(ticket.role) || !uuid.test(ticket.spaceId ?? '') ||
        typeof ticket.token !== 'string' || !/^[\w.-]{32,200}$/.test(ticket.token) ||
        typeof ticket.url !== 'string') throw new Error('需要有效的 local.json 或 cloud.json 配对文件');
    if (previous?.handoff && previous.handoff.role !== ticket.role) throw new Error('配对文件的角色与此 Harness 实例不一致');
    const url = httpBase(input.handoffUrl || ticket.url, true);
    await verifyHandoff(url, ticket.token, ticket.role, ticket.spaceId, signal);
    return { ticket, url };
  });
  if (input.skillRoots && (input.skillRoots.length > 24 || input.skillRoots.some((path) => !isAbsolute(path)))) {
    throw new Error('技能目录需要绝对路径，最多可同步 24 个目录');
  }
  if (ticket.role === 'cloud' && input.skillRoots?.length) throw new Error('技能目录在本机配对时设置');
  const webUrl = capabilities.features.cloudInstance && input.webUrl && await check('云端 Web 入口', () => checkWeb(input.webUrl!, signal));
  const { cookie, logged } = await check('同步账号登录', async () => {
    let logged = await api(base, '/api/v1/login', { body: { email: input.email, password: input.password }, signal });
    if (logged.status === 202) {
      if (!capabilities.features.totp) throw new Error('服务器要求二次验证，但能力清单没有声明支持');
      if (!input.code) throw new Error('此账号已开启二次验证，请填写当前验证码');
      const {challenge} = await logged.json();
      logged = await api(base, '/api/v1/login/totp', { body: {challenge, code:input.code}, signal });
    }
    const cookie = logged.headers.getSetCookie().map((value) => value.split(';')[0])
      .find((value) => /^(?:__Host-harness_account|harness_account|company_session)=/.test(value));
    if (!cookie) throw new Error('同步服务登录未返回会话');
    return { cookie, logged };
  });
  try {
    const { user } = await logged.json();
    const space = await check('网盘空间写权限', async () => {
      const { spaces } = await (await api(base, '/api/v1/drive/spaces', { cookie, signal })).json();
      const space = (spaces as { id: string; writable: boolean }[]).find((item) => item.id === ticket.spaceId);
      if (!space?.writable) throw new Error('这个账号没有目标空间的写权限');
      if (previous?.root === root && (previous.userId !== user.id || previous.spaceId !== space.id || previous.server !== base)) {
        throw new Error('已有目录绑定了不同的账号或空间，请为新配对选择另一个目录');
      }
      return space;
    });
    return await use({ base, root, target, url, webUrl: webUrl || undefined, previous, ticket, cookie, user, space });
  } finally { await api(base, '/api/v1/logout', { cookie, body: {} }).catch(() => {}); }
}

async function testConnection(run: (check: CheckStep) => Promise<unknown>) {
  const checks: Check[] = [];
  const check: CheckStep = async (label, step) => {
    try {
      const result = await step();
      checks.push({ label, ok: true });
      return result;
    } catch (error) {
      checks.push({ label, ok: false, message: error instanceof Error ? error.message : '检查失败' });
      throw error;
    }
  };
  try {
    await run(check);
    return { ok: true, checks };
  } catch (error) {
    return { ok: false, checks, error: error instanceof Error ? error.message : '配置检查失败' };
  }
}

export function testEnrollment(home: string, input: EnrollmentInput, signal?: AbortSignal) {
  return testConnection(check => withConnection(home, input, check, async () => {}, signal));
}

export function testSavedEnrollment(home: string, settings: Settings, signal?: AbortSignal) {
  const { root, server, deviceToken, spaceId, handoff, webUrl } = settings;
  return testConnection(async check => {
    await check('同步目录', async () => workspaceRoot(root, await realpath(home)));
    const base = httpBase(server);
    const capabilities = await check('服务器能力', async () => {
      const manifest = await discoverCapabilities(base, signal);
      const upgrade = upgradeMessage(manifest);
      if (upgrade) throw new Error(upgrade);
      if (!manifest.features.sync) throw new Error('此服务器未提供网盘同步');
      return manifest;
    });
    await check('网盘设备凭证与空间权限', async () => {
      const { spaces } = await (await api(base, '/api/v1/drive/spaces', { token: deviceToken, signal })).json();
      if (!Array.isArray(spaces) || !spaces.some(space => space?.id === spaceId && typeof space.writable === 'boolean')) {
        throw new Error('已保存的设备凭证无权访问此网盘空间');
      }
    });
    if (handoff) await check('移交服务与配对凭证', () => verifyHandoff(httpBase(handoff.url, true), handoff.token, handoff.role, spaceId, signal, handoff.token === deviceToken ? deviceToken : undefined));
    if (webUrl && capabilities.features.cloudInstance) await check('云端 Web 入口', () => checkWeb(webUrl, signal));
  });
}

export async function enroll(home: string, input: EnrollmentInput, signal?: AbortSignal) {
  await mkdir(home, { mode: 0o700, recursive: true });
  return withConnection(home, input, (_label, step) => step(), async ({ base, root, target, url, webUrl, previous, ticket, cookie, user, space }) => {
    let deviceId: string | undefined;
    let committed = false;
    try {
      signal?.throwIfAborted();
      // Allow a successful credential issuance to complete so its ID can be revoked on cancellation.
      const device = await (await api(base, '/api/v1/drive/devices', { cookie, body: {
        name: ('Harness ' + ticket.role + ' · ' + hostname()).slice(0, 80), scopes: [space.id],
      } })).json();
      deviceId = device.id;
      signal?.throwIfAborted();
      const settings: Settings = { server: base, root, userId: user.id, spaceId: space.id, deviceId, deviceToken: device.token,
        ...(webUrl ? { webUrl } : {}), handoff: { role: ticket.role, url, token: ticket.token,
          ...(input.skillRoots?.length ? { skillRoots: input.skillRoots } : {}) } };
      await privateJson(target, settings, Boolean(previous) || Boolean(await revokedSettings(target)));
      committed = true;
      let oldDeviceRevoked = true;
      if (previous?.userId === user.id && previous.server === base && validId(previous.deviceId)) {
        await api(base, '/api/v1/drive/devices/' + previous.deviceId + '/revoke', { cookie, body: {} })
          .catch(() => { oldDeviceRevoked = false; });
      }
      return { settings, oldDeviceRevoked };
    } finally {
      if (!committed && validId(deviceId)) await api(base, '/api/v1/drive/devices/' + deviceId + '/revoke', { cookie, body: {} }).catch(() => {});
    }
  }, signal, true);
}

export interface BrowserEnrollmentInput {
  server: string; workspace: string; skillRoots: string[]; replace: boolean;
}

const pairingKey = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);

export async function startBrowserEnrollment(home: string, input: BrowserEnrollmentInput, signal: AbortSignal) {
  const base = httpBase(input.server);
  const manifest = await discoverCapabilities(base,signal);
  const upgrade = upgradeMessage(manifest);
  if (upgrade) throw new Error(upgrade);
  if (!manifest.features.sync || !manifest.loginMethods.includes('browserPairing')) throw new Error('此服务器未开放浏览器配对');
  await mkdir(home, {mode:0o700,recursive:true});
  const root = await workspaceRoot(input.workspace, await realpath(home));
  const target = join(home, 'company-os-sync.json');
  const previous = await readSettings(target);
  if (previous && (!input.replace || previous.managed || previous.handoff?.role === 'cloud')) throw new Error('当前配对无法通过浏览器替换');
  if (previous?.root === root && previous.server !== base) throw new Error('已有目录绑定了其他服务器，请选择另一个目录');
  if (input.skillRoots.some(path => !isAbsolute(path))) throw new Error('技能目录需要绝对路径');

  const verifier = randomBytes(32).toString('base64url');
  const started = await (await api(base, '/api/v1/pairing/start', {signal,
    body:{challenge:digest(verifier),name:('Harness local · ' + hostname()).slice(0,80)},
  })).json();
  if (!pairingKey(started?.id) || typeof started.code !== 'string' || !/^\d{6}$/.test(started.code) ||
      !Number.isSafeInteger(started.expires) || started.authorizationUrl !== base + '/account/pair/' + started.id) {
    throw new Error('平台返回了无效的配对请求');
  }
  const {id,code,authorizationUrl} = started;
  const revoke = (token: string) => api(base,'/api/v1/pairing/device/revoke',{token,body:{}});

  return {id,code,authorizationUrl,
    cancel: () => api(base,'/api/v1/pairing/cancel',{body:{id,verifier}}),
    async complete(signal: AbortSignal) {
    signal.throwIfAborted();
    // Finish the response even if the UI closes so an issued device can be revoked before discarding it.
    const response = await api(base, '/api/v1/pairing/complete', {body:{id,verifier}});
    if (response.status === 202) { await response.body?.cancel(); return; }
    const device = await response.json();
    let committed = false;
    try {
      const {accountId,spaceId,deviceId,deviceToken} = device;
      if (!uuid.test(accountId ?? '') || !uuid.test(spaceId ?? '') || !uuid.test(deviceId ?? '') || !pairingKey(deviceToken)) {
        throw new Error('平台返回了无效的设备凭证');
      }
      signal.throwIfAborted();
      if ((await readSettings(target))?.deviceToken !== previous?.deviceToken) throw new Error('配对配置已在其他窗口更改，请重新开始');
      if (previous?.root === root && (previous.userId !== accountId || previous.spaceId !== spaceId)) {
        throw new Error('已有目录绑定了其他账号或空间，请选择另一个目录');
      }
      const url = base + '/sync/' + accountId;
      await verifyHandoff(url,deviceToken,'local',spaceId,signal,deviceToken);
      signal.throwIfAborted();
      const settings: Settings = {server:base,root,userId:accountId,spaceId,deviceId,deviceToken,
        ...(manifest.features.cloudInstance ? {webUrl:base} : {}),
        handoff:{role:'local',url,token:deviceToken,...(input.skillRoots.length ? {skillRoots:input.skillRoots} : {})}};
      await privateJson(target,settings,Boolean(previous) || Boolean(await revokedSettings(target)));
      committed = true;
      let oldDeviceRevoked = true;
      if (previous?.server === base && previous.userId === accountId) {
        oldDeviceRevoked = await revoke(previous.deviceToken).then(()=>true,()=>false);
      }
      return {settings,oldDeviceRevoked};
    } finally {
      if (!committed && pairingKey(device?.deviceToken)) await revoke(device.deviceToken).catch(()=>{});
    }
  }};
}
