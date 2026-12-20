import {
  createClient,
  EventType,
  MatrixEvent,
  type IEvent,
  type MatrixClient,
} from 'matrix-js-sdk';
import { logger } from 'matrix-js-sdk/lib/logger';
import { SyncApi, type ISyncStateData } from 'matrix-js-sdk/lib/sync';
import { vi } from 'vitest';

export const roomId = '!room:example.org';
const userId = '@alice:example.org';
export const event = (id: string, ts: number) =>
  new MatrixEvent({
    event_id: id,
    room_id: roomId,
    sender: userId,
    origin_server_ts: ts,
    type: EventType.RoomMessage,
    content: { msgtype: 'm.text', body: id },
  });
export const ids = (timeline: { getEvents(): MatrixEvent[] }) =>
  timeline.getEvents().map((e) => e.getId());
export const old1 = () => event('$old1', 1);
export const old2 = () => event('$old2', 2);
export const reply = (id: string, ts: number) =>
  new MatrixEvent({
    ...event(id, ts).event,
    content: {
      msgtype: 'm.text',
      body: id,
      'm.relates_to': { rel_type: 'm.thread', event_id: '$old1' },
    },
  });

export const setup = async (cached = [old1(), old2()]) => {
  const mx = createClient({ baseUrl: 'https://example.org', userId, timelineSupport: true });
  // Feed saved and live responses to the SDK's sync processor without starting its poll loop.
  const api = new SyncApi(mx, undefined, { logger }) as unknown as {
    processSyncResponse(state: ISyncStateData, data: object): Promise<void>;
  };
  const sync = (
    events: MatrixEvent[],
    {
      limited = false,
      fromCache = false,
      prevBatch = 'prev',
      stateAfter,
    }: {
      limited?: boolean;
      fromCache?: boolean;
      prevBatch?: string;
      stateAfter?: MatrixEvent[];
    } = {}
  ) =>
    api.processSyncResponse(
      { oldSyncToken: fromCache ? undefined : 'since', fromCache },
      {
        rooms: {
          join: {
            [roomId]: {
              ...(stateAfter
                ? { 'org.matrix.msc4222.state_after': { events: stateAfter.map((e) => e.event) } }
                : {}),
              timeline: { events: events.map((e) => e.event), limited, prev_batch: prevBatch },
            },
          },
        },
      }
    );
  await sync(cached, { fromCache: true });
  const room = mx.getRoom(roomId)!;
  const set = room.getUnfilteredTimelineSet();
  const mockContext = (
    target: MatrixEvent,
    before: MatrixEvent[] = [],
    after: MatrixEvent[] = []
  ) =>
    vi.spyOn(mx, 'getEventContext').mockResolvedValue({
      event: target.event as IEvent,
      events_before: before.map((e) => e.event as IEvent),
      events_after: after.map((e) => e.event as IEvent),
      state: [],
      start: 'back',
      end: 'forward',
    });
  const open = (target: MatrixEvent, before?: MatrixEvent[], after?: MatrixEvent[]) => {
    mockContext(target, before, after);
    return mx.getEventTimeline(set, target.getId()!);
  };
  return { mx, room, set, sync, open, mockContext };
};

export const mockMessages = (mx: MatrixClient) => {
  const request = vi.spyOn(mx, 'createMessagesRequest');
  const queuePage = (start: string, end: string, page: MatrixEvent[]) => {
    request.mockResolvedValueOnce({ start, end, chunk: page.map((e) => e.event as IEvent) });
  };
  return { request, queuePage };
};
