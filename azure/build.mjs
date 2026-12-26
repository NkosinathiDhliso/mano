import { build } from 'esbuild';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';

const out = '.azure-build';
await rm(out, { recursive: true, force: true });
await mkdir(out);
await build({
  entryPoints: ['azure/function.ts'],
  outfile: `${out}/function.js`,
  bundle: true,
  minify: true,
  platform: 'node',
  target: 'node22',
  format: 'cjs',
  // Provided by the Functions runtime.
  external: ['@azure/functions-core'],
  logLevel: 'warning',
});
await cp('azure/host.json', `${out}/host.json`);
await writeFile(`${out}/package.json`, `${JSON.stringify({ name: 'mano-azure', private: true, main: 'function.js' }, null, 2)}\n`);
