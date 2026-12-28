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
import { afterEach, expect, it } from 'vitest';
import { putSession } from '../matrix/session/sessions';
import {
  conversationKey,
  conversationPanelsAtom,
  moveConversationPanel,
  useBindConversationPanels,
  useConversationPanel,
} from './conversationPanels';
import { readRememberedPanel, saveRememberedPanel } from './rememberedPanels';

const client = createClient({ baseUrl: 'https://example.org', userId: '@reader:example.org' });
const room = new Room('!room:example.org', client, client.getSafeUserId());
client.store.storeRoom(room);
const a = conversationKey(room.roomId, '$a');
const b = conversationKey(room.roomId, '$b');
const other = conversationKey('!other:example.org', '$a');
const panel = { kind: 'plugin', id: 'notes/board' } as const;
const userId = client.getSafeUserId();
const signIn = () =>
  putSession({ baseUrl: 'https://example.org', userId, deviceId: 'TEST', accessToken: 'test' });

afterEach(() => localStorage.clear());

function setup(initialKey = a, routed?: string) {
  const store = createStore();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>{children}</Provider>
  );
  const hook = renderHook(
    ({ key }) => {
      useBindConversationPanels(client);
      return useConversationPanel(userId, key, routed);
    },
    { wrapper, initialProps: { key: initialKey } }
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

it('uses a closed routed record instead of an open root on the first render at the root', () => {
  const { result, store, unmount } = setup(b, a);
  act(() => store.set(conversationPanelsAtom, { [a]: null, [b]: panel }));
  expect(result.current[0]).toBeNull();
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

it('closes a hidden canvas the SDK does not hold only for a deletion its sender may make', () => {
  const visitor = '@visitor:elsewhere.example.org';
  const canvas = (roomId: string) => ({
    kind: 'canvas' as const,
    event: new MatrixEvent({ event_id: '$canvas', room_id: roomId, sender: userId }),
  });
  room.currentState.setStateEvents(
    [userId, visitor].map(
      (member) =>
        new MatrixEvent({
          type: 'm.room.member',
          room_id: room.roomId,
          sender: member,
          state_key: member,
          content: { membership: KnownMembership.Join },
        })
    )
  );
  const { store, unmount } = setup();
  const [hidden, elsewhere] = [canvas(room.roomId), canvas('!other:example.org')];
  act(() => store.set(conversationPanelsAtom, { [b]: hidden, [other]: elsewhere }));
  const redact = (sender: string) =>
    act(() => {
      const event = { type: 'm.room.redaction', room_id: room.roomId, redacts: '$canvas', sender };
      client.emit(ClientEvent.Event, new MatrixEvent(event));
    });
  redact(visitor);
  expect(store.get(conversationPanelsAtom)[b]).toBe(hidden);
  redact(userId);
  expect(store.get(conversationPanelsAtom)).toEqual({ [b]: null, [other]: elsewhere });
  unmount();
});

it('moves the panel, layout and saved choice on local echo confirmation', () => {
  signIn();
  const { result, store, unmount } = setup();
  const layoutPanel = { ...panel, layout: 'folded' } as const;
  const choice = { id: panel.id, request: 'echo' };
  act(() => {
    result.current[1](layoutPanel);
    saveRememberedPanel(userId, a, a, choice);
    client.emit(RoomEvent.LocalEchoUpdated, new MatrixEvent({ event_id: '$b' }), room, '$a');
  });
  expect(store.get(conversationPanelsAtom)).toEqual({ [b]: layoutPanel });
  expect(readRememberedPanel(userId, b, b)).toEqual(choice);
  expect(readRememberedPanel(userId, a, a)).toBeUndefined();
  unmount();
});

const routedChoice = { id: panel.id, request: 'older reply choice' };
const rootChoice = { id: panel.id, request: 'newer root choice' };
const routedRecord = { ...panel, ...routedChoice };
const rootRecord = { ...panel, ...rootChoice };

it.each([
  ['routed record over a live root', routedRecord, rootRecord, routedRecord, routedChoice, true],
  ['routed record over a closed root', routedRecord, null, routedRecord, routedChoice, true],
  ['live root over a saved reply', undefined, rootRecord, rootRecord, rootChoice, true],
  ['closed root over a saved reply', undefined, null, null, rootChoice, true],
  ['saved reply over a newer saved root', undefined, undefined, undefined, routedChoice, true],
  ['saved root without a saved reply', undefined, undefined, undefined, rootChoice, false],
] as const)('keeps %s on resolution', (_, from, to, record, saved, hasSavedReply) => {
  signIn();
  const store = createStore();
  store.set(conversationPanelsAtom, {
    ...(from !== undefined && { [a]: from }),
    ...(to !== undefined && { [b]: to }),
  });
  if (hasSavedReply) saveRememberedPanel(userId, a, a, routedChoice);
  saveRememberedPanel(userId, b, b, rootChoice);
  if (from === undefined && to === undefined)
    expect(readRememberedPanel(userId, b, a)).toEqual(saved);

  moveConversationPanel(store, userId, a, b);
  expect(store.get(conversationPanelsAtom)).toStrictEqual(
    record === undefined ? {} : { [b]: record }
  );
  expect(readRememberedPanel(userId, b, b)).toEqual(saved);
  expect(readRememberedPanel(userId, a, a)).toBeUndefined();
});
