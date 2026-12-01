// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ClientEvent,
  createClient,
  MatrixEvent,
  MatrixEventEvent,
  RelationType,
  Room,
  RoomEvent,
} from 'matrix-js-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { keepSyncedEdits } from '../../matrix/client/syncedEdits';
import type { LivePendingMidTurnState } from '../../matrix/protocol/liveFrame';
import { MidTurnLiveChip } from '../agent-run/MidTurnLiveChip';
import { bindLiveReplyFrames } from './bindLiveReplyFrames';
import { getLiveReplyStore } from './liveReplyStore';
import { usePendingMidTurnStatus } from './usePendingMidTurnStatus';

const USER = '@reader:example.org';
const AGENT = '@mindroom_helper:example.org';
const ROOM = '!room:example.org';
const SID = '1761858000123-0a1b2c3d';
const WAITING = '$waiting';
let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

const setup = (enabled = true) => {
  const mx = createClient({ baseUrl: 'https://example.org', userId: USER });
  const room = new Room(ROOM, mx, USER);
  mx.store.storeRoom(room);
  mx.reEmitter.reEmit(room, [RoomEvent.Timeline]);
  const stopEdits = keepSyncedEdits(mx);
  const stopFrames = bindLiveReplyFrames(mx);
  const store = getLiveReplyStore(mx);
  const watch = vi.spyOn(store, 'subscribePendingMidTurn');
  const container = document.createElement('div');
  const root = createRoot(container);
  const ordinaryRenders = vi.fn();

  function Row({ eventId }: { eventId: string }) {
    if (eventId !== WAITING) ordinaryRenders();
    const state = usePendingMidTurnStatus(mx, room, eventId, enabled);
    return <MidTurnLiveChip state={state} />;
  }
  act(() =>
    root.render(
      <>
        <Row eventId={WAITING} />
        <Row eventId="$ordinary" />
      </>
    )
  );
  cleanup = () => {
    act(() => root.unmount());
    stopFrames();
    stopEdits();
  };
  const emit = (
    type: string,
    content: Record<string, unknown>,
    sender = AGENT,
    ts = Date.now()
  ) => {
    mx.emit(
      ClientEvent.Event,
      new MatrixEvent({ type, content, sender, room_id: ROOM, origin_server_ts: ts })
    );
  };
  const frame = (state: LivePendingMidTurnState, reply = '$reply', seq = 0) =>
    emit('io.mindroom.live', {
      v: 1,
      reply,
      sid: SID,
      seq,
      snapshot: {
        md: '',
        reasoning: '',
        tools: [],
        status: 'streaming',
        activity: '',
        pending_mid_turn: [{ event_id: WAITING, state }],
      },
    });
  const send = (...args: Parameters<typeof frame>) => act(async () => frame(...args));
  const finish = (replyId: string, sender = AGENT, ts?: number) =>
    act(() => {
      emit(
        'm.room.message',
        {
          'm.relates_to': { rel_type: RelationType.Replace, event_id: replyId },
          'm.new_content': {
            msgtype: 'm.text',
            body: 'Done.',
            'io.mindroom.stream_status': 'completed',
          },
        },
        sender,
        ts
      );
    });
  return {
    mx,
    room,
    store,
    watch,
    ordinaryRenders,
    frame,
    send,
    finish,
    region: () => container.querySelector('[aria-live="polite"]'),
  };
};

