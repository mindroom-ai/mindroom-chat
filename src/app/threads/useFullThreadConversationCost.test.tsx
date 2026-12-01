// @vitest-environment jsdom
import { useEffect } from 'react';
import { act, renderHook, waitFor } from '@testing-library/react';
import {
  ClientEvent,
  createClient,
  MatrixEvent,
  MatrixEventEvent,
  KnownMembership,
  RelationType,
  Room,
} from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { createBackfillScheduler } from '../event-store/engine';
import { threadForkContent } from '../event-store/threads/threadFork';
import { useFullThreadConversationCost } from './useFullThreadConversationCost';

const fixture = (fork = false, childUsd = fork ? 3 : 2) => {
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
  const reply = (id: string, ts: number, usd?: number, threadId = '$child') =>
    raw(id, ts, {
      'm.relates_to': { rel_type: RelationType.Thread, event_id: threadId },
      ...(usd === undefined ? {} : { 'io.mindroom.ai_run': { version: 1, cost: { usd } } }),
    });
  const parentRoot = new MatrixEvent(raw('$parent', 1, {}));
  const forkPoint = reply('$point', 2, 1, '$parent');
  const childRoot = new MatrixEvent(
    raw('$child', 3, fork ? threadForkContent({ threadId: '$parent', eventId: '$point' }) : {})
  );
  const removed = reply('$removed', 4, 1);
  const childReply = reply('$reply', 5, childUsd);
  vi.spyOn(room, 'findEventById').mockImplementation((id) =>
    id === '$child' ? childRoot : id === '$parent' ? parentRoot : undefined
  );
  const relations = vi.spyOn(mx, 'fetchRelations').mockImplementation(async (_room, id) => ({
    chunk: id === '$child' ? (fork ? [childReply] : [childReply, removed]) : [forkPoint],
  }));
  const ownEvents = [childRoot, new MatrixEvent(childReply)];
  const lease = { roomId: room.roomId, threadId: '$child', generation: 0 };
  const base = {
    mx,
    room,
    threadId: '$child',
    viewerId,
    scheduler: createBackfillScheduler(),
    ownEvents,
    ignoredUserIds: new Set<string>(),
    enabled: true,
    commands: { captureLease: () => lease, isCurrent: () => true },
  };
  const initialProps: {
    prefixEvents: MatrixEvent[];
    prefixComplete: boolean;
    prefixUnavailable: boolean;
    watching: boolean;
    canPaginateBack?: boolean;
  } = {
    prefixEvents: fork ? [parentRoot, new MatrixEvent(forkPoint)] : [],
    prefixComplete: !fork,
    prefixUnavailable: false,
    watching: false,
  };
  const view = renderHook(
    ({ prefixEvents, prefixComplete, prefixUnavailable, watching, canPaginateBack }) => {
      const cost = useFullThreadConversationCost({
        ...base,
        prefixEvents,
        prefixUnavailable,
        events: [...prefixEvents, ...ownEvents],
        history: {
          sdkLoaded: true,
          canPaginateBack: canPaginateBack ?? true,
          hasMoreCachedBack: false,
          prefixComplete,
        },
      });
      const { loadFullCost } = cost;
      const needsHistory = watching && !cost.cost?.historyComplete && cost.status !== 'unavailable';
      useEffect(() => {
        if (needsHistory) void loadFullCost?.();
      }, [loadFullCost, needsHistory]);
      return cost;
    },
    { initialProps }
  );
  const expectTotal = (usd: number, exact = true, hasUnknownCost = false) => {
    expect(view.result.current.cost?.complete).toBe(exact);
    expect(view.result.current.cost?.byEventId.get('$reply')).toMatchObject({
      usd,
      hasUnknownCost,
    });
  };
  const load = async () => act(async () => view.result.current.loadFullCost?.());
  return {
    ...view,
    mx,
    room,
    raw,
    reply,
    relations,
    childReply,
    parentRoot,
    forkPoint,
    expectTotal,
    load,
  };
};

it('invalidates a detached reply redacted while Details is watching, then rereads it', async () => {
  const view = fixture();
  view.rerender({
    prefixEvents: [],
    prefixComplete: true,
    prefixUnavailable: false,
    watching: true,
  });
  await waitFor(() => view.expectTotal(3));
  await act(async () => {
    view.mx.emit(
      ClientEvent.Event,
      new MatrixEvent({
        ...view.raw('$unrelated-redaction', 6, {}),
        type: 'm.room.redaction',
        redacts: '$other-thread',
      })
    );
  });
  view.expectTotal(3);
  expect(view.relations).toHaveBeenCalledOnce();
  view.relations.mockResolvedValue({ chunk: [view.childReply] });
  const redaction = new MatrixEvent({
    ...view.raw('$redaction', 6, {}),
    type: 'm.room.redaction',
    redacts: '$removed',
  });
  await act(async () => {
    view.mx.emit(ClientEvent.Event, redaction);
  });
  view.expectTotal(2);
  expect(view.relations).toHaveBeenCalledTimes(2);
});

