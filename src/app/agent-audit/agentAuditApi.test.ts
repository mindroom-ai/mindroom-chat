import { afterEach, describe, expect, it, vi } from 'vitest';
import { cancelled, MindroomServerError } from '../lib/mindroomRequestError';
import {
  STATUS_READ_TIMEOUTS,
  type MindroomFetch,
  type MindroomRequestInit,
} from '../lib/mindroomHttp';
import {
  buildAgentActionsPath,
  fetchAgentActionDetail,
  fetchAgentActions,
  isAgentActionDetail,
  isAgentActionListResponse,
} from './agentAuditApi';
import { action, detail, page, roomId } from './agentAudit.test.shared';

const params = (path: string) => new URL(path, 'https://audit.example.test').searchParams;
const transport = (response: () => Response | Promise<Response>) => {
  const send = vi.fn<MindroomFetch['send']>(async () => response());
  const consumed = vi.fn();
  const withResponse = async <T>(
    path: string,
    init: MindroomRequestInit,
    consume: (res: Response) => T | Promise<T>
  ) => {
    const result = await consume(await send(path, init));
    consumed(result);
    return result;
  };
  return { send, withResponse, consumed };
};

afterEach(() => {
  vi.useRealTimers();
});

describe('audit query encoding', () => {
  it('encodes filters and opaque cursors, trimming and omitting blanks', () => {
    const cursor = 'abc_Z-123';
    const path = buildAgentActionsPath(
      {
        room_id: ` ${roomId} `,
        q: ' a & b + c ',
        agent_name: '  ',
        category: 'external_write',
        status: 'approved',
      },
      cursor
    );
    expect(path.split('?')[0]).toBe('/api/audit/agent-actions');
    expect(Object.fromEntries(params(path))).toEqual({
      room_id: roomId,
      q: 'a & b + c',
      category: 'external_write',
      status: 'approved',
      limit: '50',
      cursor,
    });
    expect(params(buildAgentActionsPath({ since: ' ' }, ' ')).toString()).toBe('limit=50');
  });

  it('caps filter lengths and normalizes limits', () => {
    const serialized = params(
      buildAgentActionsPath({
        agent_name: 'x'.repeat(200),
        q: 'y'.repeat(200),
        room_id: 'z'.repeat(1100),
        limit: 1000,
      })
    );
    expect(serialized.get('agent_name')).toHaveLength(128);
    expect(serialized.get('q')).toHaveLength(128);
    expect(serialized.get('room_id')).toHaveLength(1024);
    expect(serialized.get('limit')).toBe('100');
    expect(params(buildAgentActionsPath({ limit: 0 })).get('limit')).toBe('1');
    expect(params(buildAgentActionsPath({ limit: 10.5 })).get('limit')).toBe('10');
  });

  it('converts both local wall time and offset timestamps to UTC', () => {
    const since = '2026-12-01T12:00';
    const until = '2026-12-03T12:00:00+02:00';
    const serialized = params(buildAgentActionsPath({ since, until }));
    expect(serialized.get('since')).toBe(new Date(2026, 11, 1, 12).toISOString());
    expect(serialized.get('until')).toBe('2026-12-03T10:00:00.000Z');
  });

  it('rejects an invalid range before dispatching the request', async () => {
    const filters = { since: '2026-12-01T01:00:00-03:00', until: '2026-12-01T03:00:00Z' };
    const route = transport(() => page([]));
    expect(() => buildAgentActionsPath(filters)).toThrow('reversedDates');
    expect(() => buildAgentActionsPath({ since: 'yesterday' })).toThrow('invalidDate');
    await expect(fetchAgentActions(route, filters)).resolves.toMatchObject({
      ok: false,
      kind: 'invalid_query',
      source: 'client',
      filterError: 'reversedDates',
    });
    expect(route.send).not.toHaveBeenCalled();
  });
});

