import { build } from 'esbuild';
import { execFile } from 'node:child_process';
import { copyFile, cp, mkdir, readFile, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const project = fileURLToPath(new URL('./', import.meta.url));
const pdf = join(project, 'node_modules/pdfjs-dist');
// The plugin (loaded by DeepSeek Harness on the Mac and in cloud workspaces) and the server platform ship as separate packages.
const pluginDist = join(project, 'packages/plugin/dist');
const serverDist = join(project, 'packages/server/dist');
const pdfAssets = join(pluginDist, 'pdf');
const dist = pluginDist;

// One release version for the repository and both packages: the server reports it as the plugin version cloud workspaces must run.
const versions = await Promise.all(['package.json', 'packages/plugin/package.json', 'packages/server/package.json']
  .map(async (file) => JSON.parse(await readFile(join(project, file), 'utf8')).version));
if (new Set(versions).size !== 1) throw new Error(`package versions differ: ${versions.join(', ')}`);

await mkdir(pdfAssets, { recursive: true });
await Promise.all([
  copyFile(join(pdf, 'LICENSE'), join(pdfAssets, 'LICENSE')),
  copyFile(join(pdf, 'legacy/build/pdf.worker.min.mjs'), join(pdfAssets, 'worker.mjs')),
  ...['cmaps', 'standard_fonts', 'wasm'].map((name) => cp(join(pdf, name), join(pdfAssets, name), { recursive: true })),
]);

const npm = process.env.npm_execpath ? [process.execPath, process.env.npm_execpath] : ['npm'];
const { stdout } = await promisify(execFile)(npm[0], [...npm.slice(1), 'pack', join(project, 'bundled/dsh-session-rename'),
  '--ignore-scripts', '--json', '--pack-destination', dist], { cwd: project });
const [{ filename }] = JSON.parse(stdout);
await rename(join(dist, filename), join(dist, 'dsh-session-rename.tgz'));

await build({
  absWorkingDir: project,
  entryPoints: ['src/index.ts', 'src/setup.ts', 'src/qwen-search.ts'],
  outdir: pluginDist,
  entryNames: '[name]',
  bundle: true,
  format: 'esm',
  platform: 'node',
  banner: { js: "import { createRequire as createBundleRequire } from 'node:module'; const require = createBundleRequire(import.meta.url);" },
  target: 'node24',
});

await build({
  absWorkingDir: project,
  entryPoints: ['src/platform.ts', 'src/platform/worker.ts', 'src/platform/pdf-renderer.ts', 'src/worker-helper.ts', 'src/server.ts'],
  outdir: serverDist,
  entryNames: '[name]',
  bundle: true,
  format: 'esm',
  platform: 'node',
  banner: { js: "import { createRequire as createBundleRequire } from 'node:module'; const require = createBundleRequire(import.meta.url);" },
  target: 'node24',
});

const { name } = JSON.parse(await readFile(new URL('./packages/plugin/package.json', import.meta.url), 'utf8'));
await build({
  absWorkingDir: project,
  entryPoints: ['src/client.tsx'],
  outfile: join(pluginDist, 'client.js'),
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  target: 'chrome120',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  banner: { js: `window.__ModuleLoader__.load({ id: ${JSON.stringify(name)}, factory: (require) => { const module = { exports: {} };` },
  footer: { js: 'return module.exports; } });' },
});
