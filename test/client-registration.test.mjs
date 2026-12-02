import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

// The web client runs inside Harness's page. Bundle it with React and the Harness UI kit stubbed out, then drive
// its environment handling against a fake host to check what it registers.
const stubs = {
  react: `const h = (type, props, ...children) => ({ type, props, children });
    export default { createElement: h, Fragment: 'fragment' }; export const createElement = h; export const Fragment = 'fragment';
    const noop = () => {}; export const useState = v => [typeof v === 'function' ? v() : v, noop]; export const useEffect = noop;
    export const useRef = v => ({ current: v }); export const useId = () => 'id'; export const useMemo = f => f(); export const useCallback = f => f;
    export const useLayoutEffect = noop; export const useSyncExternalStore = (s, g) => g(); export const forwardRef = f => f; export const memo = f => f;
    export const createContext = v => ({ Provider: 'provider', _v: v }); export const useContext = c => c._v; export const useReducer = (r, v) => [v, noop];
    export const Component = class {};`,
  'react-dom': 'export const createPortal = node => node; export default { createPortal: node => node };',
};

async function loadClient(t) {
  const dir = await mkdtemp(join(tmpdir(), 'harness-client-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outfile = join(dir, 'client.mjs');
  await build({
    entryPoints: [fileURLToPath(new URL('../src/client.tsx', import.meta.url))], outfile, bundle: true, format: 'esm', platform: 'neutral',
    logLevel: 'silent',
    plugins: [{ name: 'stubs', setup(b) {
      b.onResolve({ filter: /^(react|react-dom|react\/jsx-runtime|@deepseek-ai\/.*)$/ }, args => ({ path: args.path, namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, args => ({
        // The UI kit is CommonJS-shaped here so any named component resolves to an empty renderer.
        contents: args.path.startsWith('@deepseek-ai/') ? 'module.exports = new Proxy({}, { get: (_t, key) => key === "__esModule" ? false : () => null });' :
          stubs[args.path === 'react/jsx-runtime' ? 'react' : args.path],
        loader: 'js',
      }));
    } }],
  });
  globalThis.window ??= {};
  return import(pathToFileURL(outfile).href);
}

const features = { sync: true, cloudInstance: true, remoteControl: true, asr: true };
const cloud = { managed: true, role: 'cloud', capabilities: { features } };

/** A host whose command service, like Harness's, removes decorations asynchronously and rejects duplicates. */
function fakeHost(t, { failOnce } = {}) {
  const live = new Map();
  const unmount = [];
  // Unmounting stops the client's environment poll so the test process can exit.
  t.after(() => { for (const stop of unmount) stop?.(); });
  const decorations = new Set();
  let failures = failOnce ? new Set([failOnce]) : new Set();
  let onPaired;
  const ctx = {
    slots: {
      register(options) {
        const key = options.name + ':' + (options.id ?? options.key ?? '');
        if (failures.has(options.name)) { failures.delete(options.name); throw new Error('slot not ready'); }
        if (options.name === 'main' && options.key === 'company-os-drive') onPaired = options.inject().onPaired;
        live.set(key, (live.get(key) ?? 0) + 1);
        return () => live.set(key, live.get(key) - 1);
      },
      inject(_name, mount) { unmount.push(mount()); },
      entriesOfSlot: () => [],
    },
    get: name => name === 'commandUi' ? {
      decorate(decoration) {
        if (decorations.has(decoration.name)) throw new Error(`ui-commands: duplicate decoration for /${decoration.name}`);
        decorations.add(decoration.name);
        return () => { void Promise.resolve().then(() => decorations.delete(decoration.name)); };
      },
    } : undefined,
    conversation: { sendSession() {}, input: { shell: () => ({}) } },
    uiWorkspace: {},
  };
  return { ctx, live, decorations, paired: env => onPaired(env), mounted: key => (live.get(key) ?? 0) > 0 };
}

test('a cloud workspace keeps its execution control when the environment changes before the old /compact decoration is gone', async t => {
  const { apply } = await loadClient(t);
  globalThis.fetch = async () => new Response('{}', { status: 503 });
  const host = fakeHost(t);
  apply(host.ctx);
  host.paired(cloud);
  assert.ok(host.mounted('conversation.input.right:company-os-execution'));
  assert.ok(host.decorations.has('compact'));
  // The cloud instance restarts: capabilities briefly differ, then return. Before the fix the second pass threw on
  // /compact and never registered the execution control again.
  host.paired({ ...cloud, capabilities: { features: { ...features, asr: false } } });
  host.paired(cloud);
  assert.ok(host.mounted('conversation.input.right:company-os-execution'));
  assert.ok(host.mounted('shell.overlay:company-os-remote-workspace'));
  assert.equal([...host.live.entries()].filter(([, count]) => count > 1).length, 0, 'no entry is registered twice');
});

test('a registration that fails is retried on the next environment poll without hiding the entries after it', async t => {
  const { apply } = await loadClient(t);
  globalThis.fetch = async () => new Response('{}', { status: 503 });
  const host = fakeHost(t, { failOnce: 'conversation.input.activity' });
  apply(host.ctx);
  host.paired(cloud);
  assert.ok(host.mounted('conversation.input.right:company-os-execution'), 'later entries still register');
  assert.equal(host.mounted('conversation.input.activity:company-os-cloud-voice'), false);
  // The same environment arrives again on the next poll and the failed entry is registered this time.
  host.paired(cloud);
  assert.ok(host.mounted('conversation.input.activity:company-os-cloud-voice'));
  assert.ok(host.mounted('conversation.input.right:company-os-execution'));
});
