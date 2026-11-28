// Bundles the browser app into one script that the service serves and static pages inline,
// and the worker the service's pages share their event streams through.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import process from 'node:process';
import { URL, fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = new URL('..', import.meta.url);
const common = {
  absWorkingDir: fileURLToPath(root),
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2022'],
  minify: process.env.TRACEMETIS_DEBUG_BUNDLE !== '1',
  charset: 'utf8',
  logLevel: 'warning',
};

await build({
  ...common,
  entryPoints: ['src/app/streams-worker.ts'],
  outfile: 'dist/browser/streams.js',
});
// Pages of a new build must not join a worker an older build left running in the browser.
const worker = await readFile(new URL('dist/browser/streams.js', root));
const digest = createHash('sha256').update(worker).digest('hex').slice(0, 16);

await build({
  ...common,
  entryPoints: ['src/app/main.ts'],
  outfile: 'dist/browser/app.js',
  define: { STREAMS_WORKER: JSON.stringify(`/streams.js?v=${digest}`) },
  // The `/*!` notices of embedded icons travel with the script into every exported page.
  legalComments: 'eof',
});

await build({
  ...common,
  entryPoints: ['src/panel/main.ts'],
  outfile: 'dist/browser/panel.js',
  legalComments: 'eof',
});
