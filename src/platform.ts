import { REMOTE_EXECUTION_WINDOW_SECONDS } from './routes.js';
import { once } from 'node:events';
import { publicBase, clientIp, trustedPeers, HSTS } from './platform/network.js';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdir, realpath } from 'node:fs/promises';
import { lookup } from 'node:dns/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { dirname, join, posix, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { loadPrivate } from './enrollment.js';
import { createHandoffRouter } from './conversation/server.js';
import { digest, ProtocolError } from './handoff/protocol.js';
import { Accounts, matchesDigest, SESSION_COOKIE, type Login, type Account } from './platform/accounts.js';
import { MemoryStateBus, type AuditSink, type AuthProvider, type BrokerStore, type StateBus, type Store } from './platform/adapters.js';
import { Gateway } from './platform/gateway.js';
import { bearer, bytes, cookie, data, json, redirect, sameOrigin } from './platform/http.js';
import { accountPage, securityPage, verifyPage, loginPage, challengePage, totpSetupPage, recoveryPage, connectionsPage, setupPage, devicePairingPage, devicePairedPage, downloadsPage, sitePage } from './platform/page.js';
import { Site } from './platform/site.js';
import { Downloads, contentTypes } from './platform/downloads.js';
import { CHUNK_SIZE, DriveStore } from './platform/storage.js';
import { DockerWorkers, StaticWorker, type WorkerFactory } from './platform/workers.js';
import { dockerPdfRenderer } from './platform/web-pdf.js';
import { HelperWorkers, helperPdfRenderer } from './platform/helper-workers.js';
import { secureDataTree } from './platform/private-dir.js';
import { DevicePairings, pairingId } from './platform/pairing.js';
import { mobileApi } from './platform/mobile.js';
import { MacExecution } from './platform/mac-execution.js';
import { WorkspaceHosts, WORKSPACE_COOKIE } from './platform/workspace-hosts.js';
import { DEVICE_REVOKED, PANEL_ATTACHMENT_ROUTE, PANEL_ROUTE, PANEL_REMOTE_UPLOAD_ROUTE } from './routes.js';
import { readMasterKey } from './platform/totp.js';
import QRCode from 'qrcode';
import { CAPABILITIES_PATH, MINIMUM_PLUGIN_VERSION, PLUGIN_VERSION } from './capabilities.js';
import { setupEmail, passwordFromFile, initializeMasterKey } from './platform/initialize.js';
import { migrateSingleToMulti } from './platform/migrate.js';
import { pageUrl } from './web-pdf.js';

interface Options {
  dataDir: string;
  masterKeyFile?: string;
  trustedProxies?: string[];
  publicUrl: string;
  /** Serve each cloud workspace from `w-<label>.<workspaceDomain>` instead of the account origin. */
  workspaceDomain?: string;
  /** Directory of client release files (.apk, .tgz) published to everyone at /downloads. */
  downloadsDir?: string;
  /** Directory with optional public home pages: index.html for / and en.html for /en. */
  siteDir?: string;
  workerFactory: WorkerFactory;
  mode?: 'single' | 'multi';
  initialize?: { email: string; passwordFile?: string; reportLink?(url: string): void };
  adapters?: { accountAndDrive?: (context: { root: string; masterKey?: Buffer; mode: 'single' | 'multi'; audit?: AuditSink }) =>
    { accounts: AuthProvider; drive: Store }; brokerStore?: (account: Account, bus: StateBus, conversationTopic: string) => BrokerStore; stateBus?: StateBus; audit?: AuditSink };
  disableWorker?(id: string): Promise<void>;
  restartWorker?(id: string): Promise<void>;
  renderPdf?: ReturnType<typeof dockerPdfRenderer>;
}

function equalSecret(candidate: string | undefined, expected: string) {
  return timingSafeEqual(Buffer.from(digest(candidate ?? ''), 'hex'), Buffer.from(digest(expected), 'hex'));
}

