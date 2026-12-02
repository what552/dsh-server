import { Resolver } from 'node:dns/promises';
import { createServer, request } from 'node:http';
import { BlockList, createConnection, isIPv4, type Socket } from 'node:net';
import { pageUrl } from '../web-pdf.js';

const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) blocked.addSubnet(address, prefix);
blocked.addAddress('168.63.129.16'); // Azure platform services
const dns = new Resolver({ timeout: 1_500, tries: 2 });
dns.setServers(['1.1.1.1', '8.8.8.8']);

export async function publicAddress(host: string, lookup = (host: string) => dns.resolve4(host)) {
  if (!host.includes('.') || /(?:\.(?:local|localhost|internal|test|invalid|home\.arpa)|\.$)/i.test(host)) {
    throw new Error('网页地址必须属于公网');
  }
  const addresses = isIPv4(host) ? [host] : await lookup(host);
  if (!addresses.length || addresses.some((address) => !isIPv4(address) || blocked.check(address))) {
    throw new Error('网页地址必须属于公网');
  }
  return addresses[0];
}

export async function publicWebProxy(signal: AbortSignal) {
  const sockets = new Set<Socket>();
  const server = createServer({ headersTimeout: 5_000, requestTimeout: 10_000 }, (incoming, response) => {
    void (async () => {
      const url = pageUrl(incoming.url);
      if (url.protocol !== 'http:' || !['GET', 'HEAD'].includes(incoming.method ?? '')) throw new Error('Unsupported proxy request');
      const hostname = await publicAddress(url.hostname);
      // Use the checked IP for the connection so later DNS changes cannot redirect it.
      const headers = Object.fromEntries(['accept', 'accept-encoding', 'accept-language', 'user-agent']
        .flatMap((key) => incoming.headers[key] ? [[key, incoming.headers[key]]] : []));
      const outbound = request({ hostname, port: 80, method: incoming.method, path: url.pathname + url.search,
        headers: { ...headers, host: url.host }, signal }, (upstream) => {
        const headers = { ...upstream.headers };
        delete headers.connection;
        delete headers['transfer-encoding'];
        response.writeHead(upstream.statusCode ?? 502, headers);
        upstream.on('error', () => response.destroy());
        upstream.pipe(response);
      });
      response.once('close', () => outbound.destroy());
      outbound.on('error', () => {
        if (!response.headersSent) response.writeHead(502).end();
        else response.destroy();
      });
      outbound.end();
    })().catch(() => response.writeHead(403).end());
  });
  server.maxConnections = 48;
  server.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  server.on('connect', (incoming, client, head) => {
    void (async () => {
      const authority = /^([\w.-]+):443$/.exec(incoming.url ?? '');
      if (!authority) throw new Error('Unsupported proxy tunnel');
      const hostname = pageUrl('https://' + authority[1]).hostname;
      const host = await publicAddress(hostname);
      if (client.destroyed || signal.aborted) return;
      const upstream = createConnection({ host, port: 443 }, () => {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) upstream.write(head);
        client.pipe(upstream).pipe(client);
      });
      upstream.setTimeout(25_000, () => upstream.destroy());
      upstream.on('error', () => client.destroy());
      upstream.on('close', () => client.destroy());
      client.on('error', () => upstream.destroy());
      client.on('close', () => upstream.destroy());
    })().catch(() => client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n'));
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const close = () => {
    server.close();
    for (const socket of sockets) socket.destroy();
  };
  signal.addEventListener('abort', close, { once: true });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('无法启动网页代理');
  return { url: `http://127.0.0.1:${address.port}`, close };
}
