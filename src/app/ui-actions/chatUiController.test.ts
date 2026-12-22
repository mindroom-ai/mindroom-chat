import { ClientEvent, MatrixEvent, MatrixEventEvent, RoomEvent, SyncState } from 'matrix-js-sdk';
import { logger } from 'matrix-js-sdk/lib/logger';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { listenForChatUiActions } from './chatUiController';
import { agentId, makeUiEvent, makeUiRoom, roomId } from './testUtils';

const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach((cleanup) => cleanup());
  vi.restoreAllMocks();
});

const setup = (
  threadId: string | undefined = '$thread',
  autoOpenFromHomeservers: readonly string[] | undefined = ['example.org']
) => {
  const { mx, room } = makeUiRoom();
  let now = 100_000;
  let foreground = true;
  const onAction = vi.fn();
  vi.spyOn(mx, 'isInitialSyncComplete').mockReturnValue(true);
  vi.spyOn(mx, 'getSyncState').mockReturnValue(SyncState.Syncing);
  const options = {
    mx,
    room,
    threadId,
    autoOpenFromHomeservers,
    onAction,
    now: () => now,
    isForeground: () => foreground,
  };
  const stop = listenForChatUiActions(options);
  cleanups.push(stop);
  const place = vi.spyOn(room, 'findTimelineEventById');
  const emit = (event = makeUiEvent()) => {
    place.mockImplementation((id) => (id === event.getId() ? event : undefined));
    mx.emit(ClientEvent.Event, event);
  };
  return {
    ...options,
    stop,
    emit,
    setTime: (value: number) => {
      now = value;
    },
    setForeground: (value: boolean) => {
      foreground = value;
    },
  };
};

