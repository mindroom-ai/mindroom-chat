import { readFileSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { isMatrixHttpRoute } from './isMatrixHttpRoute';
import { isPinnedSecretRequestRoute } from './pinnedSecretRequest';

type RouteEntry = { path: string; methods: string[] };
type MatrixHttpRoutesContract = {
  version: 1;
  client_api_routes: RouteEntry[];
  direct_only_routes: RouteEntry[];
  pinned_device_routes?: RouteEntry[];
  client_api_mounts: string[];
};

const contractPath = process.env.MATRIX_HTTP_ROUTES_CONTRACT;
const matcherPath = 'src/app/matrix/isMatrixHttpRoute.ts';
const samplePath = (path: string) =>
  path.replaceAll(/\{\w+:path\}/g, 'nested/sample').replaceAll(/\{\w+\}/g, 'sample-id');

// Expand the allowlist's noncapturing groups, alternatives, and optional groups. The only
// variable segments are replaced before expansion; fail if another regex construct is added.
function expandPaths(pattern: string): string[] {
  const tokens = pattern.split(/(\(\?:|\)\??|\|)/);
  function expandGroup(): string[] {
    const alternatives: string[] = [];
    let paths = [''];
    for (let token = tokens.shift(); token !== undefined; token = tokens.shift()) {
      if (token === '|' || token === ')' || token === ')?') {
        alternatives.push(...paths);
        if (token === '|') paths = [''];
        else return token === ')?' ? [...alternatives, ''] : alternatives;
      } else if (token === '(?:') {
        const suffixes = expandGroup();
        paths = paths.flatMap((prefix) => suffixes.map((suffix) => prefix + suffix));
      } else {
        expect(token, `Unrecognized route pattern in ${matcherPath}`).toMatch(/^[\w/-]*$/);
        paths = paths.map((prefix) => prefix + token);
      }
    }
    return [...alternatives, ...paths];
  }
  return expandGroup();
}

function builtInPaths(): string[] {
  // Derive samples from the actual allowlist, not a second list that could miss new branches.
  const source = readFileSync(new URL('./isMatrixHttpRoute.ts', import.meta.url), 'utf8');
  const paths: string[] = [];
  const rest = source.replaceAll(
    /\bpath === '([^']+)'|\/\^(.+)\$\/\.test\(\s*path\s*\)/g,
    (_match, literal?: string, pattern?: string) => {
      if (literal) paths.push(literal);
      if (pattern) {
        const builtIns = pattern
          .replaceAll('\\/', '/')
          .replace('plugins/[^/]+/.*|', '')
          .replaceAll('[^/]+', 'sample-id');
        paths.push(...expandPaths(builtIns));
      }
      return '';
    }
  );
  // Only the function parameter should remain after consuming every path check.
  expect(rest.match(/\bpath\b/g), `Unrecognized path check in ${matcherPath}`).toEqual(['path']);
  return paths;
}

describe.skipIf(!contractPath)('MindRoom backend Matrix HTTP routes contract', () => {
  let contract: MatrixHttpRoutesContract;

  beforeAll(() => {
    if (!contractPath) throw new Error('MATRIX_HTTP_ROUTES_CONTRACT is required');
    contract = JSON.parse(readFileSync(contractPath, 'utf8')) as MatrixHttpRoutesContract;
    expect(contract.version).toBe(1);
  });

  it.each([
    ['allows every client API route', 'client_api_routes', true],
    ['rejects every direct-only route', 'direct_only_routes', false],
  ] as const)('%s', (_name, routes, allowed) => {
    for (const { path, methods } of contract[routes]) {
      for (const method of methods) {
        const message = allowed
          ? `Missing backend route ${method} ${path} in ${matcherPath}`
          : `Direct-only route ${method} ${path} is allowed by ${matcherPath}`;
        expect(isMatrixHttpRoute(samplePath(path), method), message).toBe(allowed);
      }
    }
  });

  it('reserves the secret answer POST for device-pinned dispatch only', () => {
    const route = { path: '/api/rooms/{room_id}/secret-requests/{request_id}', methods: ['POST'] };
    // Version 1 exporters predating the pin endpoint omit this field entirely.
    if ('pinned_device_routes' in contract) expect(contract.pinned_device_routes).toEqual([route]);
    const path = samplePath(route.path);
    expect(isMatrixHttpRoute(path, 'POST')).toBe(false);
    expect(isPinnedSecretRequestRoute(path, 'POST')).toBe(true);
    expect(isPinnedSecretRequestRoute(path, 'GET')).toBe(false);
    for (const { path, methods } of contract.client_api_routes) {
      for (const method of methods) {
        expect(isPinnedSecretRequestRoute(samplePath(path), method)).toBe(false);
      }
    }
    // The exporter also excludes the pinned POST for older clients using only direct_only_routes.
    expect(isPinnedSecretRequestRoute('/api/github/token', 'PUT')).toBe(false);
    expect(isPinnedSecretRequestRoute('/api/client-sessions/matrix-devices', 'GET')).toBe(false);
  });

  it('allows the plugin mount and supported methods on child paths', () => {
    expect(contract.client_api_mounts).toContain('/api/plugins');
    for (const mount of contract.client_api_mounts) {
      expect(isMatrixHttpRoute(mount, 'GET'), `GET ${mount}`).toBe(true);
      const child = `${mount}/sample-plugin/items`;
      for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']) {
        expect(isMatrixHttpRoute(child, method), `${method} ${child}`).toBe(true);
      }
      expect(isMatrixHttpRoute(child, 'OPTIONS'), `OPTIONS ${child}`).toBe(false);
    }
  });

  it('has no built-in allowlist patterns without a client API route', () => {
    const livePaths = new Set<string>();
    for (const { path, methods } of contract.client_api_routes) {
      const sample = samplePath(path);
      if (methods.some((method) => isMatrixHttpRoute(sample, method))) livePaths.add(sample);
    }
    for (const path of builtInPaths()) {
      expect(livePaths.has(path), `Stale built-in path ${path} in ${matcherPath}`).toBe(true);
    }
  });
});
