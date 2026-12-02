import type { SessionEvent } from './protocol.js';
import type { SurfaceOp } from '../conversation/protocol.js';

export interface Session {
  id: string;
  header: { cwd?: string };
  snapshotEvents(): readonly SessionEvent[];
  append(type: string, data: unknown, options?: { sourceEventSeqs?: number[]; surfaceOp?: SurfaceOp }): SessionEvent;
}

export interface Agent {
  session: Session;
  status: 'idle' | 'running';
  inbox?: { hasPending: boolean };
  model?: { current(): CreateAgent['agentOptions'] | undefined; select(selection: CreateAgent['agentOptions']): void };
  followup(message: unknown): void;
  whenIdle(): Promise<void>;
  cancel(cause: { kind: 'user' }, options?: { keepInbox?: boolean }): void;
}

type AgentSetup = (agentCtx: Context, agent: Agent) => unknown;

interface SessionAgents {
  composeAgent?(preset?: string): Promise<{ agentPreset?: string; setup?: AgentSetup }>;
  resolveAgent?(id: string): Promise<{ agent: Agent } | { error: Error }>;
  selectionFor(agent: Agent): { current: CreateAgent['agentOptions'] };
  selectForNextRequest(agent: Agent, selection: CreateAgent['agentOptions']): void;
}

function sessionAgents(ctx: Context): SessionAgents | undefined {
  return ctx.get?.('sessionController')?.agents;
}

/** Use the same preset and model wiring as a native Web/Desktop conversation. */
export async function createReplicaAgent(ctx: Harness, options: CreateAgent) {
  const composition = await sessionAgents(ctx)?.composeAgent?.();
  if (!composition) return ctx.agents.create(options);
  return ctx.agents.create({ ...options, meta: { ...options.meta, agentPreset: composition.agentPreset }, setup: composition.setup });
}

/** A bare SDK has no Session controller. Web/Desktop must resume through it to mount the native tools. */
export async function resolveReplicaAgent(ctx: Harness, id: string) {
  const controller = sessionAgents(ctx);
  if (controller?.resolveAgent) {
    const result = await controller.resolveAgent(id);
    if ('error' in result) throw result.error;
    return result.agent;
  }
  return ctx.agents.get(id) ?? (await ctx.agents.resume({ resumeSessionId: id, agentOptions: ctx.agentDefaultModel.currentSelection() })).agent;
}

/**
 * Both supported Harness releases keep the last turn in the idle loop phase.
 * Native journal appends update its projections but do not advance this loop counter.
 */
export function idleTurn(agent: Agent) {
  const phase = (agent as Agent & { phase?: { kind: string; lastTurn?: number } }).phase;
  if (phase?.kind !== 'idle' || typeof phase.lastTurn !== 'number') {
    throw new Error('当前 Harness 的会话驱动未空闲或不支持追加同步轮次');
  }
  return phase as { kind: 'idle'; lastTurn: number };
}

/** 0.2.1 seeds requests from the last header. Ask it to start a new local request series after replay. */
export function reanchorRequest(agent: Agent) {
  const legacy = agent as Agent & { requestHeaderLogged?: boolean };
  if (!agent.model && typeof legacy.requestHeaderLogged === 'boolean') legacy.requestHeaderLogged = false;
}

/** The 0.2.1 Web controller owns model selection, while 0.2.2 exposes it on the agent. */
export function sessionModel(ctx: Context, agent: Agent): Agent['model'] {
  if (agent.model) return agent.model;
  const controller = sessionAgents(ctx);
  if (!controller?.selectionFor || !controller.selectForNextRequest) return;
  return {
    current: () => controller.selectionFor(agent).current,
    select(selection) {
      const current = controller.selectionFor(agent).current;
      if (current.provider !== selection.provider || current.model !== selection.model || current.reasoningEffort !== selection.reasoningEffort) {
        controller.selectForNextRequest(agent, selection);
      }
    },
  };
}

export interface Context {
  effect(start: () => () => Promise<void> | void): unknown;
  get?(key: string): any;
  on?(key: string, handler: (...args: any[]) => unknown, prepend?: boolean): () => void;
  inject?(keys: string[], callback: (ctx: Context) => void): void;
}

interface CreateAgent {
  sessionId: string;
  seed?: SessionEvent[];
  inheritedEventCount?: number;
  meta: { cwd: string; createdAt?: number; isSeeded?: true; agentPreset?: string };
  agentOptions: { provider: string; model: string; reasoningEffort?: string };
  setup?: AgentSetup;
  signal?: AbortSignal;
}

export interface Harness extends Context {
  agentDefaultModel: { currentSelection(): { provider: string; model: string; reasoningEffort?: string } };
  sessions: { flush(session: Session): Promise<void>; get(id: string): Session | undefined };
  agents: {
    currentInitiator(): Agent | undefined;
    get(id: string): Agent | undefined;
    create(options: CreateAgent): Promise<{ agent: Agent }>;
    resume(options: { resumeSessionId: string; agentOptions: { provider: string; model: string; reasoningEffort?: string } }): Promise<{ agent: Agent }>;
  };
  sessionPersistence: {
    stat(id: string): Promise<unknown>;
    list(): Promise<{ header: { id: string; cwd?: string } }[]>;
    open(id: string, access: 'read'): Promise<{ header: { cwd?: string }; read(): Promise<{ events: SessionEvent[] }>; close(): Promise<void> }>;
  };
}

export function requireHarness(ctx: Context): Harness {
  for (const key of ['sessions', 'agents', 'sessionPersistence', 'agentDefaultModel']) {
    if (!ctx.get?.(key)) throw new Error(`当前 Harness profile 缺少 ${key} 服务`);
  }
  return ctx as Harness;
}

export async function attachWorkspace(ctx: Harness, session: Session, cwd: string) {
  const registry = ctx.get?.('workspaceRegistry');
  if (registry) {
    const workspace = await registry.create(cwd);
    await workspace.attachSession(session.id);
  }
}