it('uses live prefix membership once complete and drops a withdrawn fork prefix', async () => {
  const view = fixture(true);
  await view.load();
  view.expectTotal(4);
  view.rerender({
    prefixEvents: [view.parentRoot],
    prefixComplete: true,
    prefixUnavailable: false,
    watching: false,
  });
  view.expectTotal(3);
  view.rerender({
    prefixEvents: [],
    prefixComplete: false,
    prefixUnavailable: true,
    watching: true,
  });
  view.expectTotal(3, false);
  expect(view.result.current.status).toBe('unavailable');
  expect(view.relations).toHaveBeenCalledTimes(2);
});

it('includes a joined parent in the lower bound when the grandparent is unavailable', () => {
  const view = fixture(true, 1);
  const parent = new Room('!parent:example.org', view.mx, '@me:example.org');
  const membership = vi.spyOn(parent, 'getMyMembership').mockReturnValue(KnownMembership.Join);
  vi.spyOn(view.mx, 'getRoom').mockImplementation((id) => (id === parent.roomId ? parent : null));
  const prefixEvents = [
    new MatrixEvent({ ...view.reply('$parent-reply', 2, 2, '$parent'), room_id: parent.roomId }),
    new MatrixEvent({
      ...view.reply('$grandparent-reply', 1, 8, '$grandparent'),
      room_id: '!left:example.org',
    }),
  ];
  const props = { prefixEvents, prefixComplete: false, prefixUnavailable: true, watching: true };
  view.rerender(props);
  view.expectTotal(3, false);
  expect(view.result.current.status).toBe('unavailable');
  expect(view.relations).not.toHaveBeenCalled();

  membership.mockReturnValue(KnownMembership.Leave);
  view.rerender({ ...props });
  view.expectTotal(1, false);
});

it('retries a transient failure when Reply Details reopens', async () => {
  const view = fixture();
  const props = { prefixEvents: [], prefixComplete: true, prefixUnavailable: false };
  view.relations.mockRejectedValueOnce(new Error('offline'));
  view.rerender({ ...props, watching: true });
  await waitFor(() => expect(view.result.current.status).toBe('failed'));
  expect(view.relations).toHaveBeenCalledOnce();
  view.rerender({ ...props, watching: false });
  view.rerender({ ...props, watching: true });
  await waitFor(() => view.expectTotal(3));
  expect(view.relations).toHaveBeenCalledTimes(2);
});

it('clears a failed request status when the normal thread window becomes complete', async () => {
  const view = fixture();
  view.relations.mockRejectedValueOnce(new Error('offline'));
  await view.load();
  expect(view.result.current.status).toBe('failed');
  view.rerender({
    prefixEvents: [],
    prefixComplete: true,
    prefixUnavailable: false,
    watching: true,
    canPaginateBack: false,
  });
  view.expectTotal(2);
  expect(view.result.current.status).toBeUndefined();
});

it('recomputes a lower bound when an older detached edit decrypts behind a readable edit', async () => {
  const view = fixture(false, 1);
  const relation = { rel_type: RelationType.Replace, event_id: '$stream' };
  const edit = (id: string, ts: number, metadata = {}) =>
    view.raw(id, ts, {
      'm.relates_to': relation,
      'm.new_content': { msgtype: 'm.text', body: id, ...metadata },
    });
  const finish = edit('$finish', 2, { 'io.mindroom.ai_run': { version: 1, cost: { usd: 1 } } });
  const encrypted = {
    ...finish,
    type: 'm.room.encrypted',
    content: { 'm.relates_to': relation, ciphertext: 'opaque' },
  };
  view.relations.mockResolvedValue({
    chunk: [view.childReply, edit('$manual', 4), encrypted, view.reply('$stream', 1)],
  });
  let pending: MatrixEvent | undefined;
  vi.spyOn(view.mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
    if (event.getId() === '$finish') pending = event;
  });
  await view.load();
  expect(view.result.current.cost?.historyComplete).toBe(true);
  view.expectTotal(1, false, true);
  expect(pending?.listenerCount(MatrixEventEvent.Decrypted)).toBeGreaterThan(0);
  act(() => {
    pending!['setClearData']({ clearEvent: { type: finish.type, content: finish.content } });
    pending!.emit(MatrixEventEvent.Decrypted, pending!);
  });
  view.expectTotal(2);
});
