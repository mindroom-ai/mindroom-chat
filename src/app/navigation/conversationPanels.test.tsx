// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { createStore, Provider } from 'jotai';
import {
  ClientEvent,
  createClient,
  KnownMembership,
  MatrixEvent,
  Room,
  RoomEvent,
} from 'matrix-js-sdk';
import type { ReactNode } from 'react';
import { expect, it } from 'vitest';
import {
  conversationKey,
  conversationPanelsAtom,
  moveConversationPanel,
  useBindConversationPanels,
  useConversationPanel,
} from './conversationPanels';

const client = createClient({ baseUrl: 'https://example.org', userId: '@reader:example.org' });
const room = new Room('!room:example.org', client, client.getSafeUserId());
const a = conversationKey(room.roomId, '$a');
const b = conversationKey(room.roomId, '$b');
const other = conversationKey('!other:example.org', '$a');
const panel = { kind: 'plugin', id: 'notes/board' } as const;

function setup() {
  const store = createStore();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>{children}</Provider>
  );
  const hook = renderHook(
    ({ key }) => {
      useBindConversationPanels(client);
      return useConversationPanel(key);
    },
    { wrapper, initialProps: { key: a } }
  );
  return { ...hook, store };
}

it('binds a stable setter to its conversation, even when another shows', () => {
  const { result, rerender, unmount } = setup();
  const [, set] = result.current;
  rerender({ key: a });
  expect(result.current[1]).toBe(set);
  rerender({ key: b });
  act(() => set(panel));
  expect(result.current[0]).toBeUndefined();
  rerender({ key: a });
  expect(result.current[0]).toBe(panel);
  unmount();
});

it('evicts redacted originals and revisions in hidden conversations, and clears only the departed room', () => {
  const { result, store, unmount } = setup();
  const tab = (eventId: string, revisionId?: string) => ({
    id: 1,
    descriptor: {
      key: eventId,
      kind: 'text' as const,
      name: eventId,
      source: {
        url: 'mxc://example.org/file',
        mimeType: 'text/plain',
        owner: { roomId: room.roomId, eventId, revisionId, revisionTs: 0 },
      },
    },
  });
  const kept = tab('$keep');
  act(() => {
    store.set(conversationPanelsAtom, {
      [a]: panel,
      [b]: {
        kind: 'attachments',
        tabs: [kept, tab('$original')],
        poppedOut: tab('$edited', '$revision'),
      },
      [other]: panel,
    });
    const redact = (id: string) =>
      new MatrixEvent({ type: 'm.room.redaction', room_id: room.roomId, redacts: id });
    client.emit(RoomEvent.Redaction, redact('$original'), room);
    client.emit(ClientEvent.Event, redact('$revision'));
  });
  expect(result.current[0]).toBe(panel);
  expect(store.get(conversationPanelsAtom)[b]).toEqual({
    kind: 'attachments',
    tabs: [kept],
    poppedOut: undefined,
  });
  act(() => {
    client.emit(RoomEvent.MyMembership, room, KnownMembership.Leave);
  });
  expect(store.get(conversationPanelsAtom)).toEqual({ [other]: panel });
  unmount();
});

it('moves a local echo to the confirmed ID and preserves an existing target record', () => {
  const { result, store, unmount } = setup();
  act(() => {
    result.current[1](panel);
    client.emit(RoomEvent.LocalEchoUpdated, new MatrixEvent({ event_id: '$b' }), room, '$a');
  });
  expect(store.get(conversationPanelsAtom)).toEqual({ [b]: panel });
  act(() => {
    result.current[1](null);
    moveConversationPanel(store, b, a);
  });
  expect(store.get(conversationPanelsAtom)).toEqual({ [a]: null });
  unmount();
});
