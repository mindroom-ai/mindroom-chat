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

it.each([
  ['', 'GET', true],
  ['/status', 'GET', true],
  ['/resolve', 'GET', true],
  ['/folders', 'POST', true],
  ['/entries', 'POST', true],
  ['/entries/entry-id', 'DELETE', true],
  ['/entries/entry-id', 'GET', true],
  ['/entries/entry-id', 'PATCH', true],
  ['/entries/entry-id/content', 'GET', true],
  ['/entries/entry-id/content', 'PUT', true],
  ['/entries/entry-id/versions', 'GET', true],
  ['/entries/entry-id/versions/1/restore', 'POST', true],
  ['/trash', 'GET', true],
  ['/trash/entry-id', 'DELETE', true],
  ['/trash/entry-id/restore', 'POST', true],
  ['/upload', 'POST', false],
  ['/entries/entry-id/upload', 'PUT', false],
  ['/entries/entry-id/raw-ticket', 'POST', false],
  ['/entries/entry-id/raw', 'GET', false],
  ['/entries/entry-id/raw', 'HEAD', false],
  ['/', 'GET', false],
  ['/entries/entry-id/versions/1', 'GET', false],
  ['', 'OPTIONS', false],
] as const)('classifies Room Files route /files%s (%s) as %s', (suffix, method, allowed) => {
  expect(isMatrixHttpRoute(`/api/rooms/!room:example.test/files${suffix}`, method)).toBe(allowed);
});
