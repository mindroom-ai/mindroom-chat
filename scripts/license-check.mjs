// Usage: node scripts/license-check.mjs [node_modules] [--lockfile <path>]
//
// Checks installed packages and sibling lockfiles, including those of configured client plugins.
// With only --lockfile, no app node_modules directory is required. Prints `name@version license`
// for offenders (exit 1). An SPDX `OR` needs one allowed side, `AND` needs both, and
// `WITH <exception>` is judged by the license. Exit 2 indicates a CLI or input error.
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const ALLOWED = new Set(
  [
    'MIT',
    'Apache-2.0',
    'BSD-2-Clause',
    'BSD-3-Clause',
    'ISC',
    '0BSD',
    'Zlib',
    'Unicode-DFS-2016',
    'Unicode-3.0',
    'CC0-1.0',
    'BlueOak-1.0.0',
    'OFL-1.1',
    'MPL-2.0',
    'Python-2.0',
    'PSF-2.0',
    // Public-domain dedication (big-integer, stream-buffers under @capacitor/cli).
    'Unlicense',
  ].map((id) => id.toLowerCase())
);

// Packages accepted by name, with the reason. Keep this table small.
const EXCEPTIONS = {
  'require-like': 'MIT license text ships in the package; package.json has no license field',
  'caniuse-lite': 'CC-BY-4.0 browser data used by build tooling only, never shipped in the bundle',
  jsonify: 'Public Domain (no SPDX id); dev-only, pulled in by patch-package, never shipped',
  khroma: 'MIT license text ships in the package; package.json has no license field (in Mermaid)',
  elkjs:
    'EPL-2.0 OR GPL-3.0-or-later, taken under EPL-2.0; unmodified, the layout engine Mermaid 12 builds in',
  'truncate-utf8-bytes':
    'WTFPL (permissive); dev-only, pulled in by electron-builder, never shipped',
};

// Lockfile-only fallback for packages whose package.json uses legacy `licenses` (omitted by npm
// from package-lock.json). Pinned to name@version so version bumps still require metadata.
const LOCKFILE_LEGACY_LICENSES = {
  'eval@0.1.8': 'MIT',
};

// SPDX expression grammar: or := and (OR and)*; and := atom (AND atom)*; atom := '(' or ')' | id [WITH id].
function isAllowedExpression(expression) {
  const tokens = expression.match(/\(|\)|[^\s()]+/g) ?? [];
  let position = 0;
  const peek = () => tokens[position];
  const keyword = (word) => peek()?.toUpperCase() === word;
  const isId = (token) => /^[a-z0-9.-]+$/i.test(token ?? '') && !/^(AND|OR|WITH)$/i.test(token);

  function parseOr() {
    let result = parseAnd();
    while (keyword('OR')) {
      position += 1;
      const right = parseAnd();
      result = result || right;
    }
    return result;
  }

  function parseAnd() {
    let result = parseAtom();
    while (keyword('AND')) {
      position += 1;
      const right = parseAtom();
      result = result && right;
    }
    return result;
  }

  function parseAtom() {
    const token = peek();
    if (token === undefined) throw new Error('unexpected end');
    position += 1;
    if (token === '(') {
      const result = parseOr();
      if (peek() !== ')') throw new Error('missing )');
      position += 1;
      return result;
    }
    const id = token.replace(/\+$/, '');
    if (!isId(id) && !/^DocumentRef-[a-z0-9.-]+:LicenseRef-[a-z0-9.-]+$/i.test(id)) {
      throw new Error(`unexpected ${token}`);
    }
    if (keyword('WITH')) {
      position += 1;
      if (!isId(peek())) throw new Error('expected exception id');
      position += 1;
    }
    return ALLOWED.has(id.toLowerCase());
  }

  try {
    const result = parseOr();
    return position === tokens.length && result;
  } catch {
    return false;
  }
}

function licenseOf(manifest) {
  const { license, licenses } = manifest;
  if (typeof license === 'string' && license.trim()) return license.trim();
  if (typeof license?.type === 'string' && license.type.trim()) return license.type.trim();
  if (Array.isArray(licenses)) {
    // Legacy field. npm itself reads an array as any one of the entries (`A OR B`).
    const types = licenses
      .map((entry) => (typeof entry === 'string' ? entry : entry?.type))
      .filter((type) => typeof type === 'string' && type.trim())
      .map((type) => type.trim());
    if (types.length === 1) return types[0];
    if (types.length > 1) return `(${types.join(' OR ')})`;
  }
  return undefined;
}

const isDirectory = (dir) => {
  try {
    return statSync(dir).isDirectory();
  } catch {
    return false;
  }
};

// Every package directory under a node_modules directory, including scoped and nested ones.
function* packageDirs(nodeModules, seen) {
  const real = realpathSync(nodeModules);
  if (seen.has(real)) return;
  seen.add(real);
  for (const entry of readdirSync(nodeModules).sort()) {
    if (entry.startsWith('.')) continue;
    const dir = path.join(nodeModules, entry);
    if (!isDirectory(dir)) continue;
    const candidates = entry.startsWith('@')
      ? readdirSync(dir)
          .sort()
          .map((name) => path.join(dir, name))
      : [dir];
    for (const candidate of candidates) {
      if (!isDirectory(candidate)) continue;
      yield candidate;
      const nested = path.join(candidate, 'node_modules');
      if (isDirectory(nested)) yield* packageDirs(nested, seen);
    }
  }
}

