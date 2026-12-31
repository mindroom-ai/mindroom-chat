import { readFile, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const usage = 'Usage: node scripts/export-ui-destinations-catalog.mjs [--check | --out <path>]';
const args = process.argv.slice(2);
const check = args[0] === '--check' && args.length === 1;
const out = args[0] === '--out' && args.length === 2 && args[1];
if (args.length && !check && !out) throw new Error(usage);
const local = new URL(
  '../src/app/destinations/__fixtures__/ui-destinations-catalog-v1.json',
  import.meta.url
);
const { outputFiles } = await build({
  entryPoints: [
    fileURLToPath(new URL('../src/app/destinations/catalogBuilder.ts', import.meta.url)),
  ],
  bundle: true,
  write: false,
  platform: 'node',
  format: 'esm',
});
const { serializeDestinationsCatalog } = await import(
  `data:text/javascript;base64,${Buffer.from(outputFiles[0].text).toString('base64')}`
);
const contents = serializeDestinationsCatalog();
if (check) {
  if ((await readFile(local, 'utf8')) !== contents) {
    throw new Error(
      'Stale UI destinations catalog. Run node scripts/export-ui-destinations-catalog.mjs.'
    );
  }
} else if (out === '-') {
  process.stdout.write(contents);
} else {
  await writeFile(out || local, contents);
}
