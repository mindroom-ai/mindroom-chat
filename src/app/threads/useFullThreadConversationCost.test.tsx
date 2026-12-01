// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { createClient, MatrixEvent, RelationType, Room } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { createBackfillScheduler, createEnginePersistFacade } from '../event-store/engine';
import { threadForkContent } from '../event-store/threads/threadFork';
import { useFullThreadConversationCost } from './useFullThreadConversationCost';

it('uses the reloaded fork prefix membership, including parent redactions', async () => {
  const viewerId = '@me:example.org';
  const mx = createClient({ baseUrl: 'https://example.org', userId: viewerId });
  const room = new Room('!room:example.org', mx, viewerId);
  const raw = (id: string, ts: number, content: Record<string, unknown>) => ({
    type: 'm.room.message',
    event_id: id,
    room_id: room.roomId,
    sender: '@mindroom_code:example.org',
    origin_server_ts: ts,
    unsigned: {},
    content: { msgtype: 'm.text', body: id, ...content },
  });
  const reply = (id: string, ts: number, threadId: string, usd: number) =>
    raw(id, ts, {
      'm.relates_to': { rel_type: RelationType.Thread, event_id: threadId },
      'io.mindroom.ai_run': { version: 1, cost: { usd } },
    });
  const parentRoot = new MatrixEvent(raw('$parent', 1, {}));
  const removed = reply('$removed', 2, '$parent', 1);
  const forkPoint = reply('$point', 3, '$parent', 2);
  const childRoot = new MatrixEvent(
    raw('$child', 4, threadForkContent({ threadId: '$parent', eventId: '$point' }))
  );
  const childReply = reply('$reply', 5, '$child', 3);
  let redacted: MatrixEvent | undefined;
  vi.spyOn(room, 'findEventById').mockImplementation((id) => {
    if (id === '$child') return childRoot;
    if (id === '$parent') return parentRoot;
    return id === '$removed' ? redacted : undefined;
  });
  vi.spyOn(mx, 'fetchRelations').mockImplementation(async (_room, id) => ({
    chunk: id === '$child' ? [childReply] : [forkPoint, removed],
  }));
  const ownEvents = [childRoot, new MatrixEvent(childReply)];
  const lease = { roomId: room.roomId, threadId: '$child', generation: 0 };
  const base = {
    mx,
    room,
    threadId: '$child',
    viewerId,
    scheduler: createBackfillScheduler(),
    persist: createEnginePersistFacade({ sessionId: 'redaction-test' }),
    ownEvents,
    ignoredUserIds: new Set<string>(),
    enabled: true,
    commands: { captureLease: () => lease, isCurrent: () => true },
  };
  const { result, rerender } = renderHook(
    ({ prefixEvents, prefixComplete }) =>
      useFullThreadConversationCost({
        ...base,
        prefixEvents,
        events: [...prefixEvents, ...ownEvents],
        history: {
          sdkLoaded: true,
          canPaginateBack: true,
          hasMoreCachedBack: false,
          prefixComplete,
        },
      }),
    {
      initialProps: {
        prefixEvents: [parentRoot, new MatrixEvent(removed), new MatrixEvent(forkPoint)],
        prefixComplete: false,
      },
    }
  );
  const expectTotal = (usd: number) => {
    expect(result.current.cost?.complete).toBe(true);
    expect(result.current.cost?.byEventId.get('$reply')?.usd).toBe(usd);
  };
  await act(async () => {
    await result.current.loadFullCost?.();
  });
  expectTotal(6);
  redacted = new MatrixEvent(removed);
  vi.spyOn(redacted, 'isRedacted').mockReturnValue(true);
  rerender({ prefixEvents: [parentRoot], prefixComplete: false });
  expectTotal(5);
  redacted = undefined; // The removed event isn't retained in the live room after reload.
  rerender({ prefixEvents: [parentRoot, new MatrixEvent(forkPoint)], prefixComplete: true });
  expectTotal(5);
});
