// @ts-check
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./push-gate.sh', import.meta.url));
const shell = Object.fromEntries(
  Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))
);

/** @param {string} cwd @param {...string} args */
function git(cwd, ...args) {
  const result = spawnSync('git', args, { cwd, env: shell, encoding: 'utf8' });
  assert.equal(result.status, 0, `git ${args.join(' ')}: ${result.stderr}`);
  return result.stdout.trim();
}

/** @param {string} file @param {string} text */
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** @param {import('node:test').TestContext} t @param {boolean} [separate] */
function fixture(t, separate = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mindroom-push-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const main = path.join(dir, 'primary checkout');
  const bin = path.join(dir, 'bin');
  const common = path.join(dir, 'dev/.git/modules/chat');
  if (separate) fs.mkdirSync(path.dirname(common), { recursive: true });
  git(
    dir,
    'init',
    '-q',
    '--template=',
    ...(separate ? [`--separate-git-dir=${common}`] : []),
    main
  );
  if (separate) git(main, 'config', 'core.worktree', path.relative(common, main));
  git(main, 'config', 'core.hooksPath', '/dev/null');
  git(main, 'config', 'user.name', 'Push Gate Test');
  git(main, 'config', 'user.email', 'push-gate@example.test');
  const commit = () => {
    git(main, 'add', '--', '.');
    git(main, '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture', '--allow-empty');
    return git(main, 'rev-parse', 'HEAD');
  };
  /** @param {string} name @param {string} body */
  function mock(name, body) {
    fs.mkdirSync(bin, { recursive: true });
    fs.writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  }
  // Run real Git and the gate, but no Nix bootstrap or expensive Node tools.
  mock('nix', 'exit 99');
  mock(
    'node',
    `case "$1" in
    -e) [ "$NO_NODE" != 1 ] ;;
    */bundle-report.mjs) [ -d "$2" ] && echo 'ok  initial JS: fixture' ;;
    --test) [ "$2" = scripts/license-check.test.mjs ] ;;
    scripts/license-check.mjs) [ -d "$2/fixture" ] && echo 'license scan ran' ;;
    *) exit 99 ;;
  esac`
  );
  mock(
    'npx',
    `[ "$(git rev-parse --show-toplevel)" = "$(pwd -P)" ] || exit 99
    case "$1" in
      vite)
        mkdir -p node_modules/.vite-temp && touch node_modules/.vite-temp/config.mjs || exit 99
        [ "$*" = 'vite build' ] && [ ! -L node_modules ] && [ ! -e node_modules/.cache ] &&
        [ "$(readlink node_modules/fixture)" = "$EXPECTED_MODULES/fixture" ] &&
        [ "$(readlink node_modules/.bin)" = "$EXPECTED_MODULES/.bin" ] && mkdir dist ;;
      tsc) [ "$4" != config/tsconfig.strict.json ] || [ "$NODE_OPTIONS" = --max-old-space-size=10240 ] ;;
      eslint) [ "$NODE_OPTIONS" = --max-old-space-size=10240 ] ;;
      *) exit 99 ;;
    esac`
  );
  /** @param {string} checkout @param {string[]} args @param {Record<string, string>} [overrides] */
  const gate = (checkout, args, overrides = {}) =>
    spawnSync('bash', [script, checkout, ...args], {
      cwd: checkout,
      encoding: 'utf8',
      timeout: 5000,
      env: {
        ...shell,
        PATH: `${bin}${path.delimiter}${shell.PATH}`,
        PUSH_GATE_ROOT: path.join(dir, 'gate'),
        EXPECTED_MODULES: path.join(fs.realpathSync(main), 'node_modules'),
        ...overrides,
      },
    });
  return { dir, main, common, commit, gate, mock };
}

/** @param {string} main */
function installModules(main) {
  const modules = path.join(main, 'node_modules');
  write(path.join(modules, 'fixture/package.json'), '{}\n');
  for (const name of ['.bin', '.cache']) fs.mkdirSync(path.join(modules, name));
  return modules;
}