export async function createPlatform(options: Options) {
  const base = publicBase(options.publicUrl);
  const proxies = trustedPeers(options.trustedProxies);
  await secureDataTree(resolve(options.dataDir));
  const root = await realpath(resolve(options.dataDir));
  await mkdir(join(root, 'sync'), { recursive: true, mode: 0o700 });
  const mode = options.mode ?? 'multi';
  if (mode !== 'single' && mode !== 'multi') throw new Error('mode 必须是 single 或 multi');
  const masterKey = await readMasterKey(options.masterKeyFile, root);
  const services = options.adapters?.accountAndDrive?.({root, masterKey, mode, audit: options.adapters.audit}) ?? (() => {
    const accounts = new Accounts(join(root, 'platform.sqlite'), masterKey, Date.now, mode, options.adapters?.audit);
    return { accounts, drive: new DriveStore(accounts.db, join(root, 'files'), (account,paths)=>{
      const feed=accountBroker(account).conversations.mobile;
      for (const path of new Set(paths.map(p=>posix.dirname(p)))) feed.record('', 'drive.changed',{path:path==='.'?'':path});
    }) };
  })();
  const { accounts, drive } = services;
  if (mode === 'single' && accounts.accountCount() > 1) {
    accounts.close();
    throw new Error('已有多账号数据，请使用多账号模式');
  }
  let setup: { email: string; ticket: string; expires: number } | undefined;
  if (mode === 'single' && accounts.accountCount() === 0 && options.initialize) {
    try {
      const email = setupEmail(options.initialize.email);
      if (options.initialize.passwordFile) {
        const newAccount = await accounts.create(email, await passwordFromFile(options.initialize.passwordFile));
        accounts.audit('account.setup', 'ok', newAccount.id);
      } else {
        setup = { email, ticket: randomBytes(32).toString('base64url'), expires: Date.now() + 60 * 60_000 };
        options.initialize.reportLink?.(base.origin + '/account/setup?ticket=' + setup.ticket);
      }
    } catch (error) { accounts.close(); throw error; }
  }
  const mac = new MacExecution(accounts);
  const downloads = new Downloads(options.downloadsDir);
  const site = new Site(options.siteDir);
  const workspaces = options.workspaceDomain ? await WorkspaceHosts.open(options.workspaceDomain, root,
    () => accounts.activeCloudAccounts().map(account => account.id)) : undefined;
  const workspaceOrigin = (accountId: string) => base.protocol + '//' + workspaces!.hostname(accountId) + (base.port ? ':' + base.port : '');
  const localPath = (value: string | null) => value && value.startsWith('/') && !value.startsWith('//') && !value.includes('\\') ? value : '/';
  const pairings = new DevicePairings();
  const stateBus = options.adapters?.stateBus ?? new MemoryStateBus();
  const activeCloud = new Map(accounts.activeCloudAccounts().map((account) => [account.id, account]));
  const maintenance = new Set<string>();
  const activeWorkers = new Map<string, ReturnType<WorkerFactory>>();
  const openWorker = (account: Account) => {
    if (!accounts.account(account.id)) return Promise.reject(new ProtocolError(403, '账号未启用'));
    if (maintenance.has(account.id)) return Promise.reject(new ProtocolError(503,'云端实例正在维护'));
    const prior = activeWorkers.get(account.id);
    if (!activeCloud.has(account.id)) {
      accounts.markCloudActive(account.id);
      activeCloud.set(account.id, account);
    }
    const worker = options.workerFactory(account, previous => accounts.provisionWorker(account.id, previous));
    if (prior !== worker) {
      activeWorkers.set(account.id, worker);
      void worker.then(() => accounts.audit('worker.start', 'ok', account.id),
        () => accounts.audit('worker.start', 'failed', account.id)).catch(() => {});
    }
    return worker;
  };
  const wakeCloud = (account: Account) => { void openWorker(account).catch(() => {}); };
  const gateway = new Gateway(base, openWorker);
  const brokers = new Map<string, ReturnType<typeof createHandoffRouter>>();
  const deviceRequests = new Map<string, Set<ServerResponse>>();
  const running = new Set<Promise<unknown>>();
  const rendering = new Set<string>();

  function listenUrl(req: IncomingMessage) {
    const path = req.url ?? '/';
    const url = new URL(path, base);
    if (url.origin !== base.origin || !path.startsWith('/') || url.pathname.startsWith('//')) throw new ProtocolError(400, '请求地址无效');
    return url;
  }

  function userSession(req: IncomingMessage) {
    const session = accounts.session(cookie(req.headers.cookie,SESSION_COOKIE));
    if (session) accounts.trackLogin(session,clientIp(req,proxies),req.headers['user-agent'] ?? '');
    return session;
  }

  /** Requests that arrived on an account bridge's internal listener rather than the public one. */
  const internalRequests = new WeakSet<IncomingMessage>();
  const suspicionCounts = new Map<string, { minute: number; count: number }>();
  /**
   * Record what a healthy worker never does: a refused request on the internal listener, or the cloud
   * worker's credentials presented on the public entrance. Capped per account and kind so a flood cannot
   * fill the audit log; the host monitor alerts on these actions.
   */
  function suspicious(action: 'internal.denied' | 'cloud-token.public', accountId: string | undefined, req: IncomingMessage, detail: string) {
    const minute = Math.floor(Date.now() / 60_000), key = action + '/' + (accountId ?? '-');
    const entry = suspicionCounts.get(key);
    if (entry?.minute === minute && entry.count >= 20) return;
    suspicionCounts.set(key, entry?.minute === minute ? { minute, count: entry.count + 1 } : { minute, count: 1 });
    if (suspicionCounts.size > 4096) suspicionCounts.clear();
    const ip = action === 'internal.denied' ? req.socket.remoteAddress ?? '' : clientIp(req, proxies);
    const path = (req.url ?? '').split('?')[0].slice(0, 160);
    try { accounts.audit(action, 'denied', accountId, ip, (req.method ?? '') + ' ' + path + (detail ? ' · ' + detail : '')); } catch {}
  }

  function deviceIdentity(req: IncomingMessage, res: ServerResponse, token?: string) {
    const device = accounts.device(token,clientIp(req,proxies));
    if (device?.role === 'cloud' && !internalRequests.has(req)) suspicious('cloud-token.public', device.account.id, req, 'cloud device token');
    if (!device && accounts.deviceRevoked(token)) throw new ProtocolError(401,DEVICE_REVOKED);
    if (device?.role === 'local') {
      const live = deviceRequests.get(device.id) ?? new Set<ServerResponse>();
      live.add(res);
      deviceRequests.set(device.id,live);
      res.once('close',() => { live.delete(res); if (!live.size) deviceRequests.delete(device.id); });
    }
    return device;
  }

  function reconcileRevocations() {
    gateway.reconcile(key => accounts.sessionActive(key));
    mac.reconcile();
    for (const [id,live] of deviceRequests) {
      if (!accounts.deviceActive(id)) for (const response of live) response.destroy();
    }
  }

  function sessionCookie(res: ServerResponse, token: string, age: number) {
    res.setHeader('Set-Cookie', `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}; Secure`);
  }

  function requireSession(req: IncomingMessage) {
    sameOrigin(req, base.origin);
    const session = userSession(req);
    if (!session) throw new ProtocolError(401, '请先登录');
    return session;
  }

  async function formData(req: IncomingMessage) {
    if (req.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') throw new ProtocolError(415, '需要账号表单');
    return Object.fromEntries(new URLSearchParams((await bytes(req,8_192)).toString()));
  }

  async function initializeAccount(req: IncomingMessage, res: ServerResponse, url: URL) {
    sameOrigin(req, base.origin);
    const submitted = req.method === 'POST' ? await formData(req) : undefined;
    const ticket = submitted?.ticket ?? url.searchParams.get('ticket') ?? '';
    if (!setup || setup.expires < Date.now() || accounts.accountCount() || !equalSecret(ticket, setup.ticket)) {
      throw new ProtocolError(404, '初始化链接无效或已使用');
    }
    if (!submitted) return setupPage(res, setup.email, ticket);
    try {
      const account = await accounts.create(setup.email, submitted.password);
      setup = undefined;
      accounts.audit('account.setup', 'ok', account.id, clientIp(req, proxies));
      return redirect(res, '/account/login');
    } catch (error) {
      if (setup && error instanceof ProtocolError && error.status === 400) return setupPage(res, setup.email, ticket, error.message, 400);
      throw error;
    }
  }

  async function pairingRoute(req: IncomingMessage, res: ServerResponse, id: string) {
    if (req.method === 'POST') sameOrigin(req, base.origin);
    const item = pairings.get(id);
    const session = userSession(req);
    if (!session) return redirect(res, '/account/login?pair=' + id);
    if (item.login) {
      if (item.login.key !== session.key) throw new ProtocolError(409, '此配对已经确认');
      return devicePairedPage(res);
    }
    const verify = () => {
      try { accounts.requireFresh(session); }
      catch (error) {
        if (!(error instanceof ProtocolError) || error.status !== 428) throw error;
        return accounts.hasTotp(session.account.id) ? 'totp' as const : 'password' as const;
      }
    };
    const origin = () => ({name:item.name,peer:item.peer,created:pairings.created(item),viewer:clientIp(req,proxies),now:Date.now()});
    if (req.method === 'GET') return devicePairingPage(res,id,origin(),session.account.email,verify());
    const input = await formData(req);
    if (session.account.id !== accounts.account(session.account.id)?.id) throw new ProtocolError(403, '账号未启用');
    try {
      if (verify()) await accounts.reverify(session,input.code,input.password,clientIp(req,proxies));
      accounts.requireFresh(session);
      pairings.approve(id,input.pairingCode,session);
      accounts.audit('pairing.approve','ok',session.account.id,clientIp(req,proxies),item.peer);
      return devicePairedPage(res);
    } catch (error) {
      if (!(error instanceof ProtocolError) || error.status === 410) throw error;
      return devicePairingPage(res,id,origin(),session.account.email,verify(),error.message,error.status);
    }
  }

  async function devicePairingApi(req: IncomingMessage, res: ServerResponse, path: string) {
    sameOrigin(req, base.origin);
    const ip = clientIp(req,proxies);
    const input = await data(req,4096);
    if (path.endsWith('/start')) {
      const started = pairings.begin(input.challenge,input.name,ip);
      return json(res,201,{...started,authorizationUrl:base.origin + '/account/pair/' + started.id});
    }
    if (path.endsWith('/cancel')) {
      pairings.cancel(input.id,input.verifier);
      return json(res,200,{ok:true});
    }
    const result = pairings.complete(input.id,input.verifier,(login,name) => {
      const account = accounts.account(login.account.id);
      if (!account || !accounts.sessionActive(login.key,account.id)) throw new ProtocolError(410, '授权会话已失效，请重新配对');
      accounts.requireFresh(login);
      const newDevice = accounts.issueDevice(account,name,[account.spaceId],true);
      accounts.audit('device.issue','ok',account.id,ip,newDevice.id);
      return {accountId:account.id,spaceId:account.spaceId,deviceId:newDevice.id,deviceToken:newDevice.token};
    });
    return result ? json(res,200,result) : json(res,202,{pending:true});
  }

  async function login(req: IncomingMessage, res: ServerResponse, form: boolean, second = false, mobile = false) {
    sameOrigin(req, base.origin);
    const input = form ? await formData(req) : await data(req,8_192);
    const ip = clientIp(req,proxies);
    const pair = form && pairingId(input.pair) ? input.pair : undefined;
    try {
      if (pair) pairings.get(pair);
      const result = second ? accounts.finishLogin(input.challenge,input.code,ip,req.headers['user-agent']) :
        await accounts.login(input.email,input.password,ip,req.headers['user-agent']);
      if ('challenge' in result) {
        if (form) return challengePage(res,result.challenge,undefined,undefined,pair);
        return json(res,202,{challenge:result.challenge,totp:true});
      }
      if (mobile) {
        const device = accounts.issueMobile(result,ip,input.platform === 'android' ? 'android' : 'ios');
        accounts.audit('mobile.login','ok',result.account.id,ip,device.deviceId);
        return json(res,200,device);
      }
      const previous = userSession(req);
      if (previous) { accounts.logout(previous); gateway.revoke(previous.key); }
      sessionCookie(res,result.token,result.duration/1000);
      if (form) redirect(res,pair ? '/account/pair/' + pair : '/account');
      else json(res,200,{user:{id:result.account.id,email:result.account.email}});
    } catch (error) {
      if (!form || !(error instanceof ProtocolError)) throw error;
      if (second && typeof input.challenge === 'string') return challengePage(res,input.challenge,error.message,error.status,pair);
      loginPage(res,error.message,error.status,pair);
    }
  }

  async function security(req: IncomingMessage, res: ServerResponse, path: string, session: Login & {deviceId?: string} = requireSession(req)) {
    const id = session.account.id;
    const ip = clientIp(req,proxies);
    const form = path.startsWith('/account/');
    const input = form ? await formData(req) : await data(req,8_192);
    const action = path.split('/').at(-1);
    const destination = action === 'verify' && input.destination === 'connections' ? 'connections' : 'security';
    try {
      if (action === 'verify') await accounts.reverify(session,input.code,input.password,ip,input.purpose === 'mac');
      else if (action === 'begin') {
        const setup = await accounts.beginTotp(session,input.currentPassword ?? input.current_password,ip);
        if (form) return totpSetupPage(res,setup.secret,await QRCode.toDataURL(setup.uri,{width:240,margin:2}));
        return json(res,200,setup);
      } else if (action === 'confirm') {
        const recoveryCodes = accounts.confirmTotp(session,input.code,ip);
        reconcileRevocations();
        if (form) return recoveryPage(res,recoveryCodes);
        return json(res,200,{recoveryCodes});
      } else if (action === 'disable') await accounts.disableTotp(session,input.password,input.code,ip);
      else if (action === 'password') await accounts.changePassword(session,input.password,input.currentPassword ?? input.current_password,input.code,ip);
      else throw new ProtocolError(404,'安全设置不存在');
      if (['confirm','disable','password'].includes(action ?? '')) reconcileRevocations();
      if (form) return redirect(res,'/account/'+destination);
      return json(res,200,{ok:true});
    } catch (error) {
      if (form && error instanceof ProtocolError) {
        const totp = accounts.hasTotp(id);
        if (error.status === 428 || action === 'verify') {
          return verifyPage(res,totp,destination,action === 'verify' ? error.message : undefined,error.status);
        }
        return securityPage(res,totp,error.message,error.status);
      }
      throw error;
    }
  }

  function logout(req: IncomingMessage, res: ServerResponse, form: boolean) {
    sameOrigin(req, base.origin);
    const session = userSession(req);
    if (session) {
      accounts.logout(session); reconcileRevocations();
      accounts.audit('logout', 'ok', session.account.id, clientIp(req, proxies));
    }
    sessionCookie(res, '', 0);
    if (form) {
      res.setHeader('Clear-Site-Data', '"storage", "cache"');
      redirect(res, '/account/login');
    } else json(res, 200, { ok: true });
  }

  function resolveDrive(req: IncomingMessage, res: ServerResponse, internal: boolean) {
    if (req.headers.authorization !== undefined) {
      const device = deviceIdentity(req,res,bearer(req));
      if (!device) throw new ProtocolError(401, '无效或已撤销的设备凭证');
      if ((device.role === 'cloud') !== internal) throw new ProtocolError(403, '设备不可使用此入口');
      return device.account;
    }
    if (internal) throw new ProtocolError(403, '内部入口需要云端凭证');
    return requireSession(req).account;
  }

  async function driveRoute(req: IncomingMessage, res: ServerResponse, url: URL, internal: boolean, workerAccount?:string) {
    const path = url.pathname.replace(/^\/api\/v1\/drive/, '');
    if (internal && path.startsWith('/devices')) throw new ProtocolError(403, '设备管理需要公网账号入口');
    if (req.method === 'POST' && path === '/devices') {
      const session = requireSession(req);
      accounts.requireFresh(session);
      const input = await data(req);
      const device = accounts.issueDevice(session.account, input.name, input.scopes);
      accounts.audit('device.issue', 'ok', session.account.id, clientIp(req, proxies), device.id);
      return json(res, 200, device);
    }
    const revoke = /^\/devices\/([a-f\d-]{36})\/revoke$/i.exec(path);
    if (req.method === 'POST' && revoke) {
      const session = requireSession(req);
      accounts.requireFresh(session);
      accounts.revoke(session.account, revoke[1]);
      reconcileRevocations();
      accounts.audit('device.revoke', 'ok', session.account.id, clientIp(req, proxies), revoke[1]);
      return json(res, 200, { ok: true });
    }

    const account = resolveDrive(req,res,internal);
    if (workerAccount && workerAccount !== account.id) throw new ProtocolError(403, '设备不可使用此入口');
    if (req.method === 'GET' && path === '/spaces') {
      return json(res, 200, { spaces: [{ id: account.spaceId, name: '我的网盘', kind: 'personal', writable: true }] });
    }
    const space = /^\/spaces\/([a-f\d-]{36})\/(tree|file|mkdir|move|remove|uploads)$/i.exec(path);
    if (space) {
      if (space[1] !== account.spaceId) throw new ProtocolError(403, '无权访问该工作区');
      if (req.method === 'GET' && space[2] === 'tree') return json(res, 200, drive.tree(account));
      if (req.method === 'GET' && space[2] === 'file') {
        const { entry, stream } = drive.download(account, url.searchParams.get('path'), url.searchParams.get('etag'));
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': entry.size, 'x-content-sha256': entry.sha256,
          'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        return pipeline(stream, res);
      }
      if (req.method === 'POST') {
        const input = await data(req);
        if (space[2] === 'mkdir') return json(res, 200, drive.mkdir(account, input.path));
        if (space[2] === 'move') return json(res, 200, drive.move(account, input.path, input.to, input.etag));
        if (space[2] === 'remove') { drive.remove(account, input.path, input.etag); return json(res, 200, { ok: true }); }
        if (space[2] === 'uploads') return json(res, 200, await drive.initUpload(account, input));
      }
    }
    const upload = /^\/uploads\/([a-f\d-]{36})\/(?:chunks\/(\d+)|(complete))$/i.exec(path);
    if (req.method === 'POST' && upload) {
      if (upload[3]) { await data(req); return json(res, 200, await drive.complete(account, upload[1])); }
      if (req.headers['content-type'] !== 'application/octet-stream') throw new ProtocolError(415, '需要二进制分片');
      await drive.chunk(account, upload[1], Number(upload[2]), await bytes(req, CHUNK_SIZE));
      return json(res, 200, { ok: true });
    }
    throw new ProtocolError(404, '网盘接口不存在');
  }

  async function broker(req: IncomingMessage, res: ServerResponse, account: Account, path: string, internal: boolean) {
    const token = bearer(req);
    const local = equalSecret(token, account.localToken);
    const cloud = matchesDigest('Bearer ' + (token ?? ''), account.workerToken);
    const header = req.headers['x-harness-device'];
    const deviceToken = typeof header === 'string' ? header : undefined;
    const browserPaired = !internal && !local && token && deviceToken && equalSecret(deviceToken,token);
    if (!internal && cloud) suspicious('cloud-token.public', account.id, req, 'worker token');
    const health = path.split('?')[0] === '/v1/health' && req.method === 'GET';
    if (internal ? !cloud : !local && !browserPaired) throw new ProtocolError(403, '对话配对不属于该账号');
    if (!health || browserPaired) {
      const device = deviceIdentity(req,res,deviceToken);
      if (device?.account.id !== account.id || device.role !== (internal ? 'cloud' : 'local')) {
        throw new ProtocolError(401, '对话同步设备未授权');
      }
      if (browserPaired) {
        if (device.role !== 'local' || !device.browserPaired) throw new ProtocolError(403, '对话配对不属于该账号');
        req.headers.authorization = 'Bearer ' + account.localToken;
      }
    }
    if (path === '/v1/web-pdf' && req.method === 'POST') {
      if (!cloud) throw new ProtocolError(403, '网页转 PDF 需要云端设备授权');
      if (!options.renderPdf) throw new ProtocolError(503, '当前云端尚未启用 Chromium PDF 渲染');
      const input = await data(req, 24_576);
      let url: URL;
      try { url = pageUrl(input.url); }
      catch (error) { throw new ProtocolError(400, (error as Error).message); }
      if (rendering.has(account.id) || rendering.size >= 4) throw new ProtocolError(429, '网页转 PDF 正忙，请稍后重试');
      rendering.add(account.id);
      const cancelled = new AbortController();
      const close = () => cancelled.abort();
      res.once('close', close);
      try {
        const pdf = await options.renderPdf(url, AbortSignal.any([cancelled.signal, AbortSignal.timeout(52_000)]));
        res.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': pdf.length, 'Cache-Control': 'no-store' }).end(pdf);
        return;
      } finally {
        res.removeListener('close', close);
        rendering.delete(account.id);
      }
    }
    req.url = path;
    return accountBroker(account).handle(req,res);
  }

  function accountBroker(account: Account) {
    let router = brokers.get(account.id);
    if (!router) {
      router = createHandoffRouter({ spaceId: account.spaceId, localToken: account.localToken, workerDigest: () => accounts.account(account.id)?.workerToken,
        macAccess: {
          consume: (handle,required,reserve) => mac.consume(account.id,handle,required,reserve),
          check: (actor,extend) => mac.check(actor,extend,account.id),
          retain: (actor,cancel) => mac.retain(actor,cancel),
          auditGrant: (target,enabled,ip) => accounts.audit('mac.grant',enabled ? 'enabled' : 'disabled',account.id,ip,target),
          audit: (op,conversation,actor,result) => mac.audit(account.id,op,conversation,actor,result),
        },
        database: join(root, 'sync', account.id + '.sqlite'), stores: options.adapters?.brokerStore?.(account, stateBus, account.spaceId + '/conversations'),
        stateBus, wakeCloud: () => wakeCloud(account) });
      brokers.set(account.id, router);
    }
    return router;
  }

  async function connections(req: IncomingMessage, res: ServerResponse, path: string, session: Login & {deviceId?: string} = requireSession(req)) {
    const ip = clientIp(req,proxies);
    const accountId = session.account.id;
    const form = path.startsWith('/account/');
    if (req.method === 'GET') {
      const devices = accounts.devicesFor(accountId), sessions = accounts.sessionsFor(session);
      if (form) return connectionsPage(res,devices,sessions,base.origin);
      return json(res,200,{devices:session.deviceId ? devices.map(d=>({...d,current:d.id===session.deviceId})) : devices,sessions});
    }
    try { accounts.requireFresh(session); }
    catch (error) {
      if (form && error instanceof ProtocolError && error.status === 428) return verifyPage(res,accounts.hasTotp(accountId),'connections');
      throw error;
    }
    const input = form ? await formData(req) : await data(req);
    accounts.requireFresh(session);
    const target = typeof input.id === 'string' ? input.id : '';
    if (path.endsWith('/sessions')) {
      accounts.revokeBrowser(session,target);
      accounts.audit('session.revoke','ok',accountId,ip,target);
    } else if (path.endsWith('/devices')) {
      if (target === 'others') {
        const keep = typeof input.keep === 'string' ? input.keep : session.deviceId;
        if (!accounts.devicesFor(accountId).some(device => device.id === keep)) throw new ProtocolError(400,'请选择要保留的本机');
        accounts.revokeOtherDevices(accountId,keep);
      }
      else if (/^[a-f0-9-]{36}$/i.test(target)) accounts.revoke(session.account,target);
      else throw new ProtocolError(400,'设备标识无效');
      accounts.audit('device.revoke','ok',accountId,ip,target);
    } else throw new ProtocolError(404,'管理入口不存在');
    reconcileRevocations();
    if (form) return redirect(res,'/account/connections');
    return json(res,200,{ok:true});
  }

  function enterWorkspace(req: IncomingMessage, res: ServerResponse, to: string) {
    const token = cookie(req.headers.cookie, SESSION_COOKIE);
    const session = userSession(req);
    if (!token || !session) return redirect(res, '/account/login');
    let ticket: string;
    try { ticket = workspaces!.ticket(token, session.account.id); }
    catch { throw new ProtocolError(429, '请求过多，请稍后再试'); }
    return redirect(res, workspaceOrigin(session.account.id) + '/__harness/enter?' + new URLSearchParams({ ticket, to }));
  }

  /** The workspace origin: only the workspace itself and the two verification calls its page makes. */
  function workspaceSession(req: IncomingMessage, accountId: string | undefined) {
    if (!accountId) return;
    const token = workspaces!.session(cookie(req.headers.cookie, WORKSPACE_COOKIE), accountId);
    const session = token ? accounts.session(token) : undefined;
    return session?.account.id === accountId ? session : undefined;
  }

  async function workspaceRoute(req: IncomingMessage, res: ServerResponse, url: URL) {
    const path = url.pathname, method = req.method;
    const accountId = workspaces!.account(req.headers.host);
    const navigate = method === 'GET' && (path === '/' || req.headers['sec-fetch-mode'] === 'navigate');
    const toAccount = () => redirect(res, base.origin + '/account/workspace?' + new URLSearchParams({ to: path + url.search }));
    if (base.protocol === 'https:') res.setHeader('Strict-Transport-Security', HSTS);
    if (!accountId) {
      if (navigate) return toAccount();
      throw new ProtocolError(404, '工作区不存在');
    }
    if (method === 'GET' && path === '/__harness/enter') {
      res.setHeader('Referrer-Policy', 'no-referrer');
      const issued = workspaces!.redeem(url.searchParams.get('ticket'), accountId, token => accounts.session(token)?.expires);
      if (!issued) return redirect(res, base.origin + '/account/login');
      res.setHeader('Set-Cookie', `${WORKSPACE_COOKIE}=${issued.cookie}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${issued.maxAge}; Secure`);
      return redirect(res, localPath(url.searchParams.get('to')));
    }
    // Account pages live only on the account origin.
    if (path === '/account' || path.startsWith('/account/')) {
      if (method === 'GET') return redirect(res, base.origin + path + url.search);
      throw new ProtocolError(404, '账号页面不存在');
    }
    const session = workspaceSession(req, accountId);
    if (!session) {
      if (navigate) return toAccount();
      throw new ProtocolError(401, '请先登录');
    }
    accounts.trackLogin(session, clientIp(req, proxies), req.headers['user-agent'] ?? '');
    sameOrigin(req, workspaceOrigin(accountId));
    if (method === 'GET' && path === '/api/v1/security') {
      return json(res, 200, { totp: accounts.hasTotp(accountId), remoteExecutionWindowSeconds: REMOTE_EXECUTION_WINDOW_SECONDS });
    }
    if (method === 'POST' && path === '/api/v1/security/verify') return security(req, res, path, session);
    // Devices, pairing, credentials, sessions, drive and sync are refused here even with a valid workspace cookie.
    if (path.startsWith('/api/v1/') || path.startsWith('/sync/') || path.startsWith('/__harness/') || path === '/healthz') {
      throw new ProtocolError(404, '工作区地址不提供此接口');
    }
    // Requests that may reach the paired computer carry a single-use ticket naming the signed-in browser; reading a
    // computer's conversations or attachments needs one as much as acting there does.
    const contextual = method === 'POST' && ['/' + PANEL_ROUTE, '/' + PANEL_REMOTE_UPLOAD_ROUTE].includes(path) ||
      method === 'GET' && path === '/' + PANEL_ATTACHMENT_ROUTE;
    return gateway.serve(req, res, path + url.search, session, contextual ? mac.issue(session, clientIp(req, proxies)) : undefined);
  }

  async function route(req: IncomingMessage, res: ServerResponse, internal: boolean, workerAccount?:string) {
    const url = listenUrl(req);
    const path = url.pathname;
    const method = req.method;
    if (!internal && base.protocol === 'https:') res.setHeader('Strict-Transport-Security', HSTS);
    if (path.startsWith('/account') || path.startsWith('/api/v1/') || path.startsWith('/sync/') || path === '/healthz') {
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Referrer-Policy', 'no-referrer');
    }
    // Caddy asks before requesting a certificate. It calls directly over loopback, never through the public proxy.
    if (method === 'GET' && path === '/__harness/tls' && !internal && !req.headers['x-forwarded-for'] &&
        ['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '')) {
      const name = (url.searchParams.get('domain') ?? '').toLowerCase();
      const allowed = name === base.hostname || Boolean(workspaces?.certifiable(name));
      res.writeHead(allowed ? 200 : 404, { 'Cache-Control': 'no-store' }).end();
      return;
    }
    if (!internal && workspaces?.isWorkspace(req.headers.host)) return workspaceRoute(req, res, url);
    if (method === 'GET' && path === CAPABILITIES_PATH) {
      return json(res, 200, {
        name: 'Harness Sync', version: PLUGIN_VERSION, minPluginVersion: MINIMUM_PLUGIN_VERSION,
        mobileApiVersion: 2, remoteExecutionWindowSeconds: REMOTE_EXECUTION_WINDOW_SECONDS,
        features: { mobileApi:true,mobilePermission:true,mobileModel:true,mobileAsr:true,mobileDrive:true,mobileAccount:true,mobileQuestions:true, sync: true, cloudInstance: true, remoteControl: true, totp: Boolean(options.masterKeyFile),
          passkey: false, billing: false, notifications: false, scheduledTasks: false, imageGen: false,
          videoGen: false, asr: true, search: false, webPdf: Boolean(options.renderPdf) },
        loginMethods: ['password','browserPairing'],
      });
    }
    if (internal && !path.startsWith('/api/v1/drive/') && !path.startsWith('/sync/') && path !== '/healthz') throw new ProtocolError(403, '内部入口仅提供云端同步');

    if (path.startsWith('/api/v1/mobile/')) {
      sameOrigin(req,base.origin);
      if (method === 'POST' && ['/api/v1/mobile/login','/api/v1/mobile/login/totp'].includes(path))
        return login(req,res,false,path.endsWith('/totp'),true);
      const ip = clientIp(req,proxies), session = accounts.mobileLogin(bearer(req),ip);
      if (!session) throw new ProtocolError(401,'App 设备令牌无效或过期');
      const active = () => accounts.sessionActive(session.key,session.account.id);
      const resource = path.slice('/api/v1/mobile'.length);
      if (method === 'GET' && resource === '/account') {
        return json(res,200,{email:session.account.email,totp:accounts.hasTotp(session.account.id)});
      }
      if ((method === 'GET' && resource === '/connections') ||
          (method === 'POST' && ['/connections/devices','/connections/sessions'].includes(resource))) {
        return connections(req,res,path,session);
      }
      if (method === 'POST' && ['/security/password','/security/begin','/security/confirm','/security/disable'].includes(resource)) {
        return security(req,res,path,session);
      }
      if (method === 'POST' && resource === '/logout') {
        accounts.logout(session);
        reconcileRevocations();
        accounts.audit('mobile.logout','ok',session.account.id,ip,session.deviceId);
        return json(res,200,{ok:true});
      }
      const cancel = new AbortController();
      const release = mac.retain({session:session.key,ip,requestId:''},() => { cancel.abort(); res.destroy(); });
      res.once('close',() => { release(); cancel.abort(); });
      return mobileApi(req,res,url,{session,ip,accounts,drive,broker:accountBroker(session.account),active,
        openWorker:()=>openWorker(session.account),issue:()=>mac.issue(session,ip),origin:base,signal:cancel.signal});
    }
    if (path === '/account/setup' && (method === 'GET' || method === 'POST')) return initializeAccount(req, res, url);
    if (method === 'GET' && path === '/healthz') return json(res, 200, { ok: true });
    // English pages are public like their Chinese counterparts; the home pages exist only when the operator supplies them.
    if (method === 'GET' && path === '/en') {
      const html = await site.page('en');
      if (html) return sitePage(res, html, 'en');
      return redirect(res, '/en/downloads');
    }
    if (method === 'GET' && path === '/en/downloads') {
      return downloadsPage(res, await downloads.list(), Boolean(userSession(req)), 'en', await site.page('en') ? '/en' : '/');
    }
    // Client releases are public: the plugin and App are open source, so anyone may read and fetch them.
    if (method === 'GET' && (path === '/downloads' || path.startsWith('/downloads/'))) {
      const session = userSession(req);
      if (path === '/downloads') return downloadsPage(res, await downloads.list(), Boolean(session));
      const file = await downloads.find(path.slice('/downloads/'.length));
      if (!file) throw new ProtocolError(404, '下载文件不存在');
      // Anonymous downloads appear only in the proxy access log, so strangers cannot grow the audit table.
      if (session) accounts.audit('client.download', 'ok', session.account.id, clientIp(req, proxies), file.name);
      res.writeHead(200, { 'Content-Type': contentTypes[file.kind], 'Content-Length': file.size,
        'Content-Disposition': 'attachment; filename="' + file.name + '"', 'Cache-Control': 'no-cache',
        'X-Content-Type-Options': 'nosniff' });
      const stream = downloads.open(file);
      res.once('close', () => stream.destroy());
      return void stream.on('error', () => res.destroy()).pipe(res);
    }
    if (method === 'GET' && ['/account/connections','/api/v1/connections'].includes(path) ||
        method === 'POST' && /^\/(?:account|api\/v1)\/connections\/(?:devices|sessions)$/.test(path)) {
      return connections(req,res,path);
    }
    if (method === 'POST' && ['/api/v1/pairing/start','/api/v1/pairing/complete','/api/v1/pairing/cancel'].includes(path)) {
      return devicePairingApi(req,res,path);
    }
    const pair = path.startsWith('/account/pair/') && path.slice('/account/pair/'.length);
    if (pairingId(pair) && (method === 'GET' || method === 'POST')) return pairingRoute(req,res,pair);
    if (method === 'GET' && path === '/account/login') {
      const pair = url.searchParams.get('pair');
      if (pairingId(pair)) {
        pairings.get(pair);
        return userSession(req) ? redirect(res,'/account/pair/' + pair) : loginPage(res,undefined,undefined,pair);
      }
      return userSession(req) ? redirect(res, '/account') : loginPage(res);
    }
    if (method === 'POST' && (path === '/account/login' || path === '/api/v1/login')) return login(req, res, path === '/account/login');
    if (method === 'POST' && (path === '/account/login/totp' || path === '/api/v1/login/totp')) return login(req,res,path.startsWith('/account/'),true);
    if (method === 'POST' && (path.startsWith('/account/security/') || path.startsWith('/api/v1/security/'))) return security(req,res,path);
    if (method === 'GET' && path === '/api/v1/security') {
      const session = requireSession(req);
      return json(res,200,{totp:accounts.hasTotp(session.account.id),remoteExecutionWindowSeconds:REMOTE_EXECUTION_WINDOW_SECONDS});
    }
    if (method === 'POST' && (path === '/account/logout' || path === '/api/v1/logout')) return logout(req, res, path === '/account/logout');
    if (method === 'GET' && (path === '/account' || path === '/account/security')) {
      const session = userSession(req);
      if (!session) return redirect(res,'/account/login');
      const totp = accounts.hasTotp(session.account.id);
      return path === '/account' ? accountPage(res,session.account.email,totp) : securityPage(res,totp);
    }
    if (method === 'GET' && path === '/account/pairing.json') {
      const session = requireSession(req);
      const {account} = session;
      try { accounts.requireFresh(session); }
      catch (error) {
        if (req.headers['sec-fetch-mode'] === 'navigate') return verifyPage(res,accounts.hasTotp(account.id),'connections');
        throw error;
      }
      accounts.audit('pairing.download', 'ok', account.id, clientIp(req, proxies));
      res.setHeader('Content-Disposition', 'attachment; filename="local.json"');
      return json(res, 200, { role: 'local', spaceId: account.spaceId, url: base.origin + '/sync/' + account.id, token: account.localToken });
    }
    if (!internal && method === 'POST' && path === '/api/v1/pairing/device/revoke') {
      const device = deviceIdentity(req,res,bearer(req));
      if (device?.role !== 'local') throw new ProtocolError(401, '设备未授权');
      accounts.revoke(device.account,device.id);
      accounts.audit('device.revoke','ok',device.account.id,clientIp(req,proxies),device.id);
      res.once('finish',reconcileRevocations);
      return json(res,200,{ok:true});
    }
    if (path.startsWith('/api/v1/drive/')) return driveRoute(req, res, url, internal, workerAccount);
    if (path.startsWith('/sync/')) {
      const match = /^\/sync\/([a-f\d-]{36})(\/v1\/.*)$/i.exec(path);
      const account = match && accounts.account(match[1]);
      if (!match || !account) throw new ProtocolError(404, '对话同步入口不存在');
      if (workerAccount && workerAccount !== account.id) throw new ProtocolError(403, '设备不可使用此入口');
      return broker(req, res, account, match[2] + url.search, internal);
    }
    if (method === 'GET' && (path === '/account/downloads' || path.startsWith('/account/downloads/'))) {
      return redirect(res, path.slice('/account'.length));
    }
    if (method === 'GET' && path === '/account/workspace' && workspaces) return enterWorkspace(req, res, localPath(url.searchParams.get('to')));
    if (path.startsWith('/account/')) throw new ProtocolError(404, '账号页面不存在');
    const session = userSession(req);
    // Visitors without any session see the operator's home page when one is configured; an expired session still goes straight to sign-in.
    if (!session && method === 'GET' && path === '/' && !cookie(req.headers.cookie, SESSION_COOKIE)) {
      const html = await site.page('zh');
      if (html) return sitePage(res, html, 'zh');
    }
    if (!session && method === 'GET' && (path === '/' || req.headers['sec-fetch-mode'] === 'navigate')) return redirect(res, '/account/login');
    if (!session) throw new ProtocolError(401, '请先登录');
    if (workspaces) {
      // The account origin never serves workspace content; navigations move to the workspace's own origin.
      if (method === 'GET' && (path === '/' || req.headers['sec-fetch-mode'] === 'navigate')) return enterWorkspace(req, res, path + url.search);
      throw new ProtocolError(404, '云端工作区已迁到独立地址，请刷新页面');
    }
    sameOrigin(req, base.origin);
    // Requests that may reach the paired computer carry a single-use ticket naming the signed-in browser; reading a
    // computer's conversations or attachments needs one as much as acting there does.
    const contextual = method === 'POST' && ['/' + PANEL_ROUTE, '/' + PANEL_REMOTE_UPLOAD_ROUTE].includes(path) ||
      method === 'GET' && path === '/' + PANEL_ATTACHMENT_ROUTE;
    return gateway.serve(req, res, path + url.search, session, contextual ? mac.issue(session,clientIp(req,proxies)) : undefined);
  }

  const listener = (internal: boolean, workerAccount?: string) => createServer({ headersTimeout: 15_000, requestTimeout: 120_000 }, (req, res) => {
    if (internal) internalRequests.add(req);
    const operation = route(req, res, internal, workerAccount).catch((error) => {
      // A missing drive file is a normal sync race; an unknown sync account or any 401/403 is not.
      if (internal && error instanceof ProtocolError &&
          ([401, 403].includes(error.status) || error.status === 404 && error.message === '对话同步入口不存在')) {
        suspicious('internal.denied', workerAccount, req, String(error.status));
      }
      if (res.destroyed) return;
      if (res.headersSent) { res.destroy(); return; }
      if (error instanceof ProtocolError) json(res, error.status, { error: error.message });
      else {
        console.error('[Harness Platform] 请求失败', error instanceof Error ? error.name : 'Error');
        json(res, 500, { error: '服务器请求失败' });
      }
    });
    running.add(operation);
    void operation.finally(() => running.delete(operation));
  });

  const server = listener(false);
  const internalServer = listener(true);
  const internalListeners = new Map<string, {host:string; server:typeof internalServer}>();
  const closeListener = (s: typeof server) => new Promise<void>(done => { s.close(() => done()); s.closeAllConnections(); });
  async function releaseGateway(accountId: string) {
    const instance = internalListeners.get(accountId);
    if (!instance) return;
    internalListeners.delete(accountId);
    await closeListener(instance.server);
  }
  async function bindGateway(accountId: string, host: string, port: number) {
    if (internalListeners.get(accountId)?.host === host) return;
    await releaseGateway(accountId);
    const scoped = listener(true,accountId);
    scoped.on('upgrade',(_req,socket)=>socket.destroy());
    scoped.listen(port,host);
    await once(scoped,'listening');
    internalListeners.set(accountId,{host,server:scoped});
  }
  internalServer.on('upgrade', (_req, socket) => socket.destroy());
  server.on('upgrade', (req, socket, head) => {
    try {
      const url = listenUrl(req);
      if (workspaces) {
        if (!workspaces.isWorkspace(req.headers.host)) throw new ProtocolError(404, '云端工作区已迁到独立地址');
        const accountId = workspaces.account(req.headers.host);
        sameOrigin(req, accountId ? workspaceOrigin(accountId) : '', true);
        const session = workspaceSession(req, accountId);
        if (req.headers.upgrade?.toLowerCase() !== 'websocket' || !session) throw new ProtocolError(401, '请先登录');
        void gateway.upgrade(req, socket, head, url.pathname + url.search, session).catch(() => socket.destroy());
        return;
      }
      sameOrigin(req, base.origin, true);
      const session = userSession(req);
      if (req.headers.upgrade?.toLowerCase() !== 'websocket' || !session) throw new ProtocolError(401, '请先登录');
      void gateway.upgrade(req, socket, head, url.pathname + url.search, session).catch(() => socket.destroy());
    } catch { socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'); }
  });

  let retries: ReturnType<typeof setInterval> | undefined;
  let revocations: ReturnType<typeof setInterval> | undefined;
  server.once('listening', () => {
    const resume = () => {
      for (const id of accounts.staleWorkers()) {
        if (options.disableWorker && !maintenance.has(id)) {
          maintenance.add(id);
          void options.disableWorker(id).then(() => {
            activeCloud.delete(id);
            activeWorkers.delete(id);
            accounts.workerRemoved(id);
          }).catch(() => {}).finally(() => maintenance.delete(id));
        }
      }
      for (const {id,generation} of accounts.queuedRestarts()) {
        if (!options.restartWorker || maintenance.has(id)) continue;
        const account = accounts.account(id);
        if (!account) continue;
        maintenance.add(id);
        accounts.invalidateWorker(id);
        void options.restartWorker(id).then(() => {
          accounts.restartCompleted(id,generation);
          maintenance.delete(id);
          wakeCloud(account);
        }).catch(() => maintenance.delete(id));
      }
      for (const account of activeCloud.values()) if (!maintenance.has(account.id)) wakeCloud(account);
    };
    resume();
    retries = setInterval(resume, 20_000);
    retries.unref();
    revocations = setInterval(reconcileRevocations,250);
    revocations.unref();
  });

  let shutdown: Promise<void> | undefined;
  return {
    accounts, server, internalServer, bindGateway, releaseGateway,
    close() {
      return shutdown ??= (async () => {
        clearInterval(retries);
        clearInterval(revocations);
        gateway.close();
        await Promise.all([server,internalServer,...[...internalListeners.values()].map(instance => instance.server)].map(closeListener));
        await Promise.allSettled(running);
        for (const broker of brokers.values()) broker.close();
        accounts.close();
      })();
    },
  };
}

interface Config {
  dataDir: string;
  masterKeyFile?: string;
  trustedProxies?: string[];
  publicUrl: string;
  workspaceDomain?: string;
  /** Directory of client release files (.apk, .tgz) published to everyone at /downloads. */
  downloadsDir?: string;
  /** Directory with optional public home pages: index.html for / and en.html for /en. */
  siteDir?: string;
  /** Run account containers under their own UIDs. Defaults to on for Linux Docker hosts. */
  separateWorkerUsers?: boolean;
  /** Per-account instance directory cap in MiB, backed by a mounted ext4 image. Off unless set. */
  instanceQuotaMiB?: number;
  /**
   * Unix socket of the root worker helper. When set the platform runs without Docker access: the helper starts
   * and stops account workers and renders PDFs from its own root-owned config, and image, plugin, profile,
   * limits, separateWorkerUsers and instanceQuotaMiB here are ignored; chromiumSeccompProfile only turns PDF export on.
   */
  workerHelper?: string;
  host?: string;
  internalPort: number;
  limits?: Partial<import('./platform/container-limits.js').ContainerLimits>;
  port: number;
  mode?: 'single' | 'multi';
  adminEmail?: string;
  instanceRoot?: string;
  staticWorkerUrl?: string;
  image?: string;
  plugin?: string;
  profile?: string;
  workspacePath?: string;
  chromiumSeccompProfile?: string;
}

async function configFile(): Promise<Config> {
  if (process.env.HARNESS_PLATFORM_CONFIG) {
    const config = await loadPrivate(process.env.HARNESS_PLATFORM_CONFIG) as Config;
    if (!config || typeof config.dataDir !== 'string' || !config.dataDir) throw new Error('请配置独立服务数据目录');
    if (config.mode !== undefined && config.mode !== 'single' && config.mode !== 'multi') throw new Error('mode 必须是 single 或 multi');
    return { ...config, dataDir: resolve(config.dataDir) };
  }
  if (process.env.HARNESS_DEPLOYMENT_MODE === 'single') {
    return {mode:'single', dataDir:'/data', masterKeyFile:'/security/master.key', instanceRoot:'/instance',
      staticWorkerUrl:'http://harness-backend:3081', adminEmail:process.env.HARNESS_ADMIN_EMAIL,
      publicUrl:process.env.HARNESS_PUBLIC_URL ?? '', port:14443, internalPort:14444};
  }
  throw new Error('请设置 HARNESS_PLATFORM_CONFIG，指向权限为 0600 的 JSON 配置');
}

async function startSingle(config: Config) {
  const publicUrl = publicBase(config.publicUrl);
  const data = config.dataDir;
  await secureDataTree(data);
  if (process.env.HARNESS_DEPLOYMENT_MODE === 'single' && config.masterKeyFile === '/security/master.key') {
    await initializeMasterKey(config.masterKeyFile, data);
  }
  if (!config.instanceRoot || !config.staticWorkerUrl) throw new Error('单账号模式需要 instanceRoot 和 staticWorkerUrl');
  const root = await realpath(config.instanceRoot);
  for (const name of ['home','workspace','run']) await secureDataTree(join(root, name));
  const workers = new StaticWorker({ root, target:new URL(config.staticWorkerUrl), publicUrl, internalPort:config.internalPort });
  let front = '127.0.0.1', back = '127.0.0.1', proxies = config.trustedProxies;
  if (process.env.HARNESS_DEPLOYMENT_MODE === 'single') {
    const address = async (name: string) => {
      for (let remaining = 60; remaining > 0; remaining--) {
        const ip = await lookup(name, {family:4}).catch(() => undefined);
        if (ip) return ip.address;
        await delay(500);
      }
      throw new Error('找不到 Compose 内部网络地址 ' + name);
    };
    [front,back] = await Promise.all([address('platform-front'),address('platform-back')]);
    proxies = [await address('caddy-front')];
  }
  const platform = await createPlatform({ ...config, trustedProxies:proxies, workerFactory:workers.open,
    initialize:config.adminEmail ? {email:config.adminEmail, passwordFile:process.env.ADMIN_PASSWORD_FILE || undefined,
      reportLink: url => console.log('一次性初始化链接（60 分钟有效） ' + url)} : undefined,
    disableWorker:id => workers.disable(id), restartWorker:id => workers.restart(id) });
  platform.internalServer.listen(config.internalPort, back);
  platform.server.listen(config.port, front);
  await Promise.all([once(platform.internalServer,'listening'),once(platform.server,'listening')]);
  console.log('Harness Platform single-account mode ready');
  for (const signal of ['SIGTERM','SIGINT'] as const) process.once(signal, () => {
    void workers.close().finally(() => platform.close());
  });
}

/** Multi-account mode without Docker access: workers and PDF rendering go through the root worker helper. */
async function startWithHelper(config: Config, publicUrl: URL) {
  const socket = config.workerHelper;
  if (typeof socket !== 'string' || !socket.startsWith('/') || process.platform !== 'linux') {
    throw new Error('workerHelper 须为 Linux 上的 Unix socket 绝对路径');
  }
  const platform = await createPlatform({ ...config,
    workerFactory:(account,provision) => workers.open(account,provision),
    disableWorker:id => workers.disable(id), restartWorker:id => workers.restart(id),
    // PDF export stays off unless configured here too; the helper renders with its own profile and image.
    renderPdf: config.chromiumSeccompProfile ? helperPdfRenderer(socket) : undefined,
  });
  const workers = new HelperWorkers({ socket, data: config.dataDir, publicUrl, internalPort: config.internalPort,
    workspacePath: config.workspacePath, bindGateway: (id, ip) => platform.bindGateway(id, ip, config.internalPort),
    releaseGateway: platform.releaseGateway });
  platform.server.listen(config.port, '127.0.0.1', () => console.log(`Harness Platform listening on port ${config.port} (worker helper)`));
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => {
    void workers.close().finally(() => platform.close());
  });
}

async function main() {
  process.umask(0o077);
  const config = await configFile();
  const [command, ...args] = process.argv.slice(2);
  if (command === 'migrate') {
    if (config.mode !== 'single' || args[0] !== 'single-to-multi' || args.length !== 2 || !config.instanceRoot) {
      throw new Error('用法为 migrate single-to-multi <新数据目录>，请使用单账号配置及停机后的源数据');
    }
    await migrateSingleToMulti(config.dataDir, config.instanceRoot, args[1]);
    console.log('迁移完成。使用多账号配置和新数据目录，沿用公开地址和原 masterKeyFile。');
    return;
  }
  if (command && ['add-user', 'disable-user', 'reset-password', 'reset-2fa', 'revoke-sessions', 'revoke-devices', 'restart-instance', 'audit'].includes(command)) {
    await mkdir(config.dataDir, { recursive: true, mode: 0o700 });
    const accounts = new Accounts(join(config.dataDir, 'platform.sqlite'), undefined, Date.now, config.mode);
    try {
      if (command === 'audit') {
        if (args.length % 2 || args.some((value, i) => i % 2 === 0 && !['--account','--since'].includes(value))) throw new Error('用法为 audit [--account 邮箱] [--since 7d]');
        const params = new Map(Array.from({ length: args.length / 2 }, (_, i) => [args[2*i], args[2*i+1]]));
        const period = /^(\d{1,3})d$/.exec(params.get('--since') ?? '7d');
        if (!period || !Number(period[1])) throw new Error('--since 需要使用 1d 至 999d');
        for (const event of accounts.auditSince(params.get('--account'), Date.now() - Number(period[1]) * 86_400_000)) {
          console.log(JSON.stringify(event));
        }
      } else {
        if (args.length !== 1) throw new Error('请提供目标账号邮箱');
        let password: string | undefined;
        if (command === 'add-user' || command === 'reset-password') {
          let input = '';
          process.stdin.setEncoding('utf8');
          for await (const block of process.stdin) {
            input += block;
            if (input.length > 4096) throw new Error('密码输入过长');
          }
          password = input.replace(/\r?\n$/, '');
        }
        if (command === 'add-user') await accounts.create(args[0], password);
        else await accounts.administer(command, args[0], password);
        console.log('已完成 ' + command);
      }
    } finally { accounts.close(); }
    return;
  }
  if (process.argv.length !== 2 || !Number.isInteger(config.port) || config.port < 1 || config.port > 65535 ||
      config.mode !== 'single' && !config.workerHelper && (typeof config.image !== 'string' || !/^[\w.][\w./:@-]+$/.test(config.image) || typeof config.plugin !== 'string') ||
      (config.chromiumSeccompProfile !== undefined && (typeof config.chromiumSeccompProfile !== 'string' || !config.chromiumSeccompProfile))) {
    throw new Error('需要配置服务端口、Harness Docker 镜像和插件安装包');
  }
  if (config.host !== undefined && config.host !== '127.0.0.1') throw new Error('公网入口必须绑定 127.0.0.1');
  const publicUrl = publicBase(config.publicUrl);
  if (!Number.isInteger(config.internalPort) || config.internalPort < 1 || config.internalPort > 65535 || config.internalPort === config.port) {
    throw new Error('请配置独立的 internalPort');
  }
  if (config.mode === 'single') return startSingle(config);
  if (config.workerHelper !== undefined) return startWithHelper(config, publicUrl);
  const useDesktopBridge = process.platform === 'darwin';
  const here = dirname(fileURLToPath(import.meta.url));
  const version = PLUGIN_VERSION;
  const chromiumSeccompProfile = config.chromiumSeccompProfile && await realpath(config.chromiumSeccompProfile);
  const platform = await createPlatform({ ...config,
    workerFactory:(account,provision) => workers.open(account,provision),
    disableWorker:id => workers.disable(id), restartWorker:id => workers.restart(id), renderPdf: chromiumSeccompProfile ?
      dockerPdfRenderer(config.image!,chromiumSeccompProfile,join(here,'pdf-renderer.js')) : undefined,
  });
  const workers = new DockerWorkers({ image: config.image!, plugin: await realpath(config.plugin!), version,
    data: config.dataDir, entry: join(here, 'worker.js'), internalPort: config.internalPort, limits:config.limits,
    bindGateway: async (id,ip) => { if (!useDesktopBridge) await platform.bindGateway(id,ip,config.internalPort); },
    releaseGateway: platform.releaseGateway,
    publicUrl, profile: config.profile && await realpath(config.profile), workspacePath: config.workspacePath,
    chromiumSeccompProfile, separateUsers: config.separateWorkerUsers ?? !useDesktopBridge, instanceQuotaMiB: config.instanceQuotaMiB });
  if (useDesktopBridge) {
    platform.internalServer.listen(config.internalPort,'127.0.0.1');
    await once(platform.internalServer,'listening');
  }
  platform.server.listen(config.port, '127.0.0.1', () => console.log(`Harness Platform listening on port ${config.port}`));
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => {
    void workers.close().finally(() => platform.close());
  });
}

if (process.argv[1] && await realpath(process.argv[1]).catch(() => '') === fileURLToPath(import.meta.url)) await main();
