import { build as esbuild } from 'esbuild';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Bundle one TypeScript module of the plugin for a unit test and import it. */
export async function build(entry) {
  const outfile = join(await mkdtemp(join(tmpdir(), 'dsh-unit-')), 'module.mjs');
  await esbuild({ entryPoints: [fileURLToPath(new URL(`../${entry}`, import.meta.url))], outfile, bundle: true, format: 'esm',
    platform: 'node', logLevel: 'silent' });
  return import(pathToFileURL(outfile).href);
}
