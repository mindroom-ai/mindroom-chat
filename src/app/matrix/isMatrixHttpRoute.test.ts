import { expect, it } from 'vitest';
import { isMatrixHttpRoute } from './isMatrixHttpRoute';

it.each([
  ['/api/plugins', undefined, true],
  ['/api/plugins', 'get', true],
  ['/api/plugins', 'HEAD', false],
  ['/api/plugins', 'POST', false],
  ['/api/plugins/demo/items', 'GET', true],
  ['/api/plugins/demo/items', 'HEAD', true],
  ['/api/plugins/demo/items', 'POST', true],
  ['/api/plugins/demo/items', 'PUT', true],
  ['/api/plugins/demo/items', 'PATCH', true],
  ['/api/plugins/demo/items', 'DELETE', true],
  ['/api/plugins/demo/items', 'OPTIONS', false],
  ['/api/plugins/demo/', 'POST', true],
  ['/api/plugins/demo', 'GET', false],
  ['/api/plugins/', 'GET', false],
  ['/api/plugins//items', 'GET', false],
  ['/api/github/status', 'GET', true],
  ['/api/github/status', 'POST', false],
  ['/api/github/request', 'post', true],
  ['/api/github/request', 'GET', false],
  ['/api/github/token', 'PUT', false],
  ['/api/github/token', 'DELETE', false],
  ['/api/client/agents', 'GET', true],
  ['/api/client/agents', 'POST', false],
  ['/api/client-sessions', 'POST', false],
  ['/api/rooms/room/secret-requests/id', 'POST', false],
  ['api/plugins/demo/items', 'GET', false],
] as const)('classifies Matrix HTTP route %s (%s) as %s', (path, method, allowed) => {
  expect(isMatrixHttpRoute(path, method)).toBe(allowed);
});
