import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const cli = process.env.DSH_CLI ?? '/Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin/dsh';
const metadata = JSON.parse(await readFile(new URL('../packages/plugin/package.json', import.meta.url), 'utf8'));
const archive = fileURLToPath(new URL(`../${metadata.name}-${metadata.version}.tgz`, import.meta.url));
const home = await realpath(await mkdtemp(join(tmpdir(), 'dsh-web-check-')));
const env = { PATH: process.env.PATH, DSH_HOME: home, DSH_AGENTS_HOME: join(home, 'empty-user-agents'), DSH_TELEMETRY_MODE: 'DISABLED' };
const run = promisify(execFile);
let child;
let done;
let log = '';
try {
  await run(cli, ['web', '--dump-config'], { env, timeout: 15_000, cwd: home });
  await run(cli, ['plugin', '--profile', 'web', 'add', archive], { env, timeout: 25_000, cwd: home });
  child = spawn(cli, ['web', '--no-open', '--port', '0'], { env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] });
  done = once(child, 'close');
  for (const stream of [child.stderr, child.stdout]) stream.setEncoding('utf8').on('data', (chunk) => { log = (log + chunk).slice(-48_000); });
  let entry;
  const deadline = Date.now() + 30_000;
  do {
    entry = log.match(/dsh web:\s*(http:\/\/127\.0\.0\.1:\d+\/[^\s]*)/i)?.[1];
    if (entry && log.includes('[Harness Sync] 待配置')) break;
    if (child.exitCode !== null) break;
    await delay(100);
  } while (Date.now() < deadline);
  const safe = () => log.replace(/https?:\/\/\S+/g, '[URL]').slice(-9000);
  assert.ok(entry && log.includes('[Harness Sync] 待配置'), safe());
  const first = await fetch(entry, { redirect: 'manual', signal: AbortSignal.timeout(8_000) });
  let page = first;
  if (first.status >= 300 && first.status < 400) {
    const cookie = first.headers.getSetCookie().map((value) => value.split(';')[0]).join('; ');
    page = await fetch(new URL(first.headers.get('location'), entry), { headers: { Cookie: cookie }, signal: AbortSignal.timeout(8_000) });
  }
  assert.equal(page.status, 200, safe());
  assert.match(await page.text(), /<html|<!doctype html/i);
  console.log(`Native Harness Web started with the installed bundle on ${process.platform}/${process.arch}`);
} finally {
  if (child) {
    child.kill('SIGTERM');
    const fallback = AbortSignal.timeout(8_000);
    const kill = () => child.kill('SIGKILL');
    fallback.addEventListener('abort', kill, { once: true });
    await done;
    fallback.removeEventListener('abort', kill);
  }
  await rm(home, { recursive: true, force: true });
}
