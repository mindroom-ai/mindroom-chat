import { ClientEvent, createClient, type MatrixEvent, RoomEvent, SyncState } from 'matrix-js-sdk';
import { logger } from 'matrix-js-sdk/lib/logger';
import { SyncApi } from 'matrix-js-sdk/lib/sync';
import { expect, it, vi } from 'vitest';
import { createBackfillScheduler } from '../event-store/engine/backfillScheduler';
import { scheduleReconcile } from '../event-store/engine/reconciler';
import { listenForChatUiActions } from './chatUiController';
import { agentId, makeUiEvent, roomId, viewerId } from './testUtils';

it.each([false, true])(
  'opens a live canvas when reconciliation won the race with /sync (encrypted: %s)',
  async (encrypted) => {
    const clear = makeUiEvent({
      action: 'show_canvas',
      canvas: { title: 'Preview', html: '<p>Mockup</p>' },
    }).event;
    const request = encrypted
      ? {
          ...clear,
          type: 'm.room.encrypted',
          content: { 'm.relates_to': clear.content!['m.relates_to'] },
        }
      : clear;
    const fetchFn = vi.fn<typeof fetch>(async () => Response.json({ chunk: [request] }));
    const mx = createClient({
      baseUrl: 'https://example.org',
      userId: viewerId,
      accessToken: 'token',
      timelineSupport: true,
      fetchFn,
    });
    vi.spyOn(mx, 'supportsThreads').mockReturnValue(true);
    vi.spyOn(mx, 'isInitialSyncComplete').mockReturnValue(true);
    vi.spyOn(mx, 'getSyncState').mockReturnValue(SyncState.Syncing);
    if (encrypted) vi.spyOn(mx, 'decryptEventIfNeeded').mockResolvedValue();
    const api = new SyncApi(mx, {}, { logger, canResetEntireTimeline: () => true });
    const sync = async (
      next_batch: string,
      events: object[],
      state: object[] = [],
      fromCache = false
    ) =>
      api['processSyncResponse'](
        { catchingUp: false, oldSyncToken: 'previous', nextSyncToken: next_batch, fromCache },
        structuredClone({
          next_batch,
          rooms: { join: { [roomId]: { timeline: { events }, state: { events: state } } } },
        })
      );
    await sync(
      'initial',
      [
        {
          event_id: '$thread',
          sender: viewerId,
          type: 'm.room.message',
          content: { msgtype: 'm.text', body: 'root' },
        },
      ],
      [viewerId, agentId].map((sender) => ({
        event_id: `$member-${sender}`,
        sender,
        state_key: sender,
        type: 'm.room.member',
        content: { membership: 'join' },
      }))
    );
    await sync('seed-thread', [
      {
        ...request,
        event_id: '$earlier',
        origin_server_ts: 99_000,
        content: {
          msgtype: 'm.notice',
          body: 'Earlier reply',
          'm.relates_to': clear.content!['m.relates_to'],
        },
      },
    ]);
    const room = mx.getRoom(roomId)!;
    const thread = room.getThread('$thread')!;
    const placements: Array<{ toStart: boolean; live: boolean }> = [];
    mx.on(RoomEvent.Timeline, (event, _room, toStart, _removed, data) => {
      if (event.getId() === request.event_id)
        placements.push({ toStart: !!toStart, live: data.liveEvent });
    });
    const syncDelivery = vi.fn();
    mx.on(ClientEvent.Event, (event, timelineFromCache) => {
      if (event.getId() === request.event_id) syncDelivery(event, timelineFromCache);
    });
    const onAction = vi.fn();
    const stop = listenForChatUiActions({
      mx,
      room,
      threadId: thread.id,
      now: () => 100_000,
      isForeground: () => true,
      autoOpenFromHomeservers: ['example.org'],
      onAction,
    });
    try {
      const result = await scheduleReconcile({
        mx,
        sessionId: 'ui-actions',
        scheduler: createBackfillScheduler({ mx }),
        roomId,
        room,
        threadId: thread.id,
        persistRepair: () => ({ rawEvents: [], loadedReplyCount: 1, write: Promise.resolve(true) }),
      });
      const url = new URL(String(fetchFn.mock.calls[0]?.[0]));
      expect(decodeURIComponent(url.pathname)).toMatch(/\/relations\/\$thread$/);
      expect(url.search).toBe('?dir=b&limit=200&recurse=true');
      expect(result.repaired).toBe(true);
      const held = thread.findEventById(request.event_id!)!;
      expect(held).toBeDefined();
      expect(placements).toEqual([{ toStart: false, live: false }]);
      expect(onAction).not.toHaveBeenCalled();
      expect(syncDelivery).not.toHaveBeenCalled();

      await sync('live', [request]);
      expect(syncDelivery).toHaveBeenCalledOnce();
      // The SDK does not emit a live timeline placement for the already indexed ID.
      expect(placements).toEqual([{ toStart: false, live: false }]);
      if (encrypted) {
        expect(onAction).not.toHaveBeenCalled();
        const crypto = {
          decryptEvent: async () => ({ clearEvent: { type: clear.type, content: clear.content } }),
        } as unknown as Parameters<MatrixEvent['attemptDecryption']>[0];
        await held.attemptDecryption(crypto);
      }
      expect(onAction).toHaveBeenCalledWith(
        expect.objectContaining({ action: 'show_canvas', eventId: request.event_id, event: held })
      );
      await sync('repeated', [request]);
      expect(onAction).toHaveBeenCalledOnce();

      const saved = { ...clear, event_id: '$cached' };
      await sync('saved-cache', [saved], [], true);
      await sync('saved-duplicate', [saved]);
      expect(onAction).toHaveBeenCalledOnce();
    } finally {
      stop();
    }
  }
);
