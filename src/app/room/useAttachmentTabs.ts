import { useCallback, useLayoutEffect, useMemo } from 'react';
import {
  ClientEvent,
  KnownMembership,
  MatrixEventEvent,
  RoomEvent,
  type MatrixClient,
  type Room,
  type MatrixEvent,
} from 'matrix-js-sdk';
import { matchesEnum } from '../lib/matchesEnum';
import type { AttachmentDescriptor, AttachmentMode } from '../messages/viewers/attachmentDock';
import { useViewScopedState } from '../timeline/roomTimelineViewScope';

export const MAX_DOCKED_TABS = 12;
export type DockedTab = { id: number; descriptor: AttachmentDescriptor; mode?: AttachmentMode };
type TabState = {
  tabs: DockedTab[];
  poppedOut: DockedTab | undefined;
};
const empty = (): TabState => ({ tabs: [], poppedOut: undefined });
let nextId = 0;

const keyOf = (tab: DockedTab) => tab.descriptor.key;
// State is in LRU order (active last); keep the tab strip in insertion order.
const displayOrder = (tabs: DockedTab[]) => [...tabs].sort((a, b) => a.id - b.id);
const activate = (tabs: DockedTab[], tab: DockedTab) => [
  ...tabs.filter((item) => keyOf(item) !== keyOf(tab)),
  tab,
];

function removeTabs(state: TabState, remove: (tab: DockedTab) => boolean): TabState {
  const active = state.tabs.at(-1);
  const tabs = state.tabs.filter((tab) => !remove(tab));
  if (!active || tabs.length === state.tabs.length) return state;
  if (tabs.at(-1) === active) return { ...state, tabs };
  const ordered = displayOrder(tabs);
  const adjacent = ordered.find((tab) => tab.id > active.id) ?? ordered.at(-1);
  return {
    ...state,
    tabs: adjacent ? activate(tabs, adjacent) : tabs,
  };
}

export function useAttachmentTabs(
  client: MatrixClient,
  ownUserId: string,
  room: Room,
  enabled = true
) {
  const [state, update] = useViewScopedState(enabled ? `${ownUserId}\0${room.roomId}` : '', empty);
  const clearAll = useCallback(() => update(empty), [update]);

  useLayoutEffect(() => {
    if (!enabled) return undefined;
    const evictEvent = (eventId: string) =>
      update((current) => {
        const matches = ({ descriptor }: DockedTab) => {
          const { owner } = descriptor.source;
          return owner?.eventId === eventId || owner?.revisionId === eventId;
        };
        const tabs = removeTabs(current, matches);
        return tabs.poppedOut && matches(tabs.poppedOut) ? { ...tabs, poppedOut: undefined } : tabs;
      });
    const onBeforeRedaction = (event: MatrixEvent) => {
      const id = event.getId();
      if (id) evictEvent(id);
    };
    // Initial-sync events mapped before the room is stored don't forward BeforeRedaction.
    const onRedaction = (event: MatrixEvent) => {
      // The SDK clears this ID on redactions it rejects.
      const targetId = event.getAssociatedId();
      if (targetId) evictEvent(targetId);
    };
    // Sync announces events after room processing, even when the redacted reply is only in cache.
    const onClientEvent = (event: MatrixEvent) => {
      if (!event.status && event.isRedaction() && event.getRoomId() === room.roomId) {
        onRedaction(event);
      }
    };
    const onMembership = (_room: Room, membership: string) => {
      if (!matchesEnum(membership, KnownMembership.Join)) clearAll();
    };
    room.on(MatrixEventEvent.BeforeRedaction, onBeforeRedaction);
    room.on(RoomEvent.Redaction, onRedaction);
    room.on(RoomEvent.MyMembership, onMembership);
    client.on(ClientEvent.Event, onClientEvent);
    return () => {
      client.removeListener(ClientEvent.Event, onClientEvent);
      room.removeListener(MatrixEventEvent.BeforeRedaction, onBeforeRedaction);
      room.removeListener(RoomEvent.Redaction, onRedaction);
      room.removeListener(RoomEvent.MyMembership, onMembership);
    };
  }, [clearAll, client, enabled, room, update]);

  const dock = useCallback(
    (descriptor: AttachmentDescriptor, mode?: AttachmentMode) => {
      if (!enabled) return;
      const id = ++nextId;
      update((current) => {
        const { key } = descriptor;
        const popped = current.poppedOut?.descriptor.key === key ? current.poppedOut : undefined;
        const existing = current.tabs.find((tab) => keyOf(tab) === key) ?? popped;
        const tab = existing
          ? { ...existing, mode: mode ?? existing.mode }
          : { id, descriptor, mode };
        return {
          tabs: activate(current.tabs, tab).slice(-MAX_DOCKED_TABS),
          poppedOut: popped ? undefined : current.poppedOut,
        };
      });
    },
    [enabled, update]
  );

  const tabs = useMemo(() => displayOrder(state.tabs), [state.tabs]);
  return {
    tabs,
    activeTab: state.tabs.at(-1),
    poppedOut: state.poppedOut,
    dock,
    clearAll,
    select: (key: string) =>
      update((current) => {
        const tab = current.tabs.find((candidate) => keyOf(candidate) === key);
        return tab ? { ...current, tabs: activate(current.tabs, tab) } : current;
      }),
    closeTab: (key: string) =>
      update((current) => removeTabs(current, (tab) => keyOf(tab) === key)),
    setMode: (key: string, mode: AttachmentMode) =>
      update((current) => ({
        ...current,
        tabs: current.tabs.map((tab) => (keyOf(tab) === key ? { ...tab, mode } : tab)),
        poppedOut:
          current.poppedOut &&
          (keyOf(current.poppedOut) === key ? { ...current.poppedOut, mode } : current.poppedOut),
      })),
    popOutActive: () =>
      update((current) => {
        const tab = current.tabs.at(-1);
        return tab
          ? { ...removeTabs(current, (candidate) => candidate === tab), poppedOut: tab }
          : current;
      }),
    closePoppedOut: () =>
      update((current) => (current.poppedOut ? { ...current, poppedOut: undefined } : current)),
  };
}
