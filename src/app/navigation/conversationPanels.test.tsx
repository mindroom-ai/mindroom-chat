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
const a = conversationKey(room.roomId, '$a');
const b = conversationKey(room.roomId, '$b');
const other = conversationKey('!other:example.org', '$a');
const panel = { kind: 'plugin', id: 'notes/board' } as const;
const userId = client.getSafeUserId();
const signIn = () =>
  putSession({ baseUrl: 'https://example.org', userId, deviceId: 'TEST', accessToken: 'test' });

afterEach(() => localStorage.clear());

function setup() {
  const store = createStore();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Provider store={store}>{children}</Provider>
  );
  const hook = renderHook(
    ({ key }) => {
      useBindConversationPanels(client);
      return useConversationPanel(userId, key);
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

it('moves the panel, layout and saved choice on local echo confirmation even over a closed target', () => {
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
  act(() => {
    result.current[1](null);
    moveConversationPanel(store, userId, b, a);
  });
  expect(store.get(conversationPanelsAtom)).toEqual({ [a]: layoutPanel });
  expect(readRememberedPanel(userId, a, a)).toEqual(choice);
  expect(readRememberedPanel(userId, b, b)).toBeUndefined();
  unmount();
});

it('replaces the root’s saved choice with the routed choice', () => {
  signIn();
  const store = createStore();
  const root = { id: panel.id, request: 'at the root' };
  saveRememberedPanel(userId, b, b, root);
  const routed = { id: panel.id, request: 'at the reply' };
  saveRememberedPanel(userId, a, a, routed);
  expect(readRememberedPanel(userId, b, a)).toEqual(routed);
  moveConversationPanel(store, userId, a, b);
  expect(readRememberedPanel(userId, b, b)).toEqual(routed);
  expect(readRememberedPanel(userId, a, a)).toBeUndefined();
});

it('reads the older routed choice over a newer root choice before moving it', () => {
  signIn();
  const store = createStore();
  const routed = { id: panel.id, request: 'older reply choice' };
  saveRememberedPanel(userId, a, a, routed);
  saveRememberedPanel(userId, b, b, { id: panel.id, request: 'newer root choice' });

  const before = readRememberedPanel(userId, b, a);
  moveConversationPanel(store, userId, a, b);
  expect(before).toEqual(readRememberedPanel(userId, b, b));
  expect(before).toEqual(routed);
});