describe('live Chat UI action delivery', () => {
  it('keeps inline canvases passive while panel canvases auto-open', () => {
    const fixture = setup();
    const canvas = { title: 'Preview', html: '<p>Mockup</p>' };
    fixture.emit(makeUiEvent({ action: 'show_canvas', inline: true, canvas }));
    expect(fixture.onAction).not.toHaveBeenCalled();
    fixture.emit(makeUiEvent({ action: 'show_canvas', canvas }, { event_id: '$panel' }));
    expect(fixture.onAction).toHaveBeenCalledWith(
      expect.objectContaining({ action: 'show_canvas', eventId: '$panel' })
    );
  });

  it('keeps a canvas made for another member passive for this viewer', () => {
    const fixture = setup();
    const canvas = { title: 'Chapter 1', html: '<p>Once</p>' };
    fixture.emit(makeUiEvent({ action: 'show_canvas', canvas, requester_id: '@bob:example.org' }));
    expect(fixture.onAction).not.toHaveBeenCalled();
  });

  it.each([
    { servers: [] },
    { servers: ['elsewhere.org'] },
    { servers: ['org'] },
    { servers: ['*.example.org'] },
    { servers: ['sub.example.org'] },
    { servers: ['example.org:8448'] },
    { servers: ['https://example.org'] },
    { servers: 'example.org' as unknown as string[] },
  ])(
    'keeps same-server requests passive without an exact allowlist match: $servers',
    ({ servers }) => {
      const fixture = setup('$thread', servers);
      fixture.emit();
      expect(fixture.onAction).not.toHaveBeenCalled();
    }
  );

  it('defaults to passive when no homeserver allowlist is configured', () => {
    const fixture = setup();
    fixture.stop();
    cleanups.push(listenForChatUiActions({ ...fixture, autoOpenFromHomeservers: undefined }));
    fixture.emit();
    expect(fixture.onAction).not.toHaveBeenCalled();
  });

  it.each([agentId.replace('example.org', 'elsewhere.org'), '@alice:example.org'])(
    'does not let the allowlist bypass existing agent identity checks: %s',
    (sender) => {
      const fixture = setup('$thread', ['example.org', 'elsewhere.org']);
      fixture.emit(makeUiEvent({ agent_user_id: sender }, { sender }));
      expect(fixture.onAction).not.toHaveBeenCalled();
    }
  );

  it('delivers one new request in the foreground conversation exactly once', () => {
    const fixture = setup();
    fixture.emit();
    fixture.emit();
    expect(fixture.onAction.mock.calls.map(([action]) => action.action)).toEqual(['show_computer']);
  });

  it('does not replay a consumed event after the room listener remounts', () => {
    const fixture = setup();
    fixture.emit();
    fixture.stop();
    cleanups.push(listenForChatUiActions(fixture));
    fixture.emit();
    expect(fixture.onAction).toHaveBeenCalledTimes(1);
  });

  it('keeps another thread passive, including when its event is redelivered after navigation', () => {
    const fixture = setup('$other');
    fixture.emit();
    fixture.stop();
    cleanups.push(listenForChatUiActions({ ...fixture, threadId: '$thread' }));
    fixture.emit();
    expect(fixture.onAction).not.toHaveBeenCalled();
  });

  it('does not confuse a thread with the room overview', () => {
    const fixture = setup();
    const event = makeUiEvent({ thread_id: null });
    delete event.event.content!['m.relates_to'];
    fixture.emit(event);
    expect(fixture.onAction).not.toHaveBeenCalled();
  });

  it('never executes history, initial sync, old events, or future timestamps', () => {
    const fixture = setup();
    const history = makeUiEvent({}, { event_id: '$history' });
    fixture.mx.emit(RoomEvent.Timeline, history, fixture.room, true, false, {
      liveEvent: false,
      timeline: fixture.room.getLiveTimeline(),
    });
    fixture.emit(makeUiEvent({}, { event_id: '$old', origin_server_ts: 99_999 }));
    fixture.emit(makeUiEvent({}, { event_id: '$future', origin_server_ts: 200_000 }));
    vi.mocked(fixture.mx.isInitialSyncComplete).mockReturnValue(false);
    fixture.emit(makeUiEvent({}, { event_id: '$initial' }));
    vi.mocked(fixture.mx.isInitialSyncComplete).mockReturnValue(true);
    vi.mocked(fixture.mx.getSyncState).mockReturnValue(SyncState.Prepared);
    fixture.emit(makeUiEvent({}, { event_id: '$catchup' }));
    expect(fixture.onAction).not.toHaveBeenCalled();
  });

  it('remembers a saved request received before Prepared when it is delivered again while syncing', () => {
    const fixture = setup();
    const saved = makeUiEvent({}, { event_id: '$saved' });
    vi.mocked(fixture.mx.getSyncState).mockReturnValue(null);
    vi.mocked(fixture.mx.isInitialSyncComplete).mockReturnValue(false);
    fixture.emit(saved);
    expect(fixture.onAction).not.toHaveBeenCalled();
    vi.mocked(fixture.mx.getSyncState).mockReturnValue(SyncState.Syncing);
    vi.mocked(fixture.mx.isInitialSyncComplete).mockReturnValue(true);
    fixture.emit(saved);
    expect(fixture.onAction).not.toHaveBeenCalled();
  });

  it('keeps account data and an off-timeline known event passive', () => {
    const fixture = setup();
    const event = makeUiEvent();
    fixture.mx.emit(
      ClientEvent.Event,
      new MatrixEvent({
        type: 'io.mindroom.ui_action',
        content: event.getOriginalContent(),
      })
    );
    fixture.room.addKnownEvent(event);
    expect(fixture.room.findEventById(event.getId()!)).toBe(event);
    fixture.mx.emit(ClientEvent.Event, event);
    expect(fixture.onAction).not.toHaveBeenCalled();
    fixture.emit(event);
    expect(fixture.onAction).toHaveBeenCalledOnce();
  });

  it.each([{ state_key: '' }, { msc4354_sticky: { duration_ms: 1_000 } }])(
    'does not treat a state or sticky snapshot as a live request (%j)',
    (fields) => {
      const fixture = setup();
      fixture.emit(makeUiEvent({}, fields));
      expect(fixture.onAction).not.toHaveBeenCalled();
    }
  );

  it('does not replay a request first received in a hidden client after focus returns', () => {
    const fixture = setup();
    fixture.setForeground(false);
    fixture.emit();
    fixture.setForeground(true);
    fixture.emit();
    expect(fixture.onAction).not.toHaveBeenCalled();
  });

  it('admits late decryption only for a fresh live candidate in this view', async () => {
    const fixture = setup();
    const encrypted = new MatrixEvent({
      event_id: '$encrypted',
      room_id: roomId,
      sender: agentId,
      type: 'm.room.encrypted',
      origin_server_ts: 100_000,
      content: {},
    });
    vi.spyOn(fixture.mx, 'decryptEventIfNeeded').mockResolvedValue();
    fixture.emit(encrypted);
    await Promise.resolve();
    encrypted['setClearData']({
      clearEvent: { type: 'm.room.message', content: makeUiEvent().getContent() },
    });
    fixture.mx.emit(MatrixEventEvent.Decrypted, encrypted);
    fixture.mx.emit(MatrixEventEvent.Decrypted, encrypted);
    const historical = makeUiEvent({}, { event_id: '$historical' });
    fixture.mx.emit(MatrixEventEvent.Decrypted, historical);
    expect(fixture.onAction.mock.calls.map(([action]) => action.eventId)).toEqual(['$encrypted']);
  });

  it.each([false, true])(
    'waits through missing-key decryption (failed before timeline: %s)',
    async (failedBeforeTimeline) => {
      const fixture = setup();
      const encrypted = new MatrixEvent({
        event_id: '$missing-key',
        room_id: roomId,
        sender: agentId,
        type: 'm.room.encrypted',
        origin_server_ts: 100_000,
        content: {},
      });
      vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
      const decryptEvent = vi.fn().mockRejectedValue(new Error('Missing room key'));
      const crypto = { decryptEvent } as unknown as Parameters<MatrixEvent['attemptDecryption']>[0];
      encrypted.on(MatrixEventEvent.Decrypted, (event, error) =>
        fixture.mx.emit(MatrixEventEvent.Decrypted, event, error)
      );
      vi.spyOn(fixture.mx, 'decryptEventIfNeeded').mockImplementation((event) =>
        event.attemptDecryption(crypto)
      );
      if (failedBeforeTimeline) await encrypted.attemptDecryption(crypto);
      fixture.emit(encrypted);
      await encrypted.getDecryptionPromise();
      expect(fixture.onAction).not.toHaveBeenCalled();
      expect(encrypted.isDecryptionFailure()).toBe(true);
      decryptEvent.mockResolvedValue({
        clearEvent: { type: 'm.room.message', content: makeUiEvent().getContent() },
      });
      await encrypted.attemptDecryption(crypto);
      expect(fixture.onAction).toHaveBeenCalledTimes(1);
      expect(fixture.onAction).toHaveBeenCalledWith(
        expect.objectContaining({ eventId: '$missing-key' })
      );
    }
  );

  it('abandons delayed decryption after navigation or expiry', async () => {
    const fixture = setup();
    const event = makeUiEvent();
    vi.spyOn(event, 'isEncrypted').mockReturnValue(true);
    vi.spyOn(event, 'getType').mockReturnValue('m.room.encrypted');
    vi.spyOn(fixture.mx, 'decryptEventIfNeeded').mockResolvedValue();
    fixture.emit(event);
    await Promise.resolve();
    vi.mocked(event.getType).mockReturnValue('m.room.message');
    fixture.setTime(160_001);
    fixture.mx.emit(MatrixEventEvent.Decrypted, event);
    fixture.stop();
    fixture.mx.emit(MatrixEventEvent.Decrypted, event);
    expect(fixture.onAction).not.toHaveBeenCalled();
  });
});
