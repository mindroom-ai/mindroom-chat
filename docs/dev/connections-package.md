# Connections workspace package

Chat pins the MindRoom frontend by full Git SHA in the filename and package version, and by SHA-512 in `package-lock.json`.
The archive contains one ESM entry, scoped CSS, declarations and license notices; it has no install scripts or bundled React.
Radix, Lucide and the other UI runtime dependencies are installed via the consumer lockfile and included in Chat's third-party notice checks.

Load `import('@mindroom/connections-ui')` and `@mindroom/connections-ui/style.css` together in the lazy route.
`ConnectionsWorkspace` takes the chosen gateway, verified identity, scoped request adapter and host navigation callbacks; the package does not supply authentication or a standalone shell.
The workspace adds `.mr-connections-root` itself and keeps overlays there, outside the scrolling panes.
Give its host available block space and inherit `data-theme="dark"` or `data-theme="light"` and the optional `--mindroom-connections-{background,card,foreground,muted,border,surface,accent,accent-foreground,scrim}` CSS colors.
Do not add another scoping class or a transformed or clipped fixed-position containing block around the workspace.

## Reproduce or update the pin

In a Chat checkout, point `backend` to the MindRoom repository and set `sha` to the full commit used by the archive (or the new commit to pin).
Use Bun 1.4.3, Node 26.14.0, and npm 11.21.3 to reproduce the bytes.
The subshell uses `umask 022` so your shell's umask does not change the archived file modes or the archive hash.

```sh
scratch=$(mktemp -d)
name=mindroom-connections-ui-0.0.0-g$sha.tgz
(
  umask 022
  git -C "$backend" archive "$sha" LICENSE frontend | tar -xf - -C "$scratch" &&
    cd "$scratch/frontend" && bun install --frozen-lockfile --ignore-scripts && \
    bun run test --run --maxWorkers=1 scripts/connections-package.test.mjs && bun run pack:connections "$sha" "$scratch"
)
tar -tzf "$scratch/$name"
```

To reproduce the current pin, compare against the archive already in Chat:

```sh
cmp "$scratch/$name" "vendor/connections/$name"
```

To update the pin, skip `cmp`. After inspecting the new archive, copy it into Chat and update both manifests:

```sh
cp "$scratch/$name" vendor/connections/
npm install --save --package-lock-only "./vendor/connections/$name"
```

Commit `package.json`, `package-lock.json`, and the new archive together, and remove the old archive in the same commit.
Normal `npm ci` needs neither the backend tree nor Bun, even in a Chat source archive without `.git`.
The Docker build copies the archive before `npm ci`; changing the source pin also changes the lockfile used by CI and build caches.

## Check the consumer

- `npm ci` (or `npm ci --offline` with a warm dependency cache), `npm run check:licenses`, and `NODE_OPTIONS=--max-old-space-size=10240 just strict`.
- `npm test -- scripts/connections-package.test.ts` checks rendering with Chat's React and the checked-in archive's integrity.
- `MINDROOM_CLIENT_PLUGINS= npx vite build` checks the ordinary production build, including generated third-party notices.
- `MINDROOM_CLIENT_PLUGINS= npm run build:ios` runs the native web build and config overlay (also used for Android).
- `docker build -f docker/Dockerfile --build-arg MINDROOM_CLIENT_PLUGINS= .` checks a container build without a release or deploy.
- `E2E_USERNAME=fixture-only E2E_REUSE_EXISTING_SERVER=0 E2E_PORT=<free-port> npx playwright test e2e/connections/packagedWorkspace.spec.ts` runs the package-only browser fixture without a homeserver.
  To include the fixture in a production build, add this temporary Vite config in a disposable Chat checkout:

  ```js
  import { mergeConfig } from 'vite';
  import config from './vite.config.js';
  export default mergeConfig(config, {
    build: {
      rolldownOptions: {
        input: { app: 'index.html', fixture: 'e2e/fixtures/connections-workspace.html' },
      },
    },
  });
  ```

  Pass it via `vite build --config <path>`; run the same spec with `E2E_SERVER_COMMAND="npx vite preview --port <free-port> --strictPort"` and `E2E_PORT` set to that port.
