// Run only for the diagnostic spec. Keep Vite's generated dependencies off a shared node_modules.
import { mkdtemp } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'vite';

const require = createRequire(import.meta.url);
const server = await createServer({
  cacheDir: await mkdtemp(join(tmpdir(), 'mindroom-vite-overlap-')),
  resolve: {
    alias: {
      // The excluded dependency is external to optimized chunks. From /tmp Vite cannot
      // resolve this one bare import relative to the optimized chunk; keep its browser ESM entry.
      '@matrix-org/matrix-sdk-crypto-wasm': require
        .resolve('@matrix-org/matrix-sdk-crypto-wasm')
        .replace(/node\.cjs$/, 'index.mjs'),
    },
  },
  server: { port: Number(process.env.E2E_APP_PORT), strictPort: true },
});
await server.listen();
