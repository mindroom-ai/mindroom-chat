// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { createClient, RelationType, Room, RoomEvent } from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LivePendingMidTurnState } from '../../matrix/protocol/liveFrame';
import { MidTurnLiveChip } from '../agent-run/MidTurnLiveChip';
import { getLiveReplyStore } from './liveReplyStore';
import { usePendingMidTurnStatus } from './usePendingMidTurnStatus';

const USER = '@reader:example.org';
const AGENT = '@mindroom_helper:example.org';
const ROOM = '!room:example.org';
const SID = '1761858000123-0a1b2c3d';
const BODY = { msgtype: 'm.text', body: 'Looking it up.' };

const setup = (enabled = true) => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: USER });
  const room = new Room(ROOM, mx, USER);
  mx.store.storeRoom(room);
  const store = getLiveReplyStore(mx);
  const container = document.createElement('div');
  const root = createRoot(container);
  const ordinaryRenders = vi.fn();
  const watch = vi.spyOn(store, 'subscribePendingMidTurn');
  const event = (id: string, content: Record<string, unknown>, ts: number) =>
    mx.getEventMapper()({
      event_id: id,
      room_id: ROOM,
      sender: AGENT,
      type: 'm.room.message',
      origin_server_ts: ts,
      content,
    });
  const reply = event('$reply', { ...BODY, 'io.mindroom.stream_status': 'streaming' }, 1000);
  room.getUnfilteredTimelineSet().addLiveEvent(reply, { addToState: false });

  function Row({ eventId }: { eventId: string }) {
    if (eventId === '$ordinary') ordinaryRenders();
    const state = usePendingMidTurnStatus(mx, room, eventId, enabled);
    return <MidTurnLiveChip state={state} />;
  }
  act(() =>
    root.render(
      <>
        <Row eventId="$waiting" />
        <Row eventId="$ordinary" />
      </>
    )
  );
  cleanup = () => {
    act(() => root.unmount());
    store.clear();
  };
  const ingest = (state: LivePendingMidTurnState, seq = 0, sender = AGENT) =>
    act(() => {
      store.ingest(
        ROOM,
        sender,
        {
          reply: '$reply',
          sid: SID,
          seq,
          snapshot: {
            md: '',
            reasoning: '',
            tools: [],
            status: 'streaming',
            activity: '',
            segments: [],
            pending_mid_turn: [{ event_id: '$waiting', state }],
          },
        },
        Date.now()
      );
    });
  return {
    room,
    store,
    watch,
    ordinaryRenders,
    reply,
    event,
    ingest,
    chip: () => container.querySelector('[role="status"]'),
  };
};

let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

describe('MidTurnLiveChip from live frames', () => {
  it('shows queued and steering, then clears on a durable replacement without waiting for expiry', () => {
    const { room, store, ordinaryRenders, reply, event, ingest, chip } = setup();
    const idleListeners = room.listenerCount(RoomEvent.Timeline);
    ordinaryRenders.mockClear();
    ingest('queued');
    expect(chip()?.textContent).toBe('Queued · waiting for reply');
    expect(room.listenerCount(RoomEvent.Timeline)).toBe(idleListeners + 1);
    ingest('steering', 1);
    expect(chip()?.textContent).toBe('Steering after current step…');
    expect(ordinaryRenders).not.toHaveBeenCalled();

    act(() =>
      reply.makeReplaced(
        event(
          '$edit',
          {
            ...BODY,
            'm.relates_to': { rel_type: RelationType.Replace, event_id: '$reply' },
            'm.new_content': { ...BODY, 'io.mindroom.stream_status': 'completed' },
          },
          2000
        )
      )
    );
    expect(store.getPendingMidTurn(ROOM, '$waiting')?.state).toBe('steering');
    expect(chip()).toBeNull();
  });

  it('clears on drop and detaches the reply listeners', () => {
    const { room, store, ingest, chip } = setup();
    const idleListeners = room.listenerCount(RoomEvent.Timeline);
    ingest('queued');
    expect(chip()?.getAttribute('data-mid-turn-status')).toBe('queued');
    act(() => store.drop(ROOM, '$reply'));
    expect(chip()).toBeNull();
    expect(room.listenerCount(RoomEvent.Timeline)).toBe(idleListeners);
  });

  it.each([false, true])(
    'ignores pending status when disabled or sent by a foreign agent (enabled: %s)',
    (enabled) => {
      const { watch, ingest, chip } = setup(enabled);
      ingest('queued', 0, enabled ? '@mindroom_helper:elsewhere.test' : AGENT);
      if (!enabled) expect(watch).not.toHaveBeenCalled();
      expect(chip()).toBeNull();
    }
  );
});