describe('MidTurnLiveChip from live frames', () => {
  it('fills the existing polite region and clears it on completion of an unloaded reply', async () => {
    const { room, store, ordinaryRenders, send, finish, region } = setup();
    const idle = region();
    expect(idle?.hasAttribute('role')).toBe(false);
    expect(idle?.getAttribute('aria-live')).toBe('polite');
    expect(idle?.getAttribute('aria-atomic')).toBe('true');
    expect(idle?.textContent).toBe('');
    expect(idle?.hasAttribute('data-mid-turn-status')).toBe(false);
    ordinaryRenders.mockClear();

    await send('queued');
    expect(region()).toBe(idle);
    expect(region()?.textContent).toBe('Queued · waiting for reply');
    await send('steering', '$reply', 1);
    expect(region()?.textContent).toBe('Steering after current step…');
    expect(ordinaryRenders).not.toHaveBeenCalled();

    expect(room.findEventById('$reply')).toBeUndefined();
    finish('$reply', USER, 2);
    expect(region()?.getAttribute('data-mid-turn-status')).toBe('steering');
    finish('$reply', AGENT, 1);
    expect(store.getPendingMidTurn(ROOM, WAITING)).toBeUndefined();
    expect(region()).toBe(idle);
    expect(region()?.textContent).toBe('');
    await send('steering', '$reply', 2);
    expect(region()?.textContent).toBe('');
  });

  it('falls back immediately to the other active reply when the steering reply finishes', async () => {
    const { send, finish, region } = setup();
    await send('steering', '$a');
    await send('queued', '$b');
    expect(region()?.getAttribute('data-mid-turn-status')).toBe('steering');
    finish('$a');
    expect(region()?.getAttribute('data-mid-turn-status')).toBe('queued');
  });

  it('falls back when history applies a bundled finish without a synced edit', async () => {
    const { mx, room, store, send, region } = setup();
    await send('steering', '$a');
    await send('queued', '$b');
    const onReplaced = vi.fn();
    mx.on(MatrixEventEvent.Replaced, onReplaced);
    const reply = mx.getEventMapper()({
      event_id: '$a',
      type: 'm.room.message',
      room_id: ROOM,
      sender: AGENT,
      content: { 'io.mindroom.stream_status': 'streaming' },
      unsigned: {
        'm.relations': {
          'm.replace': {
            event_id: '$finish',
            type: 'm.room.message',
            room_id: ROOM,
            sender: AGENT,
            content: {
              'm.relates_to': { rel_type: RelationType.Replace, event_id: '$a' },
              'm.new_content': { 'io.mindroom.stream_status': 'completed' },
            },
          },
        },
      },
    });
    expect(reply.replacingEvent()?.getId()).toBe('$finish');
    expect(onReplaced).not.toHaveBeenCalled();
    expect(region()?.getAttribute('data-mid-turn-status')).toBe('steering');
    act(() => room.getUnfilteredTimelineSet().addLiveEvent(reply, { addToState: false }));
    expect(region()?.getAttribute('data-mid-turn-status')).toBe('queued');
    expect(store.get(ROOM, '$a')).toBeUndefined();
    await send('steering', '$a', 1);
    expect(region()?.getAttribute('data-mid-turn-status')).toBe('queued');
  });

  it('does not resurrect a redacted off-page reply from a trailing snapshot in the same sync', async () => {
    const { mx, room, store, frame, send, region } = setup();
    await send('queued');
    expect(region()?.getAttribute('data-mid-turn-status')).toBe('queued');
    expect(room.findEventById('$reply')).toBeUndefined();
    await act(async () => {
      mx.emit(
        ClientEvent.Event,
        new MatrixEvent({
          type: 'm.room.redaction',
          room_id: ROOM,
          sender: AGENT,
          content: { redacts: '$reply' },
        })
      );
      expect(store.get(ROOM, '$reply')).toBeUndefined();
      // Sync emits the redaction and the trailing ephemeral frame without yielding.
      frame('queued', '$reply', 1);
    });
    expect(store.get(ROOM, '$reply')).toBeUndefined();
    expect(region()?.hasAttribute('data-mid-turn-status')).toBe(false);
  });

  it('does not subscribe to pending status when disabled', async () => {
    const { watch, send, region } = setup(false);
    await send('queued');
    expect(watch).not.toHaveBeenCalled();
    expect(region()?.textContent).toBe('');
  });
});