function fallbackLicense(lockDir, pkgKey, expectedName, expectedVersion) {
  if (!pkgKey.startsWith('node_modules/')) return undefined;
  // Lockfile keys are untrusted; don't read manifests outside the install directory.
  const modules = path.resolve(lockDir, 'node_modules');
  const dir = path.resolve(lockDir, pkgKey);
  if (!dir.startsWith(`${modules}${path.sep}`)) return undefined;
  try {
    const realModules = realpathSync(modules);
    const realManifest = realpathSync(path.join(dir, 'package.json'));
    if (!realManifest.startsWith(`${realModules}${path.sep}`)) return undefined;
    const manifest = JSON.parse(readFileSync(realManifest, 'utf8'));
    if (typeof manifest !== 'object' || manifest?.name !== expectedName) return undefined;
    if (expectedVersion !== '?' && manifest.version !== expectedVersion) return undefined;
    return licenseOf(manifest);
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error;
    return undefined;
  }
}

function inputError(message) {
  console.error(`license-check: ${message}`);
  process.exit(2);
}

async function main(args) {
  let nodeModules;
  let lockfile;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--lockfile') {
      const value = args[++i];
      if (!value || value.startsWith('-')) inputError('--lockfile requires a path');
      if (lockfile) inputError('specify --lockfile only once');
      lockfile = path.resolve(value);
    } else if (arg.startsWith('-')) {
      inputError(`unknown option ${arg}`);
    } else if (nodeModules) {
      inputError(`unexpected argument ${arg}`);
    } else {
      nodeModules = path.resolve(arg);
    }
  }
  if (!nodeModules && !lockfile) nodeModules = path.resolve('node_modules');

  const offenders = new Set();
  const excepted = new Set();
  const lockfiles = new Set();
  let installed = 0;
  let locked = 0;
  const checkLicense = (name, version, license, suffix) => {
    const id = `${name}@${version ?? '?'}`;
    if (Object.hasOwn(EXCEPTIONS, name)) {
      excepted.add(id);
    } else if (license === undefined || !isAllowedExpression(license)) {
      offenders.add(`${id} ${license ?? '(no license)'}${suffix}`);
    }
  };

  const checkModules = (modules, suffix = '') => {
    for (const dir of packageDirs(modules, new Set())) {
      installed += 1;
      const manifestPath = path.join(dir, 'package.json');
      if (!existsSync(manifestPath)) {
        offenders.add(`${path.relative(modules, dir)}@? (no package.json)${suffix}`);
        continue;
      }
      try {
        const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
        checkLicense(
          manifest.name ?? path.basename(dir),
          manifest.version,
          licenseOf(manifest),
          suffix
        );
      } catch {
        offenders.add(
          `${path.relative(modules, dir)}@? (cannot read or parse package.json)${suffix}`
        );
      }
    }
  };

  const checkLockfile = (file, suffix = '', optional = false) => {
    if (lockfiles.has(file)) return;
    let packages;
    try {
      packages = JSON.parse(readFileSync(file, 'utf8'))?.packages;
    } catch (error) {
      if (optional && error.code === 'ENOENT') return;
      inputError(`cannot read or parse ${file}`);
    }
    if (!packages || typeof packages !== 'object' || Array.isArray(packages)) {
      inputError(`${file} must contain a "packages" object`);
    }
    lockfiles.add(file);
    const lockDir = path.dirname(file);
    const prefix = 'node_modules/';
    for (const key of Object.keys(packages).sort()) {
      const entry = packages[key];
      if (!key || entry?.link === true) continue;
      const tail = key.lastIndexOf(prefix);
      const inferredName = tail === -1 ? path.basename(key) : key.slice(tail + prefix.length);
      const name = typeof entry?.name === 'string' && entry.name.trim() ? entry.name : inferredName;
      const version = entry?.version ?? '?';
      locked += 1;
      let license = licenseOf(entry ?? {});
      if (license === undefined) {
        try {
          license = fallbackLicense(lockDir, key, name, version);
        } catch {
          offenders.add(`${name}@${version} (cannot read or parse package.json)${suffix}`);
          continue;
        }
        const id = `${name}@${version}`;
        if (license === undefined && Object.hasOwn(LOCKFILE_LEGACY_LICENSES, id)) {
          license = LOCKFILE_LEGACY_LICENSES[id];
        }
      }
      checkLicense(name, version, license, suffix);
    }
  };

  if (nodeModules) {
    if (!isDirectory(nodeModules)) inputError(`${nodeModules} is not a directory`);
    checkModules(nodeModules);
    checkLockfile(path.join(path.dirname(nodeModules), 'package-lock.json'), '', true);
  }
  if (lockfile) checkLockfile(lockfile);
  const plugins = process.env.MINDROOM_CLIENT_PLUGINS?.trim();
  if (plugins) {
    const { readClientPlugins } = await import('./client-plugins.mjs');
    for (const { id, dir } of readClientPlugins(plugins)) {
      const suffix = ` (client plugin ${id})`;
      const modules = path.join(dir, 'node_modules');
      if (isDirectory(modules)) checkModules(modules, suffix);
      checkLockfile(path.resolve(dir, 'package-lock.json'), suffix, true);
    }
  }

  const checked = installed + locked;
  const sourceNote = lockfiles.size
    ? ` (${installed} installed, ${locked} lockfile entries checked)`
    : '';
  if (offenders.size > 0) {
    console.log([...offenders].sort().join('\n'));
    console.error(
      `license-check: ${offenders.size} of ${checked} packages are not on the allowlist${sourceNote}`
    );
    process.exit(1);
  }
  const exceptionNote =
    excepted.size > 0 ? ` (named exceptions: ${[...excepted].sort().join(', ')})` : '';
  console.log(`license-check: ${checked} packages, all allowed${sourceNote}${exceptionNote}`);
}

await main(process.argv.slice(2));
