import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';

export const name = 'native-fork-probe';
export const inject = ['agents', 'sessions', 'sessionPersistence'];

const sourceId = 'local-probe-source';
const childId = 'cloud-probe-child';
const resultPath = process.env.DSH_FORK_PROBE_RESULT;

function appendTurn(session, turn, text) {
  session.append('turn/start', { turn });
  session.append('step/start', { turn, step: 1 });
  session.append('user/message', {
    id: `probe-message-${turn}`, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }],
  }, { surfaceOp: 'append' });
  session.append('step/end', { turn, step: 1 });
  session.append('turn/end', { turn, reason: { kind: 'completed' } });
}

async function readStored(ctx, id) {
  const handle = await ctx.sessionPersistence.open(id, 'read');
  try {
    return { cwd: handle.header.cwd, events: (await handle.read()).events };
  } finally {
    await handle.close();
  }
}

async function probe(ctx) {
  const mode = process.env.DSH_FORK_PROBE_MODE;
  const cwd = process.env.DSH_FORK_PROBE_CWD;
  if (mode === 'export') {
    await ctx.agents.create({ sessionId: sourceId, meta: { cwd } });
    const source = ctx.sessions.get(sourceId);
    appendTurn(source, 1, 'Synthetic local checkpoint');
    await ctx.sessions.flush(source);
    const checkpoint = await readStored(ctx, sourceId);
    const checkpointIndex = checkpoint.events.findLastIndex((event) => event.type === 'turn/end');
    assert.ok(checkpointIndex >= 0);
    return { ...checkpoint, events: checkpoint.events.slice(0, checkpointIndex + 1) };
  }

  if (mode === 'reload') {
    // A fresh process restores the branch from disk, where Harness validates inherited delivery markers.
    const stored = await readStored(ctx, childId);
    assert.equal(stored.events.findLast((event) => event.type === 'turn/end').data.turn, 2);
    return { reloadedEvents: stored.events.length };
  }

  const source = JSON.parse(await readFile(process.env.DSH_FORK_PROBE_INPUT, 'utf8'));
  // The source uploaded its own session log, as the session-log plugin records on a real Mac.
  const marker = { type: 'session-log-deepseek/delivery-accepted', seq: source.events.length, time: Date.now(),
    data: { sessionId: sourceId, sessionFormatVersion: 4, throughSeq: source.events.length - 1 } };
  const { seedEvents } = await import(process.env.DSH_FORK_PROBE_PROTOCOL);
  const checkpoint = { ...source, events: seedEvents([...source.events, marker]) };
  await ctx.agents.create({
    sessionId: childId,
    seed: checkpoint.events,
    inheritedEventCount: checkpoint.events.length,
    meta: { cwd, isSeeded: true },
  });
  const child = ctx.sessions.get(childId);
  appendTurn(child, 2, 'Synthetic cloud continuation');
  await ctx.sessions.flush(child);
  const stored = await readStored(ctx, childId);
  assert.equal(stored.cwd, cwd);
  assert.notEqual(stored.cwd, checkpoint.cwd);
  assert.deepEqual(stored.events.slice(0, checkpoint.events.length), checkpoint.events);
  assert.equal(stored.events[checkpoint.events.length].type, 'session/end-seed');
  assert.equal(stored.events.findLast((event) => event.type === 'turn/end').data.turn, 2);
  assert.equal(stored.events.filter((item) => item.type === 'user/message').length, 2);
  return { inheritedEvents: checkpoint.events.length, childEvents: stored.events.length, cwd: stored.cwd };
}

export function apply(ctx) {
  const done = setImmediate(() => {
    void probe(ctx)
      .then((result) => writeFile(resultPath, JSON.stringify(result), { mode: 0o600 }))
      .catch((error) => writeFile(resultPath, JSON.stringify({ error: String(error) }), { mode: 0o600 }));
  });
  return () => clearImmediate(done);
}
