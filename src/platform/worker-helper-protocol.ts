import { connect, type Socket } from 'node:net';

/**
 * The platform and the root worker helper talk over a Unix socket, one request per connection. A request
 * is one JSON line; the helper answers with one JSON line. `worker.start` keeps the connection open while
 * the worker runs (closing it stops the worker); `pdf.render` follows its answer with the PDF bytes.
 */
export const MAX_REQUEST_BYTES = 256 * 1024;
export const MAX_SETTINGS_BYTES = 64 * 1024;

export type HelperRequest =
  | { op: 'network.ensure'; account: string }
  | { op: 'network.remove'; account: string }
  | { op: 'worker.start'; account: string; settings: Record<string, unknown>; publicUrl: string; internalPort: number; workspacePath?: string }
  | { op: 'worker.stop'; account: string }
  | { op: 'pdf.render'; url: string };

export type HelperReply = { ok: true; [key: string]: unknown } | { ok: false; error: string };

export const accountPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/;

/** Read one newline-terminated line, at most `limit` bytes, leaving any bytes after it unread on the socket. */
export function readLine(socket: Socket, limit = MAX_REQUEST_BYTES) {
  return new Promise<{ line: string; rest: Buffer }>((resolve, reject) => {
    let buffered = Buffer.alloc(0);
    const done = (error?: Error, value?: { line: string; rest: Buffer }) => {
      socket.off('data', data); socket.off('end', end); socket.off('error', fail); socket.off('close', end);
      if (error) reject(error); else resolve(value!);
    };
    const data = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const index = buffered.indexOf(10);
      if (index >= 0) {
        socket.pause();
        return done(undefined, { line: buffered.subarray(0, index).toString('utf8'), rest: buffered.subarray(index + 1) });
      }
      if (buffered.length > limit) done(new Error('request too large'));
    };
    const end = () => done(new Error('connection closed'));
    const fail = (error: Error) => done(error);
    socket.on('data', data); socket.once('end', end); socket.once('close', end); socket.once('error', fail);
    socket.resume();
  });
}

/** Send one request and read the first reply line. The socket stays open for whatever the operation streams next. */
export async function helperCall(path: string, request: HelperRequest, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const socket = connect(path);
  const abort = () => socket.destroy();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    await new Promise<void>((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
    socket.write(JSON.stringify(request) + '\n');
    const { line, rest } = await readLine(socket, 64 * 1024);
    const reply = JSON.parse(line) as HelperReply;
    if (!reply.ok) throw new Error('worker helper: ' + reply.error);
    return { reply, socket, rest };
  } catch (error) {
    socket.destroy();
    signal?.throwIfAborted();
    throw error;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
}

/** A request that only needs its answer: the helper closes the connection after it. */
export async function helperAsk(path: string, request: HelperRequest, signal?: AbortSignal) {
  const { reply, socket } = await helperCall(path, request, signal);
  socket.destroy();
  return reply as { ok: true; [key: string]: unknown };
}
