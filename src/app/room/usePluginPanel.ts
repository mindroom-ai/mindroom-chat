import { useCallback, useEffect, useState } from 'react';
import { useStore } from 'jotai';
import { isRecord } from '../lib/isRecord';
import { useLatestRef } from '../lib/hooks/useLatestRef';
import { pendingRoomDestinationAtom } from '../navigation/destinationContext';
import { usePluginStorage } from '../plugins/pluginStorage';
import type { RoomSidePanel } from '../plugins/sidePanels';

/**
 * Where the panels that `remember` are kept, by room: beside the plugins' own storage of the
 * account, which the app deletes with it; no plugin id starts with `:`.
 */
const REMEMBERED = ':side-panel';

/** What a room remembers, `{ id, request }` when this app wrote it. */
const parse = (stored: string | null): unknown => {
  try {
    return stored === null ? undefined : JSON.parse(stored);
  } catch {
    return undefined;
  }
};

/**
 * The plugin panel open in the room `roomId` of the page, from `panels`: `show` opens one there, and
 * `close` closes the one open, in whichever room, and forgets the one this room remembers. One that
 * `remember`s stays open in its room for the signed-in account until it closes there: it opens again
 * when its room shows, unless another of the room's panels is open then (`othersOpen`), or the
 * members list beside the conversation (`members.beside`) and the panel has no `opensOverMembers`.
 * One that does takes the list's place without changing the saved Members preference.
 * Shared destinations use `present` and `displace`, and `dismiss` also leaves the remembered panel
 * alone when the displayed panel was only presented.
 */
export const usePluginPanel = (
  roomId: string,
  panels: readonly RoomSidePanel[],
  othersOpen: boolean,
  members: { beside: boolean; dismiss: () => void }
) => {
  const store = useStore();
  const remembered = usePluginStorage(REMEMBERED);
  const key = encodeURIComponent(roomId);
  const [open, setOpen] = useState<{
    roomId: string;
    id: string;
    request?: unknown;
    overMembers?: boolean;
    presented?: boolean;
  }>();
  const [lookedUpIn, setLookedUpIn] = useState<string>();
  const enteringRoom = lookedUpIn !== roomId;
  const queued = enteringRoom ? store.get(pendingRoomDestinationAtom) : undefined;
  const pending = queued && 'id' in queued ? queued : undefined;
  // Room applies explicit requests through normal panel arbitration. Do not mount an old
  // panel first, including one left in this hook's state from a previous visit.
  const willOpen = pending?.roomId === roomId && panels.some(({ id }) => id === pending.id);
  if (enteringRoom) {
    setLookedUpIn(roomId);
    const entry = othersOpen || willOpen ? undefined : parse(remembered.getItem(key));
    if (isRecord(entry)) {
      const panel = panels.find(
        (candidate) =>
          candidate.id === entry.id &&
          candidate.remember &&
          (!members.beside || candidate.opensOverMembers)
      );
      if (panel) {
        setOpen({ roomId, id: panel.id, request: entry.request, overMembers: members.beside });
      }
    }
  }
  // Close cleanly if the open panel disappears (for example, when its plugin is disabled).
  const activeOpen =
    !willOpen && open && panels.some((candidate) => candidate.id === open.id) ? open : undefined;
  if (open && !activeOpen) {
    setOpen(undefined);
  }
  const dismissMembers = useLatestRef(members.dismiss);
  useEffect(() => {
    if (activeOpen?.overMembers) dismissMembers.current();
  }, [activeOpen, dismissMembers]);

  const show = useCallback(
    ({ id, remember }: RoomSidePanel, request?: unknown) => {
      setOpen({ roomId, id, request });
      if (remember) remembered.setItem(key, JSON.stringify({ id, request }));
    },
    [key, remembered, roomId]
  );
  const close = useCallback(() => {
    setOpen(undefined);
    remembered.removeItem(key);
  }, [key, remembered]);
  const here = activeOpen?.roomId === roomId ? activeOpen : undefined;
  const latestHere = useLatestRef(here);
  // The exit slot keeps this callback after its panel is no longer the active instance.
  const dismiss = useCallback(() => {
    if (!here || latestHere.current !== here) return;
    latestHere.current = undefined;
    setOpen((current) => (current === here ? undefined : current));
    if (!here.presented) remembered.removeItem(key);
  }, [here, key, latestHere, remembered]);
  const present = useCallback(
    (id: string) =>
      setOpen((current) =>
        current?.roomId === roomId && current.id === id ? current : { roomId, id, presented: true }
      ),
    [roomId]
  );
  const displace = useCallback(
    (id: string) =>
      setOpen((current) =>
        current?.roomId === roomId && current.id === id ? undefined : current
      ),
    [roomId]
  );

  return {
    here,
    show,
    close,
    dismiss,
    present,
    displace,
  };
};
