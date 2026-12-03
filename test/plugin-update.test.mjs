import test from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

async function load(t) {
  const dir = await mkdtemp(join(tmpdir(), 'harness-update-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const outfile = join(dir, 'plugin-update.mjs');
  await build({ entryPoints: [fileURLToPath(new URL('../src/plugin-update.ts', import.meta.url))], outfile, bundle: true, format: 'esm', platform: 'neutral', logLevel: 'silent' });
  return import(pathToFileURL(outfile).href);
}

const version = (v, extra = {}) => ({ version: v, tags: [], prerelease: v.includes('-'), bundle: true, ...extra });

test('the offered update is the latest-tagged usable version, and nothing is offered outside a registry install', async t => {
  const { chooseUpdate } = await load(t);
  const listed = (versions) => ({ status: 'listed', installed: '0.12.0-alpha.24', registry: 'https://registry.npmjs.org/', versions });
  assert.deepEqual(chooseUpdate(listed([version('0.12.0-alpha.26'), version('0.12.0-alpha.25', { tags: ['latest'] })])),
    { installed: '0.12.0-alpha.24', version: '0.12.0-alpha.25', registry: 'https://registry.npmjs.org/' });
  assert.equal(chooseUpdate(listed([version('0.12.0-alpha.26')])).version, '0.12.0-alpha.26');
  // Deprecated, incompatible and non-bundle versions are never offered, even when tagged latest.
  assert.equal(chooseUpdate(listed([
    version('0.13.0', { tags: ['latest'], deprecated: 'broken' }),
    version('0.12.9', { incompatible: { reason: 'needs a newer Harness' } }),
    version('0.12.8', { bundle: false }),
    version('0.12.7'),
  ])).version, '0.12.7');
  assert.equal(chooseUpdate(listed([])), undefined);
  assert.equal(chooseUpdate({ status: 'refused', problem: 'not-updatable', reason: 'installed from a file' }), undefined);
  assert.equal(chooseUpdate(undefined), undefined);
});

test('the update outcome tells whether it applied, needs a restart, or failed and kept the old version', async t => {
  const { updateOutcome } = await load(t);
  const answer = (result, extra = {}) => ({ ok: true, value: { from: '0.12.0-alpha.24', to: '0.12.0-alpha.25', result, ...extra } });
  assert.deepEqual(updateOutcome(answer({ changed: true, application: 'applied' })), { tone: 'good', text: '已更新到 0.12.0-alpha.25，正在重新加载插件。' });
  assert.match(updateOutcome(answer({ changed: true, application: 'restart-required' })).text, /重启 Harness 后生效/);
  const failed = updateOutcome(answer({ changed: false, application: 'failed', error: { diagnostic: 'registry unreachable' } },
    { restore: { changed: true, application: 'applied' } }));
  assert.equal(failed.tone, 'bad');
  assert.match(failed.text, /registry unreachable/);
  assert.match(failed.text, /已恢复原来的版本/);
  assert.match(updateOutcome(answer({ changed: false, application: 'cancelled' })).text, /仍在使用原来的版本/);
  assert.match(updateOutcome({ ok: false, error: { message: 'connection lost' } }).text, /connection lost/);
});
