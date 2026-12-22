import { expect, it } from 'vitest';
import { matrixRoute } from '../../messages/reminders/__tests__/fixtures';
import { parsePersonalStatus, readPersonalStatus, writePersonalStatus } from './api';

const status = {
  text: 'Focus mode',
  expires_at: '2026-12-22T20:30:00Z',
  set_by_agent: null,
  set_at: '2026-12-22T18:30:00Z',
  source_url: null,
};

it('parses no status, the person’s own and an agent’s', () => {
  expect(parsePersonalStatus({ status: null })).toBeNull();
  expect(parsePersonalStatus({ status })).toEqual(status);
  const byAgent = { ...status, set_by_agent: '@mindroom_helper:example.org' };
  expect(parsePersonalStatus({ status: { ...byAgent, later: true } })).toEqual(byAgent);
});

it.each([
  undefined,
  {},
  { status: 'Focus mode' },
  { status: { ...status, text: '' } },
  { status: { ...status, text: 7 } },
  { status: { ...status, expires_at: '2026-12-22T20:30:00' } },
  { status: { ...status, expires_at: 'soon' } },
  { status: { ...status, set_by_agent: undefined } },
  { status: { ...status, set_at: null } },
])('refuses an answer that is not a status: %j', (value) => {
  expect(() => parsePersonalStatus(value)).toThrow();
});

it.each([
  ['https://matrix.to/#/!room:example.org/$message', true],
  ['https://matrix.to/#/!room:example.org/$message?via=example.org', true],
  ['https://matrix.to/#/!room:example.org', false],
  ['https://matrix.to/#/@helper:example.org', false],
  ['https://example.org/#/!room:example.org/$message', false],
  ['matrix:roomid/room:example.org/e/message', false],
  ['javascript:alert(1)', false],
  [undefined, false],
  [7, false],
])('keeps a source only where it links to a message: %j', (source_url, kept) => {
  expect(parsePersonalStatus({ status: { ...status, source_url } })?.source_url).toBe(
    kept ? source_url : null
  );
});

it('tells a server without the feature apart from one that failed', async () => {
  const { route, send } = matrixRoute();
  send.mockResolvedValueOnce(Response.json({ detail: 'Not Found' }, { status: 404 }));
  expect(await readPersonalStatus(route)).toBe('unsupported');
  send.mockResolvedValueOnce(Response.json({ detail: 'Busy' }, { status: 503 }));
  await expect(readPersonalStatus(route)).rejects.toThrow();
});

it('saves with PUT, clears with DELETE and refuses a failed save', async () => {
  const { route, send } = matrixRoute();
  const input = { text: 'Tired', expires_at: '2026-12-22T22:00:00.000Z' };
  send.mockResolvedValueOnce(Response.json({ status: { ...status, ...input } }));
  expect(await writePersonalStatus(route, input)).toEqual({ ...status, ...input });
  send.mockResolvedValueOnce(new Response(null, { status: 204 }));
  expect(await writePersonalStatus(route, null)).toBeNull();
  expect(send.mock.calls.map(([path, init]) => [path, init?.method, init?.body])).toEqual([
    ['/api/personal-status', 'PUT', JSON.stringify(input)],
    ['/api/personal-status', 'DELETE', undefined],
  ]);
  for (const code of [404, 422]) {
    send.mockResolvedValueOnce(Response.json({ detail: 'No' }, { status: code }));
    await expect(writePersonalStatus(route, input)).rejects.toThrow();
  }
});