describe('audit responses', () => {
  const expiredRefusal = {
    type: 'literal_error',
    loc: ['query', 'status'],
    msg: "Input should be 'completed', 'approved', 'denied', 'failed' or 'running'",
  };

  it.each([expiredRefusal, { ...expiredRefusal, input: 'expired' }])(
    'shows an empty page when an older server only rejects the expired status: %j',
    async (error) => {
      const route = transport(() => Response.json({ detail: [error] }, { status: 422 }));
      await expect(fetchAgentActions(route, { status: 'expired' })).resolves.toEqual({
        ok: true,
        data: { items: [], next_cursor: null, has_more: false },
      });
    }
  );

  it.each([
    { detail: [expiredRefusal, { type: 'literal_error', loc: ['query', 'category'] }] },
    { detail: [{ ...expiredRefusal, input: 'failed' }] },
    { detail: [{ ...expiredRefusal, type: 'missing' }] },
    { detail: [] },
  ])('keeps a real 422 for an expired query: %j', async (body) => {
    const route = transport(() => Response.json(body, { status: 422 }));
    await expect(fetchAgentActions(route, { status: 'expired' })).resolves.toEqual({
      ok: false,
      kind: 'invalid_query',
      source: 'endpoint',
      status: 422,
    });
  });

  it('accepts expired approvals without rejecting the list or detail', async () => {
    const expired = { ...detail, action_id: 'approval:fixture:2', status: 'expired' } as const;
    const list = { items: [expired], has_more: false, next_cursor: null };
    await expect(
      fetchAgentActions(
        transport(() => Response.json(list)),
        { status: 'expired' }
      )
    ).resolves.toEqual({
      ok: true,
      data: list,
    });
    await expect(
      fetchAgentActionDetail(
        transport(() => Response.json(expired)),
        expired.action_id
      )
    ).resolves.toEqual({ ok: true, data: expired });
  });

  it('encodes action IDs in a single path segment, including colons', async () => {
    const route = transport(() => Response.json(detail));
    const { signal } = new AbortController();
    await expect(fetchAgentActionDetail(route, 'tool:1?filter=#tag', signal)).resolves.toEqual({
      ok: true,
      data: detail,
    });
    expect(route.send).toHaveBeenCalledWith(
      '/api/audit/agent-actions/tool%3A1%3Ffilter%3D%23tag',
      expect.objectContaining({ signal, redirect: 'error', directTimeoutMs: 8000 })
    );
  });

  it.each(['', '.', '..'])('does not request detail for an invalid action ID (%j)', async (id) => {
    const route = transport(() => Response.json(detail));
    await expect(fetchAgentActionDetail(route, id)).resolves.toEqual({
      ok: false,
      kind: 'invalid_query',
      source: 'client',
      status: 422,
    });
    expect(route.send).not.toHaveBeenCalled();
  });

  it('guards envelopes, row enums, nullable fields and detail metadata', () => {
    const list = { items: [action], has_more: true, next_cursor: 'cursor' };
    expect(isAgentActionListResponse(list)).toBe(true);
    expect(isAgentActionListResponse({ ...list, has_more: 'true' })).toBe(false);
    expect(isAgentActionListResponse({ ...list, next_cursor: {} })).toBe(false);
    for (const row of [
      null,
      { ...action, timestamp: 'later' },
      { ...action, room_id: {} },
      { ...action, status: 'queued' },
      { ...action, category: 'message' },
    ]) {
      expect(isAgentActionListResponse({ ...list, items: [row] })).toBe(false);
    }
    expect(isAgentActionDetail(detail)).toBe(true);
    expect(isAgentActionDetail(action)).toBe(false);
    expect(isAgentActionDetail({ ...detail, metadata: [] })).toBe(false);
    expect(isAgentActionDetail({ ...detail, duration_ms: '12' })).toBe(false);
  });

  it.each(['.', '..'])('rejects dot-segment action IDs (%j) in list and detail', (actionId) => {
    expect(
      isAgentActionListResponse({
        items: [{ ...action, action_id: actionId }],
        has_more: false,
        next_cursor: null,
      })
    ).toBe(false);
    expect(isAgentActionDetail({ ...detail, action_id: actionId })).toBe(false);
  });

  it('returns a failure rather than surfacing invalid success bodies', async () => {
    const malformed = transport(() =>
      Response.json({ items: [null], has_more: false, next_cursor: null })
    );
    await expect(fetchAgentActions(malformed, {})).resolves.toMatchObject({
      ok: false,
      kind: 'invalid_response',
    });
    await expect(
      fetchAgentActionDetail(
        transport(() => new Response('not JSON')),
        action.action_id
      )
    ).resolves.toMatchObject({ ok: false, kind: 'invalid_response' });
  });

  it.each([
    [400, 'bad_cursor', 'bad_cursor'],
    [403, 'forbidden', 'forbidden'],
    [404, 'unsupported', 'not_found'],
    [422, 'invalid_query', 'invalid_query'],
    [503, 'unavailable', 'unavailable'],
  ] as const)(
    'resolves HTTP %i inside the buffered transport for both endpoints',
    async (status, listKind, detailKind) => {
      const route = transport(() => Response.json({ detail: 'Fixture refusal' }, { status }));
      const refusal = { ok: false, status, source: 'endpoint' };
      await expect(fetchAgentActions(route, {})).resolves.toEqual({ ...refusal, kind: listKind });
      await expect(fetchAgentActionDetail(route, action.action_id)).resolves.toEqual({
        ...refusal,
        kind: detailKind,
      });
      expect(route.consumed.mock.calls).toEqual([
        [{ ...refusal, kind: listKind }],
        [{ ...refusal, kind: detailKind }],
      ]);
    }
  );

  it.each([
    [400, 'list', 'bad_cursor'],
    [400, 'detail', 'bad_cursor'],
    [404, 'list', 'unsupported'],
    [404, 'detail', 'not_found'],
  ] as const)(
    'keeps HTTP %i from the %s endpoint when the refusal body times out',
    async (status, endpoint, kind) => {
      vi.useFakeTimers();
      const response = new Response(new ReadableStream(), { status });
      const route = { send: () => Promise.resolve(response) };
      const result =
        endpoint === 'list'
          ? fetchAgentActions(route, {})
          : fetchAgentActionDetail(route, action.action_id);
      await vi.advanceTimersByTimeAsync(STATUS_READ_TIMEOUTS.directTimeoutMs);
      await expect(result).resolves.toEqual({
        ok: false,
        status,
        source: 'endpoint',
        kind,
      });
    }
  );

  it('propagates caller cancellation while reading an endpoint refusal', async () => {
    vi.useFakeTimers();
    const response = new Response(new ReadableStream(), { status: 404 });
    const route = { send: () => Promise.resolve(response) };
    const controller = new AbortController();
    const result = fetchAgentActionDetail(route, action.action_id, controller.signal);
    await vi.advanceTimersByTimeAsync(0);
    expect(response.bodyUsed).toBe(true);
    controller.abort();
    await expect(result).rejects.toMatchObject({ name: 'AbortError' });
  });

  it.each([
    [404, 'unsupported'],
    [403, 'forbidden'],
  ] as const)('keeps sign-in HTTP %i distinct from an audit response', async (status, kind) => {
    const route = transport(() => {
      throw new MindroomServerError('MindRoom refused sign-in', status);
    });
    await expect(fetchAgentActions(route, {})).resolves.toMatchObject({
      ok: false,
      status,
      kind,
      source: 'transport',
    });
    await expect(fetchAgentActionDetail(route, action.action_id)).resolves.toMatchObject({
      ok: false,
      status,
      kind,
      source: 'transport',
    });
    expect(route.consumed).not.toHaveBeenCalled();
  });

  it('returns network failures but propagates cancellation', async () => {
    const route = transport(() => {
      throw new TypeError('connection lost');
    });
    await expect(fetchAgentActions(route, {})).resolves.toMatchObject({
      ok: false,
      kind: 'network',
      status: 0,
    });
    const error = cancelled();
    await expect(
      fetchAgentActions(
        transport(() => {
          throw error;
        }),
        {}
      )
    ).rejects.toBe(error);
    const controller = new AbortController();
    controller.abort();
    await expect(fetchAgentActions(route, {}, undefined, controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(route.send).toHaveBeenCalledTimes(1);
  });
});
