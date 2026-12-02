import { isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';

export const HSTS = 'max-age=31536000';

export function trustedPeers(values: unknown = ['127.0.0.1']) {
  if (!Array.isArray(values) || !values.every(ip => typeof ip === 'string' && isIP(ip))) throw new Error('trustedProxies 必须为 IP 地址列表');
  return new Set<string>(values.map(normalize));
}

function normalize(ip: string) {
  return ip.startsWith('::ffff:') && isIP(ip.slice(7)) === 4 ? ip.slice(7) : ip;
}

export function clientIp(req: IncomingMessage, trusted: Set<string>) {
  const peer = normalize(req.socket.remoteAddress ?? '');
  const forwarded = req.headers['x-forwarded-for'];
  if (!trusted.has(peer) || typeof forwarded !== 'string') return peer;
  const last = forwarded.split(',').at(-1)?.trim();
  return last && isIP(last) ? normalize(last) : peer;
}

export function publicBase(address: string) {
  const url = new URL(address);
  const local = ['127.0.0.1','localhost','[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) ||
      url.username || url.password || url.search || url.hash || url.pathname !== '/') {
    throw new Error('publicUrl 需要 HTTPS，开发时可用回环 HTTP');
  }
  return url;
}
