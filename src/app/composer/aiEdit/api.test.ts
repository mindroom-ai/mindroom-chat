import { afterEach, expect, it, vi } from 'vitest';
import type { ClientSessions } from '../../computer/clientSessions';
import { probeComposerAiStatus, rewrite, STATUS_TTL } from './api';

const available = {
  enabled: true,
  model: 'writer',
  max_text_chars: 8000,
  max_instruction_chars: 500,
};
const signal = () => new AbortController().signal;
const session = (send: ClientSessions['send']) => ({ send }) as ClientSessions;

afterEach(() => vi.restoreAllMocks());

it('shares room-scoped probes and refreshes the status after the TTL', async () => {
  const send = vi.fn(async () => Response.json(available));
  const sessions = session(send);
  const clock = vi.spyOn(Date, 'now').mockReturnValue(0);
  const room = '!room:example.org';
  await expect(
    Promise.all([
      probeComposerAiStatus(sessions, room, signal()),
      probeComposerAiStatus(sessions, room, signal()),
    ])
  ).resolves.toEqual([available, available]);
  expect(send).toHaveBeenCalledExactlyOnceWith(
    '/api/composer/v1/status?room_id=!room%3Aexample.org',
    { method: 'GET', signal: expect.any(AbortSignal) }
  );
  clock.mockReturnValue(STATUS_TTL - 1);
  await probeComposerAiStatus(sessions, room, signal());
  expect(send).toHaveBeenCalledTimes(1);
  await probeComposerAiStatus(sessions, '!other:example.org', signal());
  expect(send).toHaveBeenCalledTimes(2);
  clock.mockReturnValue(STATUS_TTL);
  await probeComposerAiStatus(sessions, room, signal());
  expect(send).toHaveBeenCalledTimes(3);
});

it.each([
  () => new Response(null, { status: 404 }),
  () => Response.json({ ...available, enabled: false, model: null }),
])('silently caches unavailable rooms', async (answer) => {
  const send = vi.fn(async () => answer());
  const sessions = session(send);
  await expect(probeComposerAiStatus(sessions, '!room', signal())).resolves.toBeNull();
  await expect(probeComposerAiStatus(sessions, '!room', signal())).resolves.toBeNull();
  expect(send).toHaveBeenCalledTimes(1);
});

it('only aborts the shared status request when the last consumer leaves', async () => {
  let resolve!: (response: Response) => void;
  const pending = new Promise<Response>((done) => {
    resolve = done;
  });
  const send = vi.fn((_path: string, init?: RequestInit) =>
    init?.method === 'GET' ? pending : Promise.reject(new Error('unexpected request'))
  );
  const sessions = session(send);
  const one = new AbortController();
  const two = new AbortController();
  const first = probeComposerAiStatus(sessions, '!room', one.signal);
  const second = probeComposerAiStatus(sessions, '!room', two.signal);
  const requestSignal = send.mock.calls[0]?.[1]?.signal;
  one.abort();
  await expect(first).rejects.toThrow('cancelled');
  expect(requestSignal?.aborted).toBe(false);
  two.abort();
  await expect(second).rejects.toThrow('cancelled');
  expect(requestSignal?.aborted).toBe(true);
  send.mockResolvedValueOnce(Response.json(available));
  await expect(probeComposerAiStatus(sessions, '!room', signal())).resolves.toEqual(available);
  resolve(new Response(null, { status: 404 }));
  await expect(probeComposerAiStatus(sessions, '!room', signal())).resolves.toEqual(available);
});

it('posts the exact rewrite wire payload and forwards cancellation to ClientSessions', async () => {
  const controller = new AbortController();
  const request = {
    mode: 'prompt',
    target_text: 'rough prose',
    context_before: 'Before ',
    context_after: ' after',
    room_id: '!room',
    instruction: 'Simplify',
  } as const;
  const send = vi
    .fn<ClientSessions['send']>()
    .mockResolvedValueOnce(Response.json({ text: 'clear prose', model: 'writer' }));
  const sessions = session(send);
  await expect(rewrite(sessions, request, controller.signal)).resolves.toEqual({
    text: 'clear prose',
    model: 'writer',
  });
  expect(send).toHaveBeenCalledExactlyOnceWith('/api/composer/v1/rewrite', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    signal: controller.signal,
  });
  send.mockImplementationOnce(
    async (_path, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          'abort',
          () => reject(new DOMException('Aborted', 'AbortError')),
          { once: true }
        );
      })
  );
  const pending = rewrite(sessions, request, controller.signal);
  controller.abort();
  await expect(pending).rejects.toHaveProperty('name', 'AbortError');
});
