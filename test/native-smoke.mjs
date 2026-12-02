import { build } from 'esbuild';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cli = process.env.DSH_CLI ?? '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
const metadata = JSON.parse(await readFile(new URL('../packages/plugin/package.json', import.meta.url), 'utf8'));
const packagePath = fileURLToPath(new URL(`../${metadata.name}-${metadata.version}.tgz`, import.meta.url));
const probeModule = fileURLToPath(new URL('./native-fork-probe.mjs', import.meta.url));
const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-native-sync-')));
const run = promisify(execFile);
const protocolModule = join(root, 'protocol.mjs');
await build({ entryPoints: [fileURLToPath(new URL('../src/handoff/protocol.ts', import.meta.url))], outfile: protocolModule,
  bundle: true, format: 'esm', platform: 'node', logLevel: 'silent' });

async function probe(mode, rollout, place = mode) {
  const home = join(root, `${place}-home`);
  const cwd = join(root, `${place}-workspace`);
  const result = join(root, `${mode}-result.json`);
  const patch = join(root, `${mode}.yml`);
  await Promise.all([mkdir(home, { recursive: true }), mkdir(cwd, { recursive: true })]);
  await writeFile(patch, `- insert:\n    - id: native-fork-probe\n      name: ${JSON.stringify(probeModule)}\n`, { mode: 0o600 });
  const env = {
    PATH: process.env.PATH, DSH_HOME: home, DSH_AGENTS_HOME: join(home, 'empty-user-agents'), DSH_FORK_PROBE_CWD: cwd,
    DSH_FORK_PROBE_MODE: mode, DSH_FORK_PROBE_RESULT: result, DSH_FORK_PROBE_PROTOCOL: protocolModule,
    DSH_FORK_PROBE_INPUT: rollout ?? '', DSH_TELEMETRY_MODE: 'DISABLED',
  };
  await run(cli, ['sdk', '--dump-config'], { env, timeout: 10_000 });
  await run(cli, ['plugin', '--profile', 'sdk', 'add', packagePath], { env, timeout: 15_000 });
  const { stdout } = await run(cli, ['sdk', '--dump-config'], { env, timeout: 10_000 });
  assert.match(stdout, /id: dsh-server-plugin/);

  const child = spawn(cli, ['sdk', '--patch', patch], { env, stdio: ['pipe', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
  const finished = new Promise((resolve) => child.once('close', resolve));
  try {
    const deadline = Date.now() + 10_000;
    do {
      const text = await readFile(result, 'utf8').catch((error) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (text && stderr.includes('[Harness Sync] 待配置')) {
        const payload = JSON.parse(text);
        assert.equal(payload.error, undefined, payload.error);
        return { payload, result };
      }
      if (child.exitCode !== null) break;
      await setTimeout(50);
    } while (Date.now() < deadline);
    assert.fail(`Harness probe did not complete (${mode}): ${stderr.slice(-3500)}`);
  } finally {
    child.stdin.end();
    const kill = setTimeout(3_000, undefined, { ref: false }).then(() => child.kill('SIGKILL'));
    await Promise.race([finished, kill]);
    await finished;
  }
}

try {
  const source = await probe('export');
  const destination = await probe('import', source.result);
  const reloaded = await probe('reload', undefined, 'import');
  assert.equal(reloaded.payload.reloadedEvents, destination.payload.childEvents);
  console.log(`Harness native fork passed (${destination.payload.inheritedEvents} inherited events, ${destination.payload.childEvents} total)`);
} finally {
  await rm(root, { recursive: true, force: true });
}