test('push gate has valid Bash syntax and requires exactly one mode', (t) => {
  const syntax = spawnSync('bash', ['-n', script], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
  const { main, gate } = fixture(t);
  for (const args of [[], ['--fast', '--slot', '7'], ['--slot=', '--fast'], ['--slot', '--fast']]) {
    const result = gate(main, args);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /--fast.*--slot|--slot.*(--fast|needs a value)/);
  }
});

test('fast gate skips only nonempty design-only changes, before Node or dependencies', (t) => {
  const { main, commit, gate } = fixture(t);
  const source = path.join(main, 'source.txt');
  const doc = path.join(main, 'docs/design/design.md');
  write(source, 'source\n');
  const base = commit();
  write(doc, 'design\n');
  const docs = commit();
  const skipped = gate(main, ['--fast', '--base', base], { NO_NODE: '1' });
  assert.equal(skipped.status, 0, skipped.stderr);
  assert.match(skipped.stdout, /skipped.*only docs\/design\/\*\* changed/i);

  const mustCheck = (/** @type {string} */ from) => {
    const result = gate(main, ['--fast', '--base', from]);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /npm ci/);
  };
  commit(); // Distinct revisions with identical trees are not a docs-only change.
  mustCheck(docs);
  fs.renameSync(source, path.join(path.dirname(doc), 'moved.txt'));
  const renamed = commit();
  mustCheck(docs); // Renamed into docs/; name-only with renames enabled can hide the source.
  fs.renameSync(doc, source);
  const movedOut = commit();
  mustCheck(renamed);
  write(doc, 'new design\n');
  write(source, 'new source\n');
  commit();
  mustCheck(movedOut);
});

test('fast gate checks checkout dependency inputs against --rev', (t) => {
  const { main, commit, gate } = fixture(t);
  const lock = path.join(main, 'package-lock.json');
  const patch = path.join(main, 'patches/example.patch');
  write(lock, '{}\n');
  write(patch, 'patch\n');
  const base = commit();
  write(lock, '{"changed": true}\n');
  const lockRev = commit();
  write(lock, '{}\n');
  write(patch, 'changed\n');
  const patchRev = commit();
  git(main, 'switch', '--detach', base);
  installModules(main);

  const run = (/** @type {string} */ rev) => gate(main, ['--fast', '--base', base, '--rev', rev]);
  for (const rev of [lockRev, patchRev]) {
    const result = run(rev);
    assert.equal(result.status, 2, `${rev}\n${result.stdout}\n${result.stderr}`);
    assert.match(result.stderr, /checkout lockfile or patches do not match .*; run npm ci in /);
  }
  const matched = run(base);
  assert.equal(matched.status, 0, `${matched.stdout}\n${matched.stderr}`);
  assert.doesNotMatch(matched.stderr, /reusing node_modules/);
});

