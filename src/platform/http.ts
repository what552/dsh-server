import type { IncomingMessage, ServerResponse } from 'node:http';
import { ProtocolError } from '../handoff/protocol.js';

export function json(response: ServerResponse, status: number, data: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(data));
}

export function redirect(response: ServerResponse, location: string) {
  response.writeHead(303, { Location: location, 'Cache-Control': 'no-store' }).end();
}

export async function bytes(request: IncomingMessage, limit: number) {
  if (Number(request.headers['content-length']) > limit) throw new ProtocolError(413, '请求超过大小限制');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const value of request) {
    size += value.length;
    if (size > limit) throw new ProtocolError(413, '请求超过大小限制');
    chunks.push(value);
  }
  return Buffer.concat(chunks, size);
}

export async function data(request: IncomingMessage, limit = 64 * 1024) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') throw new ProtocolError(415, '需要 JSON 请求');
  const body = await bytes(request, limit);
  try {
    const value = JSON.parse(body.toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value as Record<string, unknown>;
  } catch { throw new ProtocolError(400, '无效的 JSON 请求'); }
}

export function bearer(request: IncomingMessage) {
  return /^Bearer ([\w-]{32,200})$/.exec(request.headers.authorization ?? '')?.[1];
}

export function cookie(header: string | undefined, name: string) {
  return header?.split(';').map((part) => part.trim()).find((part) => part.startsWith(name + '='))?.slice(name.length + 1);
}

export function sameOrigin(request: IncomingMessage, origin: string, required = false) {
  const supplied = request.headers.origin;
  // Referrer-Policy no-referrer makes same-origin browser form navigations send Origin: null.
  const form = !required && request.method === 'POST' && supplied === 'null' &&
    request.headers['sec-fetch-site'] === 'same-origin' && request.headers['sec-fetch-mode'] === 'navigate' &&
    request.headers['content-type']?.split(';')[0] === 'application/x-www-form-urlencoded';
  if (((required || supplied !== undefined) && supplied !== origin && !form) || request.headers['sec-fetch-site'] === 'cross-site') {
    throw new ProtocolError(403, '请求来源无效');
  }
}

export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (char) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[char]!);
