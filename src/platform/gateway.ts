import { WEB_REQUEST_HEADER } from '../routes.js';
import { HSTS } from './network.js';
import { request, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { ProtocolError } from '../handoff/protocol.js';
import type { Login } from './accounts.js';
import type { WorkerFactory } from './workers.js';

const hopByHop = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'];

function clean(headers: IncomingHttpHeaders, remove: string[]) {
  const result = { ...headers };
  for (const name of [...hopByHop, ...remove, ...(headers.connection?.toLowerCase().split(',').map((item) => item.trim()) ?? [])]) delete result[name];
  return result;
}

function upstreamHeaders(req: IncomingMessage, origin: URL, cookie: string) {
  const headers = clean(req.headers, ['cookie', 'host', 'authorization', 'forwarded', 'x-harness-device', WEB_REQUEST_HEADER]);
  for (const name of Object.keys(headers)) if (name.startsWith('x-forwarded-')) delete headers[name];
  // The platform has already checked the browser's origin, which may be the workspace's own host.
  // The Harness behind it trusts only the public origin, so it sees that one.
  if (headers.origin !== undefined && headers.origin !== 'null') headers.origin = origin.origin;
  return { ...headers, host: origin.host, cookie };
}

function upstreamUrl(path: string, base: URL) {
  const target = new URL(path, base);
  if (target.origin !== base.origin) throw new ProtocolError(400, '请求地址无效');
  return target;
}

export class Gateway {
  private readonly sessions = new Map<string, Set<() => void>>();

  constructor(private readonly origin: URL, private readonly openWorker: (account: Login['account']) => ReturnType<WorkerFactory>) {}

  private retain(session: Login, close: () => void) {
    if (Date.now() >= session.expires) { close(); throw new ProtocolError(401, '会话已过期'); }
    const set = this.sessions.get(session.key) ?? new Set();
    set.add(close);
    this.sessions.set(session.key, set);
    const expiry = setTimeout(close, session.expires - Date.now());
    expiry.unref();
    return () => {
      clearTimeout(expiry);
      set.delete(close);
      if (!set.size && this.sessions.get(session.key) === set) this.sessions.delete(session.key);
    };
  }

  revoke(key: string) {
    const live = this.sessions.get(key);
    this.sessions.delete(key);
    for (const close of live ?? []) close();
  }

  reconcile(active: (key:string) => boolean) {
    for (const key of this.sessions.keys()) if (!active(key)) this.revoke(key);
  }

  close() { for (const key of this.sessions.keys()) this.revoke(key); }

  async serve(req: IncomingMessage, res: ServerResponse, path: string, session: Login, webRequest?: string) {
    let upstream: ReturnType<typeof request> | undefined;
    const release = this.retain(session, () => { upstream?.destroy(); res.destroy(); });
    res.once('close', () => { release(); upstream?.destroy(); });
    try {
      const worker = await this.openWorker(session.account);
      if (res.destroyed) return;
      upstream = request(upstreamUrl(path, worker.base), { method: req.method, headers: { ...upstreamHeaders(req, this.origin, worker.cookie), ...(webRequest ? {[WEB_REQUEST_HEADER]:webRequest} : {}) } },
        (remote) => {
          const headers = clean(remote.headers, ['set-cookie']);
          headers['cache-control'] = 'no-store';
          if (this.origin.protocol === 'https:') headers['strict-transport-security'] = HSTS;
          const location = headers.location;
          if (location?.startsWith(worker.base.origin + '/')) headers.location = location.slice(worker.base.origin.length);
          res.writeHead(remote.statusCode ?? 502, headers);
          remote.on('error', () => res.destroy());
          remote.pipe(res);
        });
      upstream.once('error', () => {
        if (!res.headersSent && !res.destroyed) res.writeHead(502).end('云端工作区暂时不可用');
        else res.destroy();
      });
      req.on('error', () => upstream?.destroy());
      req.pipe(upstream);
    } catch (error) {
      release();
      throw error instanceof ProtocolError ? error : new ProtocolError(503, '云端工作区暂时不可用');
    }
  }

  async upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, path: string, session: Login) {
    const release = this.retain(session, () => socket.destroy());
    socket.once('close', release);
    socket.on('error', () => socket.destroy());
    try {
      const worker = await this.openWorker(session.account);
      if (socket.destroyed) return;
      const upstream = request(upstreamUrl(path, worker.base), { method: 'GET', headers: {
        ...upstreamHeaders(req, this.origin, worker.cookie), connection: 'Upgrade', upgrade: 'websocket',
      } });
      socket.once('close', () => upstream.destroy());
      upstream.once('error', () => socket.destroy());
      upstream.once('response', (response) => {
        response.resume();
        socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
      });
      upstream.once('upgrade', (response, remote, firstBytes) => {
        const headers = clean(response.headers, ['set-cookie']);
        const handshake = ['HTTP/1.1 101 Switching Protocols', 'Connection: Upgrade', 'Upgrade: websocket'];
        for (const [name, value] of Object.entries(headers)) if (value !== undefined) handshake.push(name + ': ' + value);
        socket.write(handshake.join('\r\n') + '\r\n\r\n');
        if (firstBytes.length) socket.write(firstBytes);
        if (head.length) remote.write(head);
        remote.on('error', () => socket.destroy());
        remote.once('close', () => socket.destroy());
        socket.once('close', () => remote.destroy());
        socket.pipe(remote).pipe(socket);
      });
      upstream.end();
    } catch (error) {
      release();
      throw error;
    }
  }
}
