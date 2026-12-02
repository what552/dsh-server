import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { test } from 'node:test';

const run = promisify(execFile);
const cli = fileURLToPath(new URL('../packages/plugin/dist/setup.js', import.meta.url));

test('pairing generates private, role-scoped files and does not overwrite an existing pair', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-pair-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const out = join(root, 'pair');
  const args = [cli, 'pair', '--space', '15eb8a87-2fd9-4ef1-9f59-043ee9ad964b', '--url', 'https://handoff.example.invalid',
    '--cloud-url', 'http://127.0.0.1:4319', '--out', out];
  const { stdout, stderr } = await run(process.execPath, args);
  const [server, local, cloud] = await Promise.all(['server', 'local', 'cloud'].map(async (name) => {
    const path = join(out, `${name}.json`);
    if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
    return JSON.parse(await readFile(path, 'utf8'));
  }));
  assert.equal(local.role, 'local');
  assert.equal(cloud.role, 'cloud');
  assert.equal(local.token, server.localToken);
  assert.equal(cloud.token, server.workerToken);
  assert.notEqual(local.token, cloud.token);
  assert.equal(local.spaceId, cloud.spaceId);
  assert.equal(cloud.url, 'http://127.0.0.1:4319');
  assert.ok(!`${stdout}${stderr}`.includes(local.token) && !`${stdout}${stderr}`.includes(cloud.token));
  await assert.rejects(run(process.execPath, args));
  assert.deepEqual(JSON.parse(await readFile(join(out, 'server.json'), 'utf8')), server);
});
