import type { SyncStatus } from './sync/engine.js';
import type { Context } from './handoff/harness.js';
import type { Approval, Mode, Progress, Side } from './conversation/protocol.js';
import { readFile } from 'node:fs/promises';
import { PANEL_ATTACHMENT_ROUTE, PANEL_ASR_ROUTE, PANEL_REMOTE_UPLOAD_ROUTE, PANEL_FILE_ROUTE, PANEL_PDF_ROUTE, PANEL_ROUTE, PANEL_UPLOAD_ROUTE, WEB_REQUEST_HEADER } from './routes.js';
export type PanelCall = <T>(endpoint: string, payload: object, signal?: AbortSignal, verification?: 'interactive' | 'background') => Promise<T>;
export interface ConversationBadge { mode: Mode; running?: Side }

export interface ConversationView {
  modelPending?:string;
  permissionPending?: string;
  webActive?: boolean; webBlocked?: boolean; waitingForMac?: boolean; managed?: boolean;
  privateMac?: boolean; folderGranted?: boolean; enabled?: boolean; selected?: boolean;
  role: Side;
  conversationId?: string;
  mode: Mode;
  /** Whether turns of this conversation run on this side. */
  here: boolean;
  /** Which side holds the lock right now, if any. */
  running?: Side;
  otherOnline: boolean;
  progress?: Progress;
  hasLivePrompt?: true;
  approvals?: Approval[];
  notice?: { text: string; tone: 'info' | 'bad' };
  blank: boolean;
}
export interface DriveEntry {
  path: string;
  directory: boolean;
  size: number;
  etag: string;
  modified?: string;
}
export interface DriveListing {
  path: string;
  query: string;
  page: number;
  pages: number;
  total: number;
  spaceName: string;
  entries: DriveEntry[];
  writable: boolean;
  status?: Pick<SyncStatus, 'phase' | 'lastSync' | 'pending' | 'error'>;
}

type PanelAction = (input: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>;
export type PanelActions = Record<string, PanelAction>;
export type PanelFiles = { attachment?:(request:Request) => Promise<Response>; asr?: (request:Request) => Promise<unknown>; remoteUpload?: (request:Request) => Promise<unknown>; handle?: (request: Request) => Promise<Response> };

const statusOf = (error: unknown) => error instanceof Error && 'status' in error && typeof error.status === 'number' &&
  error.status >= 400 && error.status < 600 ? error.status : 400;

export function mountPanel(ctx: Context, actions: PanelActions, files: PanelFiles) {
  ctx.inject?.(['connection'], (scope) => {
    const connection = scope.get?.('connection');
    if (!connection?.fetch?.register) return;
    const headers = { 'Cache-Control': 'no-store' };
    for (const [path, key] of [[PANEL_ASR_ROUTE,'asr'],[PANEL_REMOTE_UPLOAD_ROUTE,'remoteUpload']] as const) {
      scope.effect(() => connection.fetch.register({ path:'/' + path, methods:['POST'], requestBody:'streaming',
        async fetch(request:Request) {
          const handler = files[key];
          if (!handler) return Response.json({error:'此操作需要已配对的云端 Harness'}, {status:409, headers});
          try { return Response.json(await handler(request), {headers}); }
          catch (e) { return Response.json({error:e instanceof Error ? e.message : '请求失败'}, {status:statusOf(e), headers}); }
        },
      }));
    }
    async function serveFile(request: Request) {
      const handle = new URL(request.url).pathname.endsWith('/' + PANEL_ATTACHMENT_ROUTE) ? files.attachment : files.handle;
      if (!handle) return Response.json({ error: '请先配对同步工作区' }, { status: 409, headers });
      try { return await handle(request); }
      catch (error) {
        const status = error instanceof Error && 'status' in error && typeof error.status === 'number' &&
          error.status >= 400 && error.status <= 599 ? error.status : 400;
        return Response.json({ error: error instanceof Error ? error.message : '文件操作未完成' }, { status, headers });
      }
    }
    scope.effect(() => connection.fetch.register({
      path:'/' + PANEL_ATTACHMENT_ROUTE, methods:['GET'], requestBody:'buffered', fetch:serveFile,
    }));
    scope.effect(() => connection.fetch.register({
      path: '/' + PANEL_FILE_ROUTE, methods: ['GET'], requestBody: 'buffered', fetch: serveFile,
    }));
    scope.effect(() => connection.fetch.register({
      path: '/' + PANEL_UPLOAD_ROUTE, methods: ['POST'], requestBody: 'streaming', fetch: serveFile,
    }));
    scope.effect(() => connection.fetch.register({
      path: '/' + PANEL_PDF_ROUTE, methods: ['GET'], requestBody: 'buffered',
      async fetch(request: Request) {
        const query = new URL(request.url).searchParams;
        const kind = query.get('kind');
        const name = query.get('name') ?? '';
        const directories = {
          cMapUrl: ['cmaps', /\.bcmap$/], standardFontDataUrl: ['standard_fonts', /\.(pfb|ttf)$/], wasmUrl: ['wasm', /\.wasm$/],
        } as const;
        const kindSpec = kind && Object.hasOwn(directories, kind) ? directories[kind as keyof typeof directories] : undefined;
        const js = kind === 'worker';
        const asset = js ? 'worker.mjs' : kindSpec && /^[\w.-]+$/.test(name) && kindSpec[1].test(name) ? kindSpec[0] + '/' + name : undefined;
        const body = asset && await readFile(new URL('./pdf/' + asset, import.meta.url)).catch(() => undefined);
        if (!body) return new Response(null, { status: 404, headers });
        return new Response(body, { headers: { 'Content-Type': js ? 'text/javascript' : 'application/octet-stream',
          'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=86400' } });
      },
    }));
    scope.effect(() => connection.fetch.register({
      path: '/' + PANEL_ROUTE,
      methods: ['POST'],
      requestBody: 'buffered',
      async fetch(request: Request) {
        if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') {
          return Response.json({ error: '请求格式无效' }, { status: 415, headers });
        }
        const input: unknown = await request.json().catch(() => undefined);
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
          return Response.json({ error: '请求格式无效' }, { status: 400, headers });
        }
        const { action, ...parameters } = input as Record<string, unknown>;
        if (typeof action !== 'string' || !Object.hasOwn(actions, action)) {
          return Response.json({ error: '请先在此 Harness 配对同步工作区。' }, { status: 409, headers });
        }
        try { return Response.json(await actions[action]({ ...parameters, webRequest: request.headers.get(WEB_REQUEST_HEADER) ?? undefined }, request.signal), { headers }); }
        catch (error) {
          return Response.json({ error: error instanceof Error ? error.message : '操作未完成' }, { status: statusOf(error), headers });
        }
      },
    }));
  });
}
