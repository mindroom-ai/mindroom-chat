import { useCallback, useLayoutEffect, useMemo } from 'react';
import { atom, useAtomValue, useStore } from 'jotai';
import { selectAtom } from 'jotai/utils';
import {
  ClientEvent,
  KnownMembership,
  RoomEvent,
  type MatrixClient,
  type MatrixEvent,
  type Membership,
  type Room,
} from 'matrix-js-sdk';
import { matchesEnum } from '../lib/matchesEnum';
import type { PanelLayout } from '../ui/panels/roomPanels';
import { moveRememberedPanel, saveRememberedPanel } from './rememberedPanels';
import { removeTabs, type AttachmentTabsState, type DockedTab } from './attachmentTabs';

type Store = ReturnType<typeof useStore>;
export type ConversationPanel = { layout?: PanelLayout } & (
  | { kind: 'plugin'; id: string; request?: unknown; presented?: boolean }
  | { kind: 'workflow'; run: string; threadId: string | null }
  | ({ kind: 'attachments' } & AttachmentTabsState)
  | { kind: 'canvas'; event: MatrixEvent }
);

type Panel = ConversationPanel | null | undefined;
export type UpdateConversationPanel = (
  update: Exclude<Panel, undefined> | ((current: Panel) => Panel)
) => void;

/** `null` keeps a remembered panel closed for this session. */
export const conversationPanelsAtom = atom<
  Readonly<Partial<Record<string, ConversationPanel | null>>>
>({});
export const conversationKey = (roomId: string, threadId?: string | null) =>
  `${roomId}\n${threadId ?? ''}`;
export const conversationRoomId = (key: string) => key.slice(0, key.indexOf('\n'));

export function useConversationPanel(userId: string, key: string, routed = key) {
  const store = useStore();
  const panel = useAtomValue(
    useMemo(
      () =>
        selectAtom(conversationPanelsAtom, (all) =>
          all[routed] === undefined ? all[key] : all[routed]
        ),
      [key, routed]
    )
  );
  const update = useCallback<UpdateConversationPanel>(
    (next) => {
      moveConversationPanel(store, userId, routed, key);
      store.set(conversationPanelsAtom, (all) => {
        const current = all[key];
        const value = typeof next === 'function' ? next(current) : next;
        return value === undefined || value === current ? all : { ...all, [key]: value };
      });
    },
    [key, routed, store, userId]
  );
  return [panel, update] as const;
}

export function moveConversationPanel(store: Store, userId: string, from: string, to: string) {
  if (from === to) return;
  const all = store.get(conversationPanelsAtom);
  if (all[from] === undefined && all[to] !== undefined) saveRememberedPanel(userId, from, from);
  else moveRememberedPanel(userId, from, to);
  if (all[from] === undefined) return;
  const { [from]: panel, ...rest } = all;
  store.set(conversationPanelsAtom, { ...rest, [to]: panel });
}

export function closeConversationPanel(store: Store, userId: string, key: string) {
  saveRememberedPanel(userId, key, key);
  store.set(conversationPanelsAtom, (all) => ({ ...all, [key]: null }));
}

/** `sender` is who asked for a deletion the SDK could not authorize, for want of its event. */
export function evictDeleted(store: Store, room: Room, eventId: string, sender?: string) {
  store.set(conversationPanelsAtom, (all) => {
    let next = all;
    const matches = ({
      descriptor: {
        source: { owner },
      },
    }: DockedTab) =>
      owner?.roomId === room.roomId && (owner.eventId === eventId || owner.revisionId === eventId);
    for (const [key, panel] of Object.entries(all)) {
      if (
        panel?.kind === 'canvas' &&
        conversationRoomId(key) === room.roomId &&
        panel.event.getId() === eventId &&
        (sender === undefined || room.currentState.maySendRedactionForEvent(panel.event, sender))
      )
        next = { ...next, [key]: null };
      if (panel?.kind !== 'attachments') continue;
      const remaining = removeTabs(panel, matches);
      const poppedOut = panel.poppedOut && !matches(panel.poppedOut) ? panel.poppedOut : undefined;
      if (remaining !== panel || poppedOut !== panel.poppedOut)
        next = {
          ...next,
          [key]:
            poppedOut || remaining.tabs.length
              ? { ...panel, tabs: remaining.tabs, poppedOut }
              : null,
        };
    }
    return next;
  });
}

export function useBindConversationPanels(client: MatrixClient) {
  const store = useStore();
  useLayoutEffect(() => {
    const onRedaction = (event: MatrixEvent, room: Room | null, sender?: string) => {
      // The SDK clears this ID on redactions it rejects.
      const target = event.getAssociatedId();
      if (room && target) evictDeleted(store, room, target, sender);
    };
    const onRoomRedaction = (event: MatrixEvent, room: Room) => onRedaction(event, room);
    const onClientEvent = (event: MatrixEvent) => {
      // Sync announces events after room processing, even for replies only in cache.
      if (!event.status && event.isRedaction())
        onRedaction(event, client.getRoom(event.getRoomId()), event.getSender() ?? '');
    };
    const onMembership = (room: Room, membership: Membership) => {
      if (matchesEnum(membership, KnownMembership.Join)) return;
      store.set(conversationPanelsAtom, (all) =>
        Object.fromEntries(
          Object.entries(all).filter(([key]) => conversationRoomId(key) !== room.roomId)
        )
      );
    };
    const onEcho = (event: MatrixEvent, room: Room, oldId?: string) => {
      const id = event.getId();
      if (oldId && id?.startsWith('$'))
        moveConversationPanel(
          store,
          client.getSafeUserId(),
          conversationKey(room.roomId, oldId),
          conversationKey(room.roomId, id)
        );
    };
    client.on(RoomEvent.Redaction, onRoomRedaction);
    client.on(ClientEvent.Event, onClientEvent);
    client.on(RoomEvent.MyMembership, onMembership);
    client.on(RoomEvent.LocalEchoUpdated, onEcho);
    return () => {
      client.removeListener(RoomEvent.Redaction, onRoomRedaction);
      client.removeListener(ClientEvent.Event, onClientEvent);
      client.removeListener(RoomEvent.MyMembership, onMembership);
      client.removeListener(RoomEvent.LocalEchoUpdated, onEcho);
    };
  }, [client, store]);
}
