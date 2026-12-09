// Run with `node --test scripts/license-check.test.mjs` (the `license-check` recipe does).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'license-check.mjs');
const roots = [];

after(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function makeRoot() {
  const root = mkdtempSync(path.join(tmpdir(), 'license-check-'));
  roots.push(root);
  return root;
}

// Builds a node_modules directory from { 'dir/relative/to/node_modules': package.json object }.
function makeTree(packages, root = makeRoot()) {
  const nodeModules = path.join(root, 'node_modules');
  for (const [dir, manifest] of Object.entries(packages)) {
    mkdirSync(path.join(nodeModules, dir), { recursive: true });
    writeFileSync(path.join(nodeModules, dir, 'package.json'), JSON.stringify(manifest));
  }
  return nodeModules;
}

function makeLockfile(root, packages) {
  const lockfile = path.join(root, 'package-lock.json');
  writeFileSync(lockfile, JSON.stringify({ lockfileVersion: 3, packages }));
  return lockfile;
}

function run(nodeModules, env = {}) {
  return runArgs([nodeModules], { env });
}

function runArgs(args, { env, cwd, entryPoint = script } = {}) {
  const result = spawnSync(process.execPath, [entryPoint, ...args], {
    encoding: 'utf8',
    cwd,
    env: { ...process.env, MINDROOM_CLIENT_PLUGINS: '', ...env },
  });
  return { status: result.status, output: result.stdout + result.stderr };
}

test('rejects GPL, LGPL, and unlicensed packages but accepts MIT and a dual license with an allowed side', () => {
  const nodeModules = makeTree({
    'pkg-mit': { name: 'pkg-mit', version: '1.0.0', license: 'MIT' },
    'pkg-gpl': { name: 'pkg-gpl', version: '2.0.0', license: 'GPL-3.0-only' },
    'pkg-dual': { name: 'pkg-dual', version: '3.0.0', license: '(MIT OR GPL-3.0)' },
    'pkg-lgpl': { name: 'pkg-lgpl', version: '4.0.0', license: 'LGPL-2.1' },
    'pkg-none': { name: 'pkg-none', version: '5.0.0' },
  });
  const { status, output } = run(nodeModules);
  assert.equal(status, 1);
  assert.match(output, /pkg-gpl@2\.0\.0 GPL-3\.0-only/);
  assert.match(output, /pkg-lgpl@4\.0\.0 LGPL-2\.1/);
  assert.match(output, /pkg-none@5\.0\.0 \(no license\)/);
  assert.doesNotMatch(output, /pkg-mit@/);
  assert.doesNotMatch(output, /pkg-dual@/);
});

test('exits 0 and prints nothing per package when every license is allowed', () => {
  const nodeModules = makeTree({
    a: { name: 'a', version: '1.0.0', license: 'Apache-2.0' },
    b: { name: 'b', version: '1.0.0', license: 'BSD-3-Clause' },
    c: { name: 'c', version: '1.0.0', license: '(MIT AND Zlib)' },
    d: { name: 'd', version: '1.0.0', license: '(BSD-2-Clause OR MIT OR Apache-2.0)' },
    e: { name: 'e', version: '1.0.0', license: 'Apache-2.0 WITH LLVM-exception' },
  });
  const { status, output } = run(nodeModules);
  assert.equal(status, 0, output);
  assert.doesNotMatch(output, /[a-e]@1\.0\.0/);
});

test('an AND expression needs both sides allowed', () => {
  const nodeModules = makeTree({
    both: { name: 'both', version: '1.0.0', license: '(MIT AND GPL-2.0-only)' },
  });
  const { status, output } = run(nodeModules);
  assert.equal(status, 1);
  assert.match(output, /both@1\.0\.0/);
});

test('reads the legacy license object and the licenses array (an array means any one of them)', () => {
  const nodeModules = makeTree({
    'legacy-object': { name: 'legacy-object', version: '1.0.0', license: { type: 'ISC' } },
    'legacy-array': {
      name: 'legacy-array',
      version: '1.0.0',
      licenses: [{ type: 'MIT', url: 'x' }],
    },
    'legacy-dual': {
      name: 'legacy-dual',
      version: '1.0.0',
      licenses: [{ type: 'MIT' }, { type: 'GPL-2.0' }],
    },
    'legacy-bad': { name: 'legacy-bad', version: '1.0.0', licenses: [{ type: 'AGPL-3.0' }] },
    'legacy-all-bad': {
      name: 'legacy-all-bad',
      version: '1.0.0',
      licenses: [{ type: 'GPL-2.0' }, { type: 'LGPL-3.0' }],
    },
  });
  const { status, output } = run(nodeModules);
  assert.equal(status, 1);
  assert.match(output, /legacy-bad@1\.0\.0 AGPL-3\.0/);
  assert.match(output, /legacy-all-bad@1\.0\.0/);
  assert.doesNotMatch(output, /legacy-object@/);
  assert.doesNotMatch(output, /legacy-array@/);
  assert.doesNotMatch(output, /legacy-dual@/);
});

test('walks scoped packages and nested node_modules', () => {
  const nodeModules = makeTree({
    '@scope/ok': { name: '@scope/ok', version: '1.0.0', license: 'MIT' },
    '@scope/bad': { name: '@scope/bad', version: '1.0.0', license: 'GPL-3.0-or-later' },
    'host/node_modules/inner-bad': { name: 'inner-bad', version: '9.9.9', license: 'SSPL-1.0' },
    'host/node_modules/@inner/scoped-bad': { name: '@inner/scoped-bad', version: '8.8.8' },
    host: { name: 'host', version: '1.0.0', license: 'MIT' },
  });
  const { status, output } = run(nodeModules);
  assert.equal(status, 1);
  assert.match(output, /@scope\/bad@1\.0\.0 GPL-3\.0-or-later/);
  assert.match(output, /inner-bad@9\.9\.9 SSPL-1\.0/);
  assert.match(output, /@inner\/scoped-bad@8\.8\.8/);
  assert.doesNotMatch(output, /@scope\/ok@/);
  assert.doesNotMatch(output, /host@1\.0\.0/);
});

test('named exceptions pass without a license field, any other unlicensed package still fails', () => {
  const nodeModules = makeTree({
    'require-like': { name: 'require-like', version: '0.1.2' },
    'caniuse-lite': { name: 'caniuse-lite', version: '1.0.30001', license: 'CC-BY-4.0' },
    'not-excepted': { name: 'not-excepted', version: '1.0.0', license: 'CC-BY-4.0' },
  });
  const { status, output } = run(nodeModules);
  assert.equal(status, 1);
  assert.match(output, /not-excepted@1\.0\.0 CC-BY-4\.0/);
  assert.doesNotMatch(output, /require-like@/);
  assert.doesNotMatch(output, /caniuse-lite@/);
});

test('exits 2 when the directory does not exist', () => {
  const { status, output } = run(path.join(tmpdir(), 'license-check-no-such-dir'));
  assert.equal(status, 2);
  assert.match(output, /not a directory/);
});

test('checks the packages each client plugin in MINDROOM_CLIENT_PLUGINS installed', () => {
  const nodeModules = makeTree({ app: { name: 'app', version: '1.0.0', license: 'MIT' } });
  const plugin = path.dirname(
    makeTree({
      'plugin-ok': { name: 'plugin-ok', version: '1.0.0', license: 'MIT' },
      'plugin-gpl': { name: 'plugin-gpl', version: '2.0.0', license: 'GPL-3.0-only' },
    })
  );
  // A second plugin that installed nothing.
  const bare = path.dirname(makeTree({}));
  for (const [dir, id] of [
    [plugin, 'some-plugin'],
    [bare, 'bare-plugin'],
  ]) {
    writeFileSync(
      path.join(dir, 'package.json'),
      JSON.stringify({
        name: id,
        version: '1.0.0',
        mindroomClientPlugin: { id, apiVersion: 1, entry: './index.js' },
      })
    );
    writeFileSync(path.join(dir, 'index.js'), 'export default {};\n');
  }
  assert.equal(run(nodeModules).status, 0);
  const { status, output } = run(nodeModules, { MINDROOM_CLIENT_PLUGINS: `${plugin},${bare}` });
  assert.equal(status, 1);
  assert.match(output, /^plugin-gpl@2\.0\.0 GPL-3\.0-only \(client plugin some-plugin\)$/m);
  assert.doesNotMatch(output, /plugin-ok@/);
  assert.match(output, /1 of 3 packages/);

  makeLockfile(bare, { 'node_modules/platform-dep': { license: 'BUSL-1.1', optional: true } });
  const withLockfile = run(nodeModules, { MINDROOM_CLIENT_PLUGINS: `${plugin},${bare}` });
  assert.equal(withLockfile.status, 1);
  assert.match(withLockfile.output, /^platform-dep@\? BUSL-1\.1 \(client plugin bare-plugin\)$/m);
});

test('checks a standalone lockfile without installed packages or plugin tooling', () => {
  const root = makeRoot();
  const entryPoint = path.join(root, 'license-check.mjs');
  copyFileSync(script, entryPoint);
  const allowed = {
    'node_modules/mit': { license: 'MIT' },
    'node_modules/apache': { license: 'Apache-2.0' },
    'node_modules/mpl': { license: 'MPL-2.0' },
    'node_modules/dual': { license: '(MIT OR GPL-3.0-or-later)' },
    'node_modules/with-exception': { license: 'Apache-2.0 WITH LLVM-exception' },
    'node_modules/elkjs': { license: 'EPL-2.0 OR GPL-3.0-or-later' },
  };
  const lockfile = makeLockfile(root, allowed);
  const check = () => runArgs(['--lockfile', lockfile], { cwd: root, entryPoint });
  const passing = check();
  assert.equal(passing.status, 0, passing.output);
  assert.match(passing.output, /6 packages, all allowed/);
  assert.match(passing.output, /named exceptions: elkjs@\?/);

  const denied = {
    gpl: 'GPL-2.0-only',
    agpl: 'AGPL-3.0-only',
    sspl: 'SSPL-1.0',
    busl: 'BUSL-1.1',
    bsl: 'BSL-1.0',
    lgpl: 'LGPL-3.0-only',
    unknown: 'LicenseRef-unknown',
    and: 'MIT AND GPL-3.0-only',
    malformed: 'MIT WITH )',
    missing: undefined,
  };
  makeLockfile(root, {
    ...allowed,
    ...Object.fromEntries(
      Object.entries(denied).map(([key, license]) => [`node_modules/${key}`, { license }])
    ),
  });
  const failing = check();
  assert.equal(failing.status, 1, failing.output);
  assert.match(failing.output, /10 of 16 packages/);
  for (const [key, license] of Object.entries(denied)) {
    assert.ok(
      failing.output.split('\n').includes(`${key}@? ${license ?? '(no license)'}`),
      failing.output
    );
  }
});

test('falls back to installed manifests for missing license metadata, only inside node_modules', () => {
  const root = makeRoot();
  const project = path.join(root, 'project');
  const modules = makeTree(
    { legacy: { name: 'legacy', licenses: [{ type: 'MIT' }] }, unlicensed: {}, eval: {} },
    project
  );
  writeFileSync(path.join(modules, 'eval', 'package.json'), '{');
  mkdirSync(path.join(root, 'outside'));
  writeFileSync(path.join(root, 'outside', 'package.json'), '{"name":"outside","license":"MIT"}');
  const linkedManifest = path.join(root, 'package.json');
  writeFileSync(linkedManifest, '{"name":"linked","license":"MIT"}');
  mkdirSync(path.join(modules, 'linked'));
  symlinkSync(linkedManifest, path.join(modules, 'linked', 'package.json'));

  const lockfile = makeLockfile(project, {
    'node_modules/legacy': {},
    'node_modules/unlicensed': {},
    'node_modules/absent': {},
    'node_modules/eval': { version: '0.1.8' },
    'node_modules/../../outside': { name: 'outside' },
    'node_modules/linked': {},
  });
  const { status, output } = runArgs(['--lockfile', lockfile]);
  assert.equal(status, 1, output);
  assert.match(output, /^unlicensed@\? \(no license\)$/m);
  assert.match(output, /^absent@\? \(no license\)$/m);
  assert.match(output, /^outside@\? \(no license\)$/m);
  assert.match(output, /^linked@\? \(no license\)$/m);
  assert.match(output, /^eval@0\.1\.8 \(cannot read or parse package\.json\)$/m);
  assert.match(output, /5 of 6 packages/);
  assert.doesNotMatch(output, /legacy@/);
});

test('requires the installed manifest to match the locked name and version', () => {
  const root = makeRoot();
  makeTree(
    {
      widget: { name: 'widget', version: '1.0.0', license: 'MIT' },
      renamed: { name: 'other', version: '1.0.0', license: 'MIT' },
    },
    root
  );
  const lockfile = makeLockfile(root, {
    'node_modules/widget': { version: '2.0.0' },
    'node_modules/renamed': { version: '1.0.0' },
  });
  const { status, output } = runArgs(['--lockfile', lockfile]);
  assert.equal(status, 1, output);
  assert.match(output, /^widget@2\.0\.0 \(no license\)$/m);
  assert.match(output, /^renamed@1\.0\.0 \(no license\)$/m);
});

test('accepts legacy lockfile license metadata only for the pinned version', () => {
  const root = makeRoot();
  const check = (version) =>
    runArgs(['--lockfile', makeLockfile(root, { 'node_modules/eval': { version } })]);

  const pinned = check('0.1.8');
  assert.equal(pinned.status, 0, pinned.output);

  const unpinned = check('0.1.9');
  assert.equal(unpinned.status, 1, unpinned.output);
  assert.match(unpinned.output, /^eval@0\.1\.9 \(no license\)$/m);
});

test('checks optional dependencies in the sibling lockfile and deduplicates offenders', () => {
  const modules = makeTree({ present: { name: 'present', version: '1.0.0', license: 'MIT' } });
  const root = path.dirname(modules);
  const locked = {
    'node_modules/present': { version: '1.0.0', license: 'MIT' },
    'node_modules/mac-only': {
      version: '2.0.0',
      license: 'GPL-2.0-only',
      optional: true,
      os: ['darwin'],
    },
  };
  makeLockfile(root, locked);
  const automatic = runArgs([], { cwd: root });
  assert.equal(automatic.status, 1, automatic.output);
  assert.match(automatic.output, /mac-only@2\.0\.0 GPL-2\.0-only/);
  assert.match(automatic.output, /1 of 3 packages/);

  const manifest = { name: 'present', version: '1.0.0', license: 'GPL-2.0-only' };
  writeFileSync(path.join(modules, 'present', 'package.json'), JSON.stringify(manifest));
  makeLockfile(root, { ...locked, 'node_modules/present': manifest });
  const explicit = makeLockfile(makeRoot(), { 'node_modules/explicit': { license: 'SSPL-1.0' } });
  const { status, output } = runArgs([modules, '--lockfile', explicit]);
  assert.equal(status, 1, output);
  assert.match(output, /3 of 4 packages/);
  assert.match(output, /explicit@\? SSPL-1\.0/);
  assert.equal(output.match(/^present@1\.0\.0 GPL-2\.0-only$/gm)?.length, 1);
});

test('uses scoped nested names and alias targets, skipping the root and links', () => {
  const lockfile = makeLockfile(makeRoot(), {
    '': { name: 'app', license: 'GPL-2.0-only' },
    'node_modules/a/node_modules/@scope/b': { name: '', version: '1.2.3', license: 'GPL-2.0-only' },
    'node_modules/layout-alias': { name: 'elkjs', license: 'EPL-2.0 OR GPL-3.0-or-later' },
    'node_modules/local-link': { link: true },
    'packages/local': { license: 'SSPL-1.0' },
  });
  const { status, output } = runArgs(['--lockfile', lockfile]);
  assert.equal(status, 1, output);
  assert.match(output, /^@scope\/b@1\.2\.3 GPL-2\.0-only$/m);
  assert.match(output, /^local@\? SSPL-1\.0$/m);
  assert.match(output, /2 of 3 packages/);
});

test('reports CLI and lockfile input errors with exit 2', () => {
  const root = makeRoot();
  const lockfile = path.join(root, 'package-lock.json');
  assert.equal(runArgs(['--lockfile']).status, 2);
  assert.equal(runArgs(['--unknown']).status, 2);
  assert.equal(runArgs(['--lockfile', lockfile]).status, 2);
  for (const invalid of ['{', '{}', '{"packages":null}', '{"packages":[]}']) {
    writeFileSync(lockfile, invalid);
    const { status, output } = runArgs(['--lockfile', lockfile]);
    assert.equal(status, 2, output);
    assert.ok(output.includes(lockfile), output);
  }
});

const repo = path.dirname(path.dirname(script));
test('checks the repository lockfile in standalone mode', () => {
  const { status, output } = runArgs(['--lockfile', 'package-lock.json'], { cwd: repo });
  assert.equal(status, 0, output);
});

test(
  'checks installed dependencies and the repository lockfile',
  {
    skip: !existsSync(path.join(repo, 'node_modules')),
  },
  () => {
    const { status, output } = runArgs([], { cwd: repo });
    assert.equal(status, 0, output);
  }
);