test('fast gate reuses only matching dependency files without writing caller Git metadata', (t) => {
  const { dir, main, commit, gate } = fixture(t);
  const lock = path.join(main, 'package-lock.json');
  const patch = path.join(main, 'patches/nested/a patch.patch');
  write(path.join(main, '.gitattributes'), 'package-lock.json text eol=lf\n');
  write(path.join(main, '.gitignore'), 'node_modules/\n*.extra.patch\n');
  write(lock, '{}\n');
  write(patch, 'patch\n');
  const base = commit();
  const linked = path.join(dir, 'linked');
  git(main, 'worktree', 'add', '-q', '--detach', linked);
  const modules = installModules(main);
  const args = ['--fast', '--base', base];
  const gateRoot = path.join(dir, 'gate');
  assert.match(gate(linked, ['--slot', '7', '--base', base]).stderr, /has no node_modules/);
  assert.equal(
    fs.existsSync(gateRoot),
    false,
    'full mode extracted an archive without node_modules'
  );
  const rejects = () => {
    const result = gate(linked, args);
    assert.equal(result.status, 2, result.stderr);
    assert.match(result.stderr, /npm ci/);
    if (fs.existsSync(gateRoot)) {
      for (const run of fs.readdirSync(gateRoot)) {
        assert.equal(
          fs.existsSync(path.join(gateRoot, run, 'tree')),
          false,
          'failed gate leaked its tree'
        );
      }
    }
  };

  write(lock, '{}\r\n'); // Git clean filters would treat this as unchanged.
  rejects();
  write(lock, '{}\n');
  const savedLock = path.join(dir, 'lock copy');
  fs.renameSync(lock, savedLock);
  fs.symlinkSync(savedLock, lock);
  rejects();
  fs.unlinkSync(lock);
  fs.renameSync(savedLock, lock);

  write(patch, 'dirty\n');
  rejects();
  fs.unlinkSync(patch);
  rejects();
  const savedPatch = path.join(dir, 'patch copy');
  write(savedPatch, 'patch\n');
  fs.symlinkSync(savedPatch, patch);
  rejects();
  fs.unlinkSync(patch);
  write(patch, 'patch\n');
  for (const name of ['untracked.patch', 'ignored.extra.patch']) {
    const extra = path.join(path.dirname(patch), name);
    write(extra, 'extra\n');
    rejects();
    fs.unlinkSync(extra);
  }

  fs.chmodSync(patch, 0o755); // Only the patch contents matter.
  const unchanged = gate(linked, args);
  assert.equal(
    fs.existsSync(path.join(modules, '.vite-temp')),
    false,
    'Vite cache leaked to the install'
  );
  assert.equal(unchanged.status, 0, `${unchanged.stdout}\n${unchanged.stderr}`);
  assert.match(unchanged.stdout, /license\s+SKIP\s+0\s+package lockfile unchanged/);
  fs.chmodSync(patch, 0o644);

  write(path.join(main, 'package.json'), '{}\n');
  write(path.join(main, 'src/example.js'), 'export {};\n');
  const rev = commit();
  const gitDir = git(linked, 'rev-parse', '--absolute-git-dir');
  const index = path.join(gitDir, 'index');
  const indexes = [index, path.join(main, '.git/index')];
  const readIndexes = () => indexes.map((file) => fs.readFileSync(file));
  const before = readIndexes();
  const ok = gate(linked, [...args, '--rev', rev], { GIT_DIR: gitDir, GIT_INDEX_FILE: index });
  assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
  assert.match(ok.stdout + ok.stderr, /reusing node_modules from .*primary checkout/);
  assert.match(ok.stdout, /license\s+PASS\s+\d+\s+license scan ran/);
  assert.match(ok.stdout, /lint\s+PASS\s+\d+\s+1 changed files/);
  assert.doesNotMatch(ok.stdout, /^(vitest|keys|e2e)\s/m);
  assert.deepEqual(readIndexes(), before);
  assert.equal(git(linked, 'rev-parse', 'HEAD'), base);
});

test('fast gate resolves a submodule-style primary checkout from its common Git dir', (t) => {
  const { dir, main, common, commit, gate, mock } = fixture(t, true);
  write(path.join(main, 'package-lock.json'), '{}\n');
  const base = commit();
  installModules(main);
  const linked = path.join(dir, 'linked');
  git(main, 'worktree', 'add', '-q', '--detach', linked);
  assert.equal(
    git(linked, 'worktree', 'list', '--porcelain', '-z').split('\0')[0],
    `worktree ${fs.realpathSync(common)}`
  );
  const args = ['--fast', '--base', base];
  mock('python3', 'exit 99');
  const result = gate(linked, args);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stderr, /reusing node_modules from .*primary checkout/);

  fs.symlinkSync(path.join(dir, 'missing patches'), path.join(main, 'patches'));
  const dangling = gate(linked, args);
  assert.equal(dangling.status, 2, dangling.stderr);
  assert.match(dangling.stderr, /npm ci/);
});
