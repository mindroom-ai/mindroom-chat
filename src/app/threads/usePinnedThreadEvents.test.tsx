// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MatrixEvent, type IEvent } from 'matrix-js-sdk';
import { expect, it, vi } from 'vitest';
import {
  loadCachedRoomEvent,
  loadLatestCachedThreadEvents,
  saveRoomEventsToCache,
  saveThreadEventsToCache,
} from '../event-store/cache/db';
import { getAppliedEdit } from '../matrix/protocol/untrustedContent';
import { MatrixClientProvider } from '../matrix/hooks/useMatrixClient';
import {
  loadRoomStandaloneRoots,
  notifyStandaloneRootRecovery,
} from '../event-store/threads/roomStandaloneRoots';
import {
  roomId,
  sessionId,
  setup,
  text,
  waitFor,
} from './overview/useRoomStandaloneRoots.test.shared';
import { usePinnedThreadEvents } from './usePinnedThreadEvents';

vi.mock('../matrix/session/useSessionStore', async (original) => ({
  ...(await original<typeof import('../matrix/session/useSessionStore')>()),
  useActiveSession: () => ({ sessionId }),
}));

const root = text('$pin', 100);
const edit = (id: string, ts: number, body: string): IEvent => ({
  ...text(id, ts),
  content: {
    msgtype: 'm.text',
    body: `* ${body}`,
    'm.new_content': { msgtype: 'm.text', body },
    'm.relates_to': { rel_type: 'm.replace', event_id: root.event_id },
  },
});
const withEdit = (replacement: Partial<IEvent>): IEvent => ({
  ...root,
  unsigned: { 'm.relations': { 'm.replace': replacement } },
});
const cached = withEdit(edit('$B', 130, 'B'));
const older = withEdit(edit('$A', 110, 'A'));

const mount = (fixture: ReturnType<typeof setup>) => {
  const { mx, room } = fixture;
  room.currentState.setStateEvents([
    new MatrixEvent({
      ...text('$pin-state', 140),
      type: 'm.room.pinned_events',
      state_key: '',
      content: { pinned: [root.event_id] },
    }),
  ]);
  const client = new QueryClient();
  const key = [roomId, root.event_id, undefined];
  client.setQueryData(key, mx.getEventMapper({ decrypt: false })(structuredClone(cached)));
  let finish!: (event: IEvent) => void;
  const fetch = vi.spyOn(mx, 'fetchRoomEvent').mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  const view = renderHook(() => usePinnedThreadEvents(room, true), {
    wrapper: ({ children }) => (
      <MatrixClientProvider value={mx}>
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      </MatrixClientProvider>
    ),
  });
  return { ...view, client, key, fetch, finish };
};

it.each(['rollback', 'clear', 'tombstone'] as const)(
  'persists an authoritative pin %s through catalog recovery',
  async (kind) => {
    const f = setup();
    await saveRoomEventsToCache(sessionId, roomId, [structuredClone(cached)], null);
    await saveThreadEventsToCache(sessionId, roomId, root.event_id, [], structuredClone(cached));
    await loadRoomStandaloneRoots(f.options);
    const pin = f.room.getKnownEvent(root.event_id);
    const view = mount(f);
    const expectedId = kind === 'rollback' ? '$A' : undefined;
    const expectedBody = kind === 'rollback' ? 'A' : root.content.body;
    const redacted = {
      ...root,
      content: {},
      unsigned: {
        redacted_because: {
          ...text('$delete', 150),
          type: 'm.room.redaction',
          redacts: root.event_id,
          content: {},
        },
      },
    };
    try {
      await waitFor(() => expect(view.fetch).toHaveBeenCalledOnce());
      expect(view.result.current[0]?.getContent().body).toBe('B');
      await act(async () =>
        view.finish(kind === 'rollback' ? older : kind === 'clear' ? root : redacted)
      );
      await waitFor(() => expect(view.client.getQueryData(view.key)).toBe(pin));
      const saved = await loadCachedRoomEvent(sessionId, roomId, root.event_id);
      const meta = (await loadLatestCachedThreadEvents(sessionId, roomId, root.event_id, 10))
        .rootEvent;
      for (const row of [saved, meta]) {
        expect(row?.event_id).toBe(root.event_id);
        expect(row?.unsigned?.['m.relations']?.['m.replace']?.event_id).toBe(expectedId);
        expect(row?.unsigned?.redacted_because?.event_id).toBe(
          kind === 'tombstone' ? '$delete' : undefined
        );
      }
      notifyStandaloneRootRecovery(f.room, []);
      await loadRoomStandaloneRoots(f.options);
      if (kind === 'tombstone') expect(pin?.getContent().body).toBeUndefined();
      else expect(pin?.getContent().body).toBe(expectedBody);
    } finally {
      view.unmount();
      view.client.clear();
    }
  }
);

it('accepts the same cache revision discovered by Compact during /event', async () => {
  const f = setup();
  await saveRoomEventsToCache(sessionId, roomId, [structuredClone(cached)], null);
  const view = mount(f);
  try {
    await waitFor(() => expect(view.fetch).toHaveBeenCalledOnce());
    expect(f.room.findEventById(root.event_id)).toBeUndefined();
    await act(async () => loadRoomStandaloneRoots(f.options));
    const discovered = f.room.findEventById(root.event_id);
    expect(discovered?.getContent().body).toBe('B');
    expect(discovered).not.toBe(view.client.getQueryData(view.key));
    await act(async () => view.finish(older));
    await waitFor(() => expect(view.result.current[0]?.getContent().body).toBe('A'));
  } finally {
    view.unmount();
    view.client.clear();
  }
});

it('decrypts the new bundled edit with the room ID, without inserting either cache row for a remote-only pin', async () => {
  const f = setup();
  f.room.addKnownEvent(f.mx.getEventMapper()(structuredClone(cached)));
  const bundled = {
    ...edit('$encrypted', 170, 'decoded'),
    type: 'm.room.encrypted',
    content: { ciphertext: 'sample', algorithm: 'm.megolm.v1.aes-sha2' },
  };
  const { room_id: _roomId, ...withoutRoomId } = bundled;
  const decrypt = vi.spyOn(f.mx, 'decryptEventIfNeeded').mockImplementation(async (event) => {
    expect(event.getRoomId()).toBe(roomId);
    event['setClearData']({
      clearEvent: { type: 'm.room.message', content: edit('$encrypted', 170, 'decoded').content },
    });
  });
  const view = mount(f);
  try {
    await waitFor(() => expect(view.fetch).toHaveBeenCalledOnce());
    await act(async () => view.finish(withEdit(withoutRoomId)));
    await waitFor(() => expect(view.result.current[0]?.getContent().body).toBe('decoded'));
    const held = f.room.getKnownEvent(root.event_id)!;
    expect(decrypt).toHaveBeenCalledWith(getAppliedEdit(held));
    await waitFor(() => expect(view.client.getQueryData(view.key)).toBe(held));
    expect(await loadCachedRoomEvent(sessionId, roomId, root.event_id)).toBeUndefined();
    expect(
      (await loadLatestCachedThreadEvents(sessionId, roomId, root.event_id, 10)).rootEvent
    ).toBeUndefined();
  } finally {
    view.unmount();
    view.client.clear();
  }
});
