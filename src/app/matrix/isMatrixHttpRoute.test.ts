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
  ['/api/audit/agent-actions', undefined, true],
  ['/api/audit/agent-actions', 'get', true],
  ['/api/audit/agent-actions', 'HEAD', false],
  ['/api/audit/agent-actions', 'POST', false],
  ['/api/audit/agent-actions/action-1', 'GET', true],
  ['/api/audit/agent-actions/action-1', 'HEAD', false],
  ['/api/audit/agent-actions/action-1', 'POST', false],
  ['/api/audit/agent-actions/action-1', 'DELETE', false],
  ['/api/audit/agent-actions/', 'GET', false],
  ['/api/audit/agent-actions/a/b', 'GET', false],
  ['/api/reminders', undefined, true],
  ['/api/reminders', 'get', true],
  ['/api/reminders', 'POST', true],
  ['/api/reminders', 'post', true],
  ['/api/reminders', 'HEAD', false],
  ['/api/reminders', 'PUT', false],
  ['/api/reminders', 'PATCH', false],
  ['/api/reminders', 'DELETE', false],
  ['/api/reminders', 'OPTIONS', false],
  ['/api/reminders/rem-1', 'PATCH', true],
  ['/api/reminders/rem-1', 'patch', true],
  ['/api/reminders/rem-1', 'DELETE', true],
  ['/api/reminders/rem-1', 'delete', true],
  ['/api/reminders/rem-1', 'GET', false],
  ['/api/reminders/rem-1', 'HEAD', false],
  ['/api/reminders/rem-1', 'POST', false],
  ['/api/reminders/rem-1', 'PUT', false],
  ['/api/reminders/rem-1', 'OPTIONS', false],
  ['/api/reminders/', 'GET', false],
  ['/api/reminders/', 'PATCH', false],
  ['/api/reminders//rem-1', 'PATCH', false],
  ['/api/reminders/rem-1/extra', 'PATCH', false],
  ['api/reminders', 'GET', false],
  ['/api/client-sessions', 'POST', false],
  ['/api/rooms/room/secret-requests/id', 'POST', false],
  ['/api/rooms/room/workspaces', 'GET', true],
  ['/api/rooms/room/agents/agent/workspace/file', 'GET', true],
  ['/api/rooms/room/agents/agent/workspace/file', 'PUT', true],
  ['/api/rooms/room/agents/agent/workspace/files', 'GET', false],
  ['api/plugins/demo/items', 'GET', false],
] as const)('classifies Matrix HTTP route %s (%s) as %s', (path, method, allowed) => {
  expect(isMatrixHttpRoute(path, method)).toBe(allowed);
});

it.each([
  ['/items', ['GET', 'POST']],
  ['/items/item-1', ['GET', 'PATCH', 'DELETE']],
  ['/items/item-1/share', ['POST']],
  ['/items/item-1/dismiss', ['POST']],
  ['/rules', ['GET', 'POST']],
  ['/rules/rule-1', ['PATCH', 'DELETE']],
] as const)('enforces the HTTP methods for /api/sharing%s', (suffix, allowed) => {
  const path = `/api/sharing${suffix}`;
  const allowedMethods = new Set<string>(allowed);
  expect(isMatrixHttpRoute(path, undefined), 'default method').toBe(allowedMethods.has('GET'));
  for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
    const lowercase = method.toLowerCase();
    expect(isMatrixHttpRoute(path, method), method).toBe(allowedMethods.has(method));
    expect(isMatrixHttpRoute(path, lowercase), lowercase).toBe(allowedMethods.has(method));
  }
});

it.each([
  '/api/sharing',
  '/api/sharing/',
  '/api/sharing/items/',
  '/api/sharing/items//item-1',
  '/api/sharing/items/item-1/',
  '/api/sharing/items/item-1/extra',
  '/api/sharing/items/item-1/share/extra',
  '/api/sharing/items/item-1/dismiss/extra',
  '/api/sharing/rules/',
  '/api/sharing/rules//rule-1',
  '/api/sharing/rules/rule-1/',
  '/api/sharing/rules/rule-1/extra',
  'api/sharing/items',
  'api/sharing/rules',
])('rejects malformed Matrix HTTP sharing route %s', (path) => {
  for (const method of ['GET', 'POST', 'PATCH', 'DELETE']) {
    expect(isMatrixHttpRoute(path, method), method).toBe(false);
  }
});

it.each([
  '',
  '/status',
  '/resolve',
  '/folders',
  '/entries',
  '/entries/entry-id',
  '/entries/entry-id/content',
  '/entries/entry-id/versions',
  '/entries/entry-id/versions/1/restore',
  '/trash',
  '/trash/entry-id',
  '/trash/entry-id/restore',
])('rejects the former Matrix HTTP route /files%s', (suffix) => {
  const path = `/api/rooms/!room:example.test/files${suffix}`;
  for (const method of ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']) {
    expect(isMatrixHttpRoute(path, method), method).toBe(false);
  }
});
