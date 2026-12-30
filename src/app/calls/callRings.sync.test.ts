// @vitest-environment jsdom
import { ClientEvent, createClient, EventType, KnownMembership, RoomEvent } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import { watchRings } from './callRings';

const userId = '@rowan:example.org';
const caller = '@maya:example.org';
const roomId = '!studio:example.org';

it.each([true, false])(
  'processes a live ring during invite sync (accepted=%s)',
  async (accepted) => {
    const now = Date.now();
    const join = {
      type: EventType.RoomMember,
      event_id: '$join',
      sender: userId,
      origin_server_ts: now,
      state_key: userId,
      content: { membership: KnownMembership.Join },
    };
    const ring = {
      type: EventType.RTCNotification,
      event_id: '$ring',
      sender: caller,
      origin_server_ts: now,
      content: {
        notification_type: 'ring',
        'm.mentions': { user_ids: [userId] },
        sender_ts: now,
        lifetime: 30_000,
      },
    };
    let deliverIncremental: (() => void) | undefined;
    const fetchFn: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/versions')) return Response.json({ versions: ['v1.11'] });
      if (url.pathname.endsWith('/pushrules/')) return Response.json({ global: {} });
      if (url.pathname.endsWith('/capabilities')) return Response.json({ capabilities: {} });
      if (url.pathname.endsWith('/filter/test-filter')) return Response.json({});
      if (url.pathname.endsWith('/filter')) return Response.json({ filter_id: 'test-filter' });
      if (!url.pathname.endsWith('/sync')) throw new Error(`Unexpected request: ${url.pathname}`);
      const since = url.searchParams.get('since');
      if (!since) {
        return Response.json({
          next_batch: 'invited',
          rooms: {
            invite: {
              [roomId]: {
                invite_state: {
                  events: [
                    {
                      type: EventType.RoomMember,
                      sender: caller,
                      state_key: userId,
                      content: { membership: KnownMembership.Invite },
                    },
                  ],
                },
              },
            },
          },
        });
      }
      return new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
        if (since === 'invited') {
          deliverIncremental = () =>
            resolve(
              Response.json({
                next_batch: 'ring-delivered',
                rooms: {
                  join: {
                    [roomId]: {
                      // Deliberately omit state_after. In the negative control, inject the same
                      // timeline event without a join to exercise the still-invited guard.
                      state: { events: [] },
                      timeline: { events: accepted ? [ring, join] : [ring], limited: false },
                    },
                  },
                },
              })
            );
        }
      });
    };
    const mx = createClient({
      baseUrl: 'https://matrix.example.org',
      userId,
      accessToken: 'synthetic-token',
      timelineSupport: true,
      fetchFn,
    });
    const onRing = vi.fn();
    const watcher = watchRings(mx, { onRing });
    const membershipWhenDelivered = vi.fn();
    let incrementalApplied = false;
    mx.on(RoomEvent.Timeline, (event) => {
      if (event.getId() === ring.event_id) {
        membershipWhenDelivered(mx.getRoom(roomId)?.getMyMembership());
      }
    });
    mx.on(ClientEvent.Sync, (_state, _previous, data) => {
      if (data?.nextSyncToken === 'ring-delivered') incrementalApplied = true;
    });
    try {
      await mx.startClient();
      await vi.waitFor(() => expect(deliverIncremental).toBeDefined());
      expect(mx.getRoom(roomId)?.getMyMembership()).toBe(KnownMembership.Invite);
      deliverIncremental?.();
      await vi.waitFor(() => expect(incrementalApplied).toBe(true));
      expect(membershipWhenDelivered).toHaveBeenCalledWith(KnownMembership.Invite);
      expect(mx.getRoom(roomId)?.getMyMembership()).toBe(
        accepted ? KnownMembership.Join : KnownMembership.Invite
      );
      if (accepted) {
        await vi.waitFor(() =>
          expect(onRing).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ eventId: '$ring', roomId })
          )
        );
      } else {
        expect(onRing).not.toHaveBeenCalled();
      }
    } finally {
      watcher.stop();
      mx.stopClient();
    }
  }
);
